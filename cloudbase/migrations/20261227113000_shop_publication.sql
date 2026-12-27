-- 置顶表和规则共用发布版本。库存变化不会改变配置，停用或暂不可见的设备保留在编排里。
CREATE FUNCTION public.shop_pin_selection(ids jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('unitId',chosen.id,'name',m.name,
    'status',coalesce(u.status,'missing'),'storage',u.attributes->'storage','color',u.attributes->'color',
    'imeiMasked',left(u.imei1,2)||'****'||right(u.imei1,4),'serialMasked',stock_mask_serial(u.serial_no),
    'lotId',u.lot_id,'customer',coalesce(u.status='in_stock' AND u.share_flags->>'showInShop'='true',false),
    'peer',coalesce(u.status='in_stock' AND u.share_flags->>'sharePeer'='true',false),
    'attached',coalesce((SELECT jsonb_agg(jsonb_build_object('id',f.id,'mime',f.mime,'scope','public','field_key','publicImages')
        ORDER BY uf.position) FROM unit_files uf JOIN files f ON f.id=uf.file_id
      WHERE uf.unit_id=u.id AND uf.field_key='publicImages' AND f.scope='public'),'[]'::jsonb))
    ORDER BY chosen.n),'[]'::jsonb)
  FROM jsonb_array_elements_text(ids) WITH ORDINALITY chosen(id,n)
  LEFT JOIN units u ON u.id=chosen.id::uuid LEFT JOIN models m ON m.id=u.model_id
$$;

-- 只复核会改变所见结果的内容。浏览量增加但名次不变时无需重新确认。
CREATE FUNCTION public.shop_ranking_snapshot(rows_v jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_array(row->'id',row->'price',row->'lot_count',row->'pin_position') ORDER BY n),'[]'::jsonb)
  FROM jsonb_array_elements(rows_v) WITH ORDINALITY cards(row,n)
$$;

