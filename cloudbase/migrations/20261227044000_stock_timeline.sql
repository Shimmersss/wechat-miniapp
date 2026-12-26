-- 库存流水和档案复用同一套单据权限。审计仅列出允许的差异，禁止透传 before_data / after_data。
CREATE FUNCTION api_stock_timeline(p_id uuid, p_params jsonb, p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  rights jsonb := coalesce(p_user->'permissions', '[]');
  timeline boolean := coalesce(p_params->>'view'='timeline',false);
  include_audit boolean := timeline AND rights ? 'audit:view';
  can_sales boolean := rights ?| ARRAY['sales:create','sales:refund','stats:view'];
  can_loans boolean := rights ? 'loan:manage';
  can_repair boolean := rights ?| ARRAY['repair:handle','repair:cash','repair:quote'];
  can_purchase boolean := rights ?| ARRAY['purchase:manage','acceptance:do'];
  can_agent boolean := rights ?| ARRAY['sales:create','agent:review','agent:settle'];
  can_notes boolean := stock_can(p_user, 'internalNote');
  result jsonb;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT rights ? 'inventory:view' THEN
    PERFORM stock_error('P0403','无库存权限');
  END IF;
  IF NOT EXISTS (SELECT FROM units WHERE id=p_id) THEN PERFORM stock_error('P0404','设备不存在'); END IF;

  WITH events AS MATERIALIZED (
    SELECT id,created_at,'stock' AS kind FROM inventory_ledger WHERE unit_id=p_id
    UNION ALL
    SELECT id,created_at,'audit' FROM audit_logs
      WHERE include_audit AND object_id=p_id::text
        AND action IN ('修改库存价格','修改库存设备资料','归档已售设备','恢复已售设备','调整库存共享范围','批量调整代理转发','更新设备实拍')
  ), page AS MATERIALIZED (
    SELECT * FROM events ORDER BY created_at DESC,kind,id DESC
    LIMIT (p_params->>'limit')::int OFFSET (p_params->>'offset')::int
  ), movement AS (
    SELECT l.*, CASE WHEN l.doc_id ~* '^[a-f0-9]{8}-([a-f0-9]{4}-){3}[a-f0-9]{12}$'
                     THEN l.doc_id::uuid END AS source_id
      FROM page p JOIN inventory_ledger l ON l.id=p.id WHERE p.kind='stock'
  ), links AS (
    SELECT l.*, s.name AS staff_name,
      CASE WHEN sale.id IS NOT NULL THEN jsonb_build_object('type','sale','id',sale.id,'no',sale.no)
           WHEN loan.id IS NOT NULL THEN jsonb_build_object('type','loan','id',loan.id,'no',loan.no)
           WHEN repair.id IS NOT NULL THEN jsonb_build_object('type','repair','id',repair.id,'no',repair.no)
           WHEN po.id IS NOT NULL THEN jsonb_build_object('type','purchase','id',po.id,'no',po.no)
           WHEN ao.request_id IS NOT NULL THEN jsonb_build_object('type','agent','id',ao.request_id)
      END AS document
    FROM movement l
    LEFT JOIN staff s ON s.user_id=l.operator_id
    LEFT JOIN sales_refunds r ON can_sales AND l.doc_type='refund' AND r.id=l.source_id
    LEFT JOIN sales_orders sale ON can_sales AND l.doc_type IN ('sales_order','refund')
      AND sale.id=CASE WHEN l.doc_type='refund' THEN r.order_id ELSE l.source_id END
      AND EXISTS(SELECT FROM sales_items i WHERE i.order_id=sale.id AND i.unit_id=p_id)
    LEFT JOIN loan_orders loan ON can_loans AND l.doc_type IN ('loan_out','borrow_in','loan_return','borrow_return')
      AND loan.id=l.source_id
      AND EXISTS(SELECT FROM loan_items i WHERE i.order_id=loan.id AND i.unit_id=p_id)
      AND EXISTS(SELECT FROM loan_states st WHERE st.order_id=loan.id AND st.status<>'voided')
    LEFT JOIN repair_orders repair ON can_repair AND l.doc_type IN ('repair_order','repair_done')
      AND repair.id=l.source_id AND repair.unit_id=p_id
    LEFT JOIN acceptance_items ai ON can_purchase AND l.doc_type='acceptance' AND ai.id=l.source_id AND ai.unit_id=p_id
    LEFT JOIN acceptance_batches ab ON ab.id=ai.batch_id
    LEFT JOIN purchase_orders po ON po.id=ab.purchase_id AND po.status<>'voided'
    LEFT JOIN agent_orders ao ON can_agent AND l.doc_type='agent_order' AND ao.request_id=l.source_id AND ao.unit_id=p_id
  ), rendered AS (
    SELECT 'stock' AS kind,id,created_at,
      jsonb_build_object('id',id,'key','s-'||id,'time',created_at,'from',from_status,'to',to_status,
        'docType',doc_type,'operator',coalesce(staff_name,''),
        'reason',CASE WHEN can_notes AND (doc_type<>'agent_order' OR staff_name IS NOT NULL) THEN reason END)
      || CASE WHEN document IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('doc',doc_id,'document',document) END AS entry
    FROM links
    UNION ALL
    SELECT 'audit',a.id,a.created_at,jsonb_build_object('key','a-'||a.id,'time',a.created_at,'docType','audit',
      'action',a.action,'operator',coalesce(s.name,''),'changes',coalesce((
        SELECT jsonb_agg(jsonb_build_object('key',k,'before',a.before_data->k,'after',a.after_data->k) ORDER BY pos)
        FROM unnest(ARRAY['retail','wholesale','agentBase','cost','showInShop','sharePeer','shareAgent']) WITH ORDINALITY AS f(k,pos)
        WHERE a.before_data->k IS DISTINCT FROM a.after_data->k
          AND jsonb_typeof(a.after_data->k)=CASE WHEN pos<=4 THEN 'number' ELSE 'boolean' END
          AND (NOT a.before_data ? k OR jsonb_typeof(a.before_data->k)=jsonb_typeof(a.after_data->k))
          AND stock_can(p_user,CASE WHEN k='wholesale' THEN 'wholesalePrice' ELSE k END)
      ),'[]'::jsonb))
    FROM page p JOIN audit_logs a ON a.id=p.id LEFT JOIN staff s ON s.user_id=a.actor_id
    WHERE p.kind='audit' AND include_audit
  )
  SELECT jsonb_build_object('rows',coalesce(jsonb_agg(entry ORDER BY created_at DESC,kind,id DESC),'[]'),
    'total',(SELECT count(*) FROM events),'includesAudit',include_audit) INTO result FROM rendered;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION api_stock_timeline(uuid,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_stock_timeline(uuid,jsonb,jsonb) TO service_role;
