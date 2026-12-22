import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"

export { codes, devices, diagnostics, jobs, printers } from "@/api/schema"

export function required(key: string) {
  const value = process.env[key]
  if (!value) throw new Error(`Missing ${key}`)
  return value
}

export const databaseUrl =
  process.env.DATABASE_URL ||
  `postgres://xprinter:${encodeURIComponent(required("POSTGRES_PASSWORD"))}@postgres:5432/xprinter`

export const db = drizzle(postgres(databaseUrl, { onnotice: () => {} }))
