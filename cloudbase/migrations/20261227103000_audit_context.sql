-- 只为新写入的记录保留当时绑定的员工资料。历史记录不回填，不将今天的岗位当成历史岗位。
ALTER TABLE public.audit_logs
  ADD COLUMN operator_captured boolean,
  ADD COLUMN operator_staff_id uuid,
  ADD COLUMN operator_name text,
  ADD COLUMN operator_role text;

CREATE FUNCTION public.audit_capture_operator() RETURNS trigger
LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  NEW.operator_captured:=true;
  SELECT s.id,s.name,s.role_key INTO NEW.operator_staff_id,NEW.operator_name,NEW.operator_role
    FROM staff s WHERE s.user_id=NEW.actor_id;
  RETURN NEW;
END $$;
CREATE TRIGGER audit_capture_operator BEFORE INSERT ON public.audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_operator();
CREATE INDEX audit_operator_page ON public.audit_logs(operator_staff_id,id DESC) WHERE operator_staff_id IS NOT NULL;
CREATE INDEX audit_request_page ON public.audit_logs(request_id,id DESC) WHERE request_id IS NOT NULL AND request_id<>'';

CREATE FUNCTION public.audit_area(a text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=public AS $$
  SELECT CASE
    WHEN a~'员工|角色|老板|登录' THEN 'team'
    WHEN a~'导出' THEN 'export'
    WHEN a~'采购|供应商|运单|到货|验收异常' THEN 'supply'
    WHEN a~'库存|盘点|实拍|入库|已售设备|批量调整代理转发' AND a!~'维修' THEN 'stock'
    WHEN a~'维修|借还' THEN 'service'
    WHEN a~'代理|收益' THEN 'agent'
    WHEN a~'销售|收款|未入账' THEN 'sales'
    WHEN a~'咨询|预约|商品分享|顾客跟进' THEN 'contact'
    WHEN a~'分类|型号|模板|标签|首页|商城' THEN 'settings'
    ELSE 'other' END
$$;
CREATE INDEX audit_area_page ON public.audit_logs(audit_area(action),id DESC);

-- 对外只用内部单据和员工编号。微信账号、分享链接、文件、提交键等按业务生成仅供查日志的稳定替代编号。
CREATE FUNCTION public.audit_subject(a text, obj text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=public AS $$
  SELECT CASE
    WHEN nullif(obj,'') IS NULL THEN NULL
    WHEN a~'商品分享' THEN 'share-'||md5('share-ref/'||obj)
    WHEN a~'代理申请|代理资格' THEN 'agent-'||md5('agent-ref/'||obj)
    WHEN a~'上传文件|结束未' OR a='初始化老板' THEN 'ref-'||md5('audit-ref/'||obj)
    WHEN obj~*'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      AND a~'库存|盘点|设备|验收|采购|员工|运单|维修|借还|销售|收款|收益|供应商|代理设置加价|代理链接下单|顾客跟进|咨询|预约|批量调整代理转发'
      THEN obj
    WHEN a~'角色权限' AND obj IN ('boss','manager','sales','warehouse','finance','engineer','purchaser') THEN obj
    WHEN obj IN ('label-template','shop-sort','shop-home','agent_settings') THEN obj
    ELSE 'ref-'||md5('audit-ref/'||obj) END
$$;
CREATE INDEX audit_subject_page ON public.audit_logs(audit_subject(action,object_id),id DESC);

-- 只给当前有权限且能查到原记录的员工提供业务跳转目标。单据名称只读当前编号，不读取客户信息。
CREATE FUNCTION public.audit_document(a text,obj text,usr jsonb) RETURNS jsonb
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
      SELECT no INTO label_v FROM purchase_orders WHERE id=oid;
      k:='purchase';
    ELSIF a~'^借还:' AND perms ? 'loan:manage' THEN
      SELECT no INTO label_v FROM loan_orders WHERE id=oid;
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

REVOKE ALL ON FUNCTION public.audit_capture_operator() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.audit_capture_operator() TO service_role;
REVOKE ALL ON FUNCTION public.audit_area(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.audit_area(text) TO service_role;
REVOKE ALL ON FUNCTION public.audit_subject(text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.audit_subject(text,text) TO service_role;
REVOKE ALL ON FUNCTION public.audit_document(text,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.audit_document(text,text,jsonb) TO service_role;
