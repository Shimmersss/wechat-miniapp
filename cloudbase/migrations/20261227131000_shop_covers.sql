-- 长列表里只有滑到屏幕附近的图片才加载。原地址过期后，从当前渠道重新查在售状态与封面，
-- 不接收文件路径或文件编号，也不查询凭证、检测图或其他模板字段。
CREATE FUNCTION public.api_shop_covers(p_user jsonb,p_ids jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  stamp_v text;
  flag_v text:=CASE WHEN p_user->>'role'='peer' THEN 'sharePeer' ELSE 'showInShop' END;
  result jsonb;
BEGIN
  IF jsonb_typeof(p_ids) IS DISTINCT FROM 'array' OR jsonb_array_length(p_ids) NOT BETWEEN 1 AND 24 THEN
    PERFORM stock_error('P0400','请选择 1 至 24 台设备');
  END IF;
  stamp_v:=api_shop_my_stamp(p_user);
  SELECT jsonb_agg(CASE WHEN u.id IS NULL THEN jsonb_build_object('id',item.id,'unavailable',true)
    ELSE jsonb_build_object('id',u.id,'attached',coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',f.id,'mime',f.mime,'scope',f.scope,'field_key',uf.field_key) ORDER BY uf.position)
      FROM unit_files uf JOIN files f ON f.id=uf.file_id
      WHERE uf.unit_id=u.id AND uf.field_key='publicImages' AND f.scope='public'
    ),'[]')) END ORDER BY item.n) INTO result
    FROM jsonb_array_elements_text(p_ids) WITH ORDINALITY item(id,n)
    LEFT JOIN units u ON u.id=item.id::uuid AND u.status='in_stock' AND u.share_flags->>flag_v='true';
  RETURN jsonb_build_object('rows',result,'stamp',stamp_v);
END $$;
REVOKE ALL ON FUNCTION public.api_shop_covers(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_shop_covers(jsonb,jsonb) TO service_role;
