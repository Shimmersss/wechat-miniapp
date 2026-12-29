-- 未指定商品的自然到店咨询、预约可以在收银台选机。保留原销售事务中的状态锁、
-- 归因唯一约束、成交快照和结单记录。分享渠道与指定商品仍按原意向核验。
CREATE FUNCTION public.pos_in_store_selection(doc public.customer_requests)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=public AS $$
  SELECT coalesce(doc.kind IN ('appointment','consult') AND doc.source='natural'
    AND doc.unit_id IS NULL AND doc.share_id IS NULL AND doc.share_owner_id IS NULL,false)
$$;
REVOKE ALL ON FUNCTION public.pos_in_store_selection(public.customer_requests) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.pos_in_store_selection(public.customer_requests) TO service_role;

-- 三处判断共享同一条件。迁移必须与已有定义逐一匹配，防止覆盖其他版本的收银或代理逻辑。
DO $upgrade$
DECLARE
  rule record;
  src text;
BEGIN
  FOR rule IN SELECT * FROM (VALUES
    ('public.customer_request_raw(uuid)',
      $a$'unit_status',un.status,'unit_ownership',un.ownership$a$,
      $b$'unit_status',un.status,'unit_ownership',un.ownership,'pick_at_counter',public.pos_in_store_selection(cr)$b$),
    ('public.api_sales_checkout(text,jsonb,jsonb,text)',
      $a$IF referral.unit_id IS NULL OR NOT referral.unit_id=ANY(ids) THEN$a$,
      $b$IF public.pos_in_store_selection(referral) THEN
      IF EXISTS (SELECT FROM jsonb_array_elements(d->'items') x WHERE x->>'channel'='agent') THEN
        PERFORM stock_error('P0400','到店选机不能使用代理锁定价'); END IF;
    ELSIF referral.unit_id IS NULL OR NOT referral.unit_id=ANY(ids) THEN$b$),
    ('public.stock_sale(text,jsonb,jsonb,jsonb,text)',
      $a$IF request_v IS NOT NULL AND NOT plan @> jsonb_build_array(jsonb_build_object('unitId',referral.unit_id)) THEN$a$,
      $b$IF request_v IS NOT NULL AND NOT plan @> jsonb_build_array(jsonb_build_object('unitId',referral.unit_id))
   AND NOT (public.pos_in_store_selection(referral) AND d @> '{"confirmed":true,"paymentConfirmed":true}'::jsonb
     AND coalesce(d->>'reviewVersion','') ~ '^[0-9a-f]{32}$'
     AND NOT plan @> '[{"channel":"agent"}]'::jsonb) THEN$b$)
  ) AS rules(signature,needle,replacement) LOOP
    SELECT pg_get_functiondef(rule.signature::regprocedure) INTO src;
    IF cardinality(string_to_array(src,rule.needle)) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION '到店选机迁移与当前函数版本不符 %',rule.signature;
    END IF;
    EXECUTE replace(src,rule.needle,rule.replacement);
  END LOOP;
END $upgrade$;
