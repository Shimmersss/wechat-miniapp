-- 收藏的渠道由服务端身份决定。只保留当时可见的型号名、价格与加收藏时间。
-- 用户从同行切回零售后，旧的同行价和收藏状态不进入零售响应。
CREATE TABLE shop_favorites (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  audience text NOT NULL CHECK (audience IN ('customer','peer')),
  unit_id uuid NOT NULL REFERENCES units(id) ON DELETE CASCADE,
  saved_name text NOT NULL,
  saved_price numeric(16,2) NOT NULL CHECK (saved_price >= 0),
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(user_id,audience,unit_id)
);
CREATE INDEX shop_favorites_recent ON shop_favorites(user_id,audience,saved_at DESC,unit_id);
CREATE INDEX shop_favorites_units ON shop_favorites(unit_id);
ALTER TABLE shop_favorites ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shop_favorites FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON shop_favorites TO service_role;

-- 列表静态缓存与收藏状态分开。只向当前请求返回本页已收藏的 ID。
CREATE FUNCTION shop_personalize(p_result jsonb, p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  uid uuid := (p_user->>'id')::uuid;
  ch text := CASE WHEN p_user->>'role'='peer' THEN 'peer' ELSE 'customer' END;
  ids uuid[];
  saved jsonb;
  n integer;
  latest timestamptz;
BEGIN
  IF uid IS NULL THEN RETURN p_result; END IF;
  IF p_result ? 'id' THEN
    ids := ARRAY[(p_result->>'id')::uuid];
  ELSE
    SELECT array_agg((r->>'id')::uuid) INTO ids FROM jsonb_array_elements(
      coalesce(p_result->'live',p_result->'rows','[]'::jsonb)) AS r;
  END IF;
  SELECT count(*),max(saved_at),coalesce(jsonb_agg(unit_id) FILTER(WHERE unit_id=ANY(ids)), '[]')
    INTO n,latest,saved FROM shop_favorites WHERE user_id=uid AND audience=ch;
  RETURN p_result || jsonb_build_object('favoriteCount',n,'favoriteIds',saved,
    'stamp',CASE WHEN n=0 THEN p_result->>'stamp' ELSE encode(sha256(convert_to(
      jsonb_build_array(p_result->>'stamp',n,extract(epoch FROM latest))::text,'UTF8')),'hex') END);
END $$;

CREATE FUNCTION api_shop_my_feed(p jsonb,p_known text,p_home boolean,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  ch text := CASE WHEN p_user->>'role'='peer' THEN 'peer' ELSE 'customer' END;
  flag text := CASE WHEN ch='peer' THEN 'sharePeer' ELSE 'showInShop' END;
BEGIN
  RETURN shop_personalize(api_shop_feed(p || jsonb_build_object('audience',ch,'flag',flag),p_known,p_home),p_user);
END $$;

CREATE OR REPLACE FUNCTION api_shop_live_unit(p_id uuid, p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  stamp text := api_shop_stamp(coalesce(p_user->>'role'='peer',false));
  item jsonb := agent_shop_unit(p_id,p_user);
BEGIN
  RETURN shop_personalize(item || jsonb_build_object('stamp',stamp,
    'serial_masked',(SELECT stock_mask_serial(serial_no) FROM units WHERE id=p_id)),p_user);
END $$;

CREATE FUNCTION api_shop_my_stamp(p_user jsonb)
RETURNS text LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path=public AS $$
  SELECT shop_personalize(jsonb_build_object('stamp',
    api_shop_stamp(coalesce(p_user->>'role'='peer',false))),p_user)->>'stamp'
$$;

-- 设置目标状态，可安全重试。重复收藏不会重置价格基线，失效设备仍可取消。
CREATE FUNCTION api_shop_save_unit(p_user jsonb,p_id uuid,p_active boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  uid uuid := (p_user->>'id')::uuid;
  ch text := CASE WHEN p_user->>'role'='peer' THEN 'peer' ELSE 'customer' END;
  item jsonb;
BEGIN
  IF uid IS NULL THEN PERFORM stock_error('P0401','请先登录'); END IF;
  IF p_active IS NULL OR p_id IS NULL THEN PERFORM stock_error('P0400','收藏参数无效'); END IF;
  IF p_active THEN
    item := agent_shop_unit(p_id,p_user);
    INSERT INTO shop_favorites(user_id,audience,unit_id,saved_name,saved_price)
      VALUES(uid,ch,p_id,item->>'name',(item->>'price')::numeric)
      ON CONFLICT (user_id,audience,unit_id) DO NOTHING;
  ELSE
    DELETE FROM shop_favorites WHERE user_id=uid AND audience=ch AND unit_id=p_id;
  END IF;
  RETURN jsonb_build_object('unitId',p_id,'active',p_active,'favoriteCount',
    (SELECT count(*) FROM shop_favorites WHERE user_id=uid AND audience=ch));
END $$;

-- 收藏与对比按当前授权重新取数。已下架的行只能返回旧名称和收藏时间，对比只返回传入的编号。
CREATE FUNCTION api_shop_selection(p_action text,p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  uid uuid := (p_user->>'id')::uuid;
  ch text := CASE WHEN p_user->>'role'='peer' THEN 'peer' ELSE 'customer' END;
  flag text := CASE WHEN ch='peer' THEN 'sharePeer' ELSE 'showInShop' END;
  stamp_v text;
  ids uuid[];
  total_v integer;
  offset_v integer;
  limit_v integer;
  result jsonb;
BEGIN
  IF p_action='favorites' THEN
    IF uid IS NULL THEN PERFORM stock_error('P0401','请先登录'); END IF;
    offset_v := (p_data->>'offset')::integer;
    limit_v := (p_data->>'limit')::integer;
    IF coalesce(offset_v,-1)<0 OR coalesce(limit_v,0) NOT BETWEEN 1 AND 100 THEN
      PERFORM stock_error('P0400','收藏分页参数无效');
    END IF;
    SELECT count(*) INTO total_v FROM shop_favorites WHERE user_id=uid AND audience=ch;
    ids := ARRAY(SELECT unit_id FROM shop_favorites WHERE user_id=uid AND audience=ch
                 ORDER BY saved_at DESC,unit_id LIMIT limit_v OFFSET offset_v);
  ELSIF p_action='compare' THEN
    IF jsonb_typeof(p_data->'ids') IS DISTINCT FROM 'array' OR jsonb_array_length(p_data->'ids') NOT BETWEEN 1 AND 3 THEN
      PERFORM stock_error('P0400','请选择 1 至 3 台设备');
    END IF;
    SELECT array_agg(id::uuid ORDER BY pos),count(DISTINCT id::uuid) INTO ids,total_v
      FROM jsonb_array_elements_text(p_data->'ids') WITH ORDINALITY AS v(id,pos);
    IF cardinality(ids) <> total_v THEN PERFORM stock_error('P0400','不能重复对比同一台设备'); END IF;
  ELSE
    PERFORM stock_error('P0400','操作无效');
  END IF;

  stamp_v := api_shop_stamp(ch='peer');
  SELECT coalesce(jsonb_agg(
    CASE WHEN u.id IS NULL THEN jsonb_build_object('id',x.id,'unavailable',true) ||
      CASE WHEN p_action='favorites' THEN jsonb_build_object('name',f.saved_name,'savedAt',f.saved_at) ELSE '{}' END
    ELSE agent_public_unit(u.id,ch,CASE WHEN ch='peer' THEN u.wholesale ELSE u.retail END)
      || jsonb_build_object('serial_masked',stock_mask_serial(u.serial_no))
      || CASE WHEN p_action='favorites' THEN jsonb_build_object('savedAt',f.saved_at,
           'priceDelta',(CASE WHEN ch='peer' THEN u.wholesale ELSE u.retail END)-f.saved_price)
          ELSE '{}' END END ORDER BY x.pos),'[]'::jsonb)
    INTO result FROM unnest(ids) WITH ORDINALITY x(id,pos)
    LEFT JOIN shop_favorites f ON f.user_id=uid AND f.audience=ch AND f.unit_id=x.id
    LEFT JOIN units u ON u.id=x.id AND u.status='in_stock' AND u.share_flags->>flag='true'
    WHERE p_action='compare' OR f.user_id IS NOT NULL;
  RETURN shop_personalize(jsonb_build_object('rows',result,'stamp',stamp_v,'total',total_v),p_user);
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  PERFORM stock_error('P0400','设备或分页参数无效');
END $$;

REVOKE ALL ON FUNCTION shop_personalize(jsonb,jsonb),api_shop_my_feed(jsonb,text,boolean,jsonb),
  api_shop_my_stamp(jsonb),api_shop_save_unit(jsonb,uuid,boolean),api_shop_selection(text,jsonb,jsonb)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION shop_personalize(jsonb,jsonb),api_shop_my_feed(jsonb,text,boolean,jsonb),
  api_shop_my_stamp(jsonb),api_shop_save_unit(jsonb,uuid,boolean),api_shop_selection(text,jsonb,jsonb)
  TO service_role;
