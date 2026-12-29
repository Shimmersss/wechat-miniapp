-- 已删除的采购单和借还单保留原始操作记录，停止展示不可用的单据链接。
CREATE OR REPLACE FUNCTION public.audit_document(a text,obj text,usr jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  perms jsonb:=usr->'permissions'; k text; label_v text; oid uuid;
BEGIN
  IF a='调整角色权限与字段可见性' AND perms ? 'staff:manage' THEN
    SELECT label INTO label_v FROM roles WHERE role_key=obj;
    k:='role';
  ELSIF obj IS NULL OR obj!~*'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN RETURN NULL;
  ELSE
    oid:=obj::uuid;
    IF a~'员工' AND perms ? 'staff:manage' THEN
      SELECT name INTO label_v FROM staff WHERE id=oid;
      k:='staff';
    ELSIF a IN ('销售退款','销售收款出库','补传收款凭证','导出销售小票') AND perms ?| ARRAY['sales:create','sales:refund','stats:view'] THEN
      SELECT no INTO label_v FROM sales_orders WHERE id=oid;
      k:='sale';
    ELSIF a IN ('采购到货验收','创建采购单','修改采购单','绑定采购运单') AND perms ?| ARRAY['purchase:manage','acceptance:do'] THEN
      SELECT no INTO label_v FROM purchase_orders WHERE id=oid AND status<>'voided';
      k:='purchase';
    ELSIF a~'^借还:' AND perms ? 'loan:manage' THEN
      SELECT lo.no INTO label_v FROM loan_orders lo JOIN loan_states st ON st.order_id=lo.id WHERE lo.id=oid AND st.status<>'voided';
      k:='loan';
    ELSIF a~'^维修处理:|^创建维修单$' AND perms ?| ARRAY['repair:handle','repair:cash','repair:quote'] THEN
      SELECT no INTO label_v FROM repair_orders WHERE id=oid
        AND (perms ?| ARRAY['repair:assign','repair:cash','repair:quote'] OR engineer_id=(usr->>'id')::uuid);
      k:='repair';
    ELSIF a IN ('处理盘点差异','结束盘点') AND perms ? 'stocktake:do' THEN
      SELECT '盘点报告' INTO label_v FROM stocktakes WHERE id=oid;
      k:='stocktake';
    ELSIF a~'库存|实拍|已售设备|验收入库|设备标签|批量调整代理转发' AND perms ? 'inventory:view' THEN
      SELECT m.name INTO label_v FROM units un JOIN models m ON m.id=un.model_id WHERE un.id=oid AND un.status<>'voided';
      k:='unit';
    END IF;
  END IF;
  IF nullif(label_v,'') IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('type',k,'label',label_v,'id',obj);
END $$;

-- 粘贴完整单号时按单号索引解析，再走相同的单据权限和日志范围。兼容复制时字母大小写变化。
CREATE FUNCTION public.api_audit_lookup(p_action text,p_data jsonb,p_user jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE
  word text:=p_data->>'keyword'; prefix text:=upper(left(word,2)); code_v text:=prefix||lower(substr(word,3));
  oid uuid; a text;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions' ? 'audit:view',false) THEN
    PERFORM stock_error('P0403','无审计查看权限'); END IF;
  CASE prefix
    WHEN 'SO' THEN SELECT id INTO oid FROM sales_orders WHERE no IN (word,code_v); a:='销售收款出库';
    WHEN 'LN' THEN SELECT id INTO oid FROM loan_orders WHERE no IN (word,code_v); a:='借还:create';
    WHEN 'RO' THEN SELECT id INTO oid FROM repair_orders WHERE no IN (word,code_v); a:='创建维修单';
    WHEN 'PO' THEN SELECT id INTO oid FROM purchase_orders WHERE no IN (word,code_v); a:='创建采购单';
    ELSE oid:=NULL;
  END CASE;
  -- 已作废单据仍可按完整单号查找留痕，但日志卡片不会提供已失效的单据入口。
  IF oid IS NOT NULL AND (audit_document(a,oid::text,p_user) IS NOT NULL
      OR prefix='LN' AND p_user->'permissions' ? 'loan:manage'
      OR prefix='PO' AND p_user->'permissions' ?| ARRAY['purchase:manage','acceptance:do']) AND
      (nullif(p_data->>'objectId','') IS NULL OR p_data->>'objectId'=oid::text) THEN
    p_data:=(p_data-'keyword'-'actionTerms')||jsonb_build_object('objectId',oid);
  END IF;
  RETURN api_audit_journal(p_action,p_data,p_user);
END $$;
REVOKE ALL ON FUNCTION public.api_audit_lookup(text,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_audit_lookup(text,jsonb,jsonb) TO service_role;
