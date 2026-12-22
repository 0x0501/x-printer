import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { APIError } from "better-auth/api"
import { admin, username } from "better-auth/plugins"
import { eq } from "drizzle-orm"
import { z } from "zod"
import * as schema from "@/api/auth-schema"
import { db, required } from "@/api/db"
import { HttpError } from "@/api/http"
import { installation } from "@/api/schema"

export const origin = new URL(required("APP_URL")).origin
const secret = required("BETTER_AUTH_SECRET")
if (secret.length < 32) throw new Error("BETTER_AUTH_SECRET must have at least 32 characters")

function createAuth(connection: Parameters<typeof drizzleAdapter>[0]) {
  return betterAuth({
    baseURL: origin,
    basePath: "/api/auth",
    secret,
    database: drizzleAdapter(connection, { provider: "pg", schema, camelCase: true }),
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
}

const auth = createAuth(db)
const setupInput = z.strictObject({
  code: z.string().trim().pipe(z.uuid()),
  username: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_.]{3,30}$/),
  password: z.string().min(8).max(128).regex(/\S/)
})

export async function setupCode() {
  const [row] = await db.select().from(installation)
  if (!row) throw new Error("Missing installation record")
  return row.setupCode
}

export async function setupAdmin(input: unknown) {
  const { code, username: name, password } = setupInput.parse(input)
  await db.transaction(async tx => {
    const [claimed] = await tx
      .update(installation)
      .set({ setupCode: null })
      .where(eq(installation.setupCode, code))
      .returning()
    if (!claimed) {
      const [row] = await tx.select().from(installation)
      if (!row?.setupCode) throw new HttpError(409, "initialized")
      throw new HttpError(403, "setup_code")
    }
    await createAuth(tx).api.createUser({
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
