-- 每日备份提速：只剩媒体任务时每轮领取 12 个（云存储服务端复制，函数并发等待），数据分片仍每轮 3 个以控制响应体积。
-- 原先每轮 3 个，90 秒定时窗口处理不完一份备份，导致备份拖到次日甚至隔天完成。不增加定时运行次数。
DO $migration$
DECLARE
  definition text;
  old_limit text := $q$ORDER BY CASE kind WHEN 'data' THEN 0 WHEN 'media' THEN 1 ELSE 2 END,object_key LIMIT 3 LOOP$q$;
  new_limit text := $q$ORDER BY CASE kind WHEN 'data' THEN 0 WHEN 'media' THEN 1 ELSE 2 END,object_key
    LIMIT CASE WHEN EXISTS(SELECT 1 FROM maintenance_backup_tasks pending_task WHERE pending_task.job_id=v_id AND pending_task.status='pending' AND pending_task.kind<>'media') THEN 3 ELSE 12 END LOOP$q$;
BEGIN
  SELECT pg_get_functiondef('public.api_maintenance_backup(text,jsonb)'::regprocedure) INTO definition;
  IF (length(definition) - length(replace(definition, old_limit, ''))) / length(old_limit) <> 1 THEN
    RAISE EXCEPTION 'api_maintenance_backup: task limit not found exactly once';
  END IF;
  EXECUTE replace(definition, old_limit, new_limit);
END
$migration$;
