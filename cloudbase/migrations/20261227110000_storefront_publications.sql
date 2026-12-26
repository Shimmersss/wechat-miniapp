-- 店铺配置发布留底。历史版本只读，恢复时复制到草稿后按当前版本重新发布。
CREATE TABLE public.storefront_publications (
  section text NOT NULL CHECK(section IN ('home','sort')),
  version int NOT NULL CHECK(version>=0),
  config jsonb NOT NULL,
  pins jsonb NOT NULL DEFAULT '[]'::jsonb,
  operator_name text,
  published_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY(section,version)
);
CREATE TABLE public.storefront_commands (
  actor_id uuid NOT NULL REFERENCES public.users(id),
  request_key varchar(100) NOT NULL,
  section text NOT NULL CHECK(section IN ('home','sort')),
  fingerprint text,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY(actor_id,request_key)
);
ALTER TABLE public.storefront_publications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.storefront_commands ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.storefront_publications,public.storefront_commands FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.storefront_publications,public.storefront_commands TO service_role;

CREATE FUNCTION public.storefront_owner(usr jsonb) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path=public AS $$
BEGIN
  IF nullif(usr->>'staffNo','') IS NULL OR usr->>'role' IS DISTINCT FROM 'boss' OR
     NOT coalesce(usr->'permissions' ? 'share:do',false) OR NOT EXISTS (
       SELECT FROM staff s WHERE s.id=(usr->>'staffNo')::uuid AND s.user_id=(usr->>'id')::uuid
        AND s.role_key='boss' AND s.status='active') THEN
    PERFORM stock_error('P0403','仅老板账号可以发布商城内容'); END IF;
  RETURN (usr->>'id')::uuid;
END $$;

CREATE FUNCTION public.storefront_pins() RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public AS $$
  SELECT coalesce(jsonb_agg(unit_id ORDER BY position,unit_id),'[]') FROM shop_pins
$$;

INSERT INTO public.storefront_publications(section,version,config,published_at)
  SELECT 'home',version,config,updated_at FROM public.shop_home_settings WHERE id='default';
INSERT INTO public.storefront_publications(section,version,config,pins,published_at)
  SELECT 'sort',version,config,public.storefront_pins(),updated_at FROM public.shop_sort_settings WHERE id='default';
INSERT INTO public.storefront_publications(section,version,config,pins)
  SELECT 'sort',0,'{}',public.storefront_pins() WHERE EXISTS (SELECT FROM public.shop_pins)
   AND NOT EXISTS (SELECT FROM public.shop_sort_settings WHERE id='default');

CREATE FUNCTION public.storefront_capture() RETURNS trigger
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE kind text:=CASE WHEN TG_TABLE_NAME='shop_sort_settings' THEN 'sort' ELSE 'home' END;
BEGIN
  INSERT INTO storefront_publications(section,version,config,pins,operator_name,published_at)
  VALUES(kind,NEW.version,NEW.config,CASE WHEN kind='sort' THEN storefront_pins() ELSE '[]' END,
    (SELECT s.name FROM staff s WHERE s.user_id=NEW.updated_by),NEW.updated_at);
  RETURN NEW;
END $$;
CREATE TRIGGER storefront_home_history AFTER INSERT OR UPDATE OF version ON public.shop_home_settings
  FOR EACH ROW EXECUTE FUNCTION public.storefront_capture();
CREATE TRIGGER storefront_sort_history AFTER INSERT OR UPDATE OF version ON public.shop_sort_settings
  FOR EACH ROW EXECUTE FUNCTION public.storefront_capture();

