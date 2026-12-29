-- 采购单的版本包含快递、签收、验收及异常处置。历史单据从第 1 版开始。
ALTER TABLE public.suppliers ADD COLUMN revision bigint NOT NULL DEFAULT 1;
ALTER TABLE public.purchase_orders ADD COLUMN revision bigint NOT NULL DEFAULT 1;
ALTER TABLE public.purchase_lines ADD COLUMN line_no integer;
ALTER TABLE public.shipments ADD COLUMN signed_by uuid REFERENCES public.users(id),
  ADD COLUMN receipt_note varchar(500) NOT NULL DEFAULT '';
CREATE FUNCTION public.bump_procurement_revision() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  NEW.revision := OLD.revision+1;
  RETURN NEW;
END $$;
CREATE TRIGGER revision_on_supply BEFORE UPDATE ON public.suppliers FOR EACH ROW EXECUTE FUNCTION bump_procurement_revision();
CREATE TRIGGER revision_on_purchase BEFORE UPDATE ON public.purchase_orders FOR EACH ROW EXECUTE FUNCTION bump_procurement_revision();

CREATE INDEX po_by_supplier ON public.purchase_orders(supplier_id,created_at DESC,id) WHERE status<>'voided';
CREATE INDEX po_lines_ordered ON public.purchase_lines(purchase_id,line_no,id);
CREATE INDEX shipments_by_purchase ON public.shipments(purchase_id,shipped_at,id);
CREATE INDEX batches_by_purchase ON public.acceptance_batches(purchase_id,created_at DESC,id);
CREATE INDEX items_by_batch ON public.acceptance_items(batch_id,created_at,id);

