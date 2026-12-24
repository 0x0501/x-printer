import { degrees, PDFDocument } from "pdf-lib"
import { fitPage, type Sheet } from "@x-printer/shared/paper"
import { renderPage, type FixedSource, type Source } from "@/document/source"

export type Selection = {
  sheet: Sheet
  pages: number[]
  rotations: Record<number, number>
  signal: AbortSignal
}

async function addBitmap(output: PDFDocument, source: FixedSource, number: number, selection: Selection) {
  const { sheet, rotations, signal } = selection
  const { canvas, box } = await renderPage(source, number, rotations[number] ?? 0, sheet, 3, signal)
  const format = source.kind === "image" && source.jpeg ? "image/jpeg" : "image/png"
  const data = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error("Image encoding failed"))), format, 0.95)
  }).finally(() => {
    canvas.width = 0
  })
  signal.throwIfAborted()
  const bytes = await data.arrayBuffer()
  const image = data.type === "image/jpeg" ? await output.embedJpg(bytes) : await output.embedPng(bytes)
  output.addPage([sheet.width, sheet.height]).drawImage(image, box)
}

async function vectorPdf(source: Extract<Source, { kind: "pdf" }>, selection: Selection) {
  const { sheet, pages, rotations, signal } = selection
  const input = await PDFDocument.load(await source.file.arrayBuffer(), { updateMetadata: false })
  const output = await PDFDocument.create({ updateMetadata: false })
  const selected = await Promise.all(
    pages.map(async number => {
      const page = input.getPage(number - 1)
      const view = await source.pdf.getPage(number)
      const [left, bottom, right, top] = view.view
      const annotated = page.node.Annots()?.size() && (await view.getAnnotations({ intent: "print" })).length
      return {
        number,
        page,
        annotated,
        crop: { left, bottom, right, top },
        angle: (view.rotate + (rotations[number] ?? 0)) % 360
      }
    })
  )
  signal.throwIfAborted()
  const filled = selected.filter(({ page, annotated }) => !annotated && page.node.Contents())
  const embedded = await output.embedPages(
    filled.map(item => item.page),
    filled.map(item => item.crop)
  )
  let index = 0
  for (const { page, angle, annotated, number } of selected) {
    signal.throwIfAborted()
    if (annotated) {
      await addBitmap(output, source, number, selection)
      continue
    }
    const target = output.addPage([sheet.width, sheet.height])
    if (!page.node.Contents()) continue
    const content = embedded[index++]
    target.drawPage(content, { ...fitPage(sheet, content, angle), rotate: degrees(-angle) })
  }
  return output.save()
}

async function rasterPdf(source: FixedSource, selection: Selection) {
  const { pages, signal } = selection
  const output = await PDFDocument.create({ updateMetadata: false })
  for (const number of pages) {
    signal.throwIfAborted()
    await addBitmap(output, source, number, selection)
  }
  return output.save()
}

export async function exportPdf(source: Source, selection: Selection) {
  selection.signal.throwIfAborted()
  const vectors = source.kind === "pdf" ? await vectorPdf(source, selection).catch(() => null) : null
  selection.signal.throwIfAborted()
  const bytes =
    source.kind === "docx"
      ? await (await import("@/document/wordPdf")).wordPdf(source, selection)
      : (vectors ?? (await rasterPdf(source, selection)))
  selection.signal.throwIfAborted()
  return new Blob([new Uint8Array(bytes)], { type: "application/pdf" })
}
