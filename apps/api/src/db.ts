import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"

export { codes, devices, diagnostics, jobs, printers } from "@/api/schema"

export function required(key: string) {
  const value = process.env[key]
  if (!value) throw new Error(`Missing ${key}`)
  return value
}

export const databaseUrl = required("DATABASE_URL")

export const db = drizzle(postgres(databaseUrl, { onnotice: () => {} }))
