-- 收藏夹始终按账号和当前价格渠道读取。暂停销售的设备只可按收藏时的名称检索和最近收藏时间排序。
CREATE FUNCTION public.api_shop_saved_list(p_user jsonb, p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  uid uuid:=(p_user->>'id')::uuid;
  channel_v text:=CASE WHEN p_user->>'role'='peer' THEN 'peer' ELSE 'customer' END;
  flag_v text:=CASE WHEN channel_v='peer' THEN 'sharePeer' ELSE 'showInShop' END;
  mode_v text:=coalesce(p_data->>'mode','all');
  sort_v text:=coalesce(p_data->>'sort','saved');
  lim integer:=(p_data->>'limit')::int;
  off_v integer:=(p_data->>'offset')::int;
  keywords text[];
  stamp_v text;
  result jsonb;
BEGIN
  IF uid IS NULL THEN PERFORM stock_error('P0401','请先登录'); END IF;
  IF mode_v NOT IN ('all','available','reduced','unavailable') OR sort_v NOT IN ('saved','price_asc','price_desc','drop')
      OR coalesce(lim,0) NOT BETWEEN 1 AND 100 OR coalesce(off_v,-1)<0 THEN
    PERFORM stock_error('P0400','收藏条件无效');
  END IF;
  IF nullif(btrim(p_data->>'keyword'),'') IS NOT NULL THEN
    keywords:=regexp_split_to_array(lower(btrim(p_data->>'keyword')),'[[:space:]]+');
  END IF;
  stamp_v:=api_shop_stamp(channel_v='peer');
  WITH saved AS MATERIALIZED (
    SELECT f.unit_id,f.saved_at,f.saved_name,f.saved_price,u.id IS NOT NULL AS available,
      CASE WHEN channel_v='peer' THEN u.wholesale ELSE u.retail END AS price
    FROM shop_favorites f
    LEFT JOIN units u ON u.id=f.unit_id AND u.status='in_stock' AND u.share_flags->>flag_v='true'
    WHERE f.user_id=uid AND f.audience=channel_v AND (
      keywords IS NULL OR CASE WHEN u.id IS NULL THEN
        NOT EXISTS (SELECT FROM unnest(keywords) word WHERE strpos(lower(f.saved_name),word)=0)
      -- 限定到用户已收藏的主键再解析模板，避免规划器先搜索全店。
      ELSE EXISTS (SELECT FROM shop_offer_rows(jsonb_build_object('audience',channel_v,'flag',flag_v),keywords,false) live
                    WHERE live.id=f.unit_id OFFSET 0)
      END)
  ), filtered AS MATERIALIZED (
    SELECT * FROM saved WHERE CASE mode_v
      WHEN 'available' THEN available WHEN 'reduced' THEN available AND price<saved_price
      WHEN 'unavailable' THEN NOT available ELSE true END
  ), ranked AS (
    SELECT *,row_number() OVER (ORDER BY
      CASE WHEN sort_v='price_asc' THEN price END ASC NULLS LAST,
      CASE WHEN sort_v='price_desc' THEN price END DESC NULLS LAST,
      CASE WHEN sort_v='drop' AND available THEN greatest(saved_price-price,0) END DESC NULLS LAST,
      saved_at DESC,unit_id) AS pos FROM filtered
  ), selection AS MATERIALIZED (
    SELECT * FROM ranked ORDER BY pos LIMIT lim OFFSET off_v
  )
  SELECT jsonb_build_object('stamp',stamp_v,'total',(SELECT count(*) FROM filtered),
    'counts',(SELECT jsonb_build_object('all',count(*),'available',count(*) FILTER(WHERE available),
      'reduced',count(*) FILTER(WHERE available AND price<saved_price),'unavailable',count(*) FILTER(WHERE NOT available)) FROM saved),
    'rows',coalesce(jsonb_agg(
      CASE WHEN available THEN agent_public_unit(unit_id,channel_v,price) ||
        jsonb_build_object('savedAt',saved_at,'savedPrice',saved_price,'priceDelta',price-saved_price)
      ELSE jsonb_build_object('id',unit_id,'name',saved_name,'savedAt',saved_at,'unavailable',true) END
      ORDER BY pos),'[]'::jsonb)) INTO result FROM selection;
  RETURN shop_personalize(result,p_user);
END $$;

-- 使用同一查询快照中的在售渠道价。首选指定的在售设备，否则取组内最低价，同价按勾选次序。
CREATE FUNCTION public.api_shop_comparison(p_user jsonb,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  board jsonb;
  result jsonb;
BEGIN
  board:=api_shop_selection('compare',jsonb_build_object('ids',p_data->'ids'),p_user);
  WITH items AS MATERIALIZED (
    SELECT row_v,seq,(row_v->>'price')::numeric AS price FROM jsonb_array_elements(board->'rows')
      WITH ORDINALITY listed(row_v,seq)
  ), base AS (
    SELECT row_v->>'id' AS id,price FROM items WHERE price IS NOT NULL
    ORDER BY (row_v->>'id'=p_data->>'referenceId') DESC NULLS LAST,price,seq LIMIT 1
  )
  SELECT jsonb_build_object(
    'referenceId',(SELECT id FROM base),
    'rows',jsonb_agg(CASE WHEN x.price IS NULL THEN x.row_v
      ELSE x.row_v || jsonb_build_object('priceDifference',x.price-(SELECT price FROM base)) END ORDER BY x.seq))
    INTO result FROM items x;
  RETURN board || result;
END $$;
REVOKE ALL ON FUNCTION public.api_shop_saved_list(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_shop_saved_list(jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.api_shop_comparison(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_shop_comparison(jsonb,jsonb) TO service_role;
