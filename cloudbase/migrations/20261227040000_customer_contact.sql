-- 顾客重新打开页面时凭提交编号核对，不需要保存联系人。核对与原提交共用同一事务锁，
-- 先到的核对请求封存空编号，迟到的提交因而不能产生额外咨询或锁定设备。
CREATE TABLE customer_closed_submissions (
  owner_id uuid NOT NULL REFERENCES users(id),
  request_key varchar(100) NOT NULL,
  closed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, request_key)
);
ALTER TABLE customer_closed_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON customer_closed_submissions FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON customer_closed_submissions TO service_role;

CREATE FUNCTION api_customer_submission(
  p_action text,p_data jsonb,p_user jsonb,p_request_id text,p_config jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  actor uuid := (p_user->>'id')::uuid;
  key_v text := stock_text(p_data->'requestKey','提交编号',100);
  existing customer_requests;
  result jsonb;
  snapshot jsonb;
  current_version text;
BEGIN
  IF actor IS NULL THEN PERFORM stock_error('P0401','请先登录'); END IF;
  IF p_action IS NULL OR p_action NOT IN ('consult.create','appointment.create','order.create','reconcile') THEN
    PERFORM stock_error('P0400','提交类型无效');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('request:'||actor::text||':'||key_v,0));
  SELECT * INTO existing FROM customer_requests WHERE owner_id=actor AND request_key=key_v;
  IF p_action='reconcile' THEN
    IF existing.id IS NOT NULL THEN
      RETURN jsonb_build_object('state','committed','kind',existing.kind,'id',existing.id);
    END IF;
    INSERT INTO customer_closed_submissions(owner_id,request_key) VALUES(actor,key_v) ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('state','closed');
  END IF;
  IF EXISTS(SELECT 1 FROM customer_closed_submissions WHERE owner_id=actor AND request_key=key_v) THEN
    PERFORM stock_error('P0409','这次提交已结束，请重新核对后提交');
  END IF;
  -- 继续使用原有身份、分享、日期、预约时段、重复提交、锁定、快照和审计校验。
  result := api_customer_requests(p_action,NULL,p_data,p_user,p_request_id,p_config);
  IF p_data ? 'contactVersion' AND existing.id IS NULL THEN
    snapshot := result->'unit_snapshot';
    -- 此版本仅用于发现顾客阅读期间的价格或渠道变化。所有金额仍由数据库重算。
    current_version := encode(sha256(convert_to('request.v1|'||(snapshot->>'id')||'|'||
      coalesce(snapshot->>'priceType',CASE WHEN result->>'source'='agent' THEN 'agent' END)||'|'||
      trim_scale((snapshot->>'price')::numeric)::text||'|'||coalesce(result->>'share_id',''),'UTF8')),'hex');
    IF current_version IS NULL OR current_version IS DISTINCT FROM p_data->>'contactVersion' THEN
      PERFORM stock_error('P0409','商品价格或渠道已更新，请核对新价格后提交');
    END IF;
  END IF;
  RETURN result;
END $$;

CREATE INDEX customer_requests_appointments ON customer_requests(appointment_date,created_at DESC,id)
  WHERE kind='appointment';

-- 先按当前账号筛选。卡片仅取联系方式尾号、需求摘要和公开封面，无操作日志及完整单机档案。
CREATE FUNCTION api_customer_inbox(p_user jsonb,p_staff boolean,p_query jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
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
  WITH accessible AS MATERIALIZED (
    SELECT c.id,c.created_at,c.kind,c.appointment_date,st.status,
      st.status IN ('new','contacted','confirmed') AS active,
      aos.status='locked' AS locked,ao.lock_expires_at
    FROM customer_requests c JOIN customer_request_states st ON st.request_id=c.id
      LEFT JOIN agent_orders ao ON ao.request_id=c.id
      LEFT JOIN agent_order_states aos ON aos.request_id=c.id
    WHERE (p_staff OR c.owner_id=actor) AND (word IS NULL OR strpos(lower(c.unit_snapshot->>'name'),word)>0
      OR strpos(lower(c.content),word)>0 OR strpos(replace(c.id::text,'-',''),nullif(replace(word,'-',''),''))>0
      OR (p_staff AND (strpos(lower(c.name),word)>0 OR strpos(c.phone,word)>0)))
  ), selected AS MATERIALIZED (
    SELECT * FROM accessible WHERE (state IS NULL OR status=state)
      AND (day_filter IS NULL OR (kind='appointment' AND appointment_date=day_filter))
      AND (focus IS NULL OR (focus='active' AND active) OR (focus='new' AND status='new')
        OR (focus='today' AND appointment_date=day_v AND active) OR (focus='locked' AND locked))
  ), grouped AS (
    SELECT kind,count(*) n FROM selected GROUP BY kind
  ), page AS (
    SELECT id,created_at,CASE WHEN focus='locked' THEN lock_expires_at END priority
    FROM selected WHERE choice IS NULL OR kind=choice
     ORDER BY priority,created_at DESC,id LIMIT least(100,(p_query->>'pageSize')::int) OFFSET (p_query->>'offset')::int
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
      'excerpt',left(c.content,96),'sale_recorded',EXISTS(SELECT 1 FROM sales_attributions sa WHERE sa.customer_request_id=c.id),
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
      ORDER BY p.priority,p.created_at DESC,p.id),'[]'::jsonb)
  ) INTO result FROM page p JOIN customer_requests c ON c.id=p.id
    JOIN customer_request_states st ON st.request_id=c.id
    LEFT JOIN agent_orders ao ON ao.request_id=c.id LEFT JOIN agent_order_states os ON os.request_id=c.id;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION api_customer_submission(text,jsonb,jsonb,text,jsonb),api_customer_inbox(jsonb,boolean,jsonb)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_customer_submission(text,jsonb,jsonb,text,jsonb),api_customer_inbox(jsonb,boolean,jsonb)
  TO service_role;
