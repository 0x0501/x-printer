import { upgradeWebSocket } from "@hono/bun"
import type { WSContext } from "hono/ws"
import { authorizeDevice, deviceHash } from "@/api/devices"
import { eventSchema, report } from "@/api/queue"

type Connection = { id: string; version: number; ready: boolean }
const connections = new Map<Connection, WSContext>()

export function wake(id?: string) {
  for (const [connection, socket] of connections) {
    if (connection.ready && (id === undefined || connection.id === id)) socket.send("wake")
  }
}

export function disconnect(id: string, version: number) {
  for (const [connection, socket] of connections) {
    if (connection.id !== id || connection.version > version) continue
    connections.delete(connection)
    socket.close(1008, "authorization expired")
  }
}

export const deviceSocket = upgradeWebSocket(async context => {
  const hash = deviceHash(context.req.raw)
  const connection = { ...(await authorizeDevice(hash)), ready: false }
  return {
    async onOpen(_event, socket) {
      connections.set(connection, socket)
      try {
        await authorizeDevice(hash)
        if (!connections.has(connection)) return
        connection.ready = true
        socket.send("wake")
      } catch {
        connections.delete(connection)
        socket.close(1008, "authorization expired")
      }
    },
    onClose() {
      connections.delete(connection)
    },
    async onMessage({ data }, socket) {
      try {
        if (data instanceof Blob) data = await data.text()
        const text = typeof data === "string" ? data : new TextDecoder().decode(data)
        const event = eventSchema.parse(JSON.parse(text))
        if ((await report(event, hash)) && ["completed", "retry"].includes(event.state)) {
          wake(connection.id)
        }
      } catch {
        socket.close(1008, "invalid event")
      }
    }
  }
})
