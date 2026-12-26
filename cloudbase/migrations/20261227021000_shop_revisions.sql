-- 忙时不能让每位访客每十秒排序全店的串码与价格。
-- 变更标记与业务一起提交。并发事务不排队更新同一行，保留彼此仍未提交的标记。
-- 新事务只归并自己看得见且没有被锁定的旧标记。倒序提交或回滚也不会丢失更新。
CREATE TABLE shop_revisions (
  peer boolean NOT NULL,
  change_id bigint NOT NULL,
  PRIMARY KEY (peer,change_id)
);
ALTER TABLE shop_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shop_revisions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE, UPDATE ON shop_revisions TO service_role;

CREATE FUNCTION shop_touch(p_peer boolean)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  current_id bigint := txid_current();
BEGIN
  IF EXISTS (SELECT FROM shop_revisions WHERE peer=p_peer AND change_id=current_id) THEN RETURN; END IF;
  DELETE FROM shop_revisions r WHERE r.peer=p_peer AND r.change_id IN
    (SELECT change_id FROM shop_revisions WHERE peer=p_peer FOR UPDATE SKIP LOCKED);
  INSERT INTO shop_revisions(peer,change_id) VALUES (p_peer,current_id);
END $$;

-- 其他渠道价格、供应商、成本、内部备注的单独变更不应刷新公开页面。
CREATE FUNCTION shop_unit_changed()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  peer_v boolean;
  flag_v text;
  old_visible boolean;
  new_visible boolean;
  audience text;
BEGIN
  FOREACH peer_v IN ARRAY ARRAY[false,true] LOOP
    flag_v := CASE WHEN peer_v THEN 'sharePeer' ELSE 'showInShop' END;
    audience := CASE WHEN peer_v THEN 'peer' ELSE 'customer' END;
    old_visible := TG_OP <> 'INSERT' AND OLD.status='in_stock' AND coalesce(OLD.share_flags->>flag_v='true',false);
    new_visible := TG_OP <> 'DELETE' AND NEW.status='in_stock' AND coalesce(NEW.share_flags->>flag_v='true',false);
    IF old_visible IS DISTINCT FROM new_visible THEN
      PERFORM shop_touch(peer_v);
    ELSIF old_visible AND new_visible THEN
      IF (OLD.model_id,OLD.condition_type,OLD.lot_id,OLD.created_at,OLD.template_snapshot,OLD.imei1,OLD.serial_no)
           IS DISTINCT FROM
         (NEW.model_id,NEW.condition_type,NEW.lot_id,NEW.created_at,NEW.template_snapshot,NEW.imei1,NEW.serial_no)
        OR (peer_v AND (OLD.wholesale,OLD.peer_desc) IS DISTINCT FROM (NEW.wholesale,NEW.peer_desc))
        OR (NOT peer_v AND (OLD.retail,OLD.customer_desc) IS DISTINCT FROM (NEW.retail,NEW.customer_desc))
        OR (OLD.attributes IS DISTINCT FROM NEW.attributes AND EXISTS (
          SELECT FROM jsonb_array_elements(NEW.template_snapshot->'fields') f
          WHERE f->'visibility' ? audience AND NOT (f->'visibility' ? 'internal')
            AND OLD.attributes->(f->>'key') IS DISTINCT FROM NEW.attributes->(f->>'key')
        )) THEN
        PERFORM shop_touch(peer_v);
      END IF;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER shop_unit_changed AFTER INSERT OR UPDATE OR DELETE ON units
FOR EACH ROW EXECUTE FUNCTION shop_unit_changed();

CREATE FUNCTION shop_touch_media(p_unit uuid, p_key text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  item record;
BEGIN
  SELECT share_flags,template_snapshot INTO item FROM units WHERE id=p_unit AND status='in_stock';
  IF NOT FOUND THEN RETURN; END IF;
  IF item.share_flags->>'showInShop'='true' AND
     (p_key='publicImages' OR shop_field_public(item.template_snapshot,p_key,'customer')) THEN
    PERFORM shop_touch(false);
  END IF;
  IF item.share_flags->>'sharePeer'='true' AND
     (p_key='publicImages' OR shop_field_public(item.template_snapshot,p_key,'peer')) THEN
    PERFORM shop_touch(true);
  END IF;
END $$;
CREATE FUNCTION shop_media_changed()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
BEGIN
  IF TG_TABLE_NAME='files' THEN
    PERFORM shop_touch_media(unit_id,field_key) FROM unit_files WHERE file_id=NEW.id;
  ELSE
    IF TG_OP <> 'INSERT' THEN PERFORM shop_touch_media(OLD.unit_id,OLD.field_key); END IF;
    IF TG_OP <> 'DELETE' THEN PERFORM shop_touch_media(NEW.unit_id,NEW.field_key); END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER shop_media_changed AFTER INSERT OR UPDATE OR DELETE ON unit_files
FOR EACH ROW EXECUTE FUNCTION shop_media_changed();
CREATE TRIGGER shop_poster_changed AFTER UPDATE OF poster_id,scope,sha256,mime ON files
FOR EACH ROW WHEN (OLD.scope='public' OR NEW.scope='public') EXECUTE FUNCTION shop_media_changed();
CREATE INDEX IF NOT EXISTS unit_files_by_file_id ON unit_files(file_id);

CREATE FUNCTION shop_catalog_changed()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
BEGIN
  PERFORM shop_touch(false);
  PERFORM shop_touch(true);
  RETURN NULL;
END $$;
CREATE TRIGGER shop_model_changed AFTER UPDATE OF name,brand,brand_label,category_id,series ON models
FOR EACH STATEMENT EXECUTE FUNCTION shop_catalog_changed();
CREATE TRIGGER shop_category_changed AFTER INSERT OR UPDATE OR DELETE ON categories
FOR EACH STATEMENT EXECUTE FUNCTION shop_catalog_changed();

CREATE OR REPLACE FUNCTION api_shop_stamp(p_peer boolean)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public AS $$
DECLARE stamp text;
BEGIN
  IF EXISTS (SELECT FROM agent_orders a JOIN agent_order_states s USING(request_id)
             WHERE s.status='locked' AND a.lock_expires_at<=now()) THEN
    PERFORM agent_release_expired();
  END IF;
  SELECT encode(sha256(convert_to(jsonb_build_array(p_peer,
    (SELECT version FROM shop_home_settings WHERE id='default'),
    (SELECT version FROM shop_sort_settings WHERE id='default'),
    (SELECT jsonb_agg(jsonb_build_array(p.unit_id,p.position) ORDER BY p.position,p.unit_id)
       FROM shop_pins p JOIN units u ON u.id=p.unit_id
       WHERE u.status='in_stock' AND u.share_flags->>(CASE WHEN p_peer THEN 'sharePeer' ELSE 'showInShop' END)='true'),
    (SELECT jsonb_agg(change_id ORDER BY change_id) FROM shop_revisions WHERE peer=p_peer)
  )::text,'UTF8')),'hex') INTO stamp;
  RETURN stamp;
END $$;

REVOKE ALL ON FUNCTION shop_touch(boolean),shop_unit_changed(),shop_touch_media(uuid,text),
  shop_media_changed(),shop_catalog_changed() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION shop_touch(boolean),shop_unit_changed(),shop_touch_media(uuid,text),
  shop_media_changed(),shop_catalog_changed() TO service_role;
