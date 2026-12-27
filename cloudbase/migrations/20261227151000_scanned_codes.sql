-- 扫码输入、分享与批量收银接口使用 text 查两列 char(15)，PostgreSQL 会把列转为
-- text 再比较。普通 char(15) 唯一索引无法覆盖，不把外部输入截短到 15 位。
CREATE INDEX units_imei1_text ON public.units ((imei1::text)) WHERE imei1 IS NOT NULL;
CREATE INDEX units_imei2_text ON public.units ((imei2::text)) WHERE imei2 IS NOT NULL;
