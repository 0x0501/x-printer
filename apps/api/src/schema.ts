import { sql } from "drizzle-orm"
import {
  bigserial,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid
} from "drizzle-orm/pg-core"
import type {
  ApiKey,
  ColorMode,
  Diagnostic,
  JobClient,
  JobEvent,
  JobState,
  QueueRemoval,
  Settings,
  WindowsQueue,
  printerFaults
} from "@x-printer/shared"

const instant = (name: string) => timestamp(name, { withTimezone: true })

export const installation = pgTable(
  "installation",
  {
    singleton: boolean().primaryKey().default(true),
    setupCode: uuid("setup_code")
  },
  table => [check("single_installation", sql`${table.singleton}`)]
)

export const devices = pgTable(
  "devices",
  {
    id: uuid().primaryKey(),
    remark: text().notNull(),
    clientId: text("client_id"),
    deletedAt: instant("deleted_at"),
    tokenHash: text("token_hash"),
    tokenVersion: integer("token_version").notNull().default(1),
    seen: instant("seen")
  },
  table => [
    uniqueIndex("active_device_remarks")
      .on(table.remark)
      .where(sql`${table.deletedAt} is null`),
    uniqueIndex("device_token_hash").on(table.tokenHash)
  ]
)

export const printers = pgTable(
  "printers",
  {
    id: uuid().primaryKey(),
    deviceId: uuid("device_id").notNull(),
    localName: text("local_name").notNull(),
    name: text().notNull(),
    enabled: boolean().notNull().default(false),
    ready: boolean().notNull(),
    fault: text().$type<(typeof printerFaults)[number]>(),
    windows: jsonb().$type<WindowsQueue>(),
    removal: jsonb().$type<QueueRemoval>(),
    color: boolean().notNull(),
    duplex: boolean().notNull(),
    seen: instant("seen").notNull(),
    timeoutSeconds: integer("timeout_seconds").notNull().default(45)
  },
  table => [
    foreignKey({ name: "printers_device_id_fkey", columns: [table.deviceId], foreignColumns: [devices.id] }),
    unique("printers_device_id_local_name_key").on(table.deviceId, table.localName),
    uniqueIndex("public_printer_names")
      .on(sql`lower(${table.name})`)
      .where(sql`${table.enabled}`),
    check("printers_timeout_seconds_check", sql`${table.timeoutSeconds} between 20 and 3600`),
    check("printer_name_required", sql`length(trim(${table.name})) > 0`)
  ]
)

export const codes = pgTable(
  "access_codes",
  {
    id: uuid().primaryKey(),
    name: text().notNull(),
    enabled: boolean().notNull(),
    startsAt: instant("starts_at").notNull(),
    expiresAt: instant("expires_at"),
    deletedAt: instant("deleted_at"),
    printerId: uuid("printer_id"),
    colorMode: text("color_mode").$type<ColorMode>().notNull().default("both")
  },
  table => [
    foreignKey({
      name: "access_codes_printer_id_fkey",
      columns: [table.printerId],
      foreignColumns: [printers.id]
    }).onDelete("restrict"),
    check("access_codes_check", sql`${table.expiresAt} > ${table.startsAt}`),
    check("access_codes_color_mode_check", sql`${table.colorMode} in ('both', 'mono', 'color')`)
  ]
)

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid().primaryKey(),
    protocol: text().$type<ApiKey["protocol"]>().notNull(),
    name: text().notNull(),
    tokenHash: text("token_hash").unique(),
    suffix: text().notNull(),
    enabled: boolean().notNull(),
    printerIds: uuid("printer_ids").array(),
    startsAt: instant("starts_at").notNull(),
    expiresAt: instant("expires_at")
  },
  table => [
    check("api_key_protocol", sql`${table.protocol} in ('http', 'mcp')`),
    check("api_key_validity", sql`${table.expiresAt} > ${table.startsAt}`),
    check("api_key_printers", sql`cardinality(${table.printerIds}) > 0`)
  ]
)

export const pdfObjects = pgTable("pdf_objects", {
  objectKey: text("object_key").primaryKey(),
  sha256: text().unique()
})

export const uploads = pgTable(
  "api_uploads",
  {
    id: uuid().primaryKey(),
    fileName: text("file_name"),
    objectKey: text("object_key").notNull(),
    createdAt: instant("created_at").notNull().defaultNow(),
    apiKeyId: uuid("api_key_id")
      .notNull()
      .references(() => apiKeys.id),
    bytes: integer().notNull(),
    pages: integer().notNull(),
    expiresAt: instant("expires_at")
      .notNull()
      .default(sql`now() + interval '24 hours'`)
  },
  table => [index("upload_expiry").on(table.expiresAt), index("upload_object_key").on(table.objectKey)]
)

