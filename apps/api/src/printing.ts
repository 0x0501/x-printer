import { printSettings, type JobClient, type Settings } from "@x-printer/shared"
import { z } from "zod"
import { recheck, type Grant } from "@/api/api-keys"
import { db } from "@/api/db"
import { HttpError, idSchema } from "@/api/http"
import { composeFiles, uploadFiles, type SourceFile } from "@/api/print-files"
import { cancelJob, destination, onlinePrinters, printerStatus, status } from "@/api/queue"
import { checksum, enqueue } from "@/api/submission"
import { wake } from "@/api/websocket"

const fileName = z.string().trim().min(1).max(255)
export const uploadInput = z.strictObject({
  files: z
    .array(
      z.strictObject({
        name: fileName,
        data: z.base64().min(1).describe("Base64-encoded PDF, PNG, JPEG or WebP bytes, without a data URL prefix.")
      })
    )
    .min(1)
    .max(200)
})
export const printerInput = z.strictObject({
  printer: z
    .string()
    .trim()
    .min(1, "Ask the user which printer to use.")
    .max(80)
    .describe("Exact printer name chosen by the user from list_printers. Never guess.")
})
export const jobInput = z.strictObject({ id: idSchema })
export const printInput = printerInput.extend({
  fileKeys: z.array(z.uuid().toLowerCase()).min(1).max(200).describe("Keys returned by upload_files, in print order."),
  range: z.string().trim().max(1024).default("all").describe("One-based pages across all files, e.g. 1-3,5 or all."),
  orientation: printSettings.shape.orientation.default("landscape"),
  paper: printSettings.shape.paper.default("A4"),
  copies: printSettings.shape.copies.default(1),
  color: printSettings.shape.color.default(false),
  duplex: printSettings.shape.duplex.default(false),
  margin: printSettings.shape.margin.default(0).describe("Margins in millimetres, uniform or per side.")
})

export function decodeFiles(input: z.infer<typeof uploadInput>) {
  return input.files.map(({ name, data }) => ({ name, data: Buffer.from(data, "base64") }))
}

export function printing(key: Grant, client: JobClient) {
  return {
    async listPrinters() {
      const printers = await onlinePrinters({ printerId: null, colorMode: "both" }, key.printerIds)
      return { printers }
    },
    getPrinter: (input: z.infer<typeof printerInput>) => printerStatus(key, input.printer),
    upload: (files: SourceFile[]) => uploadFiles(key, files),
    async print({ printer, fileKeys, range, ...options }: z.infer<typeof printInput>) {
      const settings: Settings = { kind: "pdf", ...options }
      const target = await printerStatus(key, printer)
      const selected = await db.transaction(tx => destination(tx, target.id, settings))
      if (selected.name !== printer) throw new HttpError(409, "printer_changed")
      const { data, pages } = await composeFiles(key, fileKeys, range, settings)
      const job = await enqueue({
        data,
        pages,
        settings,
        selected,
        client: { ...client, device: `${key.protocol.toUpperCase()} · ${key.name}` },
        submission: crypto.randomUUID(),
        sha256: checksum(data),
        async authorize(tx) {
          const current = await recheck(key, tx)
          if (current.printerIds !== null && !current.printerIds.includes(selected.id))
            throw new HttpError(403, "restricted")
          return { apiKeyId: key.id }
        }
      })
      if (!job) throw new HttpError(409, "submission_conflict")
      return job
    },
    getJob: ({ id }: z.infer<typeof jobInput>) => status(id, key),
    async cancel({ id }: z.infer<typeof jobInput>) {
      const { deviceId, state } = await db.transaction(async tx => cancelJob(tx, id, await recheck(key, tx)))
      if (deviceId) wake(deviceId)
      return { id, cancelled: state === "cancelled", state }
    }
  }
}

export type Printing = ReturnType<typeof printing>
