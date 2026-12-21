import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"

export { codes, devices, jobs, printers } from "./schema"

export function required(key: string) {
  const value = process.env[key]
  if (!value) throw new Error(`Missing ${key}`)
  return value
}

export const db = drizzle(postgres(required("DATABASE_URL"), { onnotice: () => {} }))
