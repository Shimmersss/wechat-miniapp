-- 兼容旧版和布局版并存。任一版本更新后留底，恢复时只把当时的有效样式载入编辑区。
CREATE TABLE public.label_versions(
  version integer PRIMARY KEY CHECK(version>0),
  config jsonb NOT NULL,
  operator_name text,
  published_at timestamptz NOT NULL
);
ALTER TABLE public.label_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.label_versions FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.label_versions TO service_role;
INSERT INTO public.label_versions(version,config,published_at)
  SELECT version,config,updated_at FROM public.label_templates WHERE id='default';

CREATE FUNCTION public.label_capture() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  INSERT INTO label_versions(version,config,operator_name,published_at) VALUES
    (NEW.version,NEW.config,(SELECT name FROM staff WHERE user_id=NEW.updated_by),NEW.updated_at);
  RETURN NEW;
END $$;
CREATE TRIGGER label_history AFTER INSERT OR UPDATE OF version ON public.label_templates
  FOR EACH ROW EXECUTE FUNCTION public.label_capture();

CREATE FUNCTION public.api_label_studio(p_action text,p_data jsonb,p_user jsonb,p_request_id text) RETURNS jsonb
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE
  d jsonb:=p_data; actor_v uuid:=label_operator(p_user,true);
  config_v jsonb:=d->'config'; response jsonb; live jsonb; old_layout jsonb; next_layout jsonb;
  rev_v text; page_v integer; size_v integer; version_v int:=(d->>'version')::int;
BEGIN
  IF p_action='history' THEN
    page_v:=(d->>'page')::int; size_v:=(d->>'pageSize')::int;
    IF coalesce(page_v,0) NOT BETWEEN 1 AND 1000000 OR coalesce(size_v,0) NOT BETWEEN 1 AND 20 THEN
      PERFORM stock_error('P0400','样式记录分页参数无效'); END IF;
    SELECT jsonb_build_object('page',page_v,'pageSize',size_v,'total',(SELECT count(*) FROM label_versions),
      'list',coalesce(jsonb_agg(jsonb_build_object('version',v.version,'publishedAt',v.published_at,'operator',v.operator_name,
        'count',jsonb_array_length(v.active->'rows'),'barcode',coalesce(v.active->'rows' @> '[{"type":"barcode"}]',
          (v.active->>'showBarcode')::boolean,true))
        ORDER BY v.version DESC),'[]')) INTO response
      FROM (SELECT *,coalesce(config->'layout2',config->'legacy',config) AS active
          FROM label_versions ORDER BY version DESC LIMIT size_v OFFSET (page_v-1)*size_v) v;
    RETURN response;
  END IF;
  IF p_action='revision' THEN
    SELECT jsonb_build_object('version',version,'publishedAt',published_at,'operator',operator_name,
        'config',coalesce(config->'layout2',config->'legacy',config))
      INTO response FROM label_versions WHERE version=version_v;
    IF NOT FOUND THEN PERFORM stock_error('P0404','标签样式版本不存在'); END IF;
    RETURN response;
  END IF;
  IF p_action IN ('publish','reconcile') THEN
    response:=label_command(actor_v,'label',p_action,d);
    IF response IS NOT NULL THEN RETURN response; END IF;
    PERFORM pg_advisory_xact_lock(hashtext('label_templates:default'));
  END IF;
  IF p_action NOT IN ('publish','preview') OR config_v->'layout' IS DISTINCT FROM '2'::jsonb
      OR jsonb_typeof(config_v->'rows') IS DISTINCT FROM 'array' OR jsonb_array_length(config_v->'rows') NOT BETWEEN 1 AND 10
      OR NOT EXISTS (SELECT FROM jsonb_array_elements(config_v->'rows') r WHERE r->>'type' IN ('barcode','text')) THEN
    PERFORM stock_error('P0400','样式至少需要文字或条形码'); END IF;
  live:=api_label_template('get',NULL,p_user,p_request_id);
  IF live->'version' IS DISTINCT FROM d->'version' THEN PERFORM stock_error('P0409','标签样式已更新，请先核对最新版本'); END IF;
  old_layout:=live->'config';
  next_layout:=jsonb_build_object('layout2',config_v);
  IF old_layout ? 'legacy' THEN next_layout:=next_layout||jsonb_build_object('legacy',old_layout->'legacy');
  ELSIF NOT (old_layout ? 'layout2' OR old_layout ? 'layout') AND old_layout<>'{}'::jsonb THEN
    next_layout:=next_layout||jsonb_build_object('legacy',old_layout); END IF;
  IF length(next_layout::text)>4000 THEN PERFORM stock_error('P0400','样式内容过多，请减少字段或文字'); END IF;
  rev_v:=md5(jsonb_build_array(actor_v,version_v,next_layout)::text);
  IF p_action='preview' THEN
    RETURN jsonb_build_object('config',config_v,'version',version_v,'reviewVersion',rev_v,
      'day',to_char(statement_timestamp() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD'));
  END IF;
  IF d->>'reviewVersion' IS DISTINCT FROM rev_v THEN PERFORM stock_error('P0409','样式已发生变化，请重新核对'); END IF;
  response:=api_label_template('save',jsonb_build_object('config',next_layout,'version',version_v),p_user,p_request_id);
  response:=jsonb_build_object('operation','label','version',response->'version');
  INSERT INTO label_commands(actor,request_key,kind,fingerprint,receipt)
    VALUES(actor_v,d->>'requestKey','label',d->>'signature',response);
  RETURN response;
END $$;
REVOKE ALL ON FUNCTION public.label_capture() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.label_capture() TO service_role;
REVOKE ALL ON FUNCTION public.api_label_studio(text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_label_studio(text,jsonb,jsonb,text) TO service_role;
