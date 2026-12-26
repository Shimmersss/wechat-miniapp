-- 历史合集保持原来的编号顺序。新合集按选中顺序展示，写入仍按设备编号拿锁。
ALTER TABLE share_items ADD COLUMN position smallint CHECK (position BETWEEN 1 AND 50);
CREATE INDEX visit_events_share_pv ON visit_events(share_id,visitor_hash) WHERE share_id IS NOT NULL AND type='pv';
CREATE INDEX customer_requests_by_share ON customer_requests(share_id) WHERE share_id IS NOT NULL;

-- 创建者的渠道权限发生变动时，历史页和打开分享要使用同一套规则。
CREATE FUNCTION share_authority(link share_links)
RETURNS text LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  actor users;
  member staff;
  profile roles;
BEGIN
  IF NOT link.active THEN RETURN 'revoked'; END IF;
  IF link.expires_at<=now() THEN RETURN 'expired'; END IF;
  SELECT * INTO actor FROM users WHERE id=link.owner_id;
  IF actor.status IS DISTINCT FROM 'active' THEN RETURN 'disabled'; END IF;
  IF link.owner_kind='staff' THEN
    SELECT * INTO member FROM staff WHERE user_id=actor.id;
    SELECT * INTO profile FROM roles WHERE role_key=member.role_key;
    IF member.status IS DISTINCT FROM 'active' OR (member.role_key<>'boss' AND
       NOT coalesce(profile.permissions ? 'share:do',false)) THEN RETURN 'denied'; END IF;
  END IF;
  IF link.channel='agent' AND (actor.role IS DISTINCT FROM 'agent' OR actor.agent_status IS DISTINCT FROM 'active'
     OR NOT EXISTS(SELECT FROM agents WHERE user_id=actor.id AND status='active')) THEN RETURN 'denied'; END IF;
  IF link.channel='peer' AND NOT coalesce(CASE WHEN link.owner_kind='staff' THEN member.role_key='boss'
      OR coalesce(profile.visible_fields ? 'wholesalePrice',member.role_key IN ('manager','sales'))
      ELSE actor.role='peer' END,false) THEN RETURN 'denied'; END IF;
  RETURN 'active';
END $$;

CREATE FUNCTION share_unit_state(channel_v text, status_v text, flags jsonb, version_v integer, snapshot_v integer)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY INVOKER AS $$
  SELECT CASE WHEN status_v IS DISTINCT FROM 'in_stock' OR
    flags->(CASE channel_v WHEN 'agent' THEN 'shareAgent' WHEN 'peer' THEN 'sharePeer' ELSE 'showInShop' END)
      IS DISTINCT FROM 'true'::jsonb THEN 'unavailable'
    WHEN version_v IS DISTINCT FROM snapshot_v THEN 'changed' ELSE 'active' END
$$;

