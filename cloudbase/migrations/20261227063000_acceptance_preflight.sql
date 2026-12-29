-- 同一批可包含多款型号、同款的多个采购规格。核对只读，不占用库存。
-- 对已核验的主、副卡型号偏差允许保留实物作为异常；重复或已占用的串码不能再次登记。
CREATE FUNCTION public.api_acceptance_verify(p_id uuid,p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  po purchase_orders; entries jsonb:=p_data->'items'; group_v record; template_v jsonb;
  problems jsonb:='{}'; checks jsonb; answer jsonb; item jsonb; idx int; entry_v jsonb; mismatch text; msg text;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions' ? 'acceptance:do',false) THEN
    PERFORM stock_error('P0403','无权限核对验收设备');
  END IF;
  SELECT * INTO po FROM purchase_orders WHERE id=p_id AND status<>'voided';
  IF NOT FOUND THEN PERFORM stock_error('P0404','采购单不存在或已删除'); END IF;
  IF (p_data->>'version')::bigint IS DISTINCT FROM po.revision THEN PERFORM stock_error('P0409','采购单已有变化，请核对最新进度'); END IF;
  IF po.status NOT IN ('arrived','accepting','exception') THEN PERFORM stock_error('P0409','当前采购单不能新增验收记录'); END IF;
  IF jsonb_typeof(entries) IS DISTINCT FROM 'array' OR jsonb_array_length(entries) NOT BETWEEN 1 AND 100 THEN
    PERFORM stock_error('P0400','请提交 1～100 台设备核对');
  END IF;
  IF EXISTS(
    SELECT FROM jsonb_array_elements(entries) x(item_v)
      LEFT JOIN purchase_lines l ON l.id=(item_v->>'lineId')::uuid AND l.purchase_id=p_id
      GROUP BY l.id,l.quantity,l.received_count HAVING l.id IS NULL OR count(*)>l.quantity-l.received_count
  ) THEN PERFORM stock_error('P0400','验收数量超过对应采购明细的剩余数量'); END IF;

  -- 跨型号也禁止 IMEI 重复。序列号只在同型号下排重。
  WITH codes AS (
    SELECT n,code FROM jsonb_array_elements(entries) WITH ORDINALITY x(d,n)
      CROSS JOIN LATERAL (VALUES(nullif(btrim(d->>'imei1'),'')),(nullif(btrim(d->>'imei2'),''))) k(code)
      WHERE code IS NOT NULL
  ), collisions AS (
    SELECT n, min(CASE WHEN n=first_n THEN last_n ELSE first_n END) other
      FROM (SELECT n,min(n) OVER w first_n,max(n) OVER w last_n,count(*) OVER w qty
        FROM codes WINDOW w AS (PARTITION BY code)) all_codes WHERE qty>1 GROUP BY n
  )
  SELECT coalesce(jsonb_object_agg(n-1,jsonb_build_object('index',n-1,'valid',false,'canReject',false,
    'message',CASE WHEN n=other THEN '主副卡的 IMEI 相同' ELSE '与第 '||other||' 台的 IMEI 重复' END)),'{}')
    INTO problems FROM collisions;

  FOR group_v IN
    SELECT l.model_id mid, array_agg((n-1)::int ORDER BY n) positions,
      jsonb_agg(d-'cost' ORDER BY n) batch
      FROM jsonb_array_elements(entries) WITH ORDINALITY x(d,n)
      JOIN purchase_lines l ON l.id=(d->>'lineId')::uuid AND l.purchase_id=p_id GROUP BY l.model_id
  LOOP
    template_v:=stock_form(group_v.mid);
    IF EXISTS(SELECT FROM jsonb_array_elements(group_v.batch) x(v) WHERE v ? 'templateVersion'
        AND v->'templateVersion' IS DISTINCT FROM template_v->'version') THEN
      PERFORM stock_error('P0409','型号模板已变更，请刷新后重新核对');
    END IF;
    checks:=api_inbound_verify(jsonb_build_object('modelId',group_v.mid,'units',group_v.batch),p_user);
    FOR item IN SELECT value FROM jsonb_array_elements(checks->'list') LOOP
      idx:=group_v.positions[(item->>'index')::int+1];
      CONTINUE WHEN problems ? idx::text;
      entry_v:=entries->idx;
      mismatch:=NULL;
      IF NOT (item->>'valid')::boolean THEN
        IF item ? 'verifiedModel' THEN mismatch:=item->>'verifiedModel'; END IF;
      ELSIF nullif(btrim(entry_v->>'imei2'),'') IS NOT NULL THEN
        SELECT m.name INTO mismatch FROM tac_mappings t JOIN models m ON m.id=t.model_id
          WHERE t.tac=left(btrim(entry_v->>'imei2'),8) AND t.model_id<>group_v.mid;
      END IF;
      IF mismatch IS NOT NULL THEN
        item:=item||jsonb_build_object('valid',false,'canReject',true,'verifiedModel',mismatch,
          'message','串码识别为 '||mismatch||'，只能登记异常');
      ELSIF NOT (item->>'valid')::boolean THEN
        -- 将单个型号的小组行号重新映射为整批行号。
        msg:=item->>'message';
        IF msg~'^串码与第 [0-9]+ 台重复$' THEN
          msg:='与第 '||(group_v.positions[substring(msg FROM '[0-9]+')::int]+1)||' 台的序列号重复';
        END IF;
        item:=item||jsonb_build_object('canReject',false,'message',msg);
      ELSE item:=item||jsonb_build_object('canReject',true); END IF;
      problems:=problems||jsonb_build_object(idx,item||jsonb_build_object('index',idx));
    END LOOP;
  END LOOP;
  SELECT jsonb_build_object('page',1,'pageSize',100,'total',count(*),'version',po.revision,
    'list',jsonb_agg(problems->(n::text) ORDER BY n),'validCount',count(*) FILTER(WHERE (problems->n::text->>'valid')::boolean))
    INTO answer FROM generate_series(0,jsonb_array_length(entries)-1) s(n);
  RETURN answer;
EXCEPTION WHEN invalid_text_representation THEN PERFORM stock_error('P0400','无效的采购明细标识');
END $$;
REVOKE ALL ON FUNCTION api_acceptance_verify(uuid,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_acceptance_verify(uuid,jsonb,jsonb) TO service_role;
