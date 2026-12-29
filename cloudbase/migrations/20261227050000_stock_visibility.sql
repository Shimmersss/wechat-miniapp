-- 新客户端携带核对时的渠道开关。单机还核对价格版本，批量按设备 ID 加锁，任一冲突整组回滚。
CREATE FUNCTION api_stock_visibility(p_id uuid,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  batch boolean:=p_id IS NULL;
  ids uuid[];
  before_v jsonb:=p_data->'expected';
  patch jsonb;
  device units;
  next_flags jsonb;
  label text:=CASE WHEN batch THEN '批量调整代理转发' ELSE '调整库存共享范围' END;
  why text;
  updated int:=0;
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL
      OR NOT coalesce(p_user->'permissions' ?& ARRAY['inventory:view','share:do'],false) THEN
    PERFORM stock_error('P0403','没有调整展示范围的权限');
  END IF;
  why:=CASE WHEN before_v IS NULL AND NOT p_data ? 'reason' THEN label
            ELSE stock_text(p_data->'reason','调整原因',200) END;
  IF batch THEN
    ids:=ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(p_data->'unitIds') WITH ORDINALITY ORDER BY ordinality);
    IF cardinality(ids) NOT BETWEEN 1 AND 100 OR cardinality(ids)<>(SELECT count(DISTINCT id) FROM unnest(ids) id)
        OR (before_v IS NOT NULL AND jsonb_array_length(before_v)<>cardinality(ids)) THEN
      PERFORM stock_error('P0400','请选择 1 至 100 台不同的设备');
    END IF;
    patch:=jsonb_build_object('shareAgent',p_data->'shareAgent');
  ELSE
    ids:=ARRAY[p_id];
    patch:=p_data-'expected'-'reason';
    IF patch='{}'::jsonb THEN PERFORM stock_error('P0400','请选择展示范围'); END IF;
  END IF;
  PERFORM agent_release_expired_units(ids);
  FOR device IN SELECT * FROM units WHERE id=ANY(ids) AND status<>'voided' ORDER BY id FOR UPDATE LOOP
    IF batch AND before_v IS NOT NULL AND before_v->(array_position(ids,device.id)-1)
      IS DISTINCT FROM coalesce(device.share_flags->'shareAgent','false'::jsonb) THEN
      PERFORM stock_error('P0409','已选设备的代理开关发生变化，请刷新后重选');
    ELSIF NOT batch AND before_v IS NOT NULL
      AND (before_v->'flags' IS DISTINCT FROM device.share_flags
        OR before_v->'priceVersion' IS DISTINCT FROM to_jsonb(device.price_version)) THEN
      PERFORM stock_error('P0409','价格或展示范围有变化，请核对后重试');
    END IF;
    next_flags:=stock_flags(patch,device.share_flags);
    IF device.status<>'in_stock' AND (before_v IS NOT NULL
        OR (batch AND patch->'shareAgent'='true'::jsonb)
        OR (NOT batch AND EXISTS (SELECT FROM jsonb_each(next_flags) WHERE value='true'::jsonb))) THEN
      PERFORM stock_error('P0409','请先核对库存状态，只有在库可售设备可以开启展示或分享');
    END IF;
    IF device.share_flags IS DISTINCT FROM next_flags THEN
      UPDATE units SET share_flags=next_flags WHERE id=device.id;
      PERFORM stock_audit(p_user,p_request_id,label,device.id::text,device.share_flags,next_flags,why);
    END IF;
    updated:=updated+1;
  END LOOP;
  IF updated<>cardinality(ids) THEN PERFORM stock_error('P0404','设备不存在或已删除'); END IF;
  IF batch THEN RETURN jsonb_build_object('updated',updated,'shareAgent',patch->'shareAgent'); END IF;
  RETURN next_flags;
EXCEPTION
  WHEN invalid_text_representation THEN PERFORM stock_error('P0400','设备编号无效');
  WHEN deadlock_detected OR serialization_failure OR lock_not_available THEN PERFORM stock_error('P0409','设备正在更新，请稍后重试');
END $$;
REVOKE ALL ON FUNCTION api_stock_visibility(uuid,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_stock_visibility(uuid,jsonb,jsonb,text) TO service_role;

-- 冲突后只读核对已选设备，保留仍可选的跨页项目，不重发修改。
CREATE FUNCTION api_stock_visibility_check(p_ids jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE ids uuid[];
BEGIN
  IF nullif(p_user->>'staffNo','') IS NULL OR NOT coalesce(p_user->'permissions' ?& ARRAY['inventory:view','share:do'],false)
    THEN PERFORM stock_error('P0403','无权核对代理转发'); END IF;
  ids:=ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(p_ids) WITH ORDINALITY ORDER BY ordinality);
  IF cardinality(ids) NOT BETWEEN 1 AND 100 OR cardinality(ids)<>(SELECT count(DISTINCT id) FROM unnest(ids) id)
    THEN PERFORM stock_error('P0400','设备数量或编号无效'); END IF;
  PERFORM agent_release_expired_units(ids);
  RETURN jsonb_build_object('states',(
    SELECT coalesce(jsonb_object_agg(id,coalesce(share_flags->'shareAgent','false'::jsonb)),'{}'::jsonb)
    FROM units WHERE id=ANY(ids) AND status='in_stock'
  ));
END $$;
REVOKE ALL ON FUNCTION api_stock_visibility_check(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_stock_visibility_check(jsonb,jsonb) TO service_role;
