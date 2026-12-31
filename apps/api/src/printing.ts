import { pageSubsets, validSides, printSettings, type JobClient, type Settings } from "@x-printer/shared"
import { z } from "zod"
import { recheck, type Grant } from "@/api/api-keys"
import { db } from "@/api/db"
import { HttpError, idSchema } from "@/api/http"
import { composeFiles, uploadFiles, type SourceFile } from "@/api/print-files"
import {
  apiJobHistory,
  cancelJob,
  confirmReload,
  reloadInput,
  destination,
  onlinePrinters,
  previousPrint,
  printerStatus,
  resolveReview,
  reviewInput,
  status
} from "@/api/queue"
import { checksum, enqueue } from "@/api/submission"
import { wake } from "@/api/websocket"

const fileName = z.string().trim().min(1).max(255)
export const uploadInput = z.strictObject({
  files: z
    .array(
      z.strictObject({
        name: fileName.describe("Original filename including extension, e.g. report.pdf."),
        data: z.base64().min(1).describe("Raw Base64 of the file bytes. Omit the data URL prefix, paths and URLs.")
      })
    )
    .min(1)
    .max(200)
    .describe("Files in document order. The decoded batch and the converted PDFs must each fit in 30 MiB.")
})
export const printerInput = z.strictObject({
  printer: z
    .string()
    .trim()
    .min(1, "Ask the user which printer to use.")
    .max(80)
    .describe("Exact user-chosen printer name, matching printers[].name from list_printers.")
})
export const jobInput = z.strictObject({
  id: idSchema.describe(
    "Job id from print_files or list_print_jobs under this MCP key. Preserve all 16 uppercase hex characters."
  )
})
export const requestIdSchema = z.uuidv4().toLowerCase()
export const confirmInput = jobInput.extend(reloadInput.shape)
export const resolveInput = jobInput.extend(reviewInput.shape)
export const historyInput = z.strictObject({
  requestId: requestIdSchema
    .optional()
    .describe("Exact requestId sent to print_files. Use this alone after a timeout."),
  printer: printerInput.shape.printer.optional().describe("Filter by the destination name at submission time."),
  limit: z.int().min(1).max(50).default(10).describe("Maximum number of matching jobs, newest first.")
})
export const printInput = printerInput.extend({
  fileKeys: z
    .array(z.uuid().toLowerCase())
    .min(1)
    .max(200)
    .describe("Copy files[].key from upload_files in merge order. At most 200 pages combined before page selection."),
  range: z
    .string()
    .trim()
    .max(1024)
    .default("all")
    .describe(
      "One-based pages across the merged document, e.g. 1-3,5, all, odd or even. Pages print once each in ascending order per copy."
    ),
  pageSubset: z
    .enum(pageSubsets)
    .optional()
    .describe("Filter the range by original one-based page numbers across all files."),
  manualDuplex: printSettings.shape.manualDuplex.describe(
    "Print two simplex passes with a paper reload between them. Leave duplex false. Up to 200 sheets, including copies."
  ),
  reloadOrder: printSettings.shape.reloadOrder.describe(
    "Manual only. Feed the last front sheet first (reverse, default), or the first front sheet first (same)."
  ),
  orientation: printSettings.shape.orientation
    .default("landscape")
    .describe("Sheet orientation. Use portrait for vertical pages."),
  paper: printSettings.shape.paper.default("A4").describe("Target paper size for the entire job."),
  copies: printSettings.shape.copies
    .default(1)
    .describe("Copies of the selection. Selected pages times copies must be at most 500."),
  color: printSettings.shape.color
    .default(false)
    .describe("Enable color only if the chosen printer reports color support."),
  duplex: printSettings.shape.duplex
    .default(false)
    .describe(
      "Hardware automatic duplex only. A driver may require its own Continue dialog even if duplex is advertised. Use manualDuplex instead for X Printer managed reloads."
    ),
  margin: printSettings.shape.margin
    .default(0)
    .describe("Whole millimetres (0–50). Supply one value or all four sides (top, right, bottom, left)."),
  layout: printSettings.shape.layout.describe(
    "Place each selected page or image inside the margins, preserving aspect ratio. Defaults to centered fit. For a wide invoice at the top of A4 use orientation='portrait' and layout={vertical:'top'}. Offsets must keep the entire page inside the margins."
  )
})

export function decodeFiles(input: z.infer<typeof uploadInput>) {
  return input.files.map(({ name, data }) => ({ name, data: Buffer.from(data, "base64") }))
}

const inFlight = new Map<string, Promise<{ id: string }>>()

export function printing(key: Grant, client: JobClient) {
  return {
    async listPrinters() {
      const printers = await onlinePrinters({ printerId: null, colorMode: "both" }, key.printerIds)
      return { printers }
    },
    getPrinter: (input: z.infer<typeof printerInput>) => printerStatus(key, input.printer),
    upload: (files: SourceFile[]) => uploadFiles(key, files),
    async print({
      requestId,
      printer,
      fileKeys,
      range,
      pageSubset,
      ...options
    }: z.infer<typeof printInput> & { requestId?: string }) {
      const settings: Settings = { kind: "pdf", ...options }
      if (!validSides(settings)) throw new HttpError(400, "invalid")
      const request = requestId
        ? {
            requestId,
            requestHash: checksum(
              Buffer.from(JSON.stringify([printer, fileKeys, range, settings, ...(pageSubset ? [pageSubset] : [])]))
            )
          }
        : undefined
      async function submit() {
        if (request) {
          const existing = await previousPrint(key, request)
          if (existing) return existing
        }
        const target = await printerStatus(key, printer)
        const selected = await db.transaction(tx => destination(tx, target.id, settings))
        if (selected.name !== printer) throw new HttpError(409, "printer_changed")
        const { data, pages, fileName } = await composeFiles(key, fileKeys, range, settings, pageSubset)
        const job = await enqueue({
          request,
          data,
          fileName,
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
        if (job) return job
        if (request) {
          const concurrent = await previousPrint(key, request)
          if (concurrent) return concurrent
        }
        throw new HttpError(409, "submission_conflict")
      }
      if (!request) return submit()

      // Share the PDF conversion only for identical requests with the same printer permissions.
      // The database unique constraint also protects retries across processes and restarts.
      const identity = JSON.stringify([key.id, key.printerIds, request.requestId, request.requestHash])
      const pending = inFlight.get(identity)
      if (pending) return pending
      const submission = submit()
      inFlight.set(identity, submission)
      try {
        return await submission
      } finally {
        inFlight.delete(identity)
      }
    },
    listJobs: (input: z.infer<typeof historyInput>) => apiJobHistory(key, input),
    getJob: ({ id }: z.infer<typeof jobInput>) => status(id, key),
    async confirm({ id, attempt }: z.infer<typeof confirmInput>) {
      const job = await db.transaction(async tx => confirmReload(tx, id, attempt, await recheck(key, tx)))
      wake(job.deviceId)
      return { id, state: job.state }
    },
    async resolve({ id, ...input }: z.infer<typeof resolveInput>) {
      const job = await db.transaction(async tx => resolveReview(tx, id, input, await recheck(key, tx)))
      wake(job.deviceId)
      return { id, state: job.state }
    },
    async cancel({ id }: z.infer<typeof jobInput>) {
      const { deviceId, state } = await db.transaction(async tx => cancelJob(tx, id, await recheck(key, tx)))
      if (deviceId) wake(deviceId)
      return { id, cancelled: state === "cancelled", state }
    }
  }
}

export type Printing = ReturnType<typeof printing>
