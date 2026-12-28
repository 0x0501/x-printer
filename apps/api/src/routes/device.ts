import { Hono } from "hono"
import { z } from "zod"
import { ingest } from "@/api/diagnostics"
import { claimSchema, deviceHash } from "@/api/devices"
import { type ApiEnv, getOnly, HttpError, json, ok } from "@/api/http"
import { claim, eventSchema, heartbeat, heartbeatSchema, report } from "@/api/queue"
import { downloads } from "@/api/storage"
import { deviceSocket, wake } from "@/api/websocket"

export const deviceRoutes = new Hono<ApiEnv & { Variables: { hash: string; body: unknown } }>()
const claimRequest = claimSchema.extend({ printers: z.array(z.string().min(1).max(256)).min(1).max(128) })

deviceRoutes.get("/ws", getOnly, deviceSocket, () => {
  throw new HttpError(400, "upgrade")
})

deviceRoutes.post("*", async (context, next) => {
  context.set("hash", deviceHash(context.req.raw))
  if (context.req.path === "/api/device/diagnostics") {
    const size = Number(context.req.header("content-length"))
    if (!Number.isInteger(size) || size <= 0 || size > 8192) throw new HttpError(413, "large")
  }
  context.set("body", await context.req.raw.json())
  await next()
})

deviceRoutes.post("/diagnostics", async context => {
  await ingest(context.var.body, context.var.hash, context.env.source.ip)
  return ok()
})

deviceRoutes.post("/heartbeat", async context => {
  const remove = await heartbeat(heartbeatSchema.parse(context.var.body), context.var.hash, context.env.source.ip)
  return json({ ok: true, remove })
})

deviceRoutes.post("/claim", async context => {
  const { deviceId, printers } = claimRequest.parse(context.var.body)
  const claimed = await claim(deviceId, context.var.hash, printers)
  if (!claimed) return json({ job: null })
  const { objectKey, ...job } = claimed
  return json({ job: { ...job, url: downloads.file(objectKey).presign({ expiresIn: 120 }) } })
})

deviceRoutes.post("/event", async context => {
  const event = eventSchema.parse(context.var.body)
  const deviceId = await report(event, context.var.hash)
  if (!deviceId) throw new HttpError(409, "stale")
  if (event.state === "completed" || event.state === "retry") wake(deviceId)
  return ok()
})
