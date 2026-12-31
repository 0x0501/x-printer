import { pageNumbers, type PageSubset, type Settings } from "@x-printer/shared"
import { fitPage, LayoutOverflowError, paperSize, type Sheet } from "@x-printer/shared/paper"
import { and, eq, gt, inArray, lte, sql } from "drizzle-orm"
import { degrees, PDFDocument } from "pdf-lib"
import { recheck, type Grant } from "@/api/api-keys"
import { db, uploads } from "@/api/db"
import { HttpError } from "@/api/http"
import { purgeUnusedPdfs, storePdfs } from "@/api/pdf-objects"
import { bucket, maxPdf, pdfName } from "@/api/storage"
import { checksum, readPdf } from "@/api/submission"

export type SourceFile = { name: string; data: Uint8Array }

export async function normalizeFile(data: Uint8Array) {
  if (data.length > maxPdf) throw new HttpError(413, "large")
  if (Buffer.from(data.subarray(0, 5)).toString() === "%PDF-") {
    return { data, pages: (await readPdf(data)).getPageCount() }
  }
  try {
    const image = new Bun.Image(data, { maxPixels: 25_000_000, autoOrient: true })
    const { format } = await image.metadata()
    if (!["jpeg", "png", "webp"].includes(format)) throw new HttpError(415, "file_type")
    const pdf = await PDFDocument.create({ updateMetadata: false })
    const content =
      format === "jpeg"
        ? await pdf.embedJpg(await image.jpeg({ quality: 95 }).bytes())
        : await pdf.embedPng(await image.png().bytes())
    pdf.addPage([content.width, content.height]).drawImage(content)
    const bytes = await pdf.save()
    if (bytes.length > maxPdf) throw new HttpError(413, "large")
    return { data: bytes, pages: 1 }
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(415, "file_type")
  }
}

export async function uploadFiles(key: Grant, files: SourceFile[]) {
  if (!files.length || files.length > 200) throw new HttpError(400, "invalid")
  if (files.some(file => !file.name.trim() || file.name.length > 255)) throw new HttpError(400, "invalid")
  if (files.reduce((size, file) => size + file.data.length, 0) > maxPdf) throw new HttpError(413, "large")
  const pending: { id: string; fileName: string | null; pages: number; bytes: number; sha256: string }[] = []
  const content = new Map<string, Uint8Array>()
  let total = 0
  for (const file of files) {
    const { data, pages } = await normalizeFile(file.data)
    total += data.length
    if (total > maxPdf) throw new HttpError(413, "large")
    const sha256 = checksum(data)
    content.set(sha256, data)
    pending.push({ id: crypto.randomUUID(), fileName: pdfName(file.name), pages, bytes: data.length, sha256 })
  }
  const [created] = await storePdfs(content, async (tx, keys) => {
    await recheck(key, tx)
    const rows = pending.map(({ sha256, ...file }) => ({ ...file, apiKeyId: key.id, objectKey: keys.get(sha256)! }))
    return tx.insert(uploads).values(rows).returning({ expiresAt: uploads.expiresAt })
  })
  return {
    files: pending.map(({ id, pages }, index) => ({
      name: files[index].name,
      key: id,
      pages,
      expiresAt: created.expiresAt.toISOString()
    }))
  }
}

export async function purgeUploads() {
  await db.delete(uploads).where(lte(uploads.expiresAt, sql`now()`))
  await purgeUnusedPdfs()
}

export function selectPages(counts: number[], range: string, copies: number, subset?: PageSubset) {
  const total = counts.reduce((sum, pages) => sum + pages, 0)
  if (total > 200) throw new HttpError(400, "pages")
  const selection = pageNumbers(range === "all" ? "" : range, total, subset)
  if (!selection.length) throw new HttpError(400, "range")
  if (selection.length * copies > 500) throw new HttpError(400, "pages")
  let offset = 0
  return counts.map(count => {
    const indices = selection.filter(page => page > offset && page <= offset + count).map(page => page - offset - 1)
    offset += count
    return indices
  })
}

export async function appendPages(output: PDFDocument, input: PDFDocument, indices: number[], sheet: Sheet) {
  input.getForm().flatten()
  const pages = indices.map(index => input.getPage(index))
  const filled = pages.filter(page => page.node.Contents())
  const embedded = await output.embedPages(
    filled,
    filled.map(page => {
      const { x, y, width, height } = page.getCropBox()
      return { left: x, bottom: y, right: x + width, top: y + height }
    })
  )
  let index = 0
  for (const page of pages) {
    const target = output.addPage([sheet.width, sheet.height])
    if (!page.node.Contents()) continue
    const angle = (((page.getRotation().angle + (sheet.layout?.rotation ?? 0)) % 360) + 360) % 360
    const content = embedded[index++]
    target.drawPage(content, { ...fitPage(sheet, content, angle), rotate: degrees(-angle) })
  }
}

export async function composeFiles(
  key: Grant,
  fileKeys: string[],
  range: string,
  settings: Settings,
  subset?: PageSubset
) {
  const sheet = paperSize(settings.paper, settings.orientation, settings.margin, settings.layout)
  if (!sheet) throw new HttpError(400, "margin")
  const rows = await db
    .select()
    .from(uploads)
    .where(
      and(eq(uploads.apiKeyId, key.id), inArray(uploads.id, fileKeys), gt(uploads.expiresAt, sql`clock_timestamp()`))
    )
  const files = fileKeys.map(id => {
    const file = rows.find(row => row.id === id)
    if (!file) throw new HttpError(404, "file_missing")
    return file
  })
  if (files.reduce((size, file) => size + file.bytes, 0) > maxPdf) throw new HttpError(413, "large")
  const selected = selectPages(
    files.map(file => file.pages),
    range,
    settings.copies,
    subset
  )
  const output = await PDFDocument.create({ updateMetadata: false })
  for (const [index, file] of files.entries()) {
    if (!selected[index].length) continue
    const data = await bucket.file(file.objectKey).arrayBuffer()
    const pdf = await readPdf(new Uint8Array(data))
    await appendPages(output, pdf, selected[index], sheet).catch(error => {
      if (error instanceof LayoutOverflowError) throw new HttpError(400, "layout_out_of_bounds")
      throw new HttpError(400, "pdf")
    })
  }
  const data = await output.save().catch(() => {
    throw new HttpError(400, "pdf")
  })
  return { data, pages: output.getPageCount(), fileName: files.length === 1 ? files[0].fileName : null }
}
