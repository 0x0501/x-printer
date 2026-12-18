import { betterAuth } from "better-auth"
import { APIError } from "better-auth/api"
import { getMigrations } from "better-auth/db/migration"
import { admin, username } from "better-auth/plugins"
import { Pool } from "pg"
import { required } from "./db"

const origin = new URL(required("APP_URL")).origin
const secret = required("BETTER_AUTH_SECRET")
if (secret.length < 32) throw new Error("BETTER_AUTH_SECRET must have at least 32 characters")

const pool = new Pool({ connectionString: required("DATABASE_URL") })
pool.on("error", error => console.error("Idle auth database connection lost", error.message))

const auth = betterAuth({
  baseURL: origin,
  basePath: "/api/auth",
  secret,
  database: pool,
  emailAndPassword: { enabled: true, disableSignUp: true },
  plugins: [username(), admin()],
  advanced: { cookiePrefix: "x-printer", ipAddress: { ipAddressHeaders: ["x-printer-peer"] } },
  rateLimit: { enabled: true },
  databaseHooks: {
    session: {
      create: {
        async before(session, context) {
          const user = await context?.context.internalAdapter.findUserById(session.userId)
          if (!user || !("role" in user) || user.role !== "admin") {
            throw new APIError("UNAUTHORIZED", { message: "Invalid username or password" })
          }
        }
      }
    }
  }
})

async function bootstrap() {
  const client = await pool.connect()
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('x-printer.auth'))")
    const { runMigrations } = await getMigrations(auth.options)
    await runMigrations()

    const existing = await client.query(`SELECT 1 FROM "user" WHERE role = 'admin' LIMIT 1`)
    if (existing.rowCount) return

    const name = required("ADMIN_USERNAME")
    const password = required("ADMIN_PASSWORD")
    if (password.length < 8) throw new Error("ADMIN_PASSWORD must have at least 8 characters")
    await auth.api.createUser({
      body: { name, email: "admin@x-printer.invalid", password, role: "admin", data: { username: name } }
    })
  } finally {
    client.release(true)
  }
}

let initialization: Promise<void> | undefined

export async function initAuth(): Promise<void> {
  initialization ??= bootstrap().catch(error => {
    initialization = undefined
    throw error
  })
  return initialization
}

export async function isAdmin(req: Request): Promise<boolean> {
  const session = await auth.api.getSession({ headers: req.headers, query: { disableRefresh: true } })
  return session?.user.role === "admin" && !session.user.banned
}

export async function handleAuth(req: Request): Promise<Response> {
  const { pathname } = new URL(req.url)
  const login = pathname === "/api/auth/sign-in/username"
  if (!login && pathname !== "/api/auth/sign-out") return new Response(null, { status: 404 })
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } })

  const requestOrigin = req.headers.get("origin")
  if (requestOrigin !== null && requestOrigin !== origin) return new Response(null, { status: 403 })
  if (login && req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return new Response(null, { status: 415 })
  }
  if (Number(req.headers.get("content-length")) > 4096) return new Response(null, { status: 413 })

  const response = await auth.handler(req)
  if (!response.ok) return response
  const headers = new Headers({ "Cache-Control": "no-store" })
  for (const cookie of response.headers.getSetCookie()) headers.append("Set-Cookie", cookie)
  return Response.json({ success: true }, { headers })
}
