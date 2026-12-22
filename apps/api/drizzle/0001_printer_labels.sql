DO $$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='devices' AND column_name='allowed') THEN
    UPDATE printers SET enabled=false FROM devices
      WHERE printers.device_id=devices.id AND printers.enabled AND NOT devices.allowed;
    ALTER TABLE devices DROP COLUMN allowed;
  END IF;
END $$;
--> statement-breakpoint
WITH labels AS (
  SELECT printer.id, device.remark, printer.enabled,
    count(*) OVER station AS total, row_number() OVER (station ORDER BY printer.local_name) AS position
  FROM printers printer JOIN devices device ON device.id=printer.device_id
  WHERE device.deleted_at IS NULL
  WINDOW station AS (PARTITION BY printer.device_id)
), singles AS (
  SELECT * FROM labels WHERE total=1
)
UPDATE printers SET name=CASE WHEN labels.total=1 THEN labels.remark ELSE left(labels.remark, 72) || ' · ' || labels.position END,
  enabled=printers.enabled
    AND NOT EXISTS (SELECT FROM printers other WHERE other.enabled AND other.id<>labels.id AND lower(other.name)=lower(labels.remark))
    AND NOT EXISTS (SELECT FROM singles other WHERE other.enabled AND other.id<>labels.id AND lower(other.remark)=lower(labels.remark))
FROM labels WHERE printers.id=labels.id
  AND (printers.name='' OR (labels.total=1 AND printers.name<>labels.remark));
--> statement-breakpoint
UPDATE devices SET enabled=false WHERE token_hash IS NULL AND enabled;
--> statement-breakpoint
UPDATE printers SET ready=false WHERE ready AND device_id IN (SELECT id FROM devices WHERE token_hash IS NULL);
