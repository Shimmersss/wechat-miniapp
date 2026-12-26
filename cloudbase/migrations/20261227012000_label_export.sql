-- 一次读取全批标签，复用单台标签的字段权限。整批校验成功后才记审计，不留完整串码。
CREATE FUNCTION api_stock_label_export(p_ids jsonb, p_user jsonb, p_request_id text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  labels jsonb;
  reason_v text := btrim(p_reason);
  n integer;
BEGIN
  IF nullif(p_user->>'staffNo', '') IS NULL
     OR NOT coalesce(p_user->'permissions' ? 'inventory:view', false)
     OR NOT coalesce(p_user->'permissions' ? 'label:print', false) THEN
    PERFORM stock_error('P0403', '无权限导出标签');
  END IF;
  IF coalesce(length(reason_v), 0) NOT BETWEEN 1 AND 200 OR jsonb_typeof(p_ids) IS DISTINCT FROM 'array' THEN
    PERFORM stock_error('P0400', '请确认导出内容');
  END IF;
  n := jsonb_array_length(p_ids);
  IF n NOT BETWEEN 1 AND 50
     OR EXISTS (SELECT FROM jsonb_array_elements_text(p_ids) AS v(id)
                WHERE id IS NULL OR id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
     OR n <> (SELECT count(DISTINCT lower(id)) FROM jsonb_array_elements_text(p_ids) AS v(id)) THEN
    PERFORM stock_error('P0400', '请选择 1 至 50 台不同的设备');
  END IF;

  SELECT jsonb_agg(api_stock_label(id::uuid, p_user) ORDER BY ord) INTO labels
    FROM jsonb_array_elements_text(p_ids) WITH ORDINALITY AS v(id, ord);
  PERFORM stock_audit(p_user, p_request_id, '导出设备标签', id, NULL,
                      jsonb_build_object('position', ord, 'total', n), reason_v)
    FROM jsonb_array_elements_text(p_ids) WITH ORDINALITY AS v(id, ord);
  RETURN jsonb_build_object('labels', labels);
END $$;
REVOKE ALL ON FUNCTION api_stock_label_export(jsonb,jsonb,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api_stock_label_export(jsonb,jsonb,text,text) TO service_role;
