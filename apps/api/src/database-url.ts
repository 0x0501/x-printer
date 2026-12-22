export function resolveDatabaseUrl(env: Record<string, string | undefined>) {
  if (env.DATABASE_PASSWORD) {
    const password = encodeURIComponent(env.DATABASE_PASSWORD)
    return `postgres://xprinter:${password}@${env.DATABASE_HOST || "127.0.0.1"}:5432/xprinter`
  }
  if (env.DATABASE_URL) return env.DATABASE_URL
  throw new Error("Set DATABASE_PASSWORD for bundled PostgreSQL or DATABASE_URL for an external database")
}
