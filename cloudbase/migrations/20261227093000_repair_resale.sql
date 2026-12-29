-- 已售设备可以由客户送修，也允许退货入待复检。外部维修尚未交接时禁止回到可出售状态。
-- 与外部接修共用完整标识锁，覆盖旧单回库及副卡、非手机序列号，空值不占锁。
CREATE FUNCTION public.repair_check_resale() RETURNS trigger
LANGUAGE plpgsql SET search_path=public AS $$
DECLARE code text;
BEGIN
  FOR code IN SELECT DISTINCT value FROM unnest(ARRAY[NEW.imei1::text,NEW.imei2::text,NEW.serial_no::text]) AS codes(value)
    WHERE nullif(value,'') IS NOT NULL ORDER BY value LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('imei:'||code,0));
    IF EXISTS(SELECT FROM repair_external_slots WHERE identifier=code) THEN
      PERFORM stock_error('P0409','设备仍有在修的客户工单，请先核对交接再恢复销售');
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.repair_check_resale() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.repair_check_resale() TO service_role;
CREATE TRIGGER repair_check_resale BEFORE UPDATE OF status ON public.units
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status='in_stock'
    AND OLD.status IN ('sold','recheck','returned','withdrawn'))
  EXECUTE FUNCTION public.repair_check_resale();
