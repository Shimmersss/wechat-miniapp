-- 选择器只读精简目录，模板管理权限再读取单个型号的编辑资料。
CREATE FUNCTION public.catalog_category_version(c public.categories) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = public AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(c.id,c.label,c.identifier_mode,c.template_id,c.sort_order)::text,'UTF8')),'hex')
$$;

CREATE FUNCTION public.api_model_library(p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  page_v int := (p_data->>'page')::int; size_v int := (p_data->>'pageSize')::int;
  cat text := nullif(p_data->>'category','');
  brand_v text := nullif(p_data->>'brand',''); series_v text := nullif(p_data->>'series','');
  tokens text[] := ARRAY(SELECT jsonb_array_elements_text(p_data->'tokens'));
  priority text[] := ARRAY(SELECT jsonb_array_elements_text(p_data->'priority'));
  managing boolean := coalesce(p_user->'permissions' ? 'template:manage',false)
    AND coalesce(p_data->>'manage','false')='true';
  term text := array_to_string(tokens,''); result jsonb;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions','[]') ?|
    ARRAY['template:manage','inbound:do','acceptance:do','purchase:manage','inventory:view'] THEN
    PERFORM stock_error('P0403','无权限读取型号目录');
  END IF;
  IF size_v IS NULL OR size_v NOT BETWEEN 1 AND 60 OR page_v IS NULL OR page_v NOT BETWEEN 1 AND 1000000 THEN
    PERFORM stock_error('P0400','型号分页范围无效');
  END IF;
  IF cat IS NOT NULL AND NOT EXISTS (SELECT FROM categories WHERE id=cat) THEN
    PERFORM stock_error('P0404','该分类已不存在');
  END IF;
  -- 短语逐词匹配，百分号和下划线不会被解释成 SQL 通配符。
  -- 先排出本页主键，再读规格，避免为数千个未显示的型号重复组装 JSON。
  WITH candidates AS (
    SELECT m.id,m.name,m.brand,m.brand_label,m.series,m.category_id,
      lower(replace(m.name,' ','')) AS normalized,
      CASE WHEN cardinality(tokens)>0 THEN lower(replace(
        m.name||'|'||m.series||'|'||m.brand||'|'||m.brand_label||'|'||c.label||'|'||
          coalesce(m.specs->>'storage','')||'|'||coalesce(m.specs->>'color','')||'|'||coalesce(m.specs->>'ram',''),' ','')) END AS searchable
    FROM models m JOIN categories c ON c.id=m.category_id
    WHERE (cat IS NULL OR m.category_id=cat) AND (brand_v IS NULL OR m.brand=brand_v)
      AND (series_v IS NULL OR m.series=series_v)
  ), matched AS MATERIALIZED (
    SELECT id,brand,brand_label,series,name,category_id,
      CASE WHEN term='' THEN 3 WHEN normalized=term THEN 0 WHEN starts_with(normalized,term) THEN 1
        WHEN strpos(normalized,term)>0 THEN 2 ELSE 3 END AS relevance
    FROM candidates q
    WHERE cardinality(tokens)=0 OR NOT EXISTS (SELECT FROM unnest(tokens) token WHERE strpos(q.searchable,token)=0)
  ), chosen AS (
    SELECT id, row_number() OVER seq AS n FROM matched
    WINDOW seq AS (ORDER BY relevance,coalesce(array_position(priority,lower(brand)),100),
      lower(brand_label),series,substring(name from '[0-9]{1,5}')::int DESC NULLS LAST,name,id)
    ORDER BY n LIMIT size_v OFFSET (page_v-1)*size_v
  )
  SELECT jsonb_build_object('total',(SELECT count(*) FROM matched),'page',page_v,'pageSize',size_v,
    'list',coalesce(jsonb_agg(jsonb_build_object('id',m.id,'category',m.category_id,
      'name',m.name,'series',m.series,'brand',m.brand,'brandLabel',m.brand_label,
      'identifierMode',c.identifier_mode,'templateId',m.template_id,'specs',m.specs)
      ORDER BY chosen.n),'[]'))
    INTO result FROM chosen JOIN models m USING (id) JOIN categories c ON c.id=m.category_id;
  IF page_v<>1 THEN RETURN result; END IF;

  SELECT result||jsonb_build_object(
    'categories',(SELECT coalesce(jsonb_agg(jsonb_build_object(
        'value',c.id,'label',c.label,'identifierMode',c.identifier_mode,'count',coalesce(mc.n,0))
        || CASE WHEN managing THEN jsonb_build_object(
          'version',catalog_category_version(c),'templateId',c.template_id,'templateName',t.name,
          'templateVersion',v.version,'fieldCount',jsonb_array_length(v.fields),
          'hasUnits',EXISTS (SELECT FROM models m JOIN units u ON u.model_id=m.id WHERE m.category_id=c.id)
        ) ELSE '{}'::jsonb END ORDER BY c.sort_order,c.created_at,c.id),'[]') FROM categories c
        LEFT JOIN (SELECT category_id,count(*) n FROM models GROUP BY category_id) mc ON mc.category_id=c.id
        LEFT JOIN templates t ON t.id=c.template_id
        LEFT JOIN template_versions v ON v.template_id=t.id AND v.version=t.current_version),
    'brands',(SELECT coalesce(jsonb_agg(jsonb_build_object('brand',brand,'brandLabel',label,'count',n)
        ORDER BY coalesce(array_position(priority,lower(brand)),100),n DESC,label,brand),'[]')
      FROM (SELECT brand,min(brand_label) label,count(*) n FROM models
        WHERE cat IS NULL OR category_id=cat GROUP BY brand) brands),
    'series',(SELECT coalesce(jsonb_agg(jsonb_build_object('name',series,'count',n) ORDER BY n DESC,series),'[]')
      FROM (SELECT series,count(*) n FROM models WHERE brand=brand_v AND
        (cat IS NULL OR category_id=cat) GROUP BY series) series_options)
    ) INTO result;
  RETURN result;
END $$;

-- 目录条目与已核验 TAC 是同一项编辑内容，锁内计算版本可阻止两个编辑器互相覆盖。
CREATE FUNCTION public.catalog_model_profile(mid text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE model_v jsonb; linked boolean;
BEGIN
  model_v := stock_model(mid,true);
  IF model_v IS NULL THEN PERFORM stock_error('P0404','型号已不存在'); END IF;
  linked := EXISTS (SELECT FROM units WHERE model_id=mid) OR EXISTS (SELECT FROM purchase_lines WHERE model_id=mid)
    OR EXISTS (SELECT FROM acceptance_items WHERE model_id=mid);
  RETURN model_v || jsonb_build_object('linked',linked,
    'version',encode(sha256(convert_to(model_v::text,'UTF8')),'hex'));
END $$;

CREATE FUNCTION public.api_catalog_change(
  p_action text,p_params jsonb,p_data jsonb,p_user jsonb,p_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  mid text := p_params->>'id'; cat categories; profile jsonb; current_version text;
  change_v jsonb := p_data-'version'; conflict_name text;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions','[]') ? 'template:manage' THEN
    PERFORM stock_error('P0403','无权编辑型号资料');
  END IF;
  IF p_action='models.profile' THEN RETURN catalog_model_profile(mid);
  ELSIF p_action IN ('models.update','models.delete') THEN
    PERFORM 1 FROM models WHERE id=mid FOR UPDATE;
    profile := catalog_model_profile(mid);
    current_version := profile->>'version';
    IF (profile->>'linked')::boolean AND p_action='models.update' AND
       profile->>'category' IS DISTINCT FROM p_data->>'category' THEN
      PERFORM stock_error('P0409','型号已关联库存、采购或验收记录，不能更换分类');
    END IF;
  ELSIF p_action='categories.update' THEN
    SELECT * INTO cat FROM categories WHERE id=mid FOR UPDATE;
    IF NOT FOUND THEN PERFORM stock_error('P0404','分类不存在'); END IF;
    current_version := catalog_category_version(cat);
  ELSIF p_action NOT IN ('models.create','categories.create') THEN
    PERFORM stock_error('P0400','不支持的型号操作');
  END IF;
  IF current_version IS NOT NULL AND p_data ? 'version' AND p_data->>'version' IS DISTINCT FROM current_version THEN
    PERFORM stock_error('P0409','资料已由其他员工更新，请重新打开核对');
  END IF;
  IF p_action IN ('models.create','models.update') THEN
    IF EXISTS (SELECT FROM models WHERE lower(name)=lower(btrim(p_data->>'name')) AND id IS DISTINCT FROM mid) THEN
      PERFORM stock_error('P0409','已有同名型号，请搜索后再编辑');
    END IF;
    SELECT m.name INTO conflict_name FROM jsonb_array_elements_text(p_data->'tacs') code
      JOIN tac_mappings map ON map.tac=code JOIN models m ON m.id=map.model_id
      WHERE m.id IS DISTINCT FROM mid LIMIT 1;
    IF FOUND THEN PERFORM stock_error('P0409','识别码已关联型号「'||conflict_name||'」'); END IF;
  END IF;
  RETURN api_stock(p_action,p_params,change_v,p_user,p_request_id);
END $$;

REVOKE ALL ON FUNCTION catalog_category_version(categories),catalog_model_profile(text),
  api_model_library(jsonb,jsonb),api_catalog_change(text,jsonb,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION catalog_category_version(categories),catalog_model_profile(text),
  api_model_library(jsonb,jsonb),api_catalog_change(text,jsonb,jsonb,jsonb,text) TO service_role;
