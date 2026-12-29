-- 系统未匹配到设备时没有库存详情可回查，只有持有完整串码权限的盘点员能按单读取该次原始扫码值。
CREATE FUNCTION public.api_stocktake_extra(p_report boolean,p_id uuid,p_target text,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE original_code text;
BEGIN
  PERFORM stocktake_require(p_user);
  IF NOT stock_can(p_user,'fullImei') THEN PERFORM stock_error('P0403','无权查看完整编号'); END IF;
  IF p_report THEN
    IF p_target !~ '^(0|[1-9][0-9]{0,7})$' THEN PERFORM stock_error('P0400','异常项编号无效'); END IF;
    SELECT result->'extra'->(p_target::integer)->>'code' INTO original_code FROM stocktakes WHERE id=p_id;
  ELSE
    SELECT code INTO original_code FROM stocktake_extras WHERE session_id=p_id AND id=p_target::uuid;
  END IF;
  IF original_code IS NULL THEN PERFORM stock_error('P0404','未找到原始扫码记录'); END IF;
  RETURN jsonb_build_object('id',p_id,'target',p_target,'code',original_code);
EXCEPTION WHEN invalid_text_representation THEN PERFORM stock_error('P0400','异常项编号无效');
END $$;
REVOKE ALL ON FUNCTION public.api_stocktake_extra(boolean,uuid,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_stocktake_extra(boolean,uuid,text,jsonb) TO service_role;
