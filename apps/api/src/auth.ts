import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { APIError } from "better-auth/api"
import { admin, username } from "better-auth/plugins"
import { eq, sql } from "drizzle-orm"
import * as schema from "@/api/auth-schema"
import { db, required } from "@/api/db"
import { HttpError } from "@/api/http"

export const origin = new URL(required("APP_URL")).origin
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

    const name = process.env.ADMIN_USERNAME || "admin"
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

export async function handleAuth(req: Request): Promise<Response> {
  const response = await auth.handler(req)
  if (response.status === 429) throw new HttpError(429, "rate")
  if (!response.ok) return response
  const headers = new Headers({ "Cache-Control": "no-store" })
  for (const cookie of response.headers.getSetCookie()) headers.append("Set-Cookie", cookie)
  return Response.json({ success: true }, { headers })
}
