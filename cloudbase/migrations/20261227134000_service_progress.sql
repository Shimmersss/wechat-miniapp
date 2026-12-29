-- 一条咨询只说明意向设备的进度，随单加购的其他商品不影响该进度。
-- 未指定商品的自然到店记录可显示整单状态。此处只统计单据类型与时间。
CREATE FUNCTION public.customer_sale_progress(p_sale_id uuid, original_unit uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  WITH scoped AS MATERIALIZED (
    SELECT i.id FROM sales_items i WHERE i.order_id=p_sale_id AND (original_unit IS NULL OR i.unit_id=original_unit)
  ), changes AS MATERIALIZED (
    SELECT f.kind,f.id,f.created_at,r.sale_item_id FROM scoped s
    JOIN sales_refund_items r ON r.sale_item_id=s.id
    JOIN sales_refunds f ON f.id=r.refund_id AND f.order_id=p_sale_id
  ), totals AS (
    SELECT count(DISTINCT sale_item_id) FILTER (WHERE kind='return') AS returned_items,
      count(DISTINCT id) FILTER (WHERE kind='return') AS returns,
      count(DISTINCT id) FILTER (WHERE kind='adjustment') AS adjustments,
      max(created_at) FILTER (WHERE kind='return') AS returned_at,
      max(created_at) FILTER (WHERE kind='adjustment') AS adjusted_at
    FROM changes
  )
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'state',CASE WHEN returns>0 AND returned_items=(SELECT count(*) FROM scoped) THEN 'returned'
                 WHEN returns>0 THEN 'partial_return'
                 WHEN adjustments>0 THEN 'adjusted' ELSE 'sold' END,
    'soldAt',o.created_at,'adjustments',adjustments,'returns',returns,
    'adjustedAt',adjusted_at,'returnedAt',returned_at,'latestAt',greatest(o.created_at,adjusted_at,returned_at)
  )) FROM totals t JOIN sales_orders o ON o.id=p_sale_id WHERE EXISTS(SELECT FROM scoped)
