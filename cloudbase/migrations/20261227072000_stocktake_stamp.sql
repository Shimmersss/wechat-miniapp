-- 前台协作时只取单号和进度版本。盘点页面离开前台后停止检查。
CREATE FUNCTION public.api_stocktake_stamp(p_id uuid,p_report boolean,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE response jsonb;
BEGIN
  PERFORM stocktake_require(p_user);
  IF p_report THEN
    SELECT jsonb_build_object('id',id,'status','closed',
        'version',(SELECT count(*)::text FROM stocktake_resolutions WHERE stocktake_id=p_id))
      INTO response FROM stocktakes WHERE id=p_id;
  ELSE
    SELECT jsonb_build_object('id',id,'status',status,'version',revision::text)
      INTO response FROM stocktake_sessions WHERE id=p_id;
  END IF;
  IF response IS NULL THEN PERFORM stock_error('P0404','盘点记录不存在'); END IF;
  RETURN response;
END $$;
REVOKE ALL ON FUNCTION public.api_stocktake_stamp(uuid,boolean,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_stocktake_stamp(uuid,boolean,jsonb) TO service_role;
