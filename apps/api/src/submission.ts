import { createHash, randomBytes } from "node:crypto"
import type { JobClient, Settings } from "@x-printer/shared"
import { sql } from "drizzle-orm"
import { PDFDocument } from "pdf-lib"
import { jobs, type printers } from "@/api/db"
import { passPdfs } from "@/api/duplex"
import { HttpError } from "@/api/http"
import { storePdfs } from "@/api/pdf-objects"
import { destination, recordState, type Transaction } from "@/api/queue"
import { maxPdf } from "@/api/storage"
import { wake } from "@/api/websocket"

export const checksum = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

export async function readPdf(data: Uint8Array) {
  if (data.length > maxPdf) throw new HttpError(413, "large")
  if (
    Buffer.from(data.subarray(0, 5)).toString() !== "%PDF-" ||
    !/%%EOF\s*$/.test(Buffer.from(data.subarray(-1024)).toString("latin1"))
  )
    throw new HttpError(400, "pdf")
  try {
    const pdf = await PDFDocument.load(data, { throwOnInvalidObject: true, updateMetadata: false })
    const pages = pdf.getPages().length
    if (!pages || pages > 200) throw new HttpError(400, "pages")
    return pdf
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, "pdf")
  }
}

type Submission = {
  selected: typeof printers.$inferSelect
  data: Uint8Array
  fileName: string | null
  sha256: string
  pages: number
  settings: Settings
  client: JobClient
  submission: string
  request?: { requestId: string; requestHash: string }
  authorize: (tx: Transaction) => Promise<{ access: string } | { apiKeyId: string }>
}

export async function enqueue({ selected, data, authorize, request, ...job }: Submission) {
  if (data.length > maxPdf) throw new HttpError(413, "large")
  if (!job.pages || job.pages > 200 || job.pages * job.settings.copies > 500) throw new HttpError(400, "pages")
  const content = new Map([[job.sha256, data]])
  function addPass(bytes: Uint8Array) {
    const hash = checksum(bytes)
    content.set(hash, bytes)
    return hash
  }
  let frontHash: string | undefined, backHash: string | undefined
  if (job.settings.manualDuplex && job.pages > 1) {
    const { front, back } = await passPdfs(data, job.pages, job.settings)
    frontHash = addPass(front)
    backHash = addPass(back)
  }
  const result = await storePdfs(content, async (tx, keys) => {
    await tx.execute(sql`select pg_advisory_xact_lock(782816, hashtext(${selected.deviceId}))`)
    const owner = await authorize(tx)
    const printer = await destination(tx, selected.id, job.settings)
    if ("apiKeyId" in owner && printer.name !== selected.name) throw new HttpError(409, "printer_changed")
    const [inserted] = await tx
      .insert(jobs)
      .values({
        ...job,
        ...request,
        ...owner,
        id: randomBytes(8).toString("hex").toUpperCase(),
        objectKey: keys.get(job.sha256)!,
        frontKey: frontHash ? keys.get(frontHash)! : null,
        backKey: backHash ? keys.get(backHash)! : null,
        state: "queued",
        target: printer.id,
        destination: printer.name,
        deviceId: printer.deviceId,
        printer: printer.localName
      })
      .onConflictDoNothing({ target: request ? [jobs.apiKeyId, jobs.requestId] : jobs.submission })
      .returning({ id: jobs.id })
    if (inserted) await recordState(tx, { id: inserted.id, state: "queued", attempt: 0 }, "submission")
    return inserted
  })
  if (result) wake(selected.deviceId)
  return result
}
