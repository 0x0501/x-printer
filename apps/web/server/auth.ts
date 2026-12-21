import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { APIError } from "better-auth/api"
import { admin, username } from "better-auth/plugins"
import { eq, sql } from "drizzle-orm"
import * as schema from "./auth-schema"
import { verifyCap } from "./cap"
import { db, required } from "./db"
import { HttpError } from "./http"

const origin = new URL(required("APP_URL")).origin
const secret = required("BETTER_AUTH_SECRET")
if (secret.length < 32) throw new Error("BETTER_AUTH_SECRET must have at least 32 characters")

const auth = betterAuth({
  baseURL: origin,
  basePath: "/api/auth",
  secret,
  database: drizzleAdapter(db, { provider: "pg", schema, camelCase: true }),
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

export async function initAuth() {
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('x-printer.auth'))`)
    const [existing] = await tx
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(eq(schema.user.role, "admin"))
      .limit(1)
    if (existing) return

    const name = required("ADMIN_USERNAME")
    const password = required("ADMIN_PASSWORD")
    if (password.length < 8) throw new Error("ADMIN_PASSWORD must have at least 8 characters")
    await auth.api.createUser({
      body: { name, email: "admin@x-printer.invalid", password, role: "admin", data: { username: name } }
    })
  })
}

export async function isAdmin(req: Request): Promise<boolean> {
  const session = await auth.api.getSession({ headers: req.headers, query: { disableRefresh: true } })
  return session?.user.role === "admin" && !session.user.banned
}

const loginAttempts = new Map<string, number[]>()
const loginWindow = 60_000
setInterval(() => {
  const cutoff = Date.now() - loginWindow
  for (const [ip, attempts] of loginAttempts) {
    if (attempts[attempts.length - 1] <= cutoff) loginAttempts.delete(ip)
  }
}, loginWindow)

function loginRetryAfter(ip: string) {
  const now = Date.now()
  const recent = loginAttempts.get(ip)?.filter(time => time > now - loginWindow) ?? []
  if (recent.length >= 5) return Math.ceil((recent[0] + loginWindow - now) / 1000)
  recent.push(now)
  loginAttempts.set(ip, recent)
  return 0
}

export async function handleAuth(req: Request, ip: string): Promise<Response> {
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

  if (login) {
    const wait = loginRetryAfter(ip)
    if (wait) {
      return Response.json(
        { error: "rate" },
        { status: 429, headers: { "Retry-After": String(wait), "Cache-Control": "no-store" } }
      )
    }
    if (!(await verifyCap(req.headers.get("x-cap-token") ?? ""))) throw new HttpError(403, "captcha")
  }
  const response = await auth.handler(req)
  if (response.status === 429) throw new HttpError(429, "rate")
  if (!response.ok) return response
  const headers = new Headers({ "Cache-Control": "no-store" })
  for (const cookie of response.headers.getSetCookie()) headers.append("Set-Cookie", cookie)
  return Response.json({ success: true }, { headers })
}
