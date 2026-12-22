import { DrawPdf } from "canvas-editor-pdf"
import { EditorMode } from "@hufe921/canvas-editor"
import { jsPDF } from "jspdf"
import { pdfFonts, requiresRasterText } from "@/document/fontSubset"
import type { DocumentFonts } from "@/document/fonts"
import { pixelsPerPoint } from "@/document/paper"
import type { Selection } from "@/document/export"
import type { Source } from "@/document/source"

type Operation = { type: string; property?: string; value?: unknown; args?: unknown[] }
type PageContext = { getOperations(): Operation[] }
type PdfBackend = {
  renderPage(index: number, context: PageContext): void
  renderer: { render(context: jsPDF["context2d"], pdf: jsPDF, page: PageContext): void }
}

function layout(draw: DrawPdf, selected: number[]) {
  const { backend } = draw as unknown as { backend: PdfBackend }
  const pages = new Map<number, Operation[]>()
  const wanted = new Set(selected)
  backend.renderPage = (index, context) => {
    if (wanted.has(index + 1)) pages.set(index + 1, context.getOperations())
  }
  draw.render()
  return { pages, renderer: backend.renderer }
}

async function setPageFonts(
  draw: DrawPdf,
  operations: Operation[],
  fonts: ReturnType<typeof pdfFonts>,
  documentFonts: DocumentFonts
) {
  const output: Operation[] = []
  const stack: Array<{
    font: string
    fillStyle: unknown
    textAlign: CanvasTextAlign
    direction: CanvasDirection
  }> = []
  const options = draw.getOptions()
  let font = `${options.defaultSize}px ${options.defaultFont}`
  let fillStyle: unknown = "#000"
  let textAlign: CanvasTextAlign = "left"
  let direction: CanvasDirection = "ltr"
  for (const operation of operations) {
    if (operation.type === "save") stack.push({ font, fillStyle, textAlign, direction })
    if (operation.type === "restore") {
      const state = stack.pop()
      if (state) ({ font, fillStyle, textAlign, direction } = state)
    }
    if (operation.type === "set" && operation.property === "font") {
      font = String(operation.value)
      continue
    }
    if (operation.type === "set" && operation.property === "fillStyle") fillStyle = operation.value
    if (operation.type === "set" && operation.property === "textAlign") textAlign = operation.value as CanvasTextAlign
    if (operation.type === "set" && operation.property === "direction") direction = operation.value as CanvasDirection
    if (operation.type === "setFont") continue
    if (operation.type !== "fillText") {
      output.push(operation)
      continue
    }
    const [text, left, baseline] = operation.args as [string, number, number]
    if (requiresRasterText(text)) {
      const raster = await documentFonts.rasterize(font, text, left, baseline, fillStyle, textAlign, direction)
      output.push({
        type: "drawImage",
        args: [raster.canvas, raster.left, raster.top, raster.width, raster.height]
      })
      continue
    }
    const spans = await fonts.spans(font, text)
    const size = /(\d*\.?\d+)px/.exec(font)?.[1] ?? options.defaultSize
    let position = left
    for (const [index, span] of spans.entries()) {
      if (index) position += draw.measureText(font, spans[index - 1].text).width
      output.push(
        { type: "set", property: "font", value: `${size}px ${span.id}` },
        { type: "setFont", args: [span.id, "normal"] },
        { type: "fillText", args: [span.text, position, baseline] }
      )
    }
  }
  return output
}

export async function wordPdf(source: Extract<Source, { kind: "docx" }>, selection: Selection) {
  const { sheet, pages, signal } = selection
  const { options, data } = source.editor.command.getValue()
  const draw = new DrawPdf({ ...options, mode: EditorMode.PRINT, scale: 1 }, data)
  try {
    const layoutResult = layout(draw, pages)
    const fonts = pdfFonts(source.fonts)
    const prepared: Operation[][] = []
    for (const number of pages) {
      signal.throwIfAborted()
      const operations = layoutResult.pages.get(number)
      if (!operations) throw new Error("Printed page missing from the document layout")
      prepared.push(await setPageFonts(draw, operations, fonts, source.fonts))
    }
    const orientation = sheet.width > sheet.height ? "landscape" : "portrait"
    const format = [sheet.width * pixelsPerPoint, sheet.height * pixelsPerPoint]
    const pdf = new jsPDF({
      orientation,
      format,
      unit: "px",
      hotfixes: ["px_scaling"],
      compress: true,
      putOnlyUsedFonts: true,
      floatPrecision: 5
    })
    const addImage = pdf.addImage
    pdf.addImage = (...args: unknown[]) => {
      if (typeof args[1] === "string" && args[7] == null) args[7] = "SLOW"
      return Reflect.apply(addImage, pdf, args)
    }
    await fonts.embed(pdf)
    for (const [index, operations] of prepared.entries()) {
      signal.throwIfAborted()
      if (index) pdf.addPage(format, orientation)
      layoutResult.renderer.render(pdf.context2d, pdf, { getOperations: () => operations })
    }
    return new Uint8Array(pdf.output("arraybuffer"))
  } finally {
    draw.destroy()
  }
}
