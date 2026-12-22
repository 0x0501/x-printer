import { resolve } from "node:path"
import { type BunWebSocketData, websocket } from "@hono/bun"
import { createApi } from "@/api/app"
import { origin, setupCode } from "@/api/auth"
import { purgeDiagnostics } from "@/api/diagnostics"
import { fontCatalogue } from "@/api/fonts"
import { failure } from "@/api/http"
import { migrateDatabase } from "@/api/migrate"
import { purgeUploads } from "@/api/print-files"
import { reap } from "@/api/queue"
import { maxUploadBody } from "@/api/storage"
import { visitor } from "@/api/visitor"
import { wake } from "@/api/websocket"

type ServerOptions = {
  port: number
  hostname?: string
  fallback?: (request: Request, path: string) => Promise<Response>
}

export async function serve({ port, hostname, fallback }: ServerOptions) {
  const fonts = await fontCatalogue(resolve(import.meta.dir, "../../fonts"))
  await migrateDatabase(resolve(import.meta.dir, "drizzle"))
  const code = await setupCode()
  if (code) console.log(`X Printer setup: ${origin}/setup\nSetup code: ${code}`)
  const api = createApi(fonts)
  const purge = () => void Promise.all([purgeDiagnostics(), purgeUploads()]).catch(failure)
  purge()
  setInterval(purge, 3600_000).unref()
  const server = Bun.serve<BunWebSocketData>({
    port,
    hostname,
    maxRequestBodySize: maxUploadBody,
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
