\set ON_ERROR_STOP 1
-- 在独立 _test 库以迁移账号执行 psql -X -f vps/test/retail-sql-performance.sql。
-- 在下面两条迁移前执行时，会锁表临时升级并比对原响应。全部步骤均在同一事务，结束后回滚。
-- 两条迁移完成后再单独运行，只检查当前版本。计时为库内 SQL，不设依赖主机负载的通过阈值。
BEGIN;
SET LOCAL ROLE erp_migration;
SET LOCAL statement_timeout = '90s';
DO $$
BEGIN
  IF right(current_database(),5)<>'_test' THEN RAISE EXCEPTION '仅允许在专用 _test 数据库运行'; END IF;
END $$;
SELECT NOT EXISTS(SELECT FROM pg_attribute WHERE attrelid='public.units'::regclass
  AND attname='shop_field_mask' AND NOT attisdropped) AS before_upgrade \gset
CREATE TEMP TABLE sample AS
  SELECT 'retail-'||gen_random_uuid() AS model_id,gen_random_uuid() AS actor;
INSERT INTO models(id,category_id,brand,brand_label,series,name,template_id,specs)
SELECT s.model_id,m.category_id,m.brand,m.brand_label,m.series,s.model_id,m.template_id,m.specs
  FROM sample s CROSS JOIN models m WHERE m.template_id='t_phone' ORDER BY m.id LIMIT 1;
CREATE TEMP TABLE source_templates AS
  SELECT model_id,actor,stock_form(model_id)-'modelId'-'modelName'-'specs' AS form FROM sample;

-- 模拟同批不同新旧、分币边界、重叠价段、模板版本差异与渠道可见性。
WITH mixed AS (
  SELECT i,CASE WHEN i%11<3 THEN i/11 END AS lot FROM generate_series(1,2000) i
)
INSERT INTO units(model_id,status,condition_type,cost,retail,wholesale,agent_base,no_serial_reason,lot_id,
                  inbound_operator_id,template_snapshot,attributes,share_flags,created_at)
SELECT model_id,'in_stock',CASE WHEN i%3=0 THEN 'new' ELSE 'used' END,300,
       (ARRAY[1999.99,2000,3999.99,4000,5999.99,6000,7999.99,8000])[i%8+1],1100+i,900,'测试批次',
       CASE WHEN lot IS NOT NULL THEN (left(actor::text,24)||lpad(lot::text,12,'0'))::uuid END,
       actor,CASE i%5 WHEN 0 THEN jsonb_set(form,'{fields,2,visibility}','["internal","customer"]')
                      WHEN 1 THEN jsonb_set(form,'{fields,4,visibility}','["peer"]') ELSE form END,
       jsonb_build_object('storage',CASE WHEN i%2=0 THEN '128G' ELSE ' 256G ' END,
         'ram','8GB','grade','95新','color','颜色'||i%79,
         'battery',CASE WHEN i%7=0 THEN '未检测' ELSE (75+i%26)::text||'%' END),
       jsonb_build_object('showInShop',i%17<>0,'sharePeer',i%19<>0),now()-i*interval '1 minute'
FROM source_templates CROSS JOIN mixed;

CREATE TEMP TABLE requests AS
SELECT ch,n,params||jsonb_build_object('modelId',model_id,'audience',ch,
       'flag',CASE WHEN ch='peer' THEN 'sharePeer' ELSE 'showInShop' END,'limit',20,
       'budgets','[{"idx":2,"min":"6000"},{"idx":1,"min":"2000","max":"7999.99"},{"idx":0,"max":"1999.99"}]'::jsonb,
       'batteryOptions','["100","95","90","0"]'::jsonb) AS q
FROM sample CROSS JOIN (VALUES('customer'),('peer')) a(ch)
CROSS JOIN (VALUES
  (1,'{"offset":0}'::jsonb),
  (2,'{"offset":20,"keyword":"256G 8gb","sort":"price_desc"}'),
  (3,'{"offset":0,"condition":"new","batteryMin":"90","priceMax":"3999.99","storage":"128G"}'),
  (4,'{"offset":0,"color":"颜色78","grade":"95新","sort":"price_asc"}'),
  (5,'{"offset":0,"keyword":"没有结果"}')) b(n,params);

CREATE FUNCTION pg_temp.retail_results() RETURNS TABLE(label text,doc jsonb)
LANGUAGE sql VOLATILE AS $$
  SELECT ch||n,jsonb_build_array(api_shop_feed(q,NULL,true),api_shop_facets(q,NULL)) FROM requests
  UNION ALL
  SELECT 'unit',stock_raw((SELECT min(id::text)::uuid FROM units JOIN sample USING(model_id)))
  UNION ALL
  SELECT 'shared',api_shop_facets((SELECT q FROM requests WHERE n=1 LIMIT 1),
    '[{"condition_type":"new","price":2000,"battery":90},{"condition_type":"used","price":1999.99}]')