-- 选择器只需要 id 与名称。联系人和结算信息在有供应商权限的档案页单独读取。
CREATE FUNCTION public.api_supply_directory(p_action text,p_params jsonb,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  target uuid := (p_params->>'id')::uuid;
  old suppliers; profile suppliers; result jsonb; summary jsonb;
  is_picker boolean := coalesce(p_data->>'view'='options',false);
  can_orders boolean := p_user->'permissions' ?| ARRAY['purchase:manage','acceptance:do'];
  can_note boolean := stock_can(p_user,'internalNote');
  visible_data jsonb := p_data;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions' ? 'supplier:view',false) OR
    NOT stock_can(p_user,'supplier') THEN PERFORM stock_error('P0403','无权限查看供应商'); END IF;
  IF p_action='suppliers.list' THEN
    WITH directory AS MATERIALIZED (
      SELECT id,name,active,contact,phone,settle,created_at,revision,
        CASE WHEN can_note THEN note END note
      FROM suppliers s WHERE deleted_at IS NULL AND NOT EXISTS (
        SELECT FROM jsonb_array_elements_text(p_data->'tokens') x(word)
        WHERE strpos(lower(concat_ws(' ',s.name,s.contact,s.phone)),word)=0
      )
    ), filtered AS (
      SELECT * FROM directory WHERE NOT p_data ? 'active' OR active=(p_data->>'active')::boolean
    ), windowed AS (
      SELECT * FROM filtered ORDER BY active DESC,created_at DESC,id LIMIT (p_params->>'limit')::int OFFSET (p_params->>'offset')::int
    ), cards AS (
      SELECT w.*,o.last_order,o.in_progress FROM windowed w
      LEFT JOIN LATERAL (
        SELECT max(p.created_at) last_order,count(*) FILTER(WHERE p.status<>'completed') in_progress
        FROM purchase_orders p WHERE p.supplier_id=w.id AND p.status<>'voided'
          AND can_orders AND p_data->>'view'='cards'
      ) o ON true
    )
    SELECT jsonb_build_object('total',(SELECT count(*) FROM filtered),'page',p_params->'page','pageSize',p_params->'pageSize',
      'counts',(SELECT jsonb_build_object('all',count(*),'active',count(*) FILTER (WHERE active),'inactive',count(*) FILTER (WHERE NOT active)) FROM directory),
      'list',coalesce(jsonb_agg(
        CASE WHEN is_picker THEN jsonb_build_object('id',id,'name',name)
        WHEN p_data->>'view'='cards' THEN
          jsonb_build_object('id',id,'name',name,'active',active,'contact',contact,'version',revision,
            'phoneTail',CASE WHEN length(phone)>4 THEN right(phone,4) WHEN coalesce(phone,'')<>'' THEN '****' ELSE '' END,
            'settle',settle) || CASE WHEN can_orders THEN jsonb_build_object('lastOrder',last_order,'inProgress',in_progress) ELSE '{}' END
        ELSE jsonb_strip_nulls(jsonb_build_object('id',id,'name',name,'active',active,'contact',contact,'phone',phone,
          'settle',settle,'note',note,'version',revision)) END
        ORDER BY active DESC,created_at DESC,id),'[]')) INTO result FROM cards;
    RETURN result;
  END IF;
  IF p_action IN ('suppliers.create','suppliers.delete','suppliers.update') THEN
    IF NOT p_user->'permissions' ? 'purchase:manage' THEN PERFORM stock_error('P0403','无权限管理供应商'); END IF;
    IF p_action<>'suppliers.create' THEN
      SELECT * INTO old FROM suppliers WHERE id=target FOR UPDATE;
      IF NOT FOUND OR old.deleted_at IS NOT NULL AND p_action<>'suppliers.delete' THEN PERFORM stock_error('P0404','供应商不存在'); END IF;
      IF p_data ? 'version' AND old.revision IS DISTINCT FROM (p_data->>'version')::bigint THEN
        PERFORM stock_error('P0409','供应商资料已变更，请重新打开核对');
      END IF;
    END IF;
    IF NOT can_note THEN
      visible_data := (p_data-'note')||jsonb_build_object('note',coalesce(old.note,''));
    END IF;
    result := api_stock(p_action,p_params,visible_data,p_user,p_request_id);
    IF p_action='suppliers.delete' THEN RETURN result; END IF;
    target := (result->>'id')::uuid;
  ELSIF p_action<>'suppliers.get' THEN
    PERFORM stock_error('P0400','供应商操作无效');
  END IF;
  SELECT * INTO profile FROM suppliers WHERE id=target AND deleted_at IS NULL;
  IF NOT FOUND THEN PERFORM stock_error('P0404','供应商不存在或已删除'); END IF;
  IF can_orders THEN
    SELECT jsonb_build_object('orders',count(*),'inProgress',count(*) FILTER(WHERE status<>'completed'),
      'lastOrder',max(created_at),'quantity',coalesce(sum(quantity),0))
      INTO summary FROM purchase_orders WHERE supplier_id=target AND status<>'voided';
  END IF;
  RETURN jsonb_build_object('id',profile.id,'name',profile.name,'contact',profile.contact,'phone',profile.phone,
    'active',profile.active,'settle',profile.settle,'version',profile.revision,'createdAt',profile.created_at)
    || CASE WHEN can_orders THEN jsonb_build_object('summary',summary) ELSE '{}' END
    || CASE WHEN can_note THEN jsonb_build_object('note',profile.note) ELSE '{}' END;
END $$;

-- 面板各项的计数来自相同的搜索范围。迟到只指尚有包裹未签收，按北京时间跨天计算。
CREATE FUNCTION public.api_purchase_board(p_params jsonb,p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  by_supplier boolean := stock_can(p_user,'supplier') AND p_user->'permissions' ? 'supplier:view';
  with_money boolean := stock_can(p_user,'cost');
  only_supplier uuid := nullif(p_data->>'supplierId','')::uuid;
  bucket text := coalesce(p_data->>'bucket','');
  result jsonb;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions','[]') ?| ARRAY['purchase:manage','acceptance:do'] THEN
    PERFORM stock_error('P0403','无权限查询采购单');
  END IF;
  IF only_supplier IS NOT NULL AND NOT by_supplier THEN PERFORM stock_error('P0403','无权限查看供应商'); END IF;
  WITH matches AS MATERIALIZED (
    SELECT o.id,o.no,o.status,o.expected_at,o.created_at,o.quantity,o.owner_id,o.revision,
      CASE WHEN by_supplier THEN s.name END supplier,CASE WHEN by_supplier THEN s.id END sid,CASE WHEN with_money THEN o.amount END amount,
      o.quantity-l.received remaining,l.accepted,l.rejected,l.line_count,
      h.parcels,h.signed,
      o.expected_at<today AND (o.status='pending_ship' OR h.parcels>h.signed) late,
      l.received<o.quantity AND h.signed>0 inspect
    FROM purchase_orders o JOIN suppliers s ON s.id=o.supplier_id
    CROSS JOIN LATERAL (
      SELECT sum(received_count)::int received,sum(accepted_count)::int accepted,sum(rejected_count)::int rejected,count(*) line_count
      FROM purchase_lines WHERE purchase_id=o.id
    ) l CROSS JOIN LATERAL (
      SELECT count(*) parcels,count(*) FILTER (WHERE status='signed') signed FROM shipments WHERE purchase_id=o.id
    ) h
    WHERE o.status<>'voided' AND (only_supplier IS NULL OR o.supplier_id=only_supplier)
    AND NOT EXISTS (
      SELECT FROM jsonb_array_elements_text(p_data->'tokens') x(word)
      WHERE strpos(lower(o.no),word)=0 AND (NOT by_supplier OR strpos(lower(s.name),word)=0)
        AND NOT EXISTS (SELECT FROM shipments sh WHERE sh.purchase_id=o.id AND strpos(lower(sh.tracking_no),word)>0)
        AND NOT EXISTS (SELECT FROM purchase_lines pl JOIN models m ON m.id=pl.model_id WHERE pl.purchase_id=o.id
          AND strpos(lower(concat_ws(' ',m.name,pl.expected_attributes->>'storage',pl.expected_attributes->>'ram',
            pl.expected_attributes->>'color',pl.expected_attributes->>'version')),word)>0)
    )
  ), filtered AS MATERIALIZED (
    SELECT * FROM matches WHERE (coalesce(p_data->>'status','')='' OR status=p_data->>'status')
      AND CASE bucket WHEN 'open' THEN status<>'completed' WHEN 'late' THEN late WHEN 'inspection' THEN inspect
        WHEN 'transit' THEN parcels>signed WHEN 'due' THEN expected_at=today AND (status='pending_ship' OR parcels>signed)
        ELSE true END
  ), windowed AS (
    SELECT *,row_number() OVER (ORDER BY
      CASE WHEN p_data->>'sort'='expected' THEN expected_at END,
      CASE WHEN p_data->>'sort'='work' THEN CASE WHEN status='exception' THEN 0 WHEN inspect THEN 1 WHEN late THEN 2
        WHEN status='completed' THEN 4 ELSE 3 END END,
      created_at DESC,id) AS pos FROM filtered
    ORDER BY pos LIMIT (p_params->>'limit')::int OFFSET (p_params->>'offset')::int
  ), cards AS (
    SELECT w.pos,jsonb_build_object('id',w.id,'no',w.no,'qty',w.quantity,'status',w.status,'expectedAt',w.expected_at,
        'version',w.revision,'owner',stock_operator(w.owner_id),'createdAt',w.created_at,
        'lineCount',w.line_count,'received',w.quantity-w.remaining,'accepted',w.accepted,'rejected',w.rejected,
        'remaining',w.remaining,'shipCount',w.parcels,'signedCount',w.signed,
        'lateDays',CASE WHEN w.late THEN today-w.expected_at ELSE 0 END,'isToday',w.expected_at=today,
        'models',(SELECT jsonb_agg(name ORDER BY line_no,id) FROM (
          SELECT m.name,pl.line_no,pl.id FROM purchase_lines pl JOIN models m ON m.id=pl.model_id
          WHERE pl.purchase_id=w.id ORDER BY pl.line_no,pl.id LIMIT 2
        ) models),
        'shipment',(SELECT jsonb_build_object('id',id,'carrier',carrier,'trackingNo',tracking_no,'status',status)
          FROM shipments sh WHERE sh.purchase_id=w.id
          ORDER BY EXISTS(SELECT FROM jsonb_array_elements_text(p_data->'tokens') x(word) WHERE strpos(lower(sh.tracking_no),word)>0) DESC,
            status='signed',shipped_at DESC,id LIMIT 1))
        || CASE WHEN by_supplier THEN jsonb_build_object('supplier',supplier,'supplierId',sid) ELSE '{}' END
        || CASE WHEN with_money THEN jsonb_build_object('amount',amount) ELSE '{}' END card
    FROM windowed w
  )
  SELECT jsonb_build_object('today',today,'total',count(*),'page',p_params->'page','pageSize',p_params->'pageSize',
    'summary',jsonb_build_object('orders',count(*),'totalQty',coalesce(sum(quantity),0),
      'remainingQty',coalesce(sum(remaining),0),'inTransitQty',coalesce(sum(remaining) FILTER(WHERE status='in_transit'),0)),
    'counts',(SELECT jsonb_build_object('all',count(*),'open',count(*) FILTER(WHERE status<>'completed'),
      'pending_ship',count(*) FILTER(WHERE status='pending_ship'),'transit',count(*) FILTER(WHERE parcels>signed),
      'inspection',count(*) FILTER(WHERE inspect),'exception',count(*) FILTER(WHERE status='exception'),
      'late',count(*) FILTER(WHERE late),'completed',count(*) FILTER(WHERE status='completed'),
      'due',count(*) FILTER(WHERE expected_at=today AND (status='pending_ship' OR parcels>signed))) FROM matches),
    'list',(SELECT coalesce(jsonb_agg(card ORDER BY pos),'[]') FROM cards))
    INTO result FROM filtered;
  IF only_supplier IS NOT NULL AND by_supplier THEN
    result := result||jsonb_build_object('supplier',(SELECT name FROM suppliers WHERE id=only_supplier));
  END IF;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION bump_procurement_revision(),api_supply_directory(text,jsonb,jsonb,jsonb,text),
  api_purchase_board(jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION bump_procurement_revision(),api_supply_directory(text,jsonb,jsonb,jsonb,text),
  api_purchase_board(jsonb,jsonb,jsonb) TO service_role;
