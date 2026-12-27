import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { resolveDatabaseUrl } from "@/api/database-url"

export { apiKeys, codes, devices, diagnostics, jobEvents, jobs, pdfObjects, printers, uploads } from "@/api/schema"

export function required(key: string) {
  const value = process.env[key]
  if (!value) throw new Error(`Missing ${key}`)
  return value
}

export const databaseUrl = resolveDatabaseUrl(process.env)

export const db = drizzle(postgres(databaseUrl, { onnotice: () => {} }))
