-- 完整标识精确查找，尾号仅查业务单号和设备编号。用相同的六位后缀索引缩小范围。
-- 不为手机号、串码片段或客户资料建立新的搜索入口。
CREATE INDEX staff_lookup_unit ON public.units (right(id::text,6)) WHERE status<>'voided';
CREATE INDEX staff_lookup_sale ON public.sales_orders (right(lower(no),6));
CREATE INDEX staff_lookup_purchase ON public.purchase_orders (right(lower(no),6)) WHERE status<>'voided';
CREATE INDEX staff_lookup_repair ON public.repair_orders (right(lower(no),6));
CREATE INDEX staff_lookup_loan ON public.loan_orders (right(lower(no),6));

CREATE FUNCTION public.api_staff_lookup(p_user jsonb,p_query jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  uid uuid:=(p_user->>'id')::uuid;
  mode_v text:=p_query->>'mode'; word text:=lower(p_query->>'value');
  tail_v boolean:=mode_v='tail'; kind_v text:=p_query->>'kind';
  page_v int:=(p_query->>'page')::int; per_v int:=(p_query->>'pageSize')::int;
  device_id uuid; perms jsonb; day_v date:=(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  unit_ok boolean; sale_ok boolean; po_ok boolean; repair_ok boolean; all_repairs boolean; loan_ok boolean;
  result_v jsonb;
BEGIN
  -- 登录态中的权限与当前岗位求交集。即使调岗恰好发生在认证与查询之间也不能看到上个岗位的记录。
  SELECT CASE WHEN s.role_key='boss' THEN p_user->'permissions' ELSE (
    SELECT coalesce(jsonb_agg(k),'[]') FROM jsonb_array_elements_text(r.permissions) f(k)
    WHERE p_user->'permissions' ? k) END
    INTO perms FROM staff s JOIN users a ON a.id=s.user_id AND a.status='active'
    JOIN roles r ON r.role_key=s.role_key
    WHERE s.user_id=uid AND s.status='active' AND s.id=(p_user->>'staffNo')::uuid AND s.role_key=p_user->>'role';
  unit_ok:=perms ? 'inventory:view';
  sale_ok:=perms ?| ARRAY['sales:create','sales:refund','stats:view'];
  po_ok:=perms ?| ARRAY['purchase:manage','acceptance:do'];
  repair_ok:=perms ?| ARRAY['repair:handle','repair:quote','repair:cash'];
  all_repairs:=perms ?| ARRAY['repair:assign','repair:quote','repair:cash'];
  loan_ok:=perms ? 'loan:manage';
  IF NOT coalesce(unit_ok OR sale_ok OR po_ok OR repair_ok OR loan_ok,false) THEN
    PERFORM stock_error('P0403','当前账号没有查单权限');
  END IF;
  IF mode_v IS NULL OR mode_v NOT IN ('exact','label','ticket','tail') OR
     kind_v IS NULL OR kind_v NOT IN ('all','unit','sale','repair','loan','purchase','shipment') OR
     word IS NULL OR word !~ '^[a-z0-9-]{4,40}$' OR (tail_v AND word !~ '^[a-z0-9]{6,10}$') OR
     (mode_v='ticket' AND word !~ '^so[0-9a-f]{32}$') OR
     page_v IS NULL OR page_v NOT BETWEEN 1 AND 1000000 OR per_v IS NULL OR per_v NOT BETWEEN 1 AND 20 THEN
    PERFORM stock_error('P0400','查单参数无效');
  END IF;
  IF word ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN device_id:=word::uuid; END IF;
  IF mode_v='label' AND device_id IS NULL THEN PERFORM stock_error('P0400','设备标签无效'); END IF;

  -- 先只取已授权的候选编号。保留同串码的不同型号、同号的不同承运商和跨业务重号。
  WITH hits(kind,id,at_time) AS MATERIALIZED (
    SELECT 'unit',u.id,u.created_at FROM units u WHERE unit_ok AND u.status<>'voided' AND (
      (mode_v IN ('exact','label') AND u.id=device_id) OR
      (mode_v='exact' AND (u.imei1=word OR u.imei2=word OR u.serial_no=upper(word))) OR
      (tail_v AND right(u.id::text,6)=right(word,6) AND right(u.id::text,length(word))=word))
    UNION ALL
    SELECT 'sale',o.id,o.created_at FROM sales_orders o WHERE sale_ok AND mode_v IN ('exact','ticket','tail')
      AND right(lower(o.no),6)=right(word,6)
      AND CASE WHEN tail_v THEN right(lower(o.no),length(word))=word ELSE lower(o.no)=word END
    UNION ALL
    SELECT 'purchase',o.id,o.created_at FROM purchase_orders o WHERE po_ok AND mode_v IN ('exact','tail')
      AND o.status<>'voided' AND right(lower(o.no),6)=right(word,6)
      AND CASE WHEN tail_v THEN right(lower(o.no),length(word))=word ELSE lower(o.no)=word END
    UNION ALL
    SELECT 'shipment',s.id,s.shipped_at FROM shipments s JOIN purchase_orders o ON o.id=s.purchase_id
      WHERE po_ok AND mode_v='exact' AND o.status<>'voided' AND lower(s.tracking_no)=word
    UNION ALL
    SELECT 'repair',r.id,r.created_at FROM repair_orders r WHERE repair_ok AND mode_v IN ('exact','tail')
      AND (all_repairs OR r.engineer_id=uid) AND right(lower(r.no),6)=right(word,6)
      AND CASE WHEN tail_v THEN right(lower(r.no),length(word))=word ELSE lower(r.no)=word END
    UNION ALL
    SELECT 'loan',o.id,o.created_at FROM loan_orders o JOIN loan_states x ON x.order_id=o.id
      WHERE loan_ok AND mode_v IN ('exact','tail') AND x.status<>'voided'
      AND right(lower(o.no),6)=right(word,6)
      AND CASE WHEN tail_v THEN right(lower(o.no),length(word))=word ELSE lower(o.no)=word END
  ), totals AS (
    SELECT kind,count(*) AS n FROM hits GROUP BY kind
  ), selected AS MATERIALIZED (
    SELECT * FROM hits WHERE kind_v='all' OR kind=kind_v
      ORDER BY at_time DESC NULLS LAST,kind,id LIMIT per_v OFFSET (page_v-1)*per_v
  ), cards AS (
    SELECT h.*,jsonb_build_object('name',m.name,'status',u.status,'archived',u.sold_archived_at IS NOT NULL,
      'storage',u.attributes->>'storage','color',u.attributes->>'color',
      'imeiMasked',CASE WHEN length(u.imei1)>6 THEN left(u.imei1,2)||'****'||right(u.imei1,4) END,
      'serialMasked',stock_mask_serial(u.serial_no)) AS data
    FROM selected h JOIN units u ON h.kind='unit' AND u.id=h.id JOIN models m ON m.id=u.model_id
    UNION ALL
    SELECT h.*,jsonb_build_object('number',right(o.no,10),'name',items.name,'quantity',items.n,'status',
      CASE WHEN refunds.returned=items.n AND items.n>0 THEN 'refunded'
           WHEN refunds.n>0 THEN 'partially_refunded' ELSE 'paid' END)
    FROM selected h JOIN sales_orders o ON h.kind='sale' AND o.id=h.id
    CROSS JOIN LATERAL (SELECT count(*) n,(array_agg(i.name ORDER BY i.id))[1] name FROM sales_items i WHERE i.order_id=h.id) items
    CROSS JOIN LATERAL (SELECT count(*) n,count(*) FILTER(WHERE r.kind='return') returned FROM sales_refunds r
      JOIN sales_refund_items ri ON ri.refund_id=r.id WHERE r.order_id=h.id) refunds
    UNION ALL
    SELECT h.*,jsonb_build_object('number',right(o.no,10),'quantity',o.quantity,'status',o.status,
      'name',(SELECT m.name FROM purchase_lines l JOIN models m ON m.id=l.model_id WHERE l.purchase_id=o.id
        ORDER BY l.line_no,l.id LIMIT 1))
    FROM selected h JOIN purchase_orders o ON h.kind='purchase' AND o.id=h.id
    UNION ALL
    SELECT h.*,jsonb_build_object('purchaseId',o.id,'number',right(o.no,10),'carrier',s.carrier,'status',s.status)
    FROM selected h JOIN shipments s ON h.kind='shipment' AND s.id=h.id JOIN purchase_orders o ON o.id=s.purchase_id
    UNION ALL
    SELECT h.*,jsonb_build_object('number',right(r.no,10),'name',r.model,'source',r.kind,'status',r.status)
    FROM selected h JOIN repair_orders r ON h.kind='repair' AND r.id=h.id
    UNION ALL
    SELECT h.*,jsonb_build_object('number',right(o.no,10),'source',o.type,'due',o.due_date,
      'quantity',(SELECT count(*) FROM loan_items i WHERE i.order_id=o.id),
      'status',CASE WHEN x.status='active' AND o.due_date<day_v THEN 'overdue' ELSE x.status END)
    FROM selected h JOIN loan_orders o ON h.kind='loan' AND o.id=h.id JOIN loan_states x ON x.order_id=o.id
  )
  SELECT jsonb_build_object('list',coalesce(jsonb_agg(jsonb_strip_nulls(data)||jsonb_build_object(
    'id',id,'kind',kind,'at',at_time) ORDER BY at_time DESC NULLS LAST,kind,id),'[]'),
    'total',(SELECT coalesce(sum(n),0) FROM totals WHERE kind_v='all' OR kind=kind_v),
    'counts',coalesce((SELECT jsonb_object_agg(kind,n) FROM totals),'{}'),
    'page',page_v,'pageSize',per_v) INTO result_v FROM cards;
  RETURN result_v;
END $$;

REVOKE ALL ON FUNCTION public.api_staff_lookup(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_staff_lookup(jsonb,jsonb) TO service_role;
