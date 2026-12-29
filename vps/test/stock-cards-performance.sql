\set ON_ERROR_STOP 1
-- 在独立 _test 库执行 psql -X -f vps/test/stock-cards-performance.sql。
-- 可加 -v stock_samples=1 输出每轮耗时。仅用于隔离测试库，所有 DDL 和数据均回滚。
BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL ROLE erp_migration;
SET LOCAL statement_timeout='90s';
DO $$
BEGIN
  IF right(current_database(),5)<>'_test' THEN RAISE EXCEPTION '仅限独立 _test 库'; END IF;
END $$;

-- 把原函数装入本事务的独立命名空间，升级前后都能逐次比对完整 JSON。
CREATE SCHEMA stock_cards_reference;
SET LOCAL search_path=stock_cards_reference,public;
\ir ../../cloudbase/migrations/20261227043000_stock_cards.sql
SET LOCAL search_path=public;
SELECT (SELECT prosrc FROM pg_proc WHERE oid='public.api_stock_cards(jsonb,jsonb,jsonb)'::regprocedure)
  =(SELECT prosrc FROM pg_proc WHERE oid='stock_cards_reference.api_stock_cards(jsonb,jsonb,jsonb)'::regprocedure)
  AS needs_upgrade \gset
\if :needs_upgrade
  \ir ../../cloudbase/migrations/20261227210000_stock_cards_search.sql
\endif

-- 不改已有样本的规模。新建的空库先生成两万台用于计时，边界数据另在计时后补入。
SELECT NOT EXISTS (SELECT FROM units) AS empty_stock \gset
\if :empty_stock
  WITH sample AS MATERIALIZED (
    SELECT id,stock_form(id)-'modelId'-'modelName'-'specs' AS form,gen_random_uuid() AS actor
      FROM models WHERE template_id='t_phone' ORDER BY (id='iphone-17') DESC,id LIMIT 1
  )
  INSERT INTO units(model_id,status,condition_type,cost,retail,wholesale,agent_base,
                    inbound_operator_id,imei1,serial_no,template_snapshot,attributes,share_flags,created_at)
  SELECT id,CASE WHEN i%3=0 THEN 'sold' ELSE 'in_stock' END,'used',800,2000+i%50,1200,1000,
         actor,CASE WHEN i%2=0 THEN (998000000000000+i)::text END,
         CASE WHEN i%2=1 THEN 'STOCK-TEST-'||i END,form,
         jsonb_build_object('storage',CASE WHEN i%5<3 THEN '256G' ELSE '128G' END,
            'color',CASE WHEN i%4=0 THEN '黑色' ELSE '蓝色' END,'grade','95新','battery',i%37+64),
         jsonb_build_object('showInShop',i%17<>0),now()-i*interval '1 hour'
    FROM sample CROSS JOIN generate_series(1,20000) i;
  ANALYZE units;
\endif

CREATE TEMP TABLE actors AS
SELECT scope,jsonb_build_object('staffNo','stock-test','permissions',jsonb_build_array('inventory:view'),
  'visibleFields',fields) AS usr
FROM (VALUES ('all','["fullImei","cost","wholesalePrice"]'::jsonb),('masked','[]'),('trade','["wholesalePrice"]')) a(scope,fields);

CREATE TEMP TABLE cases(
  label text PRIMARY KEY, query jsonb, params jsonb DEFAULT '{"limit":20,"offset":0}'
);
INSERT INTO cases(label,query) VALUES
  ('blank','{"page":1,"pageSize":20}'),('in_stock','{"status":"in_stock"}'),
  ('today','{"status":"today_sold"}'),('sharing','{"condition":"used","sharing":"shop"}'),
  ('series','{"keyword":"iPhone"}'),('model','{"keyword":"iPhone-17"}'),('brand','{"keyword":"苹果"}'),
  ('storage','{"keyword":"256G"}'),('combined','{"keyword":"苹果 256G 黑色"}'),
  ('terms','{"keyword":"黑色 256G 95新"}'),('miss','{"keyword":"无匹配设备"}'),
  ('imei',jsonb_build_object('keyword',(SELECT min(imei1) FROM units WHERE sold_archived_at IS NULL))),
  ('serial',jsonb_build_object('keyword',(SELECT max(serial_no) FROM units WHERE sold_archived_at IS NULL)));
INSERT INTO cases VALUES ('page2','{"status":"in_stock","sort":"low"}','{"limit":20,"offset":20}');

