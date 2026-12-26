-- 借还看板只传通常需要的设备摘要和联系方式尾号，按实际未还台数计算逾期。
CREATE FUNCTION public.loan_staff(u jsonb) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path=public AS $$
BEGIN
  IF nullif(u->>'staffNo','') IS NULL OR NOT coalesce(u->'permissions' ? 'loan:manage',false) THEN
    PERFORM stock_error('P0403','无权管理借还');
  END IF;
END $$;

CREATE FUNCTION public.api_loan_board(p_data jsonb,p_user jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public AS $$
DECLARE
  today_v date:=(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  day_v date:=(p_data->>'dueAt')::date; typ text:=nullif(p_data->>'type','');
  area text:=coalesce(nullif(p_data->>'status',''),'all');
  words text[]:=regexp_split_to_array(lower(coalesce(p_data->>'keyword','')),'[[:space:]]+');
  full_codes boolean:=stock_can(p_user,'fullImei');
  page_n int:=(p_data->>'page')::int; lim int:=(p_data->>'pageSize')::int; response jsonb;
BEGIN
  PERFORM loan_staff(p_user);
  WITH matched AS MATERIALIZED (
    SELECT o.id,o.no,o.type,o.counterparty,right(o.phone,4) phone_tail,o.due_date,o.created_at,s.updated_at,
      s.status,s.version,a.qty,a.outstanding,a.inspect,a.closed,o.due_date-today_v days_left
    FROM loan_orders o JOIN loan_states s ON s.order_id=o.id
    CROSS JOIN LATERAL (
      SELECT count(*) qty,count(*) FILTER(WHERE st.status='active') outstanding,
        count(*) FILTER(WHERE st.status='returned_recheck') inspect,
        count(*) FILTER(WHERE st.status='closed') closed
      FROM loan_items i JOIN loan_item_states st ON st.item_id=i.id WHERE i.order_id=o.id
    ) a
    WHERE s.status<>'voided' AND (typ IS NULL OR o.type=typ)
      AND NOT EXISTS(
        SELECT FROM unnest(words) w(word) WHERE word<>''
          AND strpos(lower(concat_ws(' ',o.no,o.counterparty,right(o.phone,4))),word)=0
          AND NOT EXISTS(
            SELECT FROM loan_items l WHERE l.order_id=o.id AND (
              strpos(lower(concat_ws(' ',l.snapshot->>'name',l.snapshot->>'storage',l.snapshot->>'color',l.unit_id::text)),word)>0
              OR full_codes AND (strpos(lower(l.snapshot->>'serialNo'),word)>0 OR strpos(l.snapshot->>'imei1',word)>0 OR strpos(l.snapshot->>'imei2',word)>0)
              OR NOT full_codes AND (right(l.snapshot->>'imei1',4)=word OR right(l.snapshot->>'imei2',4)=word
                OR length(l.snapshot->>'serialNo')>=6 AND lower(right(l.snapshot->>'serialNo',3))=word)
            )
          )
      )
  ), filtered AS (
    SELECT *,CASE WHEN outstanding>0 AND days_left<0 THEN 0 WHEN outstanding>0 AND days_left=0 THEN 1
      WHEN inspect>0 THEN 2 WHEN outstanding>0 THEN 3 ELSE 4 END urgency
    FROM matched WHERE (day_v IS NULL OR (outstanding>0 AND due_date=day_v)) AND CASE area
      WHEN 'active' THEN outstanding>0 WHEN 'overdue' THEN outstanding>0 AND days_left<0
      WHEN 'today' THEN outstanding>0 AND days_left=0 WHEN 'returned_recheck' THEN inspect>0
      WHEN 'closed' THEN status='closed' ELSE true END
  ), sliced AS (
    SELECT *,row_number() OVER w position FROM filtered
    WINDOW w AS (ORDER BY urgency,CASE WHEN outstanding>0 THEN due_date END,updated_at DESC,id)
    ORDER BY position LIMIT lim OFFSET (page_n-1)*lim
  )
  SELECT jsonb_build_object('page',page_n,'pageSize',lim,'today',today_v,'total',(SELECT count(*) FROM filtered),
    'counts',(SELECT jsonb_build_object('all',count(*),'active',count(*) FILTER(WHERE outstanding>0),
      'overdue',count(*) FILTER(WHERE outstanding>0 AND days_left<0),
      'today',count(*) FILTER(WHERE outstanding>0 AND days_left=0),
      'returned_recheck',count(*) FILTER(WHERE inspect>0),'closed',count(*) FILTER(WHERE status='closed'),
      'outgoing',coalesce(sum(outstanding) FILTER(WHERE type='loan_out'),0),
      'incoming',coalesce(sum(outstanding) FILTER(WHERE type='borrow_in'),0),
      'inspection',coalesce(sum(inspect),0),'late',coalesce(sum(outstanding) FILTER(WHERE days_left<0),0))
      FROM matched),
    'week',(SELECT jsonb_agg(jsonb_build_object('day',today_v+n,'orders',orders,'qty',qty) ORDER BY n)
      FROM generate_series(0,6) days(n) CROSS JOIN LATERAL (
        SELECT count(*) orders,coalesce(sum(outstanding),0) qty FROM matched WHERE outstanding>0 AND days_left=n
      ) x),
    'list',coalesce(jsonb_agg(jsonb_build_object('id',id,'no',no,'type',type,'counterparty',counterparty,'phoneTail',phone_tail,
      'dueAt',due_date,'daysLeft',days_left,'createdAt',created_at,'updatedAt',updated_at,'version',version,
      'status',CASE WHEN outstanding>0 AND days_left<0 THEN 'overdue' ELSE status END,'count',qty,
      'openCount',outstanding,'recheckCount',inspect,'closedCount',closed,
      'models',(SELECT jsonb_agg(jsonb_build_object('name',name,'count',num) ORDER BY num DESC,name) FROM (
        SELECT li.snapshot->>'name' name,count(*) num FROM loan_items li WHERE li.order_id=sliced.id
          GROUP BY li.snapshot->>'name' ORDER BY num DESC,name LIMIT 3
      ) names)
    ) ORDER BY position),'[]')) INTO response FROM sliced;
  RETURN response;
END $$;

REVOKE ALL ON FUNCTION loan_staff(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION loan_staff(jsonb) TO service_role;
REVOKE ALL ON FUNCTION api_loan_board(jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION api_loan_board(jsonb,jsonb) TO service_role;
