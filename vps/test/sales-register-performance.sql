\set ON_ERROR_STOP 1
-- 在独立的 _test 库以迁移账号运行 psql -X -f vps/test/sales-register-performance.sql。
-- 原库运行会在事务内升级并逐份对照响应，已升级的库可单独验证现版。全部测试写入随事务回滚。
BEGIN;
SET LOCAL ROLE erp_migration;
SET LOCAL statement_timeout='120s';
DO $$
BEGIN
  IF right(current_database(),5)<>'_test' THEN RAISE EXCEPTION '仅允许在专用 _test 库运行'; END IF;
END $$;
SELECT to_regprocedure('public.sales_search_scoped(text,boolean,timestamptz,timestamptz,boolean)') IS NULL AS before_upgrade \gset

-- 第一单三台，次日先退两台差价，再退其中一台及另一台。其余订单同一秒成交，覆盖跨页排序。
CREATE TEMP TABLE seller AS SELECT gen_random_uuid() AS actor;
INSERT INTO users(id,openid,nickname) SELECT actor,'register-'||actor,'销售核对' FROM seller;
CREATE TEMP TABLE samples AS
  SELECT i,gen_random_uuid() AS unit_id,gen_random_uuid() AS order_id,gen_random_uuid() AS item_id,
         gen_random_uuid() AS refund_id,actor
    FROM generate_series(1,1200) i CROSS JOIN seller;
INSERT INTO units(id,model_id,status,condition_type,cost,retail,wholesale,agent_base,inbound_operator_id,serial_no)
SELECT unit_id,'iphone-air','sold','used',600,1100.50,900,950,actor,'SR-'||upper(unit_id::text) FROM samples;
INSERT INTO sales_orders(id,no,seller_id,pay_method,customer,amount,cost_total,request_key,request_hash,created_at)
SELECT order_id,'SR-'||order_id,actor,'微信','门店顾客',CASE WHEN i=1 THEN 3301.50 ELSE 1100.50 END,
       CASE WHEN i=1 THEN 1800 ELSE 600 END,order_id,repeat('a',64),
       CASE WHEN i=1 THEN '2031-04-01 23:59:59+08'::timestamptz ELSE '2031-04-03 12:00:00+08'::timestamptz END
FROM samples WHERE i NOT IN (2,3);
INSERT INTO sales_items(id,order_id,unit_id,model_id,name,spec,store,price,cost,price_version,channel)
SELECT item_id,CASE WHEN i<=3 THEN (SELECT order_id FROM samples WHERE i=1) ELSE order_id END,
       unit_id,'iphone-air',CASE WHEN i<=3 THEN '跨日核对-'||i ELSE '轻薄款' END,
       E'国_行 / 256G\t白色\n样机\r机况\f等级\013'||i%7,'门店',1100.50,600,1,'retail'
FROM samples;
INSERT INTO sales_refunds(id,order_id,operator_id,kind,reason,amount,request_key,request_hash,created_at)
SELECT refund_id,(SELECT order_id FROM samples WHERE i=1),actor,CASE WHEN i=1 THEN 'adjustment' ELSE 'return' END,
       '跨日测试',CASE WHEN i=1 THEN 200.50 ELSE 2100.75 END,refund_id,repeat('b',64),
       CASE WHEN i=1 THEN '2031-04-02 00:00:00+08'::timestamptz ELSE '2031-04-02 23:59:59+08'::timestamptz END
FROM samples WHERE i IN (1,2);
INSERT INTO sales_refund_items(refund_id,sale_item_id,amount,cost_reversal)
SELECT r.refund_id,s.item_id,CASE WHEN r.i=1 THEN 100.25 WHEN s.i=1 THEN 1000.25 ELSE 1100.50 END,
       CASE WHEN r.i=1 THEN 0 ELSE 600 END
FROM samples r CROSS JOIN samples s WHERE (r.i=1 AND s.i IN (1,2)) OR (r.i=2 AND s.i IN (1,3));

CREATE TEMP TABLE scenarios AS
SELECT mode,k,params||jsonb_build_object('mode',mode,'sellerId',actor,'offset',off,'limit',20) AS q,
       '{"staffNo":"staff","permissions":["sales:create"],"visibleFields":[]}'::jsonb AS who
FROM seller CROSS JOIN (VALUES('orders'),('events')) a(mode) CROSS JOIN (VALUES
  (1,0,'{}'::jsonb),
  (2,0,'{"keyword":"轻薄 256g"}'),
  (3,0,'{"keyword":"跨 日 核_对-3","from":"2031-04-02","to":"2031-04-02"}'),
  (4,0,'{"keyword":"跨日","from":"2031-04-01","to":"2031-04-01"}'),
  (5,20,'{"method":"微信","receipt":"missing"}'),
  (6,0,'{"keyword":"国行256g白色样机机况等级2","to":"2031-04-03"}'),
  (7,0,'{"keyword":"没有结果"}'),
  (8,0,'{"from":"2031-04-02","method":"微信"}')
) b(k,off,params);

