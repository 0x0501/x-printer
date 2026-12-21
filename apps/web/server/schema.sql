CREATE TABLE IF NOT EXISTS access_codes (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  enabled boolean NOT NULL,
  starts_at timestamptz NOT NULL,
  expires_at timestamptz CHECK (expires_at > starts_at)
);
CREATE TABLE IF NOT EXISTS devices (
  id text PRIMARY KEY,
  enabled boolean NOT NULL,
  printers jsonb NOT NULL,
  seen timestamptz
);
ALTER TABLE devices ALTER COLUMN seen DROP NOT NULL;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS token_hash text;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS token_version integer NOT NULL DEFAULT 0;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS remark text;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS client_id text;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
UPDATE devices SET remark=id, client_id=id WHERE remark IS NULL;
ALTER TABLE devices ALTER COLUMN remark SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS active_device_remarks ON devices(remark) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS device_token_hash ON devices(token_hash);
CREATE TABLE IF NOT EXISTS print_jobs (
  seq bigserial PRIMARY KEY,
  id text UNIQUE NOT NULL,
  access uuid NOT NULL REFERENCES access_codes(id),
  submission uuid UNIQUE NOT NULL,
  object_key text NOT NULL,
  sha256 text NOT NULL,
  settings jsonb NOT NULL,
  pages int NOT NULL CHECK (pages BETWEEN 1 AND 200),
  state text NOT NULL CHECK (state IN ('queued','leased','printing','review','completed','failed')),
  attempt int NOT NULL DEFAULT 0,
  lease uuid,
  deadline timestamptz,
  device_id text,
  printer text,
  detail text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS print_fifo ON print_jobs(seq) WHERE state IN ('queued','leased','printing','review');
ALTER TABLE print_jobs ADD COLUMN IF NOT EXISTS lease_limit timestamptz;
CREATE TABLE IF NOT EXISTS printers (
  id uuid PRIMARY KEY,
  device_id text NOT NULL REFERENCES devices(id),
  local_name text NOT NULL,
  name text NOT NULL DEFAULT '',
  enabled boolean NOT NULL DEFAULT false,
  ready boolean NOT NULL,
  color boolean NOT NULL,
  duplex boolean NOT NULL,
  seen timestamptz NOT NULL,
  timeout_seconds integer NOT NULL DEFAULT 45 CHECK (timeout_seconds BETWEEN 20 AND 3600),
  UNIQUE(device_id, local_name),
  CHECK (NOT enabled OR length(trim(name)) > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS public_printer_names ON printers(lower(name)) WHERE enabled;
DO $$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='devices' AND column_name='allowed') THEN
    UPDATE printers SET enabled=false FROM devices
      WHERE printers.device_id=devices.id AND printers.enabled AND NOT devices.allowed;
    ALTER TABLE devices DROP COLUMN allowed;
  END IF;
END $$;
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
UPDATE devices SET enabled=false WHERE token_hash IS NULL AND enabled;
UPDATE printers SET ready=false WHERE ready AND device_id IN (SELECT id FROM devices WHERE token_hash IS NULL);
ALTER TABLE access_codes ADD COLUMN IF NOT EXISTS printer_id uuid REFERENCES printers(id) ON DELETE RESTRICT;
ALTER TABLE access_codes ADD COLUMN IF NOT EXISTS color_mode text NOT NULL DEFAULT 'both' CHECK (color_mode IN ('both', 'mono', 'color'));
ALTER TABLE access_codes ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE print_jobs ADD COLUMN IF NOT EXISTS target uuid REFERENCES printers(id);
ALTER TABLE print_jobs ADD COLUMN IF NOT EXISTS destination text;
ALTER TABLE print_jobs ADD COLUMN IF NOT EXISTS client jsonb;
ALTER TABLE print_jobs ADD COLUMN IF NOT EXISTS finished_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS one_active_per_client ON print_jobs(device_id) WHERE state IN ('leased','printing','review');
DROP INDEX IF EXISTS single_active_job;
CREATE INDEX IF NOT EXISTS device_fifo ON print_jobs(device_id, seq) WHERE state IN ('queued','leased','printing','review');