-- 在同一个语句快照中核验权限、商品状态和价格，避免一边取资料一边发生改价。
CREATE OR REPLACE FUNCTION agent_share_resolve(sid text, u jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  link share_links;
  state_v text;
  rows_v jsonb;
  changed boolean;
  unavailable boolean;
BEGIN
  SELECT * INTO link FROM share_links WHERE id=sid;
  IF NOT FOUND THEN PERFORM stock_error('P0404','分享不存在或已撤销'); END IF;
  state_v:=share_authority(link);
  IF state_v='revoked' THEN PERFORM stock_error('P0404','分享不存在或已撤销'); END IF;
  IF state_v='expired' THEN PERFORM stock_error('P0410','分享已过期'); END IF;
  IF state_v='disabled' THEN PERFORM stock_error('P0410','分享人账号已停用'); END IF;
  IF state_v<>'active' THEN PERFORM stock_error('P0410','分享授权已变更'); END IF;
  IF link.channel='peer' AND NOT coalesce(u->>'role'='peer' OR (u->>'staffNo' IS NOT NULL AND
     u->'permissions' ? 'share:do' AND stock_can(u,'wholesalePrice')),false) THEN
    PERFORM stock_error('P0403','此分享仅供已授权同行查看');
  END IF;
  WITH items AS MATERIALIZED (
    SELECT i.unit_id,i.position,i.price,stock_mask_serial(un.serial_no) AS serial,
           share_unit_state(link.channel,un.status,un.share_flags,un.price_version,i.price_version) AS state
      FROM share_items i LEFT JOIN units un ON un.id=i.unit_id WHERE i.share_id=sid
  )
  SELECT bool_or(state='unavailable'),bool_or(state='changed'),
         jsonb_agg(agent_public_unit(unit_id,link.channel,price)||jsonb_build_object('serial_masked',serial)
                   ORDER BY position NULLS LAST,unit_id) FILTER (WHERE state='active')
    INTO unavailable,changed,rows_v FROM items;
  IF unavailable THEN PERFORM stock_error('P0410','分享中的设备已下架或不可售'); END IF;
  IF changed THEN PERFORM stock_error('P0410','商品价格已变化，请重新分享'); END IF;
  IF rows_v IS NULL THEN PERFORM stock_error('P0404','分享暂无商品'); END IF;
  RETURN jsonb_build_object('link',to_jsonb(link),'units',rows_v);
END $$;

CREATE FUNCTION api_share_create(p_user jsonb,p_data jsonb,p_config jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  actor uuid:=(p_user->>'id')::uuid;
  sid text:=p_config->>'shareId';
  channel_v text:=p_data->>'channel';
  hours_v numeric:=(p_config->>'shareHours')::numeric;
  deadline timestamptz:=now()+hours_v*interval '1 hour';
  ids uuid[]:=ARRAY(SELECT v::uuid FROM jsonb_array_elements_text(p_data->'unitIds') v);
  selected record;
  amount numeric;
  addition numeric;
  n integer:=0;
BEGIN
  IF actor IS NULL THEN PERFORM stock_error('P0401','请先登录'); END IF;
  IF hours_v IS NULL OR hours_v NOT BETWEEN 1 AND 720 OR sid IS NULL OR sid !~ '^[A-Za-z0-9_-]{16}$' THEN
    PERFORM stock_error('P0503','分享配置无效');
  END IF;
  IF channel_v IS NULL OR channel_v NOT IN ('customer','peer','agent') OR cardinality(ids) NOT BETWEEN 1 AND 50
     OR cardinality(ids)<>(SELECT count(DISTINCT id) FROM unnest(ids) id) THEN
    PERFORM stock_error('P0400','请选择分享渠道和1～50台不同的设备');
  END IF;
  IF p_user->>'staffNo' IS NOT NULL AND NOT coalesce(p_user->'permissions' ? 'share:do',false) THEN
    PERFORM stock_error('P0403','无分享权限');
  END IF;
  IF channel_v='peer' AND NOT coalesce(p_user->>'role'='peer' OR
     (p_user->>'staffNo' IS NOT NULL AND stock_can(p_user,'wholesalePrice')),false) THEN
    PERFORM stock_error('P0403','无同行分享权限');
  END IF;
  PERFORM agent_release_expired_units(ids);
  IF channel_v='agent' THEN
    PERFORM agent_active(p_user);
    PERFORM 1 FROM agents WHERE user_id=actor AND status='active' FOR SHARE;
    IF NOT FOUND THEN PERFORM stock_error('P0403','代理资格已变化'); END IF;
  END IF;
  INSERT INTO share_links(id,owner_id,owner_kind,channel,expires_at) VALUES(sid,actor,
     CASE WHEN p_user->>'staffNo' IS NOT NULL THEN 'staff' WHEN p_user->>'role' IN ('peer','agent')
       THEN p_user->>'role' ELSE 'customer' END,channel_v,deadline);
  FOR selected IN SELECT u.*,s.ord FROM unnest(ids) WITH ORDINALITY s(id,ord) JOIN units u ON u.id=s.id
                   ORDER BY u.id FOR SHARE OF u LOOP
    n:=n+1;
    IF share_unit_state(channel_v,selected.status,selected.share_flags,selected.price_version,selected.price_version)<>'active'
       THEN PERFORM stock_error('P0409','所选设备不可对外分享'); END IF;
    IF p_data ? 'versions' AND (p_data->'versions'->>((selected.ord-1)::int))::int IS DISTINCT FROM selected.price_version
       THEN PERFORM stock_error('P0409','价格已变化，请核对后重新生成分享'); END IF;
    addition:=NULL;
    amount:=CASE channel_v WHEN 'peer' THEN selected.wholesale ELSE selected.retail END;
    IF channel_v='agent' THEN
      addition:=coalesce((SELECT markup FROM agent_markups WHERE agent_id=actor AND unit_id=selected.id),0);
      amount:=selected.agent_base+addition;
    END IF;
    INSERT INTO share_items(share_id,unit_id,position,price_version,price,markup)
      VALUES(sid,selected.id,selected.ord,selected.price_version,amount,addition);
  END LOOP;
  IF n<>cardinality(ids) THEN PERFORM stock_error('P0409','所选设备不可对外分享'); END IF;
  PERFORM stock_audit(p_user,p_request_id,'生成商品分享',sid,NULL,
    jsonb_build_object('channel',channel_v,'unitIds',ids,'expiresAt',deadline));
  RETURN agent_share_resolve(sid,p_user);
END $$;

-- 员工在选机前看到对应渠道实际允许的现货，仅精确匹配完整串码，卡片仍按公开口径裁剪。
CREATE FUNCTION api_share_candidates(p_user jsonb,p_query jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  channel_v text:=p_query->>'channel';
  flag_v text:=CASE channel_v WHEN 'peer' THEN 'sharePeer' ELSE 'showInShop' END;
  terms text[]:=regexp_split_to_array(lower(nullif(btrim(p_query->>'keyword'),'')), '[[:space:]]+');
  code text:=nullif(btrim(p_query->>'keyword'),'');
  ids uuid[]:=CASE WHEN p_query ? 'ids' THEN ARRAY(SELECT v::uuid FROM jsonb_array_elements_text(p_query->'ids') v) END;
  result jsonb;
BEGIN
  IF p_user->>'id' IS NULL THEN PERFORM stock_error('P0401','请先登录'); END IF;
  IF p_user->>'staffNo' IS NULL OR NOT coalesce(p_user->'permissions' ? 'share:do',false) THEN
    PERFORM stock_error('P0403','无门店分享权限');
  END IF;
  IF channel_v IS NULL OR channel_v NOT IN ('customer','peer') OR cardinality(ids)>50 THEN
    PERFORM stock_error('P0400','请选择有效分享范围');
  END IF;
  IF channel_v='peer' AND NOT stock_can(p_user,'wholesalePrice') THEN PERFORM stock_error('P0403','无同行分享权限'); END IF;
  IF ids IS NOT NULL THEN PERFORM agent_release_expired_units(ids); ELSE PERFORM agent_release_expired(); END IF;
  WITH candidates AS MATERIALIZED (
    SELECT u.id,u.created_at,u.price_version,stock_mask_serial(u.serial_no) AS serial,
      CASE channel_v WHEN 'peer' THEN u.wholesale ELSE u.retail END AS amount
      FROM units u JOIN models m ON m.id=u.model_id
     WHERE u.status='in_stock' AND u.share_flags->flag_v='true'::jsonb AND (ids IS NULL OR u.id=ANY(ids))
       AND (code IS NULL OR u.id::text=lower(code)
         OR (p_user->'permissions' ? 'inventory:view' AND (u.imei1=code OR u.imei2=code OR u.serial_no=upper(code)))
         OR NOT EXISTS (SELECT FROM unnest(terms) word
              WHERE strpos(lower(concat_ws(' ',m.name,m.brand,m.brand_label)),word)=0
                AND NOT EXISTS (
                  SELECT FROM jsonb_array_elements(u.template_snapshot->'fields') f
                   WHERE f->>'key' IN ('storage','ram','color','grade') AND f->'visibility' ? channel_v
                     AND NOT (f->'visibility' ? 'internal') AND strpos(lower(u.attributes->>(f->>'key')),word)>0)))
  ), page AS (
    SELECT * FROM candidates ORDER BY array_position(ids,id),created_at DESC,id
      LIMIT least((p_query->>'pageSize')::int,100) OFFSET (p_query->>'offset')::int
  )
  SELECT jsonb_build_object('total',(SELECT count(*) FROM candidates),
    'rows',coalesce(jsonb_agg(agent_public_unit(id,channel_v,amount) ||
      jsonb_build_object('version',price_version,'serial_masked',serial)
      ORDER BY array_position(ids,id),created_at DESC,id),'[]')) INTO result FROM page;
  RETURN result;
END $$;

-- 仅列出当前身份生成的链接，不跨员工登录与个人会话。统计去重访客，不交付访问者标识或联系方式。
CREATE FUNCTION api_share_history(p_user jsonb,p_query jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  actor uuid:=(p_user->>'id')::uuid;
  kind_v text:=CASE WHEN p_user->>'staffNo' IS NOT NULL THEN 'staff' ELSE p_user->>'role' END;
  term text:=lower(nullif(btrim(p_query->>'keyword'),''));
  scope_v text:=coalesce(p_query->>'scope','');
  result jsonb;
BEGIN
  IF actor IS NULL THEN PERFORM stock_error('P0401','请先登录'); END IF;
  IF kind_v='staff' AND NOT coalesce(p_user->'permissions' ? 'share:do',false) THEN
    PERFORM stock_error('P0403','无门店分享权限');
  END IF;
  PERFORM agent_release_expired();
  WITH owned AS MATERIALIZED (
    SELECT l.*,share_authority(l) authority FROM share_links l WHERE l.owner_id=actor
      AND (l.owner_kind=kind_v OR (kind_v IN ('customer','agent','peer') AND l.owner_kind<>'staff'))
      AND (nullif(p_query->>'channel','') IS NULL OR l.channel=p_query->>'channel')
  ), items AS (
    SELECT l.id, l.channel, l.created_at, l.expires_at, l.authority,
           i.unit_id, i.position, m.name,
           share_unit_state(l.channel,u.status,u.share_flags,u.price_version,i.price_version) AS state
      FROM owned l JOIN share_items i ON i.share_id=l.id LEFT JOIN units u ON u.id=i.unit_id LEFT JOIN models m ON m.id=u.model_id
  ), grouped AS (
    SELECT id,channel,created_at,expires_at,count(*) AS amount,
           CASE WHEN authority<>'active' THEN authority WHEN bool_or(state='unavailable') THEN 'unavailable'
                WHEN bool_or(state='changed') THEN 'changed' ELSE 'active' END AS state,
           (array_agg(name ORDER BY position NULLS LAST,unit_id)
              FILTER (WHERE state<>'unavailable' AND authority NOT IN ('denied','disabled')
                      AND (channel<>'peer' OR stock_can(p_user,'wholesalePrice'))))[1:3] AS names
      FROM items GROUP BY id,channel,created_at,expires_at,authority
      HAVING term IS NULL OR strpos(lower(id),term)>0 OR
        bool_or(state<>'unavailable' AND authority NOT IN ('denied','disabled')
          AND (channel<>'peer' OR stock_can(p_user,'wholesalePrice')) AND strpos(lower(name),term)>0)
  ), matched AS (
    SELECT * FROM grouped WHERE scope_v='' OR (state='active')=(scope_v='active')
  ), page AS (
    SELECT * FROM matched ORDER BY created_at DESC,id
      LIMIT least((p_query->>'pageSize')::int,100) OFFSET (p_query->>'offset')::int
  )
  SELECT jsonb_build_object('total',(SELECT count(*) FROM matched),'serverTime',now(),
    'counts',(SELECT jsonb_build_object('all',count(*),'active',count(*) FILTER (WHERE state='active'),
       'inactive',count(*) FILTER (WHERE state<>'active')) FROM grouped),
    'list',coalesce(jsonb_agg(jsonb_build_object(
      'id',p.id,'channel',p.channel,'state',p.state,'count',p.amount,'names',coalesce(p.names,'{}'),
      'createdAt',p.created_at,'expireAt',p.expires_at,'visitors',v.visitors,'views',v.views,'requests',c.requests,
      'canRevoke',p.state<>'revoked' AND p.expires_at>now()
    ) ORDER BY p.created_at DESC,p.id),'[]')) INTO result
  FROM page p
  CROSS JOIN LATERAL (SELECT count(DISTINCT visitor_hash) visitors,count(*) AS views
    FROM visit_events WHERE share_id=p.id AND share_owner_id=actor AND type='pv') v
  CROSS JOIN LATERAL (SELECT count(*) requests FROM customer_requests WHERE share_id=p.id AND share_owner_id=actor) c;
  RETURN result;
END $$;

-- 重复撤销只记录一次。员工的分享需以本人的员工会话撤销。
CREATE FUNCTION api_share_revoke(p_user jsonb,p_id text,p_reason text,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE link share_links;
BEGIN
  IF p_user->>'id' IS NULL THEN PERFORM stock_error('P0401','请先登录'); END IF;
  SELECT * INTO link FROM share_links WHERE id=p_id AND owner_id=(p_user->>'id')::uuid
    AND ((owner_kind='staff')=(p_user->>'staffNo' IS NOT NULL)) FOR UPDATE;
  IF NOT FOUND THEN PERFORM stock_error('P0404','分享不存在'); END IF;
  IF link.active THEN
    UPDATE share_links SET active=false WHERE id=p_id;
    PERFORM stock_audit(p_user,p_request_id,'撤销商品分享',p_id,NULL,NULL,p_reason);
  END IF;
  RETURN '{"revoked":true}';
END $$;

REVOKE ALL ON FUNCTION share_authority(share_links),share_unit_state(text,text,jsonb,integer,integer),
  agent_share_resolve(text,jsonb),api_share_create(jsonb,jsonb,jsonb,text),api_share_candidates(jsonb,jsonb),
  api_share_history(jsonb,jsonb),api_share_revoke(jsonb,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION share_authority(share_links),share_unit_state(text,text,jsonb,integer,integer),
  agent_share_resolve(text,jsonb),api_share_create(jsonb,jsonb,jsonb,text),api_share_candidates(jsonb,jsonb),
  api_share_history(jsonb,jsonb),api_share_revoke(jsonb,text,text,text) TO service_role;
