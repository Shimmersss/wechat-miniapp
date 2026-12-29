-- 型号目录大、库存集中于少数型号时，按每个型号做相关计数会重复扫描库存。
-- 看板与补货清单在同一次查询中只聚合一遍可售设备，未设置或已停用提醒的型号不触发预警。
CREATE OR REPLACE FUNCTION public.stock_level_alerts() RETURNS TABLE(model_id varchar,minimum int,available int)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  SELECT t.model_id,t.minimum,coalesce(s.n,0)
  FROM model_stock_targets t LEFT JOIN (
    SELECT u.model_id,count(*)::int AS n FROM units u
    WHERE u.status='in_stock' AND u.sold_archived_at IS NULL GROUP BY u.model_id
  ) s ON s.model_id=t.model_id
  WHERE t.minimum>0 AND coalesce(s.n,0)<t.minimum
$$;

CREATE OR REPLACE FUNCTION public.api_stock_levels(p_user jsonb,p_data jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public SET plan_cache_mode=force_custom_plan AS $$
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
  WITH by_model AS MATERIALIZED (
    SELECT model_id,count(*)::int n FROM units
    WHERE status='in_stock' AND sold_archived_at IS NULL AND (scoped IS NULL OR model_id=scoped) GROUP BY model_id
  ), matched AS MATERIALIZED (
    SELECT m.id,m.name,coalesce(t.minimum,0) minimum,coalesce(s.n,0) available,
      greatest(coalesce(t.minimum,0)-coalesce(s.n,0),0) AS lack
    FROM models m JOIN categories c ON c.id=m.category_id
    LEFT JOIN model_stock_targets t ON t.model_id=m.id
    LEFT JOIN by_model s ON s.model_id=m.id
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
