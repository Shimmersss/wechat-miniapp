-- 展示时间使用北京时间的 YYYY-MM-DDTHH:mm，开始分钟包含在内，结束分钟不包含。只按服务端时间放行。
CREATE FUNCTION public.shop_home_active(config jsonb,instant timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public AS $$
  WITH at_time AS (SELECT to_char(instant AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD"T"HH24:MI') AS local_time)
  SELECT coalesce(jsonb_agg(b ORDER BY n),'[]')
  FROM jsonb_array_elements(config->'blocks') WITH ORDINALITY AS blocks(b,n), at_time
  WHERE b->>'enabled'='true'
    AND (b->>'startAt' IS NULL OR b->>'startAt'<=local_time)
    AND (b->>'endAt' IS NULL OR b->>'endAt'>local_time)
    AND (b->>'type'='text' OR b->>'type'='image' AND EXISTS (
      SELECT FROM files f WHERE f.id=(b->>'fileId')::uuid AND f.scope='public' AND f.mime LIKE 'image/%'))
$$;

CREATE OR REPLACE FUNCTION public.api_shop_home_blocks() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  SELECT shop_home_active((SELECT config FROM shop_home_settings WHERE id='default'),statement_timestamp())
$$;

-- 即使没人打开编辑器，跨过起止分钟时也可由现有商城轮询发现变更。
CREATE OR REPLACE FUNCTION api_shop_stamp(p_peer boolean)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE stamp text;
BEGIN
  IF EXISTS (SELECT FROM agent_orders a JOIN agent_order_states s USING(request_id)
             WHERE s.status='locked' AND a.lock_expires_at<=now()) THEN
    PERFORM agent_release_expired();
  END IF;
  SELECT encode(sha256(convert_to(jsonb_build_array(p_peer,
    (SELECT version FROM shop_home_settings WHERE id='default'),
    (SELECT jsonb_agg(b->'id' ORDER BY n) FROM jsonb_array_elements(api_shop_home_blocks()) WITH ORDINALITY AS a(b,n)),
    (SELECT version FROM shop_sort_settings WHERE id='default'),
    (SELECT jsonb_agg(jsonb_build_array(p.unit_id,p.position) ORDER BY p.position,p.unit_id)
       FROM shop_pins p JOIN units u ON u.id=p.unit_id
       WHERE u.status='in_stock' AND u.share_flags->>(CASE WHEN p_peer THEN 'sharePeer' ELSE 'showInShop' END)='true'),
    (SELECT jsonb_agg(change_id ORDER BY change_id) FROM shop_revisions WHERE peer=p_peer)
  )::text,'UTF8')),'hex') INTO stamp;
  RETURN stamp;
END $$;

-- 新图片限本账号刚上传的公开海报。已发布过的海报可由其他老板沿用和恢复。
CREATE FUNCTION public.storefront_home_images(config_v jsonb,actor uuid) RETURNS void
LANGUAGE plpgsql STABLE SET search_path=public AS $$
BEGIN
  IF EXISTS (
    SELECT FROM jsonb_array_elements(config_v->'blocks') b WHERE b->>'type'='image'
      AND NOT EXISTS (SELECT FROM files f WHERE f.id=(b->>'fileId')::uuid AND f.scope='public' AND f.mime LIKE 'image/%'
        AND (f.owner_id=actor AND f.upload_purpose='shop_home' OR EXISTS (
          SELECT FROM storefront_publications v WHERE v.section='home'
            AND v.config->'blocks' @> jsonb_build_array(jsonb_build_object('type','image','fileId',b->>'fileId')))))
  ) THEN PERFORM stock_error('P0400','图片不可用，请重新上传首页海报'); END IF;
END $$;

CREATE FUNCTION public.api_storefront_home(p_action text,p_data jsonb,p_user jsonb,p_request_id text) RETURNS jsonb
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE
  actor uuid:=storefront_owner(p_user);
  d jsonb:=p_data; response jsonb; old_v shop_home_settings; ver int;
  config_v jsonb:=d->'config'; visible_v jsonb; revision text;
BEGIN
  IF p_action='get' THEN
    RETURN api_shop_home_content('get',NULL,p_user,p_request_id)||jsonb_build_object('now',statement_timestamp());
  END IF;
  IF p_action IN ('publish','reconcile') THEN
    response:=storefront_command('home',p_action,d,p_user);
    IF response IS NOT NULL THEN RETURN response; END IF;
  END IF;
  IF p_action NOT IN ('preview','publish','legacy') OR jsonb_typeof(config_v->'blocks') IS DISTINCT FROM 'array'
    OR jsonb_array_length(config_v->'blocks')>10 OR jsonb_typeof(d->'version') IS DISTINCT FROM 'number' THEN
    PERFORM stock_error('P0400','首页海报参数无效'); END IF;
  IF p_action<>'preview' THEN PERFORM pg_advisory_xact_lock(hashtext('shop_home_settings:default')); END IF;
  SELECT * INTO old_v FROM shop_home_settings WHERE id='default';
  ver:=coalesce(old_v.version,0);
  IF ver<>(d->>'version')::int THEN PERFORM stock_error('P0409','首页海报已由其他人更新，请重新核对'); END IF;
  PERFORM storefront_home_images(config_v,actor);
  IF p_action='legacy' THEN RETURN api_shop_home_content('save',p_data,p_user,p_request_id); END IF;
  SELECT coalesce(jsonb_agg(b->'id' ORDER BY n),'[]') INTO visible_v
    FROM jsonb_array_elements(shop_home_active(config_v,statement_timestamp())) WITH ORDINALITY AS cards(b,n);
  revision:=md5(jsonb_build_array(actor,ver,config_v,visible_v)::text);
  IF p_action='preview' THEN
    RETURN jsonb_build_object('config',config_v,'version',ver,'now',statement_timestamp(),'reviewVersion',revision,'active',visible_v);
  END IF;
  IF d->>'reviewVersion' IS DISTINCT FROM revision THEN
    PERFORM stock_error('P0409','展示时间或海报内容有变化，请重新核对'); END IF;
  response:=api_shop_home_content('save',p_data,p_user,p_request_id);
  RETURN storefront_receipt('home',(response->>'version')::int,d,p_user);
END $$;
REVOKE ALL ON FUNCTION public.shop_home_active(jsonb,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.shop_home_active(jsonb,timestamptz) TO service_role;
REVOKE ALL ON FUNCTION public.storefront_home_images(jsonb,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.storefront_home_images(jsonb,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.api_storefront_home(text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_storefront_home(text,jsonb,jsonb,text) TO service_role;
