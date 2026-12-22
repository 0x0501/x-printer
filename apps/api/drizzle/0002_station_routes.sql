DO $$
BEGIN
  IF (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND data_type = 'uuid' AND is_nullable = 'NO'
      AND (table_name, column_name) IN (('devices', 'id'), ('printers', 'device_id'), ('print_jobs', 'device_id'))
  ) = 3
    AND EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'print_jobs'::regclass AND conname = 'print_jobs_device_fkey')
    AND EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'printers'::regclass AND conname = 'printer_name_required')
  THEN
    RETURN;
  END IF;

  LOCK TABLE devices, printers, print_jobs IN ACCESS EXCLUSIVE MODE;

  UPDATE printers AS printer
  SET name = coalesce(nullif(trim(device.remark), ''), printer.local_name)
  FROM devices AS device
  WHERE printer.device_id = device.id AND trim(printer.name) = '';

  UPDATE print_jobs AS job
  SET target = printer.id
  FROM printers AS printer
  WHERE job.target IS NULL AND job.device_id = printer.device_id AND job.printer = printer.local_name;

  UPDATE print_jobs AS job
  SET device_id = coalesce(job.device_id, printer.device_id),
      printer = coalesce(job.printer, printer.local_name),
      destination = coalesce(job.destination, printer.name)
  FROM printers AS printer
  WHERE job.target = printer.id AND (job.device_id IS NULL OR job.printer IS NULL OR job.destination IS NULL);

  IF EXISTS (
    SELECT FROM print_jobs AS job
    LEFT JOIN printers AS printer ON printer.id = job.target
    WHERE printer.id IS NULL OR job.device_id IS DISTINCT FROM printer.device_id
  ) THEN
    RAISE EXCEPTION 'Cannot determine the original printer for one or more jobs'
      USING HINT = 'Check print_jobs.target, device_id and printer before retrying the migration.';
  END IF;

  UPDATE print_jobs SET client = '{"device":null,"ip":null,"timeZone":null,"region":null,"locale":null,"mac":null,"userAgent":null}'
  WHERE client IS NULL;
  UPDATE devices SET token_version = 1 WHERE token_version < 1;

  ALTER TABLE printers DROP CONSTRAINT printers_device_id_fkey, DROP CONSTRAINT printers_check;

  WITH replacements AS MATERIALIZED (
    SELECT id, gen_random_uuid()::text AS new_id FROM devices WHERE NOT pg_input_is_valid(id, 'uuid')
  ), remap_printers AS (
    UPDATE printers SET device_id = replacements.new_id FROM replacements WHERE printers.device_id = replacements.id
  ), remap_jobs AS (
    UPDATE print_jobs SET device_id = replacements.new_id FROM replacements WHERE print_jobs.device_id = replacements.id
  )
  UPDATE devices SET id = replacements.new_id FROM replacements WHERE devices.id = replacements.id;

  ALTER TABLE devices
    ALTER COLUMN id TYPE uuid USING id::uuid,
    ALTER COLUMN token_version SET DEFAULT 1,
    DROP COLUMN enabled,
    DROP COLUMN printers;
  ALTER TABLE printers
    ALTER COLUMN device_id TYPE uuid USING device_id::uuid,
    ALTER COLUMN name DROP DEFAULT,
    ADD CONSTRAINT printer_name_required CHECK (length(trim(name)) > 0),
    ADD CONSTRAINT printers_device_id_fkey FOREIGN KEY (device_id) REFERENCES devices(id);
  ALTER TABLE print_jobs
    ALTER COLUMN device_id TYPE uuid USING device_id::uuid,
    ALTER COLUMN device_id SET NOT NULL,
    ALTER COLUMN printer SET NOT NULL,
    ALTER COLUMN target SET NOT NULL,
    ALTER COLUMN destination SET NOT NULL,
    ALTER COLUMN client SET NOT NULL,
    ADD CONSTRAINT print_jobs_device_fkey FOREIGN KEY (device_id) REFERENCES devices(id);
END $$;
