-- 工作台和员工底栏共用一份待办定义。底栏不读取营业额、访客、库存金额与维修收支。
-- 使用当前语句的北京时间，跨零点时所有指标位于同一营业日，不依赖手机时间。
CREATE FUNCTION public.api_staff_workspace(p_user jsonb,p_mode text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  u jsonb:=p_user; perms jsonb:=coalesce(u->'permissions','[]');
  actor uuid:=(u->>'id')::uuid; full_view boolean:=p_mode='work';
  stamp timestamptz:=statement_timestamp(); day_v date:=(stamp AT TIME ZONE 'Asia/Shanghai')::date;
  start_v timestamptz:=day_v::timestamp AT TIME ZONE 'Asia/Shanghai'; end_v timestamptz:=start_v+interval '24 hours';
  inventory_ok boolean:=perms ? 'inventory:view'; sales_ok boolean:=perms ?| ARRAY['sales:create','sales:refund','stats:view'];
  cost_ok boolean:=stock_can(u,'cost'); has_orders boolean:=perms ?| ARRAY['sales:create','agent:review'];
  result jsonb:=jsonb_build_object('asOf',stamp,'day',day_v);
  counts jsonb:='{}'; inventory jsonb:='{}'; part jsonb;
  inspect_n bigint; moving_n bigint; overlap_n bigint;
BEGIN
  IF actor IS NULL OR nullif(u->>'staffNo','') IS NULL OR NOT perms ? 'dashboard:view' THEN
    PERFORM stock_error('P0403','无工作台权限');
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('work','todos') THEN PERFORM stock_error('P0400','工作台视图无效'); END IF;

  IF inventory_ok THEN
    IF full_view THEN
      SELECT jsonb_build_object(
        'inStock',count(*) FILTER (WHERE status='in_stock'),
        'repairing',count(*) FILTER (WHERE status='repairing'),
        'loanedOut',count(*) FILTER (WHERE status='loaned_out'),
        'todayInbound',count(*) FILTER (WHERE ownership='own' AND created_at>=start_v AND created_at<end_v),
        'recheck',count(*) FILTER (WHERE status='recheck'))
        || CASE WHEN cost_ok THEN jsonb_build_object('stockCost',coalesce(sum(cost) FILTER (WHERE status='in_stock'),0))
                ELSE '{}'::jsonb END
      INTO inventory FROM units WHERE status<>'voided' AND sold_archived_at IS NULL;
      counts:=counts||jsonb_build_object('recheck',inventory->'recheck','ageing',
        (SELECT count(*) FROM units WHERE status='in_stock' AND sold_archived_at IS NULL AND created_at<=stamp-interval '31 days'));
    ELSE
      counts:=counts||jsonb_build_object('recheck',(SELECT count(*) FROM units WHERE status='recheck' AND sold_archived_at IS NULL));
    END IF;
    counts:=counts||jsonb_build_object('lowStock',(SELECT count(*) FROM stock_level_alerts()));
  END IF;

  IF perms ? 'acceptance:do' OR (inventory_ok AND full_view) THEN
    -- 是否待验以存在已签收运单且尚有余量为准，与采购看板 inspection 分组一致。
    SELECT coalesce(sum(pl.quantity-pl.received_count) FILTER (WHERE EXISTS (
          SELECT FROM shipments sh WHERE sh.purchase_id=o.id AND sh.status='signed')),0),
        coalesce(sum(pl.quantity-pl.received_count) FILTER (WHERE o.status='in_transit'),0)
    INTO inspect_n,moving_n FROM purchase_orders o JOIN purchase_lines pl ON pl.purchase_id=o.id
    WHERE o.status<>'voided' AND pl.received_count<pl.quantity;
    IF full_view AND inventory_ok THEN
      inventory:=inventory||jsonb_build_object('pendingAcceptance',inspect_n,'inTransit',moving_n);
    END IF;
    IF perms ? 'acceptance:do' THEN
      counts:=counts||jsonb_build_object('acceptance',inspect_n,'purchaseException',
        (SELECT count(*) FROM purchase_orders WHERE status='exception'));
    END IF;
  END IF;
  IF full_view AND perms ?| ARRAY['purchase:manage','acceptance:do'] THEN
    counts:=counts||jsonb_build_object('purchaseToday',(SELECT count(*) FROM purchase_orders o
      WHERE o.expected_at=day_v AND o.status<>'voided' AND (o.status='pending_ship'
        OR EXISTS (SELECT FROM shipments s WHERE s.purchase_id=o.id AND s.status<>'signed'))));
  END IF;
  IF perms ? 'stocktake:do' AND inventory_ok THEN
    counts:=counts||jsonb_build_object('stocktake',(SELECT count(*) FROM stocktakes t
      WHERE (stocktake_outcome(t)->>'openCount')::int>0));
  END IF;
  IF perms ? 'loan:manage' THEN
    SELECT jsonb_build_object(
      'loanOverdue',count(DISTINCT o.id) FILTER (WHERE item.status='active' AND o.due_date<day_v),
      'loanRecheck',count(*) FILTER (WHERE item.status='returned_recheck'))
      || CASE WHEN full_view THEN jsonb_build_object('loanToday',count(DISTINCT o.id)
          FILTER (WHERE item.status='active' AND o.due_date=day_v)) ELSE '{}'::jsonb END,
      count(*) FILTER (WHERE item.status='returned_recheck' AND inventory_ok AND EXISTS (
        SELECT FROM units un WHERE un.id=i.unit_id AND un.status='recheck' AND un.sold_archived_at IS NULL))
    INTO part,overlap_n FROM loan_item_states item JOIN loan_items i ON i.id=item.item_id
    JOIN loan_orders o ON o.id=i.order_id JOIN loan_states s ON s.order_id=o.id
    WHERE s.status<>'voided' AND item.status IN ('active','returned_recheck');
    counts:=counts||part||jsonb_build_object('loanOverlap',overlap_n);
  END IF;
  IF perms ?| ARRAY['repair:handle','repair:cash','repair:quote'] THEN
    SELECT jsonb_build_object('repairActive',count(*),'repairOverdue',count(*) FILTER (WHERE repair_follow_day(r)<day_v))
      || CASE WHEN full_view THEN jsonb_build_object('repairToday',count(*) FILTER (WHERE repair_follow_day(r)=day_v))
              ELSE '{}'::jsonb END
    INTO part FROM repair_orders r WHERE r.status NOT IN ('completed','cancelled')
      AND (perms ?| ARRAY['repair:assign','repair:cash','repair:quote'] OR r.engineer_id=actor);
    counts:=counts||part;
  END IF;
  IF perms ? 'consult:manage' THEN
    counts:=counts||jsonb_build_object('customerRequests',(SELECT count(*) FROM customer_request_states WHERE status='new'));
    IF full_view THEN
      counts:=counts||jsonb_build_object('visitToday',(SELECT count(*) FROM customer_requests c
        JOIN customer_request_states s ON s.request_id=c.id
        WHERE c.appointment_date=day_v AND s.status IN ('new','contacted','confirmed')));
    END IF;
  END IF;
  IF perms ? 'agent:review' THEN
    counts:=counts||jsonb_build_object('agentApplications',(SELECT count(*) FROM agents WHERE status='pending'));
  END IF;
  IF has_orders THEN
    SELECT jsonb_build_object('agentOrders',count(*),'agentOverlap',count(*) FILTER (
      WHERE perms ? 'consult:manage' AND cs.status='new'))
    INTO part FROM agent_orders o JOIN agent_order_states s ON s.request_id=o.request_id
      JOIN customer_request_states cs ON cs.request_id=o.request_id
    WHERE s.status='locked' AND o.lock_expires_at>stamp;
    counts:=counts||part;
  END IF;
  IF perms ? 'agent:settle' THEN
    counts:=counts||jsonb_build_object('agentEarnings',(SELECT count(*) FROM agent_earning_states WHERE status='pending'));
  END IF;

  IF full_view AND inventory_ok THEN result:=result||jsonb_build_object('inventory',inventory); END IF;
  IF full_view AND sales_ok THEN
    -- 这里不使用带全库期初回溯的利润报表。退款以实际发生时间计入净收，售出台次以成交时间累计。
    SELECT jsonb_build_object('amount',coalesce(sum(amount),0),'qty',coalesce(sum(sold),0),
      'orders',(SELECT count(*) FROM sales_orders WHERE created_at>=start_v AND created_at<end_v))
      INTO part FROM report_sales_events(start_v,end_v);
    result:=result||jsonb_build_object('sales',part,'visits',jsonb_build_object('uv',
      (SELECT count(DISTINCT visitor_hash) FROM visit_events WHERE type='pv' AND created_at>=start_v AND created_at<end_v)));
  END IF;
  RETURN result||jsonb_build_object('counts',counts);
END $$;
REVOKE ALL ON FUNCTION public.api_staff_workspace(jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_staff_workspace(jsonb,text) TO service_role;
