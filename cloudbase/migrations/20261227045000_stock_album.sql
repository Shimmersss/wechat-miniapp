-- 编辑公开实拍。只替换当前设备 publicImages 引用，收货凭证、其他模板字段及底层文件保持原状。
CREATE FUNCTION api_stock_album(p_id uuid,p_data jsonb,p_user jsonb,p_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE
  device units;
  prev_ids uuid[];
  next_ids uuid[];
  revision text;
  editor uuid := (p_user->>'id')::uuid;
  why text;
  album jsonb;
BEGIN
  IF editor IS NULL OR nullif(p_user->>'staffNo','') IS NULL
      OR NOT coalesce(p_user->'permissions' ?& ARRAY['inventory:view','inbound:do'],false) THEN
    PERFORM stock_error('P0403','无权编辑设备实拍');
  END IF;
  IF p_data IS NULL THEN SELECT * INTO device FROM units WHERE id=p_id FOR SHARE;
  ELSE SELECT * INTO device FROM units WHERE id=p_id FOR UPDATE; END IF;
  IF NOT FOUND OR device.status='voided' THEN PERFORM stock_error('P0404','设备不存在或已删除'); END IF;
  IF device.status<>'in_stock' OR device.ownership<>'own' THEN
    PERFORM stock_error('P0409','只有在库可售的自有设备可以编辑实拍');
  END IF;
  SELECT coalesce(array_agg(uf.file_id ORDER BY uf.position),'{}'::uuid[]) INTO prev_ids
    FROM unit_files uf WHERE uf.unit_id=p_id AND uf.field_key='publicImages';
  revision:=encode(sha256(convert_to(jsonb_build_array(p_id,stock_restock_token(p_id),device.share_flags,prev_ids,
    (SELECT max(id) FROM audit_logs WHERE object_id=p_id::text AND action='更新设备实拍'))::text,'UTF8')),'hex');
  IF p_data IS NULL THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',f.id,'mime',f.mime,'scope',f.scope,'field_key','publicImages')
      ORDER BY key.pos),'[]') INTO album
    FROM unnest(prev_ids) WITH ORDINALITY AS key(id,pos) JOIN files f ON f.id=key.id WHERE f.scope='public';
    IF jsonb_array_length(album)<>cardinality(prev_ids) THEN
      PERFORM stock_error('P0409','相册内有非公开附件，请先核对设备资料');
    END IF;
    RETURN jsonb_build_object('version',revision,'attached',album,'flags',device.share_flags);
  END IF;

  IF p_data->>'version' IS DISTINCT FROM revision THEN
    PERFORM stock_error('P0409','设备实拍、状态或展示范围有变化，请重新核对');
  END IF;
  why:=stock_text(p_data->'reason','更新原因',200);
  IF jsonb_typeof(p_data->'fileIds') IS DISTINCT FROM 'array' OR jsonb_array_length(p_data->'fileIds')>9 THEN
    PERFORM stock_error('P0400','公开实拍最多九个文件');
  END IF;
  next_ids:=ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(p_data->'fileIds') WITH ORDINALITY ORDER BY ordinality);
  IF (SELECT count(DISTINCT id) FROM unnest(next_ids) id)<>cardinality(next_ids) THEN
    PERFORM stock_error('P0400','实拍中存在重复或无效文件');
  END IF;
  IF next_ids=prev_ids THEN RETURN jsonb_build_object('id',p_id,'updated',false); END IF;
  PERFORM 1 FROM files WHERE id=ANY(next_ids) ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT FROM unnest(next_ids) AS k(id) LEFT JOIN files f ON f.id=k.id
      WHERE f.scope IS DISTINCT FROM 'public' OR (f.mime NOT LIKE 'image/%' AND f.mime<>'video/mp4')
         OR (NOT k.id=ANY(prev_ids) AND (f.owner_id IS DISTINCT FROM editor OR f.upload_purpose IS DISTINCT FROM 'unit'))) THEN
    PERFORM stock_error('P0403','只能使用本设备原实拍或本人上传的公开设备照片和视频');
  END IF;
  DELETE FROM unit_files WHERE unit_id=p_id AND field_key='publicImages';
  INSERT INTO unit_files(unit_id,file_id,field_key,position)
    SELECT p_id,id,'publicImages',pos-1 FROM unnest(next_ids) WITH ORDINALITY AS key(id,pos);
  PERFORM stock_audit(p_user,p_request_id,'更新设备实拍',p_id::text,
    jsonb_build_object('count',cardinality(prev_ids)),jsonb_build_object('count',cardinality(next_ids)),why);
  RETURN jsonb_build_object('id',p_id,'updated',true);
EXCEPTION
  WHEN invalid_text_representation THEN PERFORM stock_error('P0400','实拍文件编号无效');
  WHEN deadlock_detected OR serialization_failure OR lock_not_available THEN PERFORM stock_error('P0409','相册正在更新，请刷新后核对');
END $$;
REVOKE ALL ON FUNCTION api_stock_album(uuid,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_stock_album(uuid,jsonb,jsonb,text) TO service_role;