$$;

CREATE FUNCTION pg_temp.retail_timings(stage text)
RETURNS TABLE(version text,scenario text,median_ms numeric,p95_ms numeric)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE r record; started timestamptz; samples numeric[];
BEGIN
  FOR r IN SELECT n,q FROM requests WHERE ch='customer' AND n IN (1,2,3) ORDER BY n LOOP
    samples:='{}';
    FOR i IN 0..21 LOOP
      started:=clock_timestamp();
      IF r.n=1 THEN PERFORM api_shop_facets(r.q,NULL);
      ELSE PERFORM api_shop_units(r.q); END IF;
      IF i>0 THEN samples:=samples||round(extract(epoch FROM clock_timestamp()-started)*1000,3); END IF;
    END LOOP;
    version:=stage;
    scenario:=CASE r.n WHEN 1 THEN '筛选选项' WHEN 2 THEN '多词搜索' ELSE '组合筛选' END;
    SELECT percentile_disc(0.5) WITHIN GROUP(ORDER BY t),percentile_disc(0.95) WITHIN GROUP(ORDER BY t)
      INTO median_ms,p95_ms FROM unnest(samples) t;
    RETURN NEXT;
  END LOOP;
END $$;

\if :before_upgrade
CREATE TEMP TABLE expected AS SELECT * FROM pg_temp.retail_results();
SELECT * FROM pg_temp.retail_timings('升级前');
\ir ../../cloudbase/migrations/20261227200000_shop_field_mask.sql
\ir ../../cloudbase/migrations/20261227201000_shop_facet_counts.sql
DO $$
BEGIN
  IF EXISTS(SELECT FROM expected e FULL JOIN pg_temp.retail_results() a USING(label)
            WHERE e.doc IS DISTINCT FROM a.doc) THEN RAISE EXCEPTION '迁移前后响应不同'; END IF;
END $$;
\endif

SELECT * FROM pg_temp.retail_timings('当前版本');

DO $$
DECLARE uid uuid; q jsonb; c jsonb; f jsonb; bits smallint; i int;
BEGIN
  IF has_function_privilege('anon','public.shop_filter_visibility(jsonb)','EXECUTE')
    OR has_function_privilege('authenticated','public.shop_filter_visibility(jsonb)','EXECUTE')
    OR NOT has_function_privilege('service_role','public.shop_filter_visibility(jsonb)','EXECUTE')
    THEN RAISE EXCEPTION '商城可见性函数授权不正确'; END IF;
  FOR q IN SELECT r.q FROM requests r LOOP
    c:=api_shop_units(q); f:=api_shop_facets(q,NULL);
    IF c->'total' IS DISTINCT FROM f->'total' THEN RAISE EXCEPTION '列表和面板数量不同'; END IF;
  END LOOP;
  SELECT u.id INTO STRICT uid FROM units u JOIN sample USING(model_id) ORDER BY u.id LIMIT 1;
  IF stock_raw(uid) ? 'shop_field_mask' THEN RAISE EXCEPTION '派生列进入设备档案'; END IF;
  UPDATE units SET template_snapshot='{"fields":[
    {"key":"grade","visibility":["customer","internal"]},
    {"key":"storage","visibility":["customer"]},{"key":"storage","visibility":["peer"]},
    {"key":"color","visibility":["peer"]},{"key":"ram","visibility":{"customer":true}},
    {"key":"battery","visibility":"customer"}]}',attributes='{"storage":"公开容量","color":"专享颜色","ram":"内部配置"}',
    share_flags='{"showInShop":true,"sharePeer":true}' WHERE id=uid RETURNING shop_field_mask INTO bits;
  IF bits IS DISTINCT FROM 4+32*(4+8) THEN RAISE EXCEPTION '模板变化未按身份更新'; END IF;
  FOR q IN SELECT r.q FROM requests r WHERE n=1 LOOP
    SELECT count(*) INTO i FROM shop_offer_rows(q,ARRAY['公开容量','专享颜色'],true) WHERE id=uid;
    IF i IS DISTINCT FROM (CASE WHEN q->>'audience'='peer' THEN 1 ELSE 0 END)
       OR EXISTS(SELECT FROM shop_offer_rows(q,ARRAY['内部配置'],true) WHERE id=uid)
       THEN RAISE EXCEPTION '关键词可见性异常'; END IF;
  END LOOP;
  UPDATE units SET template_snapshot='{}' WHERE id=uid RETURNING shop_field_mask INTO bits;
  IF bits IS DISTINCT FROM 0 THEN RAISE EXCEPTION '已移除的配置仍然可见'; END IF;
  BEGIN
    UPDATE units SET shop_field_mask=1023 WHERE id=uid;
    RAISE EXCEPTION '派生列允许手动赋值';
  EXCEPTION WHEN SQLSTATE '428C9' THEN NULL;
  END;
END $$;
ROLLBACK;
