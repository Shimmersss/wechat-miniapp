-- 实测：媒体每轮 12 个约 0.85 秒，瓶颈在数据分片（约 240 片、每片约 220KB，每轮 3 片）。
-- 数据分片每轮放宽到 10 片（约 2.2MB），媒体每轮 24 个，使一份备份在一次 90 秒定时窗口内完成，不增加运行次数。
DO $migration$
DECLARE
  definition text;
  old_limit text := $q$THEN 3 ELSE 12 END LOOP$q$;
  new_limit text := $q$THEN 10 ELSE 24 END LOOP$q$;
BEGIN
  SELECT pg_get_functiondef('public.api_maintenance_backup(text,jsonb)'::regprocedure) INTO definition;
  IF (length(definition) - length(replace(definition, old_limit, ''))) / length(old_limit) <> 1 THEN
    RAISE EXCEPTION 'api_maintenance_backup: tuned task limit not found exactly once';
  END IF;
  EXECUTE replace(definition, old_limit, new_limit);
END
$migration$;
