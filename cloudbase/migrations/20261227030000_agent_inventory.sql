-- 只从门店允许转发的自有在库设备选机。分页后再取公开档案和媒体。
CREATE FUNCTION api_agent_inventory(p_user jsonb, p_query jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
DECLARE
  g agents := agent_active(p_user);
  terms text[] := regexp_split_to_array(lower(nullif(btrim(p_query->>'keyword'),'')), '[[:space:]]+');
  state text := coalesce(p_query->>'filter', '');
  result jsonb;
BEGIN
  IF state NOT IN ('','custom','default','above','blocked') THEN
    PERFORM stock_error('P0400','加价筛选无效');
  END IF;
  WITH candidates AS MATERIALIZED (
    SELECT u.id, u.created_at, u.retail, u.agent_base, u.price_version, coalesce(am.markup,0) AS markup
      FROM units u
      JOIN models m ON m.id=u.model_id
      LEFT JOIN agent_markups am ON am.agent_id=g.user_id AND am.unit_id=u.id
     WHERE u.status='in_stock' AND u.ownership='own' AND u.share_flags->'shareAgent'='true'::jsonb
       AND (p_query->>'unitId' IS NULL OR u.id=(p_query->>'unitId')::uuid)
       AND (terms IS NULL OR NOT EXISTS (
           SELECT FROM unnest(terms) word
            WHERE strpos(lower(concat_ws(' ',m.name,m.brand,m.brand_label)),word)=0
              AND NOT EXISTS (
                SELECT FROM jsonb_array_elements(u.template_snapshot->'fields') f
                 WHERE f->>'key' IN ('storage','ram','color','grade') AND f->'visibility' ? 'customer'
                   AND NOT (f->'visibility' ? 'internal') AND strpos(lower(u.attributes->>(f->>'key')),word)>0)))
  ), filtered AS (
    SELECT * FROM candidates WHERE CASE state
      WHEN 'custom' THEN markup > 0 AND markup <= g.markup_max
      WHEN 'default' THEN markup = 0
      WHEN 'above' THEN agent_base+markup > retail AND markup <= g.markup_max
      WHEN 'blocked' THEN markup > g.markup_max
      ELSE true END
  ), page AS (
    SELECT * FROM filtered ORDER BY created_at DESC,id
     LIMIT least((p_query->>'pageSize')::int,100) OFFSET (p_query->>'offset')::int
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'blocked', (SELECT count(*) FROM candidates WHERE markup > g.markup_max),
    'rows', coalesce(jsonb_agg(
      agent_public_unit(p.id,'agent',p.agent_base+p.markup) ||
      jsonb_build_object('retail',p.retail,'markup',p.markup,'markupMax',g.markup_max,'price_version',p.price_version)
      ORDER BY p.created_at DESC,p.id), '[]'::jsonb)
  ) INTO result FROM page p;
  RETURN result;
END $$;

-- 预览不落库。确认时按代理、设备的顺序串行核对资格、上限、门店价格及前次设置。
CREATE FUNCTION api_agent_markup(p_user jsonb, p_id uuid, p_markup numeric, p_commit boolean,
                                 p_version text, p_reason text, p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  g agents := agent_active(p_user);
  device units;
  old_value agent_markups;
  proposed numeric := stock_money(to_jsonb(p_markup));
  revision text;
BEGIN
  IF p_commit THEN
    SELECT * INTO g FROM agents WHERE user_id=(p_user->>'id')::uuid FOR UPDATE;
    IF NOT FOUND OR g.status <> 'active' THEN PERFORM stock_error('P0403','代理资格已变化'); END IF;
  END IF;
  SELECT * INTO device FROM units WHERE id=p_id FOR SHARE;
  IF NOT FOUND OR device.status <> 'in_stock' OR device.ownership <> 'own'
     OR device.share_flags->'shareAgent' IS DISTINCT FROM 'true'::jsonb THEN
    PERFORM stock_error('P0409','该设备当前不允许代理转发');
  END IF;
  SELECT * INTO old_value FROM agent_markups WHERE agent_id=g.user_id AND unit_id=p_id;
  revision := encode(sha256(convert_to(jsonb_build_array(
    g.user_id, g.version, g.markup_max, device.id, device.price_version, device.agent_base, device.retail,
    old_value.markup, extract(epoch FROM old_value.updated_at), proposed::numeric(14,2)
  )::text,'UTF8')),'hex');
  IF p_commit AND p_version IS DISTINCT FROM revision THEN
    PERFORM stock_error('P0409','价格或加价设置已变化，请重新核对');
  END IF;
  IF proposed IS NULL OR proposed<0 OR proposed>g.markup_max THEN
    PERFORM stock_error('P0400','加价不能超过上限');
  END IF;
  IF p_commit THEN
    IF nullif(btrim(p_reason),'') IS NULL OR char_length(p_reason)>100 THEN
      PERFORM stock_error('P0400','请确认加价后再保存');
    END IF;
    IF old_value.markup IS DISTINCT FROM proposed THEN
      INSERT INTO agent_markups(agent_id,unit_id,markup) VALUES(g.user_id,p_id,proposed)
        ON CONFLICT(agent_id,unit_id) DO UPDATE SET markup=excluded.markup, updated_at=clock_timestamp();
      PERFORM stock_audit(p_user,p_request_id,'代理设置加价',p_id::text,
        jsonb_build_object('markup',coalesce(old_value.markup,0)),
        jsonb_build_object('markup',proposed,'sharePrice',device.agent_base+proposed),p_reason);
    END IF;
  END IF;
  RETURN agent_public_unit(p_id,'agent',device.agent_base+proposed) || jsonb_build_object(
    'retail',device.retail,'markup',proposed,'markupMax',g.markup_max,
    'price_version',device.price_version,'revision',revision);
END $$;

-- 门店下调上限后保留原设置，要求代理主动核对；旧分享及历史订单仍按快照处理。
CREATE FUNCTION agent_check_new_share() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  owner_v uuid;
  max_v numeric;
BEGIN
  SELECT owner_id INTO owner_v FROM share_links WHERE id=NEW.share_id AND channel='agent';
  IF NOT FOUND THEN RETURN NEW; END IF;
  SELECT markup_max INTO max_v FROM agents WHERE user_id=owner_v AND status='active' FOR SHARE;
  IF NOT FOUND THEN PERFORM stock_error('P0403','代理资格已变化'); END IF;
  IF NEW.markup IS NULL OR NEW.markup<0 OR NEW.markup>max_v THEN
    PERFORM stock_error('P0409','加价已超过门店最新上限，请调整后重新分享');
  END IF;
  IF NOT EXISTS (SELECT FROM units WHERE id=NEW.unit_id AND ownership='own' AND status='in_stock'
                  AND share_flags->'shareAgent'='true'::jsonb AND price_version=NEW.price_version
                  AND agent_base+NEW.markup=NEW.price) THEN
    PERFORM stock_error('P0409','设备状态或价格变化，请重新选机');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_check_new_share BEFORE INSERT ON share_items
  FOR EACH ROW EXECUTE FUNCTION agent_check_new_share();

REVOKE ALL ON FUNCTION api_agent_inventory(jsonb,jsonb), api_agent_markup(jsonb,uuid,numeric,boolean,text,text,text),
  agent_check_new_share() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_agent_inventory(jsonb,jsonb), api_agent_markup(jsonb,uuid,numeric,boolean,text,text,text)
  TO service_role;