CREATE TEMP TABLE timings(label text,round_no integer,total integer,old_ms numeric,new_ms numeric);
-- 每项预热一轮，再交替先后顺序运行 21 轮。只记录数据库内函数执行时间。
DO $$
DECLARE
  c record; staff jsonb:=(SELECT usr FROM actors WHERE scope='all');
  old_result jsonb; new_result jsonb; t timestamptz; elapsed_old numeric; elapsed_new numeric;
BEGIN
  IF NOT EXISTS (SELECT FROM units) THEN RAISE EXCEPTION '缺少库存样本'; END IF;
  PERFORM agent_release_expired();
  FOR c IN SELECT * FROM cases ORDER BY label LOOP
    FOR i IN 0..21 LOOP
      FOR pass IN 0..1 LOOP
        IF (i+pass)%2=0 THEN
          t:=clock_timestamp();
          old_result:=stock_cards_reference.api_stock_cards(staff,c.params,c.query);
          elapsed_old:=round(1000*extract(epoch FROM clock_timestamp()-t),3);
        ELSE
          t:=clock_timestamp();
          new_result:=public.api_stock_cards(staff,c.params,c.query);
          elapsed_new:=round(1000*extract(epoch FROM clock_timestamp()-t),3);
        END IF;
      END LOOP;
      IF old_result IS DISTINCT FROM new_result THEN
        RAISE EXCEPTION '库存结果不同 % 第 % 轮',c.label,i;
      END IF;
      IF i>0 THEN
        INSERT INTO timings VALUES(c.label,i,(old_result->>'total')::int,elapsed_old,elapsed_new);
      END IF;
    END LOOP;
  END LOOP;
END $$;

SELECT current_setting('server_version_num') AS postgres,(SELECT count(*) FROM units) AS units,
       count(DISTINCT label) AS scenarios,count(*) AS measured_pairs FROM timings;
SELECT label,total,count(*) AS rounds,
       percentile_disc(.5) WITHIN GROUP(ORDER BY old_ms) AS old_p50,
       percentile_disc(.5) WITHIN GROUP(ORDER BY new_ms) AS new_p50,
       percentile_disc(.95) WITHIN GROUP(ORDER BY old_ms) AS old_p95,
       percentile_disc(.95) WITHIN GROUP(ORDER BY new_ms) AS new_p95
  FROM timings GROUP BY label,total ORDER BY label;
\if :{?stock_samples}
  SELECT label,round_no,total,old_ms,new_ms FROM timings ORDER BY label,round_no;
\endif

-- 有权限和受限的员工查询同一批数据。刻意包含相同排序键、跨字段词、缺字段及已归档设备。
CREATE TEMP TABLE probe AS
SELECT 'stock-'||gen_random_uuid()||'-probe' AS model_id,gen_random_uuid() AS batch,
       (990000000000000+floor(random()*1000000000000)::bigint)::text AS first_id,
       (992000000000000+floor(random()*1000000000000)::bigint)::text AS second_id,
       'R-GNQ7-'||upper(left(gen_random_uuid()::text,8))||'-XZ9' AS sn;
INSERT INTO models(id,category_id,brand,brand_label,series,name,template_id,specs)
SELECT p.model_id,m.category_id,'stock','检索测试','sample','Sample / M-1',m.template_id,m.specs
  FROM probe p CROSS JOIN models m WHERE m.template_id='t_phone' ORDER BY m.id LIMIT 1;
INSERT INTO units(model_id,status,condition_type,cost,retail,wholesale,agent_base,inbound_operator_id,
                  imei1,imei2,serial_no,no_serial_reason,lot_id,template_snapshot,attributes,share_flags,created_at,sold_archived_at)
SELECT model_id,CASE i WHEN 5 THEN 'voided' WHEN 6 THEN 'withdrawn' WHEN 7 THEN 'sold' WHEN 8 THEN 'sold' ELSE 'in_stock' END,
       CASE WHEN i%2=0 THEN 'new' ELSE 'used' END,100,199.99,130,120,batch,
       CASE WHEN i=1 THEN first_id END,CASE WHEN i=1 THEN second_id END,
       CASE WHEN i=2 THEN sn END,CASE WHEN i>2 THEN '无序列号测试' END,CASE WHEN i>2 THEN batch END,
       stock_form(model_id)-'modelId'-'modelName'-'specs',
       CASE WHEN i=3 THEN '{}'::jsonb ELSE '{"storage":" 256/G ","ram":"8-G","color":"深 黑","grade":"95%新","version":"港_版"}' END,
       jsonb_build_object('showInShop',i%2=0,'sharePeer',i%3=0,'shareAgent',i%4=0),
       now()-interval '7 days',CASE WHEN i=8 THEN now() END
  FROM probe CROSS JOIN generate_series(1,8) i;