export const jobs = pgTable(
  "print_jobs",
  {
    seq: bigserial({ mode: "number" }).primaryKey(),
    id: text().notNull().unique("print_jobs_id_key"),
    access: uuid(),
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id),
    submission: uuid().notNull().unique("print_jobs_submission_key"),
    requestId: uuid("request_id"),
    requestHash: text("request_hash"),
    objectKey: text("object_key").notNull(),
    fileName: text("file_name"),
    fileDeletedAt: instant("file_deleted_at"),
    frontKey: text("front_key"),
    backKey: text("back_key"),
    backSide: boolean("back_side").notNull().default(false),
    sha256: text().notNull(),
    settings: jsonb().$type<Settings>().notNull(),
    pages: integer().notNull(),
    state: text().$type<JobState>().notNull(),
    attempt: integer().notNull().default(0),
    failures: integer().notNull().default(0),
    reprint: integer().notNull().default(0),
    lease: uuid(),
    deadline: instant("deadline"),
    leaseLimit: instant("lease_limit"),
    deviceId: uuid("device_id").notNull(),
    printer: text().notNull(),
    target: uuid().notNull(),
    destination: text().notNull(),
    detail: text(),
    client: jsonb().$type<JobClient>().notNull(),
    finishedAt: instant("finished_at"),
    createdAt: instant("created_at").notNull().defaultNow()
  },
  table => [
    foreignKey({ name: "print_jobs_access_fkey", columns: [table.access], foreignColumns: [codes.id] }),
    check("print_jobs_owner", sql`num_nonnulls(${table.access}, ${table.apiKeyId}) = 1`),
    unique("print_jobs_api_request_key").on(table.apiKeyId, table.requestId),
    index("job_object_key").on(table.objectKey),
    index("job_front_key")
      .on(table.frontKey)
      .where(sql`${table.frontKey} is not null`),
    index("job_back_key")
      .on(table.backKey)
      .where(sql`${table.backKey} is not null`),
    check(
      "print_jobs_passes",
      sql`
      (${table.frontKey} is null) = (${table.backKey} is null)
      and (not ${table.backSide} or ${table.backKey} is not null)
      and (${table.state} <> 'awaiting_reload' or (${table.frontKey} is not null and not ${table.backSide}))
    `
    ),
    index("api_job_history")
      .on(table.apiKeyId, table.seq)
      .where(sql`${table.apiKeyId} is not null`),
    foreignKey({ name: "print_jobs_device_fkey", columns: [table.deviceId], foreignColumns: [devices.id] }),
    foreignKey({ name: "print_jobs_target_fkey", columns: [table.target], foreignColumns: [printers.id] }),
    check("print_jobs_pages_check", sql`${table.pages} between 1 and 200`),
    check(
      "print_jobs_state_check",
      sql`${table.state} in ('queued','leased','printing','review','awaiting_reload','completed','failed','cancelled')`
    ),
    index("print_fifo")
      .on(table.seq)
      .where(sql`${table.state} in ('queued','leased','printing','review','awaiting_reload')`),
    index("device_fifo")
      .on(table.deviceId, table.seq)
      .where(sql`${table.state} in ('queued','leased','printing','review','awaiting_reload')`),
    index("printer_fifo")
      .on(table.target, table.seq)
      .where(sql`${table.state} in ('queued','leased','printing','review','awaiting_reload')`),
    uniqueIndex("one_active_per_printer")
      .on(table.target)
      .where(sql`${table.state} in ('leased','printing','review','awaiting_reload')`)
  ]
)

export const jobEvents = pgTable(
  "job_events",
  {
    seq: bigserial({ mode: "number" }).primaryKey(),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    state: text().$type<JobState>().notNull(),
    attempt: integer().notNull(),
    source: text().$type<JobEvent["source"]>().notNull(),
    reason: text().$type<JobEvent["reason"]>(),
    at: instant("at")
      .notNull()
      .default(sql`clock_timestamp()`)
  },
  table => [index("job_event_history").on(table.jobId, table.seq)]
)

export const diagnostics = pgTable(
  "device_diagnostics",
  {
    deviceId: uuid("device_id")
      .notNull()
      .references(() => devices.id),
    eventId: text("event_id").notNull(),
    code: text().$type<Diagnostic["code"]>().notNull(),
    ip: text(),
    localIp: text("local_ip"),
    mac: text(),
    job: text(),
    status: integer(),
    detail: text(),
    occurredAt: instant("occurred_at").notNull(),
    receivedAt: instant("received_at").notNull().defaultNow()
  },
  table => [
    unique("device_event_key").on(table.deviceId, table.eventId),
    index("diagnostic_received").on(table.receivedAt),
    index("device_received").on(table.deviceId, table.receivedAt)
  ]
)
