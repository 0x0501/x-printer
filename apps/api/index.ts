import { resolve } from "node:path"
import { type BunWebSocketData, websocket } from "@hono/bun"
import { createApi } from "./src/app"
import { initAuth } from "./src/auth"
import { purgeDiagnostics } from "./src/diagnostics"
import { fontCatalogue } from "./src/fonts"
import { failure } from "./src/http"
import { migrateDatabase } from "./src/migrate"
import { reap } from "./src/queue"
import { maxPdf } from "./src/storage"
import { visitor } from "./src/visitor"
import { wake } from "./src/websocket"

type ServerOptions = {
  port: number
  hostname?: string
  fallback?: (request: Request, path: string) => Promise<Response>
}

export async function serve({ port, hostname, fallback }: ServerOptions) {
  const fonts = await fontCatalogue(resolve(import.meta.dir, "../../fonts"))
  await migrateDatabase(resolve(import.meta.dir, "drizzle"))
  await initAuth()
  const api = createApi(fonts)
  const purge = () => void purgeDiagnostics().catch(failure)
  purge()
  setInterval(purge, 3600_000).unref()
  const server = Bun.serve<BunWebSocketData>({
    port,
    hostname,
    maxRequestBodySize: maxPdf,
    websocket: { ...websocket, maxPayloadLength: 8192 },
    async fetch(request, server) {
      try {
        const path = new URL(request.url).pathname
        if (!path.startsWith("/api/")) {
          return fallback ? await fallback(request, path) : new Response(null, { status: 404 })
        }
        const source = visitor(request.headers, server.requestIP(request)?.address)
        return await api.fetch(request, { source, server })
      } catch (error) {
        return failure(error)
      }
    }
  })
  setInterval(
    () =>
      reap()
        .then(changed => {
          if (changed) wake()
        })
        .catch(failure),
    5000
  ).unref()
  return server
}
