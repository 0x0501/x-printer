import { resolve } from "node:path"
import { drizzle } from "drizzle-orm/postgres-js"
import { migrate } from "drizzle-orm/postgres-js/migrator"
import postgres from "postgres"
import { required } from "./db"

export async function migrateDatabase() {
  const client = postgres(required("DATABASE_URL"), { max: 1, onnotice: () => {} })
  try {
    await client`select pg_advisory_lock(hashtext('x-printer.migrations'))`
    await migrate(drizzle(client), { migrationsFolder: resolve(import.meta.dir, "../drizzle") })
  } finally {
    await client.end()
  }
}

if (import.meta.main) await migrateDatabase()