INSERT INTO cases(label,query) VALUES
  ('spaces','{"keyword":"   "}'),('whitespace','{"keyword":"\t\n"}'),('separators','{"keyword":"/_-"}'),
  ('empty','{}'),('absent',NULL),('valid_status','{"status":"withdrawn"}'),('invalid_status','{"status":"voided"}'),
  ('sold','{"status":"sold"}'),('age','{"ageingOver":7}'),('prices','{"minPrice":"199.99","maxPrice":"199.99"}'),
  ('no_serial','{"noSerial":true}'),('oldest','{"sort":"oldest"}'),('expensive','{"sort":"high"}'),
  ('private','{"sharing":"private"}'),('peer','{"sharing":"peer"}'),('agent','{"sharing":"agent"}'),('agent_off','{"sharing":"agent_off"}');
INSERT INTO cases VALUES ('past_end','{"sort":"high"}','{"limit":5,"offset":9999999}');
INSERT INTO cases(label,query)
SELECT label,jsonb_build_object('modelId',p.model_id,'keyword',word)
  FROM probe p CROSS JOIN LATERAL (VALUES
    ('imei_one',first_id),('imei_two',second_id),('imei_middle',substr(first_id,4,9)),('imei_tail',right(first_id,4)),
    ('serial_case',lower(sn)),('serial_middle','GNQ7'),('serial_tail','xz9'),('prefix','probe-256g'),
    ('uuid',upper((SELECT id::text FROM units WHERE model_id=p.model_id LIMIT 1))),
    ('tidy',E'检索测试\tM_1 256-G 深/黑 8G 港版 95%新'),('repeat','m1 m1 8G 8G'),('miss_last','8G 深黑 95%新 国行'),
    ('literal','95%'),('single','黑'),('two','深黑'),('only_model','检索测试')
  ) words(label,word);
INSERT INTO cases(label,query)
SELECT 'batch',jsonb_build_object('lotId',batch,'noSerial',true) FROM probe
UNION ALL
SELECT 'category',jsonb_build_object('category',m.category_id,'condition','used','keyword','M1') FROM probe p JOIN models m ON m.id=p.model_id
UNION ALL
SELECT 'imei_direct',jsonb_build_object('imei',second_id) FROM probe;
INSERT INTO cases SELECT 'ties',jsonb_build_object('modelId',model_id,'sort','low'),'{"limit":2,"offset":2}' FROM probe;

DO $$
DECLARE
  c record; got jsonb; reference jsonb;
  helper regprocedure:='public.stock_card_term(text,text,uuid,text[],text,text,text,boolean)'::regprocedure;
BEGIN
  IF has_function_privilege('anon',helper,'EXECUTE') OR has_function_privilege('authenticated',helper,'EXECUTE')
     OR NOT has_function_privilege('service_role',helper,'EXECUTE') THEN RAISE EXCEPTION '匹配函数授权异常'; END IF;
  BEGIN
    PERFORM public.api_stock_cards('{"staffNo":"stock-test"}','{"limit":1,"offset":0}','{}');
    RAISE EXCEPTION '缺少库存权限仍可读取';
  EXCEPTION WHEN SQLSTATE 'P0403' THEN NULL;
  END;
  FOR c IN SELECT * FROM cases CROSS JOIN actors ORDER BY scope,label LOOP
    reference:=stock_cards_reference.api_stock_cards(c.usr,c.params,c.query);
    got:=public.api_stock_cards(c.usr,c.params,c.query);
    IF got IS DISTINCT FROM reference THEN RAISE EXCEPTION '库存结果不同 % %',c.scope,c.label; END IF;
    IF (got->'summary' ? 'costTotal')<>(c.scope='all')
       OR EXISTS (SELECT FROM jsonb_array_elements(got->'rows') item
        WHERE item ?| ARRAY['imei1','imei2','serial_no','internal_note','template_snapshot']
           OR (item ? 'cost')<>(c.scope='all') OR (item ? 'wholesale')<>(c.scope<>'masked')) THEN
      RAISE EXCEPTION '字段裁剪异常 % %',c.scope,c.label;
    END IF;
    IF (c.label IN ('serial_case','serial_tail','imei_two') AND (got->>'total')::int<>1)
       OR (c.label='serial_middle' AND (got->>'total')::int<>CASE WHEN c.scope='all' THEN 1 ELSE 0 END)
       OR (c.label IN ('prefix','tidy') AND (got->>'total')::int<>4) THEN
      RAISE EXCEPTION '词匹配异常 % %',c.scope,c.label;
    END IF;
  END LOOP;
END $$;
SELECT count(*) AS full_json_checks FROM cases CROSS JOIN actors;
ROLLBACK;
