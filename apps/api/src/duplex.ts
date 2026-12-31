import type { Settings } from "@x-printer/shared"
import { PDFDocument } from "pdf-lib"
import { HttpError } from "@/api/http"
import { maxPdf } from "@/api/storage"

// Positions refer to the already selected PDF. A null back consumes one sheet.
export function planSheets(pages: number, copies: number, order: Settings["reloadOrder"]) {
  const sheets = Math.ceil(pages / 2) * copies
  if (sheets > 200) throw new HttpError(400, "sheets")
  const fronts: number[] = []
  const backs: (number | null)[] = []
  for (let copy = 0; copy < copies; copy++) {
    for (let page = 0; page < pages; page += 2) {
      fronts.push(page)
      backs.push(page + 1 < pages ? page + 1 : null)
    }
  }
  if (order !== "same") backs.reverse()
  return { fronts, backs }
}

export async function passPdfs(data: Uint8Array, pages: number, settings: Settings) {
  const { fronts, backs } = planSheets(pages, settings.copies, settings.reloadOrder)
  const source = await PDFDocument.load(data, { updateMetadata: false })
  async function build(indices: (number | null)[]) {
    const out = await PDFDocument.create({ updateMetadata: false })
    const copied = await out.copyPages(
      source,
      indices.filter(i => i !== null)
    )
    let next = 0
    const { width, height } = source.getPage(pages - 1).getSize()
    for (const index of indices) {
      if (index === null) out.addPage([width, height])
      else out.addPage(copied[next++])
    }
    const bytes = await out.save()
    if (bytes.length > maxPdf) throw new HttpError(413, "large")
    return bytes
  }
  return { front: await build(fronts), back: await build(backs) }
}
