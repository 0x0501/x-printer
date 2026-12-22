import { Hono } from "hono"
import { claimSchema, deviceHash } from "../devices"
import { type ApiEnv, getOnly, HttpError, json, ok } from "../http"
import { claim, eventSchema, heartbeat, heartbeatSchema, report } from "../queue"
import { downloads } from "../storage"
import { deviceSocket, wake } from "../websocket"

export const deviceRoutes = new Hono<ApiEnv & { Variables: { hash: string; body: unknown } }>()

deviceRoutes.get("/ws", getOnly, deviceSocket, () => {
  throw new HttpError(400, "upgrade")
})

deviceRoutes.post("*", async (context, next) => {
  context.set("hash", deviceHash(context.req.raw))
  context.set("body", await context.req.raw.json())
  await next()
})

deviceRoutes.post("/heartbeat", async context => {
  await heartbeat(heartbeatSchema.parse(context.var.body), context.var.hash)
  return ok()
})

deviceRoutes.post("/claim", async context => {
  const claimed = await claim(claimSchema.parse(context.var.body).deviceId, context.var.hash)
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
