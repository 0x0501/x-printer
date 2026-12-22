import { Hono, type MiddlewareHandler } from "hono"
import { handleAuth } from "@/api/auth"
import { verifyCap } from "@/api/cap"
import { type ApiEnv, HttpError, postOnly } from "@/api/http"

const loginAttempts = new Map<string, number[]>()
const loginWindow = 60_000
setInterval(() => {
  const cutoff = Date.now() - loginWindow
  for (const [ip, attempts] of loginAttempts) {
    if (attempts[attempts.length - 1] <= cutoff) loginAttempts.delete(ip)
  }
}, loginWindow).unref()

function loginRetryAfter(ip: string) {
  const now = Date.now()
  const recent = loginAttempts.get(ip)?.filter(time => time > now - loginWindow) ?? []
  if (recent.length >= 5) return Math.ceil((recent[0] + loginWindow - now) / 1000)
  recent.push(now)
  loginAttempts.set(ip, recent)
  return 0
}

export const authRoutes = new Hono<ApiEnv>()

const limitBody: MiddlewareHandler<ApiEnv> = async (context, next) => {
  if (Number(context.req.header("content-length")) > 4096) return new Response(null, { status: 413 })
  await next()
}

authRoutes.post("/sign-in/username", limitBody, async context => {
  const request = context.req.raw
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return new Response(null, { status: 415 })
  }
  const wait = loginRetryAfter(context.env.source.ip ?? "unknown")
  if (wait) {
    return Response.json(
      { error: "rate" },
      { status: 429, headers: { "Retry-After": String(wait), "Cache-Control": "no-store" } }
    )
  }
  if (!(await verifyCap(request.headers.get("x-cap-token") ?? ""))) throw new HttpError(403, "captcha")
  return handleAuth(request)
})

authRoutes.post("/sign-out", limitBody, context => handleAuth(context.req.raw))

authRoutes.all("/sign-in/username", postOnly)
authRoutes.all("/sign-out", postOnly)
authRoutes.all("*", () => new Response(null, { status: 404 }))
