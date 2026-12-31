import { Hono } from "hono"
import { authenticate } from "@/api/api-keys"
import { type ApiEnv, getOnly, HttpError, json } from "@/api/http"
import { handleMcp } from "@/api/mcp"
import {
  confirmInput,
  decodeFiles,
  historyInput,
  jobInput,
  printerInput,
  printing,
  printInput,
  resolveInput,
  requestIdSchema,
  uploadInput,
  type Printing
} from "@/api/printing"
import { jobClient } from "@/api/visitor"

export const externalRoutes = new Hono<ApiEnv & { Variables: { service: Printing } }>()

for (const [path, protocol] of [
  ["/mcp", "mcp"],
  ["/v1/*", "http"]
] as const) {
  externalRoutes.use(path, async (context, next) => {
    try {
      const request = context.req.raw
      const key = await authenticate(context.req.header("authorization"), protocol)
      context.set("service", printing(key, jobClient(request.headers, context.env.source)))
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 401)) throw error
      return Response.json(
        { error: "unauthorized" },
        {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer realm="X Printer"', "Cache-Control": "no-store" }
        }
      )
    }
    await next()
    context.header("Cache-Control", "no-store")
  })
}

externalRoutes.all("/mcp", context => handleMcp(context.req.raw, context.var.service))

externalRoutes.get("/v1/printers", getOnly, async context => json(await context.var.service.listPrinters()))
externalRoutes.get("/v1/printers/:printer", getOnly, async context =>
  json(await context.var.service.getPrinter(printerInput.parse(context.req.param())))
)

externalRoutes.post("/v1/files", async context => {
  const request = context.req.raw
  if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
    const form = await request.formData().catch(() => {
      throw new HttpError(400, "invalid")
    })
    const files = []
    for (const [field, file] of form) {
      if (field !== "files" || !(file instanceof File)) throw new HttpError(400, "invalid")
      files.push({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) })
    }
    return json(await context.var.service.upload(files), 201)
  }
  const input = uploadInput.parse(await request.json())
  return json(await context.var.service.upload(decodeFiles(input)), 201)
})

externalRoutes.post("/v1/jobs", async context => {
  const requestId = requestIdSchema.optional().parse(context.req.header("idempotency-key"))
  const input = printInput.parse(await context.req.raw.json())
  return json(await context.var.service.print({ ...input, requestId }), 201)
})
externalRoutes.get("/v1/jobs", getOnly, async context => {
  const { limit, ...filters } = context.req.query()
  const input = historyInput.parse({ ...filters, limit: limit === undefined ? undefined : Number(limit) })
  return json({ jobs: await context.var.service.listJobs(input) })
})
externalRoutes.get("/v1/jobs/:id", getOnly, async context =>
  json(await context.var.service.getJob(jobInput.parse(context.req.param())))
)
externalRoutes.post("/v1/jobs/:id/confirm-reload", async context => {
  const input = confirmInput.omit({ id: true }).parse(await context.req.raw.json())
  return json(await context.var.service.confirm({ ...jobInput.parse(context.req.param()), ...input }))
})
externalRoutes.post("/v1/jobs/:id/resolve", async context => {
  const input = resolveInput.omit({ id: true }).parse(await context.req.raw.json())
  return json(await context.var.service.resolve({ ...jobInput.parse(context.req.param()), ...input }))
})
externalRoutes.delete("/v1/jobs/:id", async context =>
  json(await context.var.service.cancel(jobInput.parse(context.req.param())))
)
