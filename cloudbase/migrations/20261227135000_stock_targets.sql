-- TODO(confirm): 门店自行给具体型号设定最低可售量。新型号默认关闭，未启用不产生补货提醒。
-- 保留关闭后的修订号，避免两部手机同时编辑时旧值覆盖新设置。
CREATE TABLE public.model_stock_targets (
  model_id varchar PRIMARY KEY REFERENCES public.models(id) ON DELETE CASCADE,
  minimum integer NOT NULL CHECK (minimum BETWEEN 0 AND 9999),
  version bigint NOT NULL CHECK (version >= 1),
  updated_by uuid NOT NULL REFERENCES public.users(id),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
ALTER TABLE public.model_stock_targets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.model_stock_targets FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE ON public.model_stock_targets TO service_role;

CREATE INDEX units_available_by_model ON public.units(model_id) WHERE status='in_stock' AND sold_archived_at IS NULL;
CREATE INDEX short_open_purchase_lines ON public.purchase_lines(model_id,purchase_id)
  WHERE received_count<quantity;

-- 一台已下单未到货的设备不能算作现货。列表和工作台都使用这一口径。
CREATE FUNCTION public.stock_level_alerts() RETURNS TABLE(model_id varchar,minimum int,available int)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  SELECT t.model_id,t.minimum,stock.n
  FROM model_stock_targets t CROSS JOIN LATERAL (
    SELECT count(*)::int n FROM units u
    WHERE u.model_id=t.model_id AND u.status='in_stock' AND u.sold_archived_at IS NULL
  ) stock WHERE t.minimum>0 AND stock.n<t.minimum
$$;
REVOKE ALL ON FUNCTION public.stock_level_alerts() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.stock_level_alerts() TO service_role;