CREATE FUNCTION pg_temp.results() RETURNS TABLE(kind text,n int,doc jsonb) LANGUAGE sql VOLATILE AS $$
  SELECT mode,k,api_sales_register(q,who) FROM scenarios
$$;
CREATE FUNCTION pg_temp.timings(stage text)
RETURNS TABLE(version text,kind text,scenario text,median_ms numeric,p95_ms numeric)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE r record; started timestamptz; elapsed numeric[];
BEGIN
  FOR r IN SELECT * FROM scenarios WHERE k<=3 ORDER BY mode,k LOOP
    elapsed:='{}';
    FOR i IN 0..21 LOOP
      started:=clock_timestamp();
      PERFORM api_sales_register(r.q-'sellerId',r.who);
      IF i>0 THEN elapsed:=elapsed||round(extract(epoch FROM clock_timestamp()-started)*1000,3); END IF;
    END LOOP;
    version:=stage;
    kind:=r.mode;
    scenario:=CASE r.k WHEN 1 THEN '全部' WHEN 2 THEN '多词搜索' ELSE '单日搜索' END;
    SELECT percentile_disc(.5) WITHIN GROUP(ORDER BY t),percentile_disc(.95) WITHIN GROUP(ORDER BY t)
      INTO median_ms,p95_ms FROM unnest(elapsed) t;
    RETURN NEXT;
  END LOOP;
END $$;

\if :before_upgrade
CREATE TEMP TABLE expected AS SELECT * FROM pg_temp.results();
SELECT * FROM pg_temp.timings('升级前');
\ir ../../cloudbase/migrations/20261227220000_sales_register_search.sql
DO $$
BEGIN
  IF EXISTS(SELECT FROM expected e FULL JOIN pg_temp.results() a USING(kind,n)
            WHERE e.doc IS DISTINCT FROM a.doc) THEN RAISE EXCEPTION '迁移前后响应不同'; END IF;
END $$;
\endif
SELECT * FROM pg_temp.timings('当前版本');
DO $$
DECLARE doc jsonb; q jsonb; actor jsonb; code text;
BEGIN
  SELECT r.doc INTO STRICT doc FROM pg_temp.results() r WHERE r.kind='events' AND r.n=3;
  IF NOT doc @> '{"total":2,"counts":{"all":2,"adjustment":1,"return":1},"summary":{"net":-2301.25,"qty":0,"returned":2}}'
     OR doc#>>'{rows,0,name}' IS DISTINCT FROM '跨日核对-3'
     OR doc#>>'{rows,0,status}' IS DISTINCT FROM 'return'
    THEN RAISE EXCEPTION '跨日收退款的数量、金额、顺序或代表设备有误'; END IF;
  SELECT r.doc INTO STRICT doc FROM pg_temp.results() r WHERE r.kind='orders' AND r.n=4;
  IF NOT doc @> '{"total":1,"counts":{"partially_refunded":1},"summary":{"net":1000.25,"qty":3,"returned":2}}'
    THEN RAISE EXCEPTION '销售单未正确归集后续退款'; END IF;
  SELECT s.q,s.who INTO q,actor FROM scenarios s WHERE s.mode='orders' AND s.k=1;
  SELECT serial_no INTO code FROM units u JOIN samples t ON t.unit_id=u.id WHERE t.i=1;
  doc:=api_sales_register(q||jsonb_build_object('keyword',lower(code)),actor);
  IF doc->>'total' IS DISTINCT FROM '1' OR strpos(doc::text,code)>0 THEN RAISE EXCEPTION '精确查单或串码裁剪失败'; END IF;
  BEGIN
    PERFORM api_sales_register(q,'{}');
    RAISE EXCEPTION '未授权身份可查询';
  EXCEPTION WHEN SQLSTATE 'P0403' THEN NULL;
  END;
  IF EXISTS(SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace
    AND proname IN ('sales_search_title','sales_search_scoped','sales_search_items','api_sales_register')
    AND (has_function_privilege('anon',oid,'EXECUTE') OR has_function_privilege('authenticated',oid,'EXECUTE')
         OR NOT has_function_privilege('service_role',oid,'EXECUTE'))) THEN RAISE EXCEPTION '函数授权异常'; END IF;
END $$;
ROLLBACK;