$$;
REVOKE ALL ON FUNCTION public.customer_sale_progress(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.customer_sale_progress(uuid,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.customer_request_raw(p_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
 SELECT to_jsonb(cr)||jsonb_build_object(
   'status',st.status,'version',st.version,'updated_at',st.updated_at,'sale_order_id',a.order_id,
   'sale_progress',CASE WHEN a.order_id IS NOT NULL THEN customer_sale_progress(a.order_id,cr.unit_id) END,
   'share_owner_name',usr.nickname,'unit_status',un.status,'unit_ownership',un.ownership,
   'pick_at_counter',pos_in_store_selection(cr),
   'agent_order',CASE WHEN cr.kind='order' THEN agent_order_raw(cr.id) END,
   'events',coalesce((SELECT jsonb_agg(to_jsonb(ev)||jsonb_build_object('nickname',eu.nickname) ORDER BY ev.version,ev.id)
      FROM customer_request_events ev JOIN users eu ON eu.id=ev.actor_id WHERE ev.request_id=cr.id),'[]')
 )
 FROM customer_requests cr JOIN customer_request_states st ON st.request_id=cr.id
 LEFT JOIN sales_attributions a ON a.customer_request_id=cr.id AND a.customer_id=cr.owner_id
 LEFT JOIN units un ON un.id=cr.unit_id LEFT JOIN users usr ON usr.id=cr.share_owner_id WHERE cr.id=p_id
$$;

CREATE OR REPLACE FUNCTION public.api_customer_inbox(p_user jsonb,p_staff boolean,p_query jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  actor uuid := (p_user->>'id')::uuid;
  day_v date := (now() AT TIME ZONE 'Asia/Shanghai')::date;
  choice text := nullif(p_query->>'kind','');
  state text := nullif(p_query->>'status','');
  focus text := nullif(p_query->>'focus','');
  day_filter date := nullif(p_query->>'date','')::date;
  word text := lower(nullif(btrim(p_query->>'keyword'),''));
  result jsonb;
BEGIN
  IF actor IS NULL THEN PERFORM stock_error('P0401','请先登录'); END IF;
  IF p_staff IS NULL OR (p_staff AND (p_user->>'staffNo' IS NULL OR NOT coalesce(p_user->'permissions','[]') ? 'consult:manage')) THEN
    PERFORM stock_error('P0403','仅有顾客跟进权限的员工可操作');
  END IF;
  PERFORM agent_release_expired();
  -- 退款筛选先归集有相关退款的记录。即使全店意向很多，也只给当前页生成进度摘要。
  WITH eligible_refunds AS MATERIALIZED (
    SELECT a.customer_request_id,max(f.created_at) AS refunded_at
    FROM sales_attributions a JOIN customer_requests c ON c.id=a.customer_request_id AND c.owner_id=a.customer_id
    JOIN sales_refunds f ON f.order_id=a.order_id
    JOIN sales_refund_items r ON r.refund_id=f.id
    JOIN sales_items i ON i.id=r.sale_item_id AND i.order_id=a.order_id
    WHERE state='refund' AND (p_staff OR c.owner_id=actor) AND (c.unit_id IS NULL OR c.unit_id=i.unit_id)
    GROUP BY a.customer_request_id
  ), accessible AS MATERIALIZED (
    SELECT c.id,c.created_at,c.kind,c.appointment_date,st.status,a.order_id,a.created_at AS sold_at,
      refund.refunded_at,
      st.status IN ('new','contacted','confirmed') AS active,
      aos.status='locked' AS locked,ao.lock_expires_at
    FROM customer_requests c JOIN customer_request_states st ON st.request_id=c.id
      LEFT JOIN sales_attributions a ON a.customer_request_id=c.id AND a.customer_id=c.owner_id
      LEFT JOIN eligible_refunds refund ON refund.customer_request_id=c.id
      LEFT JOIN agent_orders ao ON ao.request_id=c.id
      LEFT JOIN agent_order_states aos ON aos.request_id=c.id
    WHERE (p_staff OR c.owner_id=actor) AND (word IS NULL OR strpos(lower(c.unit_snapshot->>'name'),word)>0
      OR strpos(lower(c.content),word)>0 OR strpos(replace(c.id::text,'-',''),nullif(replace(word,'-',''),''))>0
      OR (p_staff AND (strpos(lower(c.name),word)>0 OR strpos(c.phone,word)>0)))
  ), selected AS MATERIALIZED (
    SELECT * FROM accessible WHERE (state IS NULL OR status=state OR (state='sold' AND order_id IS NOT NULL)
      OR (state='refund' AND refunded_at IS NOT NULL))
      AND (day_filter IS NULL OR (kind='appointment' AND appointment_date=day_filter))
      AND (focus IS NULL OR (focus='active' AND active) OR (focus='new' AND status='new')
        OR (focus='today' AND appointment_date=day_v AND active) OR (focus='locked' AND locked))
  ), grouped AS (
    SELECT kind,count(*) n FROM selected GROUP BY kind
  ), page AS (
    SELECT id,created_at,order_id,CASE WHEN focus='locked' THEN lock_expires_at END priority,
      CASE WHEN state='refund' THEN refunded_at WHEN state='sold' THEN sold_at END recent
    FROM selected WHERE choice IS NULL OR kind=choice
     ORDER BY priority,recent DESC NULLS LAST,created_at DESC,id LIMIT least(100,(p_query->>'pageSize')::int) OFFSET (p_query->>'offset')::int
  )
  SELECT jsonb_build_object(
    'serverTime',now(),'today',day_v,
    'summary',(SELECT jsonb_build_object(
      'new',count(*) FILTER (WHERE status='new'),'active',count(*) FILTER (WHERE active),
      'today',count(*) FILTER (WHERE active AND appointment_date=day_v),'locked',count(*) FILTER (WHERE locked)
    ) FROM accessible),
    'total',coalesce((SELECT sum(n) FROM grouped WHERE choice IS NULL OR kind=choice),0),
    'counts',coalesce((SELECT jsonb_object_agg(kind,n) FROM grouped),'{}'::jsonb),
    'rows',coalesce(jsonb_agg(jsonb_build_object(
      'id',c.id,'created_at',c.created_at,'kind',c.kind,'status',st.status,'source',c.source,
      'unit_id',c.unit_id,'appointment_date',c.appointment_date,'time_slot',c.time_slot,
      'excerpt',left(c.content,96),'sale_recorded',p.order_id IS NOT NULL,
      'sale_progress',CASE WHEN p.order_id IS NOT NULL THEN customer_sale_progress(p.order_id,c.unit_id) END,
      'agent_order',CASE WHEN c.kind='order' THEN jsonb_build_object(
        'lock_status',os.status,'lock_expires_at',ao.lock_expires_at,'share_price',ao.share_price) END,
      'unit_snapshot',CASE WHEN c.unit_id IS NOT NULL THEN jsonb_build_object(
        'id',c.unit_id,'name',c.unit_snapshot->'name','price',c.unit_snapshot->'price',
        'priceType',c.unit_snapshot->'priceType',
        'attributes',jsonb_build_object('storage',c.unit_snapshot->'attributes'->'storage',
          'color',c.unit_snapshot->'attributes'->'color','ram',c.unit_snapshot->'attributes'->'ram'),
        'template_snapshot',jsonb_build_object('fields',(SELECT coalesce(jsonb_agg(f),'[]'::jsonb)
          FROM jsonb_array_elements(c.unit_snapshot->'template_snapshot'->'fields') f
          WHERE f->>'key' IN ('storage','color','ram'))),
        'attached',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',f->'id','field_key','publicImages',
          'scope','public','mime',f->'mime') ORDER BY pos),'[]'::jsonb)
          FROM jsonb_array_elements(c.unit_snapshot->'attached') WITH ORDINALITY a(f,pos)
          WHERE f->>'scope'='public' AND f->>'field_key'='publicImages')
      ) END
    ) || CASE WHEN p_staff THEN jsonb_build_object('name',c.name,'phone_tail',right(c.phone,4)) ELSE '{}'::jsonb END
      ORDER BY p.priority,p.recent DESC NULLS LAST,p.created_at DESC,p.id),'[]'::jsonb)
  ) INTO result FROM page p JOIN customer_requests c ON c.id=p.id
    JOIN customer_request_states st ON st.request_id=c.id
    LEFT JOIN agent_orders ao ON ao.request_id=c.id LEFT JOIN agent_order_states os ON os.request_id=c.id;
  RETURN result;
END $$;
