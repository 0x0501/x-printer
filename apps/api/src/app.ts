import { sql } from "drizzle-orm"
import { Hono } from "hono"
import { origin } from "@/api/auth"
import { capRoutes } from "@/api/cap"
import { db } from "@/api/db"
import type { fontCatalogue } from "@/api/fonts"
import { type ApiEnv, failure, HttpError, ok } from "@/api/http"
import { adminRoutes } from "@/api/routes/admin"
import { authRoutes, setupRoutes } from "@/api/routes/auth"
import { deviceRoutes } from "@/api/routes/device"
import { externalRoutes } from "@/api/routes/external"
import { jobRoutes } from "@/api/routes/jobs"

export function createApi(fonts: Awaited<ReturnType<typeof fontCatalogue>>) {
  const api = new Hono<ApiEnv>().basePath("/api")
  const counters = new Map<string, number>()
  setInterval(() => counters.clear(), 60_000).unref()

  api.onError(failure)
  api.notFound(() => failure(new HttpError(404, "missing")))

  api.use("*", async (context, next) => {
    const { path, method, raw } = context.req
    const peer = context.env.source.ip ?? "unknown"
    if (!path.startsWith("/api/device/")) {
      const submit = path === "/api/jobs" && method === "POST"
      const key = `${submit ? "submit" : "read"}:${peer}`
      const count = (counters.get(key) ?? 0) + 1
      if (count > (submit ? 15 : 600)) throw new HttpError(429, "rate")
      counters.set(key, count)
    }
    raw.headers.set("x-printer-peer", peer)
    await next()
  })

  api.all("/fonts/*", context => fonts(context.req.method, context.req.path))

  api.use("*", async (context, next) => {
    const requestOrigin = context.req.header("origin")
    if (
      requestOrigin !== undefined &&
      requestOrigin !== origin &&
      (context.req.method !== "GET" || context.req.path === "/api/mcp")
    ) {
      throw new HttpError(403, "origin")
    }
    await next()
  })

  api.all("/health", async () => {
    await db.execute(sql`select 1`)
    return ok()
  })
  api.route("/auth", authRoutes)
  api.route("/setup", setupRoutes)
  api.route("/cap", capRoutes)
  api.route("/admin", adminRoutes)
  api.route("/device", deviceRoutes)
  api.route("/", externalRoutes)
  api.route("/", jobRoutes)
  return api
}
