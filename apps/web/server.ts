import { isIP } from "node:net"
import { resolve, sep } from "node:path"
import { api, maxPdf } from "./server/api"
import { initAuth } from "./server/auth"
import { migrate } from "./server/db"
import { authorizeDevice, deviceHash } from "./server/devices"
import { failure, HttpError } from "./server/http"
import { eventSchema, reap, report } from "./server/queue"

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

type DeviceSocket = { id: string; version: number; hash: string }
const connections = new Set<Bun.ServerWebSocket<DeviceSocket>>()

function wake(id?: string) {
  for (const socket of connections) {
    if (id === undefined || socket.data.id === id) socket.send("wake")
  }
}

function disconnect(id: string, version: number) {
  for (const socket of connections) {
    if (socket.data.id === id && socket.data.version <= version) socket.close(1008, "authorization expired")
  }
}

const server = Bun.serve({
  port: Number(process.env.PORT || 3000),
  maxRequestBodySize: maxPdf,
  async fetch(request, server): Promise<Response | undefined> {
    try {
      const path = new URL(request.url).pathname
      if (path.startsWith("/api/")) {
        if (path === "/api/device/ws") {
          const hash = deviceHash(request)
          const device = await authorizeDevice(hash)
          if (server.upgrade(request, { data: { ...device, hash } })) return
          throw new HttpError(400, "upgrade")
        }
        const forwarded = request.headers.get("x-printer-client-ip")
        const peer = process.env.BEHIND_CADDY === "true" && forwarded && isIP(forwarded)
          ? forwarded : server.requestIP(request)?.address ?? "unknown"
        if (!path.startsWith("/api/device/")) limit(peer, path, request.method)
        request.headers.set("x-printer-peer", peer)
        return await api(request, path, wake, disconnect)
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
    data: {} as DeviceSocket,
    maxPayloadLength: 8192,
    async open(socket) {
      connections.add(socket)
      try {
        await authorizeDevice(socket.data.hash, socket.data.id)
        socket.send("wake")
      } catch {
        socket.close(1008, "authorization expired")
      }
    },
    close(socket) {
      connections.delete(socket)
    },
    async message(socket, data) {
      try {
        const event = eventSchema.parse(JSON.parse(data.toString()))
        if (await report(event, socket.data.hash) && ["completed", "retry"].includes(event.state)) wake(socket.data.id)
      } catch {
        socket.close(1008, "invalid event")
      }
    }
  }
})
setInterval(() => reap().then(changed => { if (changed) wake() }).catch(failure), 5000)
console.log(`X Printer listening on port ${server.port}`)
