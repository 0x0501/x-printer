import { defineConfig } from "drizzle-kit"
import { resolveDatabaseUrl } from "@/api/database-url"

export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/schema.ts", "./src/auth-schema.ts"],
  out: "./drizzle",
  dbCredentials:
    process.env.DATABASE_PASSWORD || process.env.DATABASE_URL ? { url: resolveDatabaseUrl(process.env) } : undefined
})
