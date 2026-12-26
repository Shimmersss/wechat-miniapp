-- 只对当前渠道能看见的设备生成摘要，客户端看不到整库 ID 或其他渠道价格。
CREATE FUNCTION api_shop_stamp(p_peer boolean)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE stamp text;
BEGIN
  IF EXISTS (SELECT FROM agent_orders a JOIN agent_order_states s USING(request_id)
             WHERE s.status='locked' AND a.lock_expires_at<=now()) THEN
    PERFORM agent_release_expired();
  END IF;
  SELECT encode(sha256(convert_to(jsonb_build_array(p_peer,
    (SELECT version FROM shop_home_settings WHERE id='default'),
    jsonb_agg(jsonb_build_array(id,CASE WHEN p_peer THEN wholesale ELSE retail END,lot_id) ORDER BY id)
  )::text,'UTF8')),'hex') INTO stamp FROM units
    WHERE status='in_stock' AND share_flags->>(CASE WHEN p_peer THEN 'sharePeer' ELSE 'showInShop' END)='true';
  RETURN stamp;
END $$;

CREATE FUNCTION api_shop_live_unit(p_id uuid,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE stamp text := api_shop_stamp(coalesce(p_user->>'role'='peer',false));
BEGIN
  RETURN agent_shop_unit(p_id,p_user) || jsonb_build_object('stamp',stamp);
END $$;
REVOKE ALL ON FUNCTION api_shop_stamp(boolean),api_shop_live_unit(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_shop_stamp(boolean),api_shop_live_unit(uuid,jsonb) TO service_role;

-- 查询始终由原在售列表决定。只有静态资料摘要与服务端已持有的版本相同时才省略大字段。
CREATE FUNCTION api_shop_feed(p jsonb, p_known text, p_home boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  stamp text := api_shop_stamp(p->>'audience'='peer');
  result jsonb := api_shop_units(p) || jsonb_build_object('stamp',stamp);
  tag text;
  live jsonb;
BEGIN
  IF p->>'audience'='customer' AND p->>'flag'='showInShop' THEN
    SELECT encode(sha256(convert_to(coalesce(jsonb_agg(item - 'price' - 'lot_count' ORDER BY pos),'[]')::text,'UTF8')),'hex'),
           coalesce(jsonb_agg(jsonb_build_object('id',item->'id','price',item->'price','lot_count',item->'lot_count') ORDER BY pos),'[]')
      INTO tag,live
      FROM jsonb_array_elements(result->'rows') WITH ORDINALITY AS x(item,pos);
    result := result || jsonb_build_object('tag',tag);
    IF tag=p_known THEN
      result := (result - 'rows') || jsonb_build_object('live',live);
    END IF;
  END IF;
  IF p_home THEN
    result := result || jsonb_build_object('blocks',api_shop_home_blocks());
  END IF;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION api_shop_feed(jsonb,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_shop_feed(jsonb,text,boolean) TO service_role;

-- 同一次 RPC 限流、验证分享归属、批量写入。沿用服务端接收时间及原有唯一键。
CREATE FUNCTION api_visit_batch(p_actor text,p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE n integer;
BEGIN
  IF NOT agent_rate_limit(p_actor,'visits.batch',60) THEN
    RETURN jsonb_build_object('limited',true);
  END IF;
  IF p_data->>'shareId' IS NOT NULL THEN
    -- 分享解析、权限和异常归因仍由原函数负责。
    RETURN api_visits(p_data,p_user);
  END IF;
  INSERT INTO visit_events(visitor_hash,event_id,type,name,route,unit_id,source)
  SELECT p_data->>'visitorHash',e->>'eventId',e->>'type',e->>'name',e->>'route',e->>'unitId','natural'
    FROM jsonb_array_elements(p_data->'events') AS events(e)
    WHERE e->>'unitId' IS NULL OR EXISTS (
      SELECT FROM units WHERE id=CASE WHEN e->>'unitId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN (e->>'unitId')::uuid END
    )
    ON CONFLICT(visitor_hash,event_id) DO NOTHING;
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN jsonb_build_object('accepted',n,'ignored',(p_data->>'total')::int-n);
END $$;
REVOKE ALL ON FUNCTION api_visit_batch(text,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_visit_batch(text,jsonb,jsonb) TO service_role;
