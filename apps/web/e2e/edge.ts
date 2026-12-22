import { get } from "node:http"
import worker from "@/edge"
import { startWeb } from "@/web/server"
import { bucketName, storageEndpoint } from "@/api/storage"

const publicUrl = new URL(process.env.APP_URL!)
const storage = new URL(storageEndpoint)
const domain = "print.example.org"
const port = Number(process.argv[2])
const upstream = `http://127.0.0.1:${port}`

function download(path: string) {
  return new Promise<Response>((resolve, reject) => {
    get(new URL(path, storage), { headers: { Host: publicUrl.host } }, response => {
      const chunks: Buffer[] = []
      response.on("data", chunk => chunks.push(chunk))
      response.on("error", reject)
      response.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode })))
    }).on("error", reject)
  })
}

await startWeb(port)
Bun.serve({
  hostname: "127.0.0.1",
  port: Number(publicUrl.port),
  async fetch(request) {
    const url = new URL(request.url)
    const incoming = new Request(`https://${domain}${url.pathname}${url.search}`, request)
    incoming.headers.set("CF-Connecting-IP", "203.0.113.19")
    incoming.headers.set("X-Printer-Edge-IP", "192.0.2.99")
    Object.assign(incoming, { cf: { country: "TW", city: "Taipei" } })
    return worker.fetch(incoming, {
      VPC_SERVICE: {
        async fetch(target, init) {
          const headers = new Headers(init.headers)
          if (target.host !== domain || target.protocol !== "http:" || headers.get("host") !== domain)
            return new Response(null, { status: 400 })
          const path = target.pathname + target.search
          if (target.pathname.startsWith(`/${bucketName}/jobs/`)) {
            if (headers.has("x-printer-edge-ip") || headers.has("authorization"))
              return new Response(null, { status: 403 })
            return download(path)
          }
          headers.set("host", publicUrl.host)
          headers.set("x-printer-client-ip", "127.0.0.1")
          return fetch(upstream + path, { ...init, headers })
        }
      }
    })
  }
})
