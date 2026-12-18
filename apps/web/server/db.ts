import { drizzle } from "drizzle-orm/postgres-js"
import { fileURLToPath } from "node:url"
import { bigserial, boolean, integer, jsonb, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core"
import postgres from "postgres"
import type { ColorMode, JobClient, JobState, Printer, Settings } from "../domain"

export function required(key: string) {
  const value = process.env[key]
  if (!value) throw new Error(`Missing ${key}`)
  return value
}

const client = postgres(required("DATABASE_URL"), { onnotice: () => {} })
export const db = drizzle(client)
const instant = (name: string) => timestamp(name, { withTimezone: true })
export const devices = pgTable("devices", {
  id: text().primaryKey(),
  remark: text().notNull(),
  clientId: text("client_id"),
  allowed: boolean().notNull().default(true),
  deletedAt: instant("deleted_at"),
  tokenHash: text("token_hash").unique(),
  tokenVersion: integer("token_version").notNull().default(0),
  enabled: boolean().notNull(),
  printers: jsonb().$type<Printer[]>().notNull(),
  seen: instant("seen")
})
export const printers = pgTable("printers", {
  id: uuid().primaryKey(),
  deviceId: text("device_id").notNull(),
  localName: text("local_name").notNull(),
  name: text().notNull().default(""),
  enabled: boolean().notNull().default(false),
  ready: boolean().notNull(),
  color: boolean().notNull(),
  duplex: boolean().notNull(),
  seen: instant("seen").notNull(),
  timeoutSeconds: integer("timeout_seconds").notNull().default(45)
}, table => [unique().on(table.deviceId, table.localName)])
export const codes = pgTable("access_codes", {
  id: uuid().primaryKey(),
  name: text().notNull(),
  enabled: boolean().notNull(),
  startsAt: instant("starts_at").notNull(),
  expiresAt: instant("expires_at"),
  deletedAt: instant("deleted_at"),
  printerId: uuid("printer_id").references(() => printers.id, { onDelete: "restrict" }),
  colorMode: text("color_mode").$type<ColorMode>().notNull().default("both")
})
export const jobs = pgTable("print_jobs", {
  seq: bigserial({ mode: "number" }).primaryKey(),
  id: text().notNull().unique(),
  access: uuid().notNull().references(() => codes.id),
  submission: uuid().notNull().unique(),
  objectKey: text("object_key").notNull(),
  sha256: text().notNull(),
  settings: jsonb().$type<Settings>().notNull(),
  pages: integer().notNull(),
  state: text().$type<JobState>().notNull(),
  attempt: integer().notNull().default(0),
  lease: uuid(),
  deadline: instant("deadline"),
  leaseLimit: instant("lease_limit"),
  deviceId: text("device_id"),
  printer: text(),
  target: uuid(),
  destination: text(),
  detail: text(),
  client: jsonb().$type<JobClient>(),
  finishedAt: instant("finished_at"),
  createdAt: instant("created_at").notNull().defaultNow()
})

export async function migrate() {
  await client.file(fileURLToPath(new URL("./schema.sql", import.meta.url)))
}
