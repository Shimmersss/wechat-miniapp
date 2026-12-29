-- 复检通过后到借还结单之间，库存状态可能已改变。用本次归还之后的通过流水核对，避免重复送检。
CREATE FUNCTION public.api_loan_agenda(p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE summary_v jsonb:=api_loan_board(p_data,p_user); cards jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(a.item||jsonb_build_object('readyCount',ready.n) ORDER BY a.pos),'[]') INTO cards
  FROM jsonb_array_elements(summary_v->'list') WITH ORDINALITY a(item,pos)
  CROSS JOIN LATERAL (
    SELECT count(*) n FROM loan_items li JOIN loan_item_states ls ON ls.item_id=li.id
    WHERE (a.item->>'recheckCount')::int>0 AND li.order_id=(a.item->>'id')::uuid AND ls.status='returned_recheck'
      AND EXISTS(SELECT FROM inventory_ledger l JOIN unit_inspections i ON i.id::text=l.doc_id AND i.unit_id=l.unit_id
        WHERE l.unit_id=li.unit_id AND l.id>ls.return_ledger_id AND l.doc_type='recheck' AND l.to_status='in_stock' AND i.result='pass')
  ) ready;
  RETURN summary_v||jsonb_build_object('list',cards);
END $$;

-- 兼容原批量选机接口。已通过复检但尚未完结原单时，不能再借一次。
ALTER FUNCTION public.api_loan_candidates(jsonb,jsonb) RENAME TO loan_stock_candidates;
CREATE FUNCTION public.api_loan_candidates(p_ids jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE data_v jsonb:=loan_stock_candidates(p_ids,p_user); valid jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(v ORDER BY pos),'[]') INTO valid FROM jsonb_array_elements(data_v->'list') WITH ORDINALITY x(v,pos)
  WHERE NOT EXISTS(SELECT FROM loan_active_units WHERE unit_id=(v->>'id')::uuid);
  RETURN data_v||jsonb_build_object('list',valid,'total',jsonb_array_length(valid));
END $$;

REVOKE ALL ON FUNCTION api_loan_agenda(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_loan_agenda(jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION api_loan_candidates(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_loan_candidates(jsonb,jsonb) TO service_role;
