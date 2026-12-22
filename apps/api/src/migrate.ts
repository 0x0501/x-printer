import { resolve } from "node:path"
import { drizzle } from "drizzle-orm/postgres-js"
import { migrate } from "drizzle-orm/postgres-js/migrator"
import postgres from "postgres"
import { databaseUrl } from "@/api/db"

export async function migrateDatabase(migrationsFolder = resolve(import.meta.dir, "../drizzle")) {
  const client = postgres(databaseUrl, { max: 1, onnotice: () => {} })
  try {
    await client`select pg_advisory_lock(hashtext('x-printer.migrations'))`
    await migrate(drizzle(client), { migrationsFolder })
  } finally {
    await client.end()
  }
}

if (import.meta.main) await migrateDatabase()
