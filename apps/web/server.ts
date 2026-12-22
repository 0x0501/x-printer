import { resolve, sep } from "node:path"
import { serve } from "@x-printer/api"

const port = Number(process.env.PORT || 3000)
const entry = "./dist/server/server.js"

const root = resolve(import.meta.dir, "dist/client")
const { default: start } = await import(entry)
const server = await serve({
  port,
  async fallback(request, path) {
    const filePath = resolve(root, `.${path}`)
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      filePath.startsWith(root + sep) &&
      !path.endsWith("/")
    ) {
      const file = Bun.file(filePath)
      if (await file.exists()) {
        const cache = path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache"
        return new Response(file, { headers: { "Cache-Control": cache } })
      }
    }
    const response = await start.fetch(request)
    response.headers.set("Referrer-Policy", "no-referrer")
    response.headers.set("X-Content-Type-Options", "nosniff")
    response.headers.set("X-Frame-Options", "DENY")
    return response
  }
})
console.log(`X Printer listening on port ${server.port}`)
