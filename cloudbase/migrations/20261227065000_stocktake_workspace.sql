-- 盘点仅更新核对记录，不为设备出入库。兼容已有进行中的清单和无会话的历史结果。
ALTER TABLE public.stocktake_sessions ADD COLUMN revision bigint NOT NULL DEFAULT 1;
ALTER TABLE public.stocktake_session_units ADD COLUMN scan_id uuid;
UPDATE public.stocktake_session_units SET scan_id=gen_random_uuid() WHERE scanned_at IS NOT NULL;
CREATE UNIQUE INDEX stocktake_scan_identity ON public.stocktake_session_units(scan_id) WHERE scan_id IS NOT NULL;
CREATE INDEX stocktake_extra_scan ON public.stocktake_extras(session_id,scanned_at DESC,id);
CREATE INDEX stocktake_extra_normalized ON public.stocktake_extras(session_id,upper(code));
CREATE INDEX stocktake_resolution_last ON public.stocktake_resolutions(stocktake_id,target_type,target,created_at DESC,id DESC);

-- 误扫只允许作废当前这一笔，在同一事务中留存完整原记录，再释放编号以便重新盘点。
CREATE TABLE public.stocktake_corrections (
  scan_id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES public.stocktake_sessions(id),
  unit_id uuid REFERENCES public.units(id),
  scanned_by uuid NOT NULL REFERENCES public.users(id),
  scanned_at timestamptz NOT NULL, scanned_code varchar(80) NOT NULL,
  extra boolean NOT NULL, original_reason text,
  operator_id uuid NOT NULL REFERENCES public.users(id), reason varchar(200) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX stocktake_correction_list ON public.stocktake_corrections(session_id,created_at DESC,scan_id);
-- 核对回执仅保留必要结果。未执行的编号也封存，拒绝晚到的写请求。
CREATE TABLE public.stocktake_commands (
  actor_id uuid NOT NULL REFERENCES public.users(id),
  request_key varchar(80) NOT NULL,
  action text NOT NULL,
  fingerprint text,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (actor_id,request_key)
);
ALTER TABLE public.stocktake_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stocktake_commands ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stocktake_corrections,public.stocktake_commands FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.stocktake_corrections,public.stocktake_commands TO service_role;

-- 新旧扫码入口共用版本。先撤销再复扫不能沿用原扫码编号，即使操作人、单位和扫描值都相同。
CREATE FUNCTION public.stocktake_touch() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  IF TG_TABLE_NAME='stocktake_session_units' THEN
    IF NEW.scanned_at IS NOT DISTINCT FROM OLD.scanned_at THEN RETURN NEW; END IF;
    NEW.scan_id:=CASE WHEN NEW.scanned_at IS NOT NULL THEN gen_random_uuid() END;
  END IF;
  UPDATE stocktake_sessions SET revision=revision+1
    WHERE id=CASE WHEN TG_OP='DELETE' THEN OLD.session_id ELSE NEW.session_id END;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stocktake_touch_scan BEFORE UPDATE OF scanned_at ON public.stocktake_session_units
  FOR EACH ROW EXECUTE FUNCTION public.stocktake_touch();
CREATE TRIGGER stocktake_touch_extra BEFORE INSERT OR DELETE ON public.stocktake_extras
  FOR EACH ROW EXECUTE FUNCTION public.stocktake_touch();

CREATE FUNCTION public.stocktake_require(u jsonb) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path=public AS $$
BEGIN
  IF nullif(u->>'staffNo','') IS NULL OR NOT coalesce(u->'permissions' ?& ARRAY['stocktake:do','inventory:view'], false) THEN
    PERFORM stock_error('P0403','无权限查看或执行盘点');
  END IF;
END $$;

-- 所有额外编号都可能是实机序列号，包括非数字和短编号。列表一律只给脱敏值。
CREATE FUNCTION public.stocktake_mask(code text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path=public AS $$
  SELECT CASE WHEN code ~ '^[0-9]{15}$' THEN left(code,2)||'****'||right(code,4)
    WHEN code ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN '设备 '||right(code,6)
    ELSE stock_mask_serial(code) END
$$;

CREATE FUNCTION public.api_stocktake_preview(p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  response jsonb; model_v text:=p_data->>'modelId'; category_v text:=p_data->>'category';
  model_name text; category_label text; states jsonb:=p_data->'statuses';
BEGIN
  PERFORM stocktake_require(p_user);
  IF model_v IS NOT NULL THEN
    SELECT name INTO model_name FROM models WHERE id=model_v;
    IF NOT FOUND THEN PERFORM stock_error('P0400','所选型号不存在'); END IF;
  ELSIF category_v IS NOT NULL THEN
    SELECT label INTO category_label FROM categories WHERE id=category_v;
    IF NOT FOUND THEN PERFORM stock_error('P0400','所选分类不存在'); END IF;
  END IF;
  WITH available AS MATERIALIZED (
    SELECT u.id,u.status FROM units u JOIN models m ON m.id=u.model_id
    WHERE u.status IN ('pending_acceptance','accepting','abnormal','in_stock','locked','recheck','repairing','borrowed_in')
      AND (model_v IS NULL OR m.id=model_v) AND (category_v IS NULL OR m.category_id=category_v)
  ), counts AS (SELECT status,count(*) n FROM available GROUP BY status)
  SELECT jsonb_build_object('modelName',model_name,'categoryLabel',category_label,
    'counts',coalesce((SELECT jsonb_object_agg(status,n) FROM counts),'{}'),
    'expectedCount',count(*),'scopeVersion',md5(coalesce(string_agg(id::text||':'||status,',' ORDER BY id),'')))
    INTO response FROM available WHERE states ? status;
  RETURN response;
END $$;

-- 最新处理结论决定待查数量。找到后再次登记待查时，原结论仍留在历史中。
CREATE FUNCTION public.stocktake_outcome(t stocktakes) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public AS $$
  WITH latest AS (
    SELECT DISTINCT ON (target_type,target) resolution FROM stocktake_resolutions WHERE stocktake_id=t.id
    ORDER BY target_type,target,created_at DESC,id DESC
  ), counts AS (
    SELECT coalesce(jsonb_array_length(t.result->'missingIds'),0) missing,
      coalesce(jsonb_array_length(t.result->'extra'),0) extra,
      coalesce(jsonb_array_length(t.result->'changed'),0) changed,
      (SELECT count(*) FROM latest WHERE resolution<>'pending') done
  )
  SELECT jsonb_build_object('id',t.id,'sessionId',t.session_id,'status','closed','scope',t.scope-'note',
    'createdAt',t.scope->'startedAt','closedAt',t.created_at,'expectedCount',t.result->'expectedCount',
    'scannedCount',t.result->'matched','extraCount',extra,'changedCount',changed,
    'missingCount',missing,'resolvedCount',done,'openCount',greatest(missing+extra-done,0)) FROM counts
$$;

CREATE FUNCTION public.api_stocktake_board(p_params jsonb,p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  skip_n integer:=(p_params->>'offset')::int; take_n integer:=(p_params->>'limit')::int;
  bucket text:=coalesce(p_data->>'bucket','open'); word text:=lower(coalesce(p_data->>'keyword',''));
  notes boolean:=stock_can(p_user,'internalNote'); response jsonb;
BEGIN
  PERFORM stocktake_require(p_user);
  WITH entries AS (
    SELECT s.id,s.id session_id,s.status,s.scope,s.created_at started,s.closed_at ended,s.operator_id,
      s.note,NULL::jsonb summary
    FROM stocktake_sessions s WHERE s.status IN ('open','cancelled')
    UNION ALL
    SELECT t.id,t.session_id,'closed',t.scope-'note',coalesce(s.created_at,(t.scope->>'startedAt')::timestamptz),
      t.created_at,coalesce(s.operator_id,t.operator_id),t.scope->>'note',stocktake_outcome(t)
    FROM stocktakes t LEFT JOIN stocktake_sessions s ON s.id=t.session_id
  ), filtered AS MATERIALIZED (
    SELECT e.*,coalesce(ended,started) stamp,coalesce((summary->>'openCount')::int,0) outstanding
    FROM entries e
    WHERE (NOT coalesce((p_data->>'mine')::boolean,false) OR operator_id=(p_user->>'id')::uuid)
      AND (word='' OR strpos(lower(concat_ws(' ',e.id::text,e.session_id::text,e.scope->>'modelName',
        e.scope->>'categoryLabel',stock_operator(e.operator_id),CASE WHEN notes THEN e.note END)),word)>0)
  ), chosen AS (
    SELECT * FROM filtered WHERE CASE bucket WHEN 'todo' THEN outstanding>0 ELSE status=bucket END
  ), sliced AS (
    SELECT * FROM chosen ORDER BY stamp DESC,id LIMIT take_n OFFSET skip_n
  )
  SELECT jsonb_build_object('page',p_params->'page','pageSize',p_params->'pageSize',
    'counts',(SELECT jsonb_build_object('open',count(*) FILTER(WHERE status='open'),'closed',count(*) FILTER(WHERE status='closed'),
      'cancelled',count(*) FILTER(WHERE status='cancelled'),'todo',count(*) FILTER(WHERE outstanding>0),
      'outstanding',coalesce(sum(outstanding),0)) FROM filtered),
    'total',(SELECT count(*) FROM chosen),
    'list',coalesce(jsonb_agg(coalesce(summary,stock_session(id)-'note'-'cancelReason')
      || jsonb_build_object('operator',stock_operator(operator_id))
      || CASE WHEN notes THEN jsonb_build_object('note',note) ELSE '{}' END ORDER BY stamp DESC,id),'[]'))
    INTO response FROM sliced;
  RETURN response;
END $$;

REVOKE ALL ON FUNCTION stocktake_require(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION stocktake_require(jsonb) TO service_role;
REVOKE ALL ON FUNCTION stocktake_mask(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION stocktake_mask(text) TO service_role;
REVOKE ALL ON FUNCTION api_stocktake_preview(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_stocktake_preview(jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION stocktake_outcome(stocktakes) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION stocktake_outcome(stocktakes) TO service_role;
REVOKE ALL ON FUNCTION api_stocktake_board(jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_stocktake_board(jsonb,jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION stocktake_touch() FROM PUBLIC,anon,authenticated;
