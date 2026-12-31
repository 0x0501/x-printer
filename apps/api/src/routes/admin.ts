import { colorModes } from "@x-printer/shared"
import { and, desc, eq, isNull, sql } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { createApiKey, listApiKeys, updateApiKey } from "@/api/api-keys"
import { isAdmin, origin } from "@/api/auth"
import { searchDiagnostics } from "@/api/diagnostics"
import { codes, db, devices, printers as registry } from "@/api/db"
import {
  changeKey,
  deviceChange,
  deviceSettings,
  registerDevice,
  registration,
  stations,
  updateDevice
} from "@/api/devices"
import { type ApiEnv, HttpError, idSchema, json, ok } from "@/api/http"
import { requestRemoval } from "@/api/windows-queue"
import { catalog, history, jobRecord, printQueue, resolve } from "@/api/queue"
import { deleteFile, listFiles, readFile } from "@/api/stored-files"
import { disconnect, wake } from "@/api/websocket"

const codeSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(64),
    enabled: z.boolean(),
    printerId: z.uuid().nullable(),
    colorMode: z.enum(colorModes),
    startsAt: z.iso.datetime(),
    expiresAt: z.iso.datetime().nullable()
  })
  .refine(value => !value.expiresAt || Date.parse(value.expiresAt) > Date.parse(value.startsAt))

function existingCode(id: string) {
  return and(eq(codes.id, z.uuid().parse(id)), isNull(codes.deletedAt))
}

async function codeValues(request: Request) {
  const code = codeSchema.parse(await request.json())
  if (code.printerId) {
    const [printer] = await db
      .select({ color: registry.color })
      .from(registry)
      .innerJoin(devices, eq(devices.id, registry.deviceId))
      .where(and(eq(registry.id, code.printerId), isNull(devices.deletedAt)))
    if (!printer || (code.colorMode === "color" && !printer.color)) throw new HttpError(409, "capability")
  }
  return {
    ...code,
    startsAt: new Date(code.startsAt),
    expiresAt: code.expiresAt ? new Date(code.expiresAt) : null
  }
}

export const adminRoutes = new Hono<ApiEnv>()

adminRoutes.use("*", async (context, next) => {
  if (!(await isAdmin(context.req.raw))) throw new HttpError(401, "unauthorized")
  if (context.req.method === "HEAD") return context.notFound()
  await next()
})

adminRoutes.get("/", async () => {
  const [allCodes, allStations, printers, queue, apiKeys] = await Promise.all([
    db.select().from(codes).where(isNull(codes.deletedAt)).orderBy(desc(codes.startsAt)),
    stations(),
    catalog(),
    printQueue(),
    listApiKeys()
  ])
  return json({
    codes: allCodes.map(code => ({ ...code, url: `${origin}/#access=${code.id}` })),
    apiKeys,
    stations: allStations,
    printers,
    jobs: queue
  })
})

adminRoutes.post("/keys", async context => json(await createApiKey(await context.req.raw.json()), 201))

for (const method of ["PUT", "PATCH", "DELETE"] as const) {
  adminRoutes.on(method, "/keys/:id", async context => {
    await updateApiKey(context.req.param("id"), method, method === "DELETE" ? undefined : await context.req.raw.json())
    return ok()
  })
}

adminRoutes.get("/diagnostics", async context => json(await searchDiagnostics(context.req.query("q") ?? "")))

adminRoutes.get("/jobs", async context => {
  const before = context.req.query("before")
  return json(await history(before === undefined ? null : z.int().positive().parse(Number(before))))
})

adminRoutes.get("/jobs/:id{[0-9A-F]{16}}", async context => json(await jobRecord(context.req.param("id"))))

adminRoutes.get("/storage", async () => json(await listFiles()))

adminRoutes.get("/:kind{jobs|uploads}/:id/pdf", context =>
  readFile(context.req.param(), context.req.query("download") === "1")
)

adminRoutes.delete("/:kind{jobs|uploads}/:id/pdf", async context => {
  await deleteFile(context.req.param())
  return ok()
})

adminRoutes.post("/devices", async context => {
  const { remark } = registration.parse(await context.req.raw.json())
  return json(await registerDevice(remark))
})

adminRoutes.post("/devices/remove-job", async context => {
  await requestRemoval(await context.req.raw.json(), context.env.source.ip)
  return ok()
})

adminRoutes.patch("/devices", async context => {
  await updateDevice(deviceSettings.parse(await context.req.raw.json()))
  wake()
  return ok()
})

adminRoutes.delete("/devices", async context => {
  await changeKey(deviceChange.parse(await context.req.raw.json()), "delete", disconnect)
  return ok()
})

for (const action of ["rotate", "revoke"] as const) {
  adminRoutes.post(`/devices/${action}`, async context => {
    const input = deviceChange.parse(await context.req.raw.json())
    return json(await changeKey(input, action, disconnect))
  })
}

adminRoutes.post("/resolve", async context => {
  const input = z
    .object({
      id: idSchema,
      attempt: z.int().nonnegative(),
      state: z.enum(["queued", "completed", "failed"]),
      from: z.enum(["queued", "review", "awaiting_reload"]).optional()
    })
    .parse(await context.req.raw.json())
  await resolve(input.id, input.attempt, input.state, input.from)
  wake()
  return ok()
})

adminRoutes.delete("/codes/:id", async context => {
  const [deleted] = await db
    .update(codes)
    .set({ enabled: false, deletedAt: sql`now()` })
    .where(existingCode(context.req.param("id")))
    .returning({ id: codes.id })
  if (!deleted) throw new HttpError(404, "code_missing")
  return ok()
})

adminRoutes.patch("/codes/:id", async context => {
  const values = z.strictObject({ enabled: z.boolean() }).parse(await context.req.raw.json())
  const [updated] = await db
    .update(codes)
    .set(values)
    .where(existingCode(context.req.param("id")))
    .returning()
  if (!updated) throw new HttpError(404, "code_missing")
  return json(updated)
})

adminRoutes.post("/codes", async context => {
  const values = await codeValues(context.req.raw)
  const [created] = await db
    .insert(codes)
    .values({ id: crypto.randomUUID(), ...values })
    .returning()
  return json(created)
})

adminRoutes.put("/codes/:id", async context => {
  const values = await codeValues(context.req.raw)
  const [updated] = await db
    .update(codes)
    .set(values)
    .where(existingCode(context.req.param("id")))
    .returning()
  if (!updated) throw new HttpError(404, "code_missing")
  return json(updated)
})
