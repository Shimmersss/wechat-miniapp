-- 公共列表按设备入库时的模板快照裁剪。只预计算五个字段的可见性，不存字段值、价格或账号。
-- 第 0..4 位依次是成色、电池、容量、颜色、内存，第 5..9 位对应同行。重复的键按任一有效声明可见。
-- 同一声明若含 internal 则整项不参与。可见性规则变更时须同步重建生成列，不能只替换计算函数。
CREATE FUNCTION public.shop_filter_visibility(snapshot jsonb)
RETURNS smallint LANGUAGE sql IMMUTABLE PARALLEL SAFE SECURITY INVOKER SET search_path=pg_catalog AS $$
  SELECT coalesce(bit_or(
      CASE f->>'key' WHEN 'grade' THEN 1 WHEN 'battery' THEN 2 WHEN 'storage' THEN 4
                     WHEN 'color' THEN 8 WHEN 'ram' THEN 16 END *
      ((f->'visibility' ? 'customer')::int + 32*(f->'visibility' ? 'peer')::int)
    ),0)::smallint
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(snapshot->'fields')='array'
                                  THEN snapshot->'fields' ELSE '[]'::jsonb END) f
   WHERE f->>'key' IN ('grade','battery','storage','color','ram')
     AND jsonb_typeof(f->'visibility')='array' AND NOT f->'visibility' ? 'internal'
$$;
REVOKE ALL ON FUNCTION public.shop_filter_visibility(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shop_filter_visibility(jsonb) TO service_role;

-- 生成列随模板原子重算，不能由前端或入库请求写入。首次升级会锁表并重写库存，请在维护时段执行。
ALTER TABLE public.units ADD COLUMN shop_field_mask smallint
 GENERATED ALWAYS AS (public.shop_filter_visibility(template_snapshot)) STORED NOT NULL;

-- 保留库存档案、收银和审计使用的原始行结构。派生列只在库内参与条件判断。
CREATE OR REPLACE FUNCTION public.stock_raw(uid uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT (to_jsonb(u)-'shop_field_mask') || jsonb_build_object(
    'name',m.name,'brand',m.brand,'category_id',m.category_id,'identifier_mode',public.stock_unit_mode(m.id),
    'supplier_name',s.name,
    'attached',coalesce((SELECT jsonb_agg(to_jsonb(f)||jsonb_build_object('field_key',uf.field_key)
                                            ORDER BY uf.field_key,uf.position)
      FROM public.unit_files uf JOIN public.files f ON f.id=uf.file_id WHERE uf.unit_id=u.id),'[]'),
    'inspectionVersion',(SELECT count(*) FROM public.unit_inspections WHERE unit_id=u.id),
    'loan',(SELECT jsonb_build_object('id',o.id,'no',o.no,'type',o.type)
              FROM public.loan_active_units a JOIN public.loan_orders o ON o.id=a.order_id WHERE a.unit_id=u.id))
    || CASE WHEN u.status='sold' AND u.ownership='own'
            THEN jsonb_build_object('restockToken',public.stock_restock_token(u.id)) ELSE '{}'::jsonb END
  FROM public.units u JOIN public.models m ON m.id=u.model_id
  LEFT JOIN public.suppliers s ON s.id=u.supplier_id WHERE u.id=uid
$$;

-- 保持 SQL 内联。首页无需取配置值，关键词仍须逐词命中型号、品牌或当前身份可见的配置。
CREATE OR REPLACE FUNCTION public.shop_offer_rows(p jsonb,terms text[],facets boolean)
RETURNS TABLE(id uuid,created_at timestamptz,lot_id uuid,model_id text,brand text,condition_type text,
              price numeric,grade text,battery numeric,storage text,color text)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
    SELECT u.id,u.created_at,u.lot_id,u.model_id::text,m.brand::text,u.condition_type::text,
           CASE WHEN p->>'audience'='peer' THEN u.wholesale ELSE u.retail END,
           CASE WHEN fields.requested AND (fields.visible & 1)<>0 THEN nullif(btrim(u.attributes->>'grade'),'') END,
           CASE WHEN fields.requested AND (fields.visible & 2)<>0 AND btrim(u.attributes->>'battery') ~ '^[0-9]{1,3}([.][0-9]+)?%?$'
                THEN rtrim(btrim(u.attributes->>'battery'),'%')::numeric END,
           CASE WHEN fields.requested AND (fields.visible & 4)<>0 THEN nullif(btrim(u.attributes->>'storage'),'') END,
           CASE WHEN fields.requested AND (fields.visible & 8)<>0 THEN nullif(btrim(u.attributes->>'color'),'') END
      FROM public.units u JOIN public.models m ON m.id=u.model_id
      CROSS JOIN LATERAL (
        SELECT u.shop_field_mask >> CASE WHEN p->>'audience'='peer' THEN 5 ELSE 0 END AS visible,
               facets OR p ?| ARRAY['grade','storage','color','batteryMin'] AS requested
      ) fields
     WHERE ((p->>'audience'='customer' AND p->>'flag'='showInShop')
         OR (p->>'audience'='peer' AND p->>'flag'='sharePeer'))
       AND u.status='in_stock' AND u.share_flags->>(p->>'flag')='true'
       AND (p->>'brand' IS NULL OR p->>'brand'='all' OR m.brand=p->>'brand')
       AND (p->>'category' IS NULL OR m.category_id=p->>'category')
       AND (p->'brandNames' IS NULL OR lower(m.brand) IN (SELECT jsonb_array_elements_text(p->'brandNames'))
            OR lower(m.brand_label) IN (SELECT jsonb_array_elements_text(p->'brandNames')))
       AND (p->'excludeBrandNames' IS NULL OR NOT (lower(m.brand) IN (SELECT jsonb_array_elements_text(p->'excludeBrandNames'))
            OR lower(m.brand_label) IN (SELECT jsonb_array_elements_text(p->'excludeBrandNames'))))
       AND (p->>'modelId' IS NULL OR u.model_id=p->>'modelId')
       AND (terms IS NULL OR NOT EXISTS (
         SELECT FROM unnest(terms) term
          WHERE strpos(lower(concat_ws(' ',m.name,m.brand,m.brand_label)),term)=0
            AND NOT coalesce(
               ((fields.visible & 4)<>0 AND strpos(lower(u.attributes->>'storage'),term)>0)
            OR ((fields.visible & 8)<>0 AND strpos(lower(u.attributes->>'color'),term)>0)
            OR ((fields.visible & 16)<>0 AND strpos(lower(u.attributes->>'ram'),term)>0),false)))
$$;
