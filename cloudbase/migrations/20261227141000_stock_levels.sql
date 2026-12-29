-- 型号名称、分类或者最低量有变化时，已打开的设置页必须重新核对。
CREATE FUNCTION public.stock_level_version(m models,rev bigint) RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(m.id,m.name,m.brand,m.category_id,coalesce(rev,0))::text,'UTF8')),'hex')
$$;

CREATE FUNCTION public.api_stock_levels(p_user jsonb,p_data jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  perms jsonb:=coalesce(p_user->'permissions','[]'); manager boolean:=p_user->>'role'='boss';
  supply boolean:=perms ?| ARRAY['purchase:manage','acceptance:do'];
  words text[]:=ARRAY(SELECT jsonb_array_elements_text(p_data->'tokens'));
  bucket text:=p_data->>'bucket'; scoped text:=p_data->>'modelId';
  page_v int:=(p_data->>'page')::int; size_v int:=(p_data->>'pageSize')::int; response jsonb;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT perms ? 'inventory:view' THEN
    PERFORM stock_error('P0403','无库存查看权限');
  END IF;
  IF bucket IS NULL OR bucket NOT IN ('alerts','empty','watch','all') OR page_v IS NULL OR size_v IS NULL
    OR page_v NOT BETWEEN 1 AND 1000000 OR size_v NOT BETWEEN 1 AND 40 THEN
    PERFORM stock_error('P0400','补货查询范围无效');
  END IF;
  -- 明细先分页再读在途采购单。按型号汇总，包括尚未填写容量或颜色的同型号设备。
  WITH matched AS MATERIALIZED (
    SELECT m.id,m.name,coalesce(t.minimum,0) minimum,s.n available,
      greatest(coalesce(t.minimum,0)-s.n,0) AS lack
    FROM models m JOIN categories c ON c.id=m.category_id
    LEFT JOIN model_stock_targets t ON t.model_id=m.id
    CROSS JOIN LATERAL (
      SELECT count(*)::int n FROM units un WHERE un.model_id=m.id AND un.status='in_stock' AND un.sold_archived_at IS NULL
    ) s
    WHERE (scoped IS NULL OR m.id=scoped) AND NOT EXISTS (
      SELECT FROM unnest(words) word WHERE strpos(lower(replace(
        concat_ws('|',m.name,m.brand,m.brand_label,m.series,c.label),' ','')),word)=0)
  ), eligible AS MATERIALIZED (
    SELECT * FROM matched WHERE CASE bucket WHEN 'alerts' THEN lack>0 WHEN 'empty' THEN minimum>0 AND available=0
      WHEN 'watch' THEN minimum>0 ELSE true END
  ), ordered AS (
    SELECT *,row_number() OVER (ORDER BY (lack>0 AND available=0) DESC,lack DESC,(minimum>0) DESC,
      (available>0) DESC,available DESC,name,id) AS position
    FROM eligible ORDER BY position LIMIT size_v OFFSET (page_v-1)*size_v
  )
  SELECT jsonb_build_object(
    'page',page_v,'pageSize',size_v,'total',(SELECT count(*) FROM eligible),
    'counts',(SELECT jsonb_build_object('all',count(*),'watch',count(*) FILTER(WHERE minimum>0),
      'alerts',count(*) FILTER(WHERE lack>0),'empty',count(*) FILTER(WHERE available=0 AND minimum>0),
      'shortage',coalesce(sum(lack),0)) FROM matched),
    'canEdit',coalesce(manager,false),
    'list',coalesce(jsonb_agg(jsonb_build_object('id',m.id,'name',m.name,'category',m.category_id,
      'brand',m.brand_label,'minimum',x.minimum,'available',x.available,'shortage',x.lack)
      || CASE WHEN manager THEN jsonb_build_object('version',stock_level_version(m,t.version)) ELSE '{}'::jsonb END
      || CASE WHEN supply THEN jsonb_build_object('incoming',po.moving,'uncovered',greatest(0,x.lack-po.moving))
              ELSE '{}'::jsonb END ORDER BY position),'[]')) INTO response
  FROM ordered x JOIN models m ON m.id=x.id LEFT JOIN model_stock_targets t ON t.model_id=x.id
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(l.quantity-l.received_count),0) AS moving FROM purchase_lines l
    JOIN purchase_orders o ON o.id=l.purchase_id
    WHERE supply AND l.model_id=x.id AND l.received_count<l.quantity AND o.status NOT IN ('voided','completed')
  ) po;
  RETURN response;
END $$;

CREATE FUNCTION public.api_set_stock_level(p_model text,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  actor uuid:=(p_user->>'id')::uuid; m models; target model_stock_targets;
  next_v int; stamp text; previous int;
BEGIN
  IF actor IS NULL OR nullif(p_user->>'staffNo','') IS NULL OR p_user->>'role' IS DISTINCT FROM 'boss'
     OR NOT coalesce(p_user->'permissions' ? 'inventory:view',false) THEN
    PERFORM stock_error('P0403','仅老板可以设置补货提醒');
  END IF;
  IF NOT coalesce((p_data->>'minimum') ~ '^[0-9]{1,4}$',false)
     OR nullif(btrim(p_data->>'reason'),'') IS NULL THEN
    PERFORM stock_error('P0400','请核对最低可售数量与操作原因');
  END IF;
  next_v:=(p_data->>'minimum')::int;
  SELECT * INTO m FROM models WHERE id=p_model FOR UPDATE;
  IF NOT FOUND THEN PERFORM stock_error('P0404','型号已不存在'); END IF;
  SELECT * INTO target FROM model_stock_targets WHERE model_id=p_model FOR UPDATE;
  stamp:=stock_level_version(m,target.version);
  IF stamp IS DISTINCT FROM p_data->>'version' THEN PERFORM stock_error('P0409','型号或提醒已变化，请重新核对'); END IF;
  previous:=coalesce(target.minimum,0);
  IF next_v<>previous THEN
    INSERT INTO model_stock_targets(model_id,minimum,version,updated_by) VALUES(p_model,next_v,1,actor)
      ON CONFLICT(model_id) DO UPDATE SET minimum=excluded.minimum,version=model_stock_targets.version+1,
        updated_by=actor,updated_at=statement_timestamp() RETURNING * INTO target;
    PERFORM stock_audit(p_user,p_request_id,'设置型号补货提醒',p_model,
      jsonb_build_object('modelName',m.name,'minimum',previous),
      jsonb_build_object('modelName',m.name,'minimum',next_v),p_data->>'reason');
  END IF;
  RETURN jsonb_build_object('id',p_model,'minimum',next_v,'version',stock_level_version(m,target.version));
END $$;
REVOKE ALL ON FUNCTION public.stock_level_version(models,bigint),public.api_stock_levels(jsonb,jsonb),
 public.api_set_stock_level(text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.stock_level_version(models,bigint),public.api_stock_levels(jsonb,jsonb),
 public.api_set_stock_level(text,jsonb,jsonb,text) TO service_role;
