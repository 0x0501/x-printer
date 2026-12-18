import { isIP } from "node:net"
import { resolve, sep } from "node:path"
import { api, authorizeDevice, failure, maxPdf } from "./server/api"
import { initAuth } from "./server/auth"
import { migrate } from "./server/db"
import { eventSchema, HttpError, reap, report } from "./server/queue"

const root = resolve(import.meta.dir, "dist/client")
const entry = "./dist/server/server.js"
const start = (await import(entry)).default
await migrate()
await initAuth()

const counters = new Map<string, number>()
setInterval(() => counters.clear(), 60_000)
function limit(ip: string, path: string, method: string) {
  const group = path.startsWith("/api/auth/") ? "login" : path === "/api/jobs" && method === "POST" ? "submit" : "read"
  const key = `${group}:${ip}`
  const count = (counters.get(key) ?? 0) + 1
  if (count > (group === "read" ? 600 : 15)) throw new HttpError(429, "rate")
  counters.set(key, count)
}

function wake() {
  server.publish("devices", "wake")
}

const server = Bun.serve({
  port: Number(process.env.PORT || 3000),
  maxRequestBodySize: maxPdf,
  async fetch(request, server): Promise<Response | undefined> {
    try {
      const path = new URL(request.url).pathname
      if (path.startsWith("/api/")) {
        if (path === "/api/device/ws") {
          authorizeDevice(request)
          if (server.upgrade(request)) return
          throw new HttpError(400, "upgrade")
        }
        const forwarded = request.headers.get("x-printer-client-ip")
        const peer = process.env.BEHIND_CADDY === "true" && forwarded && isIP(forwarded)
          ? forwarded : server.requestIP(request)?.address ?? "unknown"
        if (!path.startsWith("/api/device/")) limit(peer, path, request.method)
        request.headers.set("x-printer-peer", peer)
        return await api(request, path, wake)
      }
      const filePath = resolve(root, `.${path}`)
      if (filePath.startsWith(root + sep) && path !== "/" && !path.endsWith("/")) {
        const file = Bun.file(filePath)
        if (await file.exists()) return new Response(file)
      }
      const response = await start.fetch(request)
      response.headers.set("Referrer-Policy", "no-referrer")
      response.headers.set("X-Content-Type-Options", "nosniff")
      response.headers.set("X-Frame-Options", "DENY")
      return response
    } catch (error) {
      return failure(error)
    }
  },
  websocket: {
    maxPayloadLength: 8192,
    open(socket) {
      socket.subscribe("devices")
      socket.send("wake")
    },
    async message(socket, data) {
      try {
        const event = eventSchema.parse(JSON.parse(data.toString()))
        if (await report(event) && ["completed", "retry"].includes(event.state)) wake()
      } catch {
        socket.close(1008, "invalid event")
      }
    }
  }
})
setInterval(() => reap().then(changed => { if (changed) wake() }).catch(failure), 5000)
console.log(`X Printer listening on port ${server.port}`)