CREATE FUNCTION public.shop_sort_review(d jsonb,usr jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE actor uuid:=storefront_owner(usr); live jsonb:=shop_live_sort();
  config_v jsonb:=d->'config'; ids jsonb:=d->'unitIds'; cards jsonb; channel text; p jsonb;
  result jsonb:='[]'; proof jsonb; before_v jsonb; after_v jsonb;
BEGIN
  IF d->'version' IS DISTINCT FROM live->'version' THEN PERFORM stock_error('P0409','商城排序已有新版本，请先合并改动'); END IF;
  cards:=shop_pin_selection(ids);
  IF EXISTS (SELECT FROM jsonb_array_elements(cards) pin WHERE pin->>'status'='missing') THEN
    PERFORM stock_error('P0400','有设备已不存在，请在置顶列表移除'); END IF;
  proof:=jsonb_build_array(actor,d->'version',config_v,ids,cards);
  FOREACH channel IN ARRAY ARRAY['customer','peer'] LOOP
    IF channel='peer' AND NOT stock_can(usr,'wholesalePrice') THEN CONTINUE; END IF;
    p:=jsonb_build_object('flag',CASE channel WHEN 'peer' THEN 'sharePeer' ELSE 'showInShop' END,
      'audience',channel,'limit',10,'offset',0);
    before_v:=shop_ranked_page(p,live->'config',live->'unitIds',true);
    IF config_v=live->'config' AND ids=live->'unitIds' THEN after_v:=before_v;
    ELSE after_v:=shop_ranked_page(p,config_v,ids,true); END IF;
    proof:=proof||jsonb_build_array(channel,shop_ranking_snapshot(before_v->'rows'),shop_ranking_snapshot(after_v->'rows'));
    result:=result||jsonb_build_array(jsonb_build_object('channel',channel,'total',after_v->'total',
      'before',before_v->'rows','after',after_v->'rows'));
  END LOOP;
  RETURN jsonb_build_object('pins',cards,'channels',result,'now',statement_timestamp(),'reviewVersion',md5(proof::text));
END $$;

CREATE OR REPLACE FUNCTION public.api_shop_sort(p_action text,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  actor uuid:=storefront_owner(p_user); d jsonb:=p_data; settings jsonb; response jsonb;
  ids uuid[]; positions jsonb; next_config jsonb; next_version int; plan jsonb;
BEGIN
  IF p_action='get' THEN
    SELECT live.v||jsonb_build_object('pins',shop_pin_selection(live.v->'unitIds'),'brands',coalesce((
      SELECT jsonb_agg(jsonb_build_object('value',b.brand,'label',b.label) ORDER BY b.label,b.brand)
        FROM (SELECT m.brand,min(nullif(m.brand_label,'')) AS label FROM models m
              WHERE nullif(m.brand,'') IS NOT NULL GROUP BY m.brand) b),'[]'::jsonb)) INTO response
    FROM (SELECT shop_live_sort() AS v OFFSET 0) live;
    RETURN response;
  END IF;
  IF p_action='revision' THEN
    response:=api_storefront_history('sort',p_data,p_user);
    RETURN response||jsonb_build_object('pins',shop_pin_selection(response->'unitIds'),
      'config',CASE WHEN response->'config' ? 'rules' THEN response->'config' ELSE shop_default_sort() END);
  END IF;
  IF p_action IN ('publish','reconcile') THEN
    response:=storefront_command('sort',p_action,d,p_user);
    IF response IS NOT NULL THEN RETURN response; END IF;
  END IF;
  IF p_action NOT IN ('publish','preview','selection','pins','save') THEN PERFORM stock_error('P0400','排序操作无效'); END IF;
  IF p_action<>'save' THEN
    IF jsonb_typeof(d->'unitIds') IS DISTINCT FROM 'array' OR jsonb_array_length(d->'unitIds')>20 THEN
      PERFORM stock_error('P0400','置顶设备最多 20 台'); END IF;
    SELECT coalesce(array_agg(value::uuid ORDER BY n),'{}'::uuid[]) INTO ids
      FROM jsonb_array_elements_text(d->'unitIds') WITH ORDINALITY AS i(value,n);
    IF cardinality(ids)<>(SELECT count(DISTINCT id) FROM unnest(ids) id) THEN
      PERFORM stock_error('P0400','置顶设备不能重复'); END IF;
    IF p_action='selection' THEN RETURN jsonb_build_object('pins',shop_pin_selection(d->'unitIds')); END IF;
  END IF;
  IF p_action<>'pins' AND (jsonb_typeof(d->'config'->'rules') IS DISTINCT FROM 'array'
        OR jsonb_array_length(d->'config'->'rules')<>5 OR length((d->'config')::text)>4000) THEN
    PERFORM stock_error('P0400','商城排序规则无效'); END IF;
  IF jsonb_typeof(d->'version') IS DISTINCT FROM 'number' THEN PERFORM stock_error('P0409','先读取当前商城排序版本'); END IF;
  IF p_action='preview' THEN
    PERFORM agent_release_expired();
    RETURN shop_sort_review(d,p_user);
  END IF;

  -- 包括初次发布时尚无 settings 行的情形。旧版分开保存也必须携带版本，不能静默覆盖整组置顶。
  PERFORM pg_advisory_xact_lock(hashtext('shop_sort_settings:default'));
  SELECT shop_live_sort() INTO settings;
  IF d->'version' IS DISTINCT FROM settings->'version' THEN PERFORM stock_error('P0409','商城排序已有新版本，请先合并改动'); END IF;
  next_version:=(settings->>'version')::int+1;
  next_config:=CASE WHEN p_action='pins' THEN settings->'config' ELSE d->'config' END;
  positions:=CASE WHEN p_action='save' THEN settings->'unitIds' ELSE to_jsonb(ids) END;
  IF p_action='publish' THEN PERFORM agent_release_expired(); END IF;
  IF p_action<>'save' THEN
    PERFORM 1 FROM units WHERE id=ANY(ids) ORDER BY id FOR SHARE;
    IF (SELECT count(*) FROM units WHERE id=ANY(ids))<>cardinality(ids) THEN
      PERFORM stock_error('P0409','置顶设备已变化，请重新核对'); END IF;
  END IF;
  IF p_action='publish' THEN
    plan:=shop_sort_review(d,p_user);
    IF d->>'reviewVersion' IS DISTINCT FROM plan->>'reviewVersion' THEN
      PERFORM stock_error('P0409','展示顺序、价格或置顶设备有变化，请重新核对'); END IF;
  END IF;
  IF positions IS DISTINCT FROM settings->'unitIds' THEN
    DELETE FROM shop_pins WHERE unit_id<>ALL(ids);
    INSERT INTO shop_pins(unit_id,position,pinned_by,pinned_at)
      SELECT x,n,actor,statement_timestamp() FROM unnest(ids) WITH ORDINALITY AS chosen(x,n)
      ON CONFLICT (unit_id) DO UPDATE SET position=excluded.position,pinned_by=excluded.pinned_by,pinned_at=excluded.pinned_at
      WHERE shop_pins.position<>excluded.position;
    PERFORM stock_audit(p_user,p_request_id,'调整商城置顶','shop-sort',settings->'unitIds',positions,'');
  END IF;
  -- 历史触发器在设置写入后读取同一事务中最新的置顶列表。
  INSERT INTO shop_sort_settings(id,config,version,updated_by,updated_at)
    VALUES('default',next_config,next_version,actor,statement_timestamp())
    ON CONFLICT(id) DO UPDATE SET config=excluded.config,version=excluded.version,updated_by=actor,updated_at=excluded.updated_at;
  IF next_config IS DISTINCT FROM settings->'config' OR positions=settings->'unitIds' THEN
    PERFORM stock_audit(p_user,p_request_id,'修改商城排序','shop-sort',settings->'config',next_config,'');
  END IF;
  IF p_action='publish' THEN RETURN storefront_receipt('sort',next_version,d,p_user); END IF;
  RETURN jsonb_build_object('version',next_version,'config',next_config,'pinned',jsonb_array_length(positions));
END $$;
REVOKE ALL ON FUNCTION public.shop_pin_selection(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.shop_pin_selection(jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.shop_ranking_snapshot(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.shop_ranking_snapshot(jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.shop_sort_review(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.shop_sort_review(jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.api_shop_sort(text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_shop_sort(text,jsonb,jsonb,text) TO service_role;
