-- 复验入口只加载选中的异常。原始问题、后续争议分栏，不以最后一次处理意见代替实机问题。
CREATE FUNCTION public.api_receiving_form(p_id uuid,p_exception_id uuid,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  po purchase_orders; lines jsonb; remaining int; issue jsonb;
  show_codes boolean:=stock_can(p_user,'fullImei'); notes boolean:=stock_can(p_user,'internalNote');
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions' ? 'acceptance:do',false) THEN
    PERFORM stock_error('P0403','无权限验收设备');
  END IF;
  SELECT * INTO po FROM purchase_orders WHERE id=p_id AND status<>'voided';
  IF NOT FOUND THEN PERFORM stock_error('P0404','采购单不存在或已删除'); END IF;
  SELECT jsonb_agg(jsonb_build_object(
      'id',l.id,'modelId',l.model_id,'modelName',m.name,'templateId',m.template_id,
      'attributes',l.expected_attributes,'quantity',l.quantity,'received',l.received_count,
      'remaining',l.quantity-l.received_count,'accepted',l.accepted_count,'rejected',l.rejected_count)
      ORDER BY l.line_no,l.id),sum(l.quantity-l.received_count)::integer INTO lines,remaining
    FROM purchase_lines l JOIN models m ON m.id=l.model_id WHERE l.purchase_id=p_id;
  IF p_exception_id IS NOT NULL THEN
    SELECT jsonb_build_object('id',i.id,'lineId',i.purchase_line_id,'modelId',i.model_id,
      'identifierMode',stock_unit_mode(i.model_id),'resolution',i.resolution,
      'imeiMasked',CASE WHEN i.imei1 IS NOT NULL THEN left(i.imei1,2)||'****'||right(i.imei1,4) END,
      'serialMasked',stock_mask_serial(i.serial_no))
      || CASE WHEN notes THEN jsonb_build_object('reason',i.initial_issue,'observedModel',i.attributes->>'_observedModel',
         'dispute',CASE WHEN i.resolution='dispute' THEN i.reason END,'noSerialReason',i.no_serial_reason) ELSE '{}' END
      || CASE WHEN show_codes THEN jsonb_build_object('imei1',i.imei1,'imei2',i.imei2,'serialNo',i.serial_no) ELSE '{}' END
      INTO issue FROM acceptance_items i JOIN acceptance_batches b ON b.id=i.batch_id
      WHERE i.id=p_exception_id AND b.purchase_id=p_id AND i.result='fail' AND i.resolution IN ('none','dispute')
        AND i.unit_id IS NULL;
    IF NOT FOUND THEN PERFORM stock_error('P0409','该异常已处理或不属于这张采购单'); END IF;
  END IF;
  RETURN jsonb_build_object('poId',po.id,'no',po.no,'status',po.status,'version',po.revision,'expectedTotal',po.quantity,
    'remaining',remaining,'canAccept',remaining>0 AND po.status IN ('arrived','accepting','exception'),
    'lines',lines,'exceptions',CASE WHEN issue IS NOT NULL THEN jsonb_build_array(issue) ELSE '[]'::jsonb END,'items','[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION api_receiving_form(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_receiving_form(uuid,uuid,jsonb) TO service_role;