CREATE FUNCTION public.api_storefront_history(p_section text,p_data jsonb,p_user jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  version_v int:=(p_data->>'version')::int; size_v int:=(p_data->>'pageSize')::int;
  page_v int:=(p_data->>'page')::int; result jsonb;
BEGIN
  PERFORM storefront_owner(p_user);
  IF p_section NOT IN ('home','sort') THEN PERFORM stock_error('P0400','版本类型无效'); END IF;
  IF version_v IS NOT NULL THEN
    SELECT jsonb_build_object('version',v.version,'config',v.config,'unitIds',v.pins,'operator',v.operator_name,
      'publishedAt',v.published_at) INTO result FROM storefront_publications v WHERE section=p_section AND version=version_v;
    IF NOT FOUND THEN PERFORM stock_error('P0404','没有这条发布记录'); END IF;
    RETURN result;
  END IF;
  IF coalesce(size_v,0) NOT BETWEEN 1 AND 20 OR coalesce(page_v,0) NOT BETWEEN 1 AND 1000000 THEN
    PERFORM stock_error('P0400','发布记录分页参数无效'); END IF;
  SELECT jsonb_build_object('page',page_v,'pageSize',size_v,'total',(SELECT count(*) FROM storefront_publications WHERE section=p_section),
    'list',coalesce(jsonb_agg(jsonb_build_object('version',v.version,'publishedAt',v.published_at,'operator',v.operator_name,
    'pins',jsonb_array_length(v.pins),'count',jsonb_array_length(coalesce(v.config->'blocks',v.config->'rules','[]')),
    'enabled',(SELECT count(*) FROM jsonb_array_elements(coalesce(v.config->'blocks',v.config->'rules','[]')) b WHERE b->>'enabled'='true'))
      ORDER BY v.version DESC),'[]')) INTO result
  FROM (SELECT * FROM storefront_publications WHERE section=p_section ORDER BY version DESC LIMIT size_v OFFSET (page_v-1)*size_v) v;
  RETURN result;
END $$;

-- 先锁定发布编号，核对未到达的请求时封存该编号。回执不保存草稿、图片或签名链接。
CREATE FUNCTION public.storefront_command(kind text,mode_v text,d jsonb,usr jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE actor uuid:=storefront_owner(usr); rec storefront_commands; key_v text:=stock_text(d->'requestKey','核对编号',100);
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('storefront-command:'||actor||':'||key_v,0));
  SELECT * INTO rec FROM storefront_commands WHERE actor_id=actor AND request_key=key_v;
  IF FOUND AND rec.section<>kind THEN PERFORM stock_error('P0409','请核对原发布操作'); END IF;
  IF mode_v='reconcile' THEN
    IF rec.response IS NOT NULL THEN RETURN rec.response||jsonb_build_object('state','committed'); END IF;
    INSERT INTO storefront_commands(actor_id,request_key,section) VALUES(actor,key_v,kind) ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('state','closed','operation',kind);
  END IF;
  IF mode_v IS DISTINCT FROM 'publish' OR d->'confirmed' IS DISTINCT FROM 'true'::jsonb OR nullif(d->>'signature','') IS NULL THEN
    PERFORM stock_error('P0400','请先确认发布'); END IF;
  IF rec.actor_id IS NULL THEN RETURN NULL; END IF;
  IF rec.response IS NULL OR rec.fingerprint IS DISTINCT FROM d->>'signature' THEN
    PERFORM stock_error('P0409','编号已关闭或发布内容与原操作不同'); END IF;
  RETURN rec.response;
END $$;

CREATE FUNCTION public.storefront_receipt(kind text,version_v int,d jsonb,usr jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE receipt jsonb:=jsonb_build_object('operation',kind,'version',version_v);
BEGIN
  INSERT INTO storefront_commands(actor_id,request_key,section,fingerprint,response)
    VALUES(storefront_owner(usr),d->>'requestKey',kind,d->>'signature',receipt);
  RETURN receipt;
END $$;
REVOKE ALL ON FUNCTION public.storefront_owner(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.storefront_owner(jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.storefront_pins() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.storefront_pins() TO service_role;
REVOKE ALL ON FUNCTION public.storefront_capture() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.storefront_capture() TO service_role;
REVOKE ALL ON FUNCTION public.api_storefront_history(text,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_storefront_history(text,jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.storefront_command(text,text,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.storefront_command(text,text,jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.storefront_receipt(text,int,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.storefront_receipt(text,int,jsonb,jsonb) TO service_role;
