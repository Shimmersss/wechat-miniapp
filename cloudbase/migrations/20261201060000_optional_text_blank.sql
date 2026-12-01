-- 选填文字（同行描述、顾客描述、内部备注等）只含空白或为 null 时按未填写处理。
-- 原先只认未传和空字符串，备注框里误输入空格时入库报“内部备注格式无效”，而设备编辑会先去空白，两处行为不一致。
-- 必填文字的校验与非空白内容的保存结果不变。
CREATE OR REPLACE FUNCTION public.stock_text(v jsonb, label text, maxlen integer, optional boolean DEFAULT false)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
AS $function$
BEGIN
 IF optional AND (v IS NULL OR jsonb_typeof(v)='null'
   OR (jsonb_typeof(v)='string' AND btrim(v#>>'{}', E' \t\r\n　')='')) THEN RETURN ''; END IF;
 IF jsonb_typeof(v) IS DISTINCT FROM 'string' OR length(trim(v#>>'{}')) NOT BETWEEN 1 AND maxlen THEN PERFORM stock_error('P0400',label||'格式无效'); END IF;
 RETURN trim(v#>>'{}');
END $function$;
