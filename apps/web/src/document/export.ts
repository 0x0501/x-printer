import { degrees, PDFDocument } from 'pdf-lib'
import { fit, type Sheet } from './paper'
import { renderPage, type FixedSource, type Source } from './source'

type Selection = {
  sheet: Sheet
  pages: number[]
  rotations: Record<number, number>
  signal: AbortSignal
}

async function addBitmap(output: PDFDocument, source: FixedSource, number: number, selection: Selection) {
  const { sheet, rotations, signal } = selection
  const { canvas, box } = await renderPage(source, number, rotations[number] ?? 0, sheet, 3, signal)
  const data = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Image encoding failed')))
  })
  canvas.width = 0
  const image = await output.embedPng(await data.arrayBuffer())
  output.addPage([sheet.width, sheet.height]).drawImage(image, box)
}

async function vectorPdf(source: Extract<Source, { kind: 'pdf' }>, selection: Selection) {
  const { sheet, pages, rotations, signal } = selection
  const input = await PDFDocument.load(await source.file.arrayBuffer())
  const output = await PDFDocument.create()
  const selected = await Promise.all(pages.map(async number => {
    const page = input.getPage(number - 1)
    const view = await source.pdf.getPage(number)
    const [left, bottom, right, top] = view.view
    const annotated = page.node.Annots()?.size() && (await view.getAnnotations({ intent: 'print' })).length
    return {
      number,
      page,
      annotated,
      crop: { left, bottom, right, top },
      angle: (view.rotate + (rotations[number] ?? 0)) % 360,
    }
  }))
  signal.throwIfAborted()
  const filled = selected.filter(({ page, annotated }) => !annotated && page.node.Contents())
  const embedded = await output.embedPages(filled.map(item => item.page), filled.map(item => item.crop))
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
    const sideways = angle % 180 !== 0
    const box = sideways ? fit(sheet, content.height, content.width) : fit(sheet, content.width, content.height)
    target.drawPage(content, {
      x: box.x + (angle === 180 || angle === 270 ? box.width : 0),
      y: box.y + (angle === 90 || angle === 180 ? box.height : 0),
      width: sideways ? box.height : box.width,
      height: sideways ? box.width : box.height,
      rotate: degrees(-angle),
    })
  }
  return output.save()
}

async function rasterPdf(source: Source, selection: Selection) {
  const { sheet, pages, signal } = selection
  const output = await PDFDocument.create()
  if (source.kind === 'docx') {
    const { EditorMode } = await import('@hufe921/canvas-editor')
    signal.throwIfAborted()
    const { command } = source.editor
    const { scale } = command.getOptions()
    const images = await command.getImage({ mode: EditorMode.PRINT, pixelRatio: 2 / scale })
    for (const number of pages) {
      signal.throwIfAborted()
      const image = await output.embedPng(images[number - 1])
      output.addPage([sheet.width, sheet.height]).drawImage(image, {
        width: sheet.width, height: sheet.height, x: 0, y: 0,
      })
    }
  } else {
    for (const number of pages) {
      signal.throwIfAborted()
      await addBitmap(output, source, number, selection)
    }
  }
  return output.save()
}

export async function exportPdf(source: Source, selection: Selection) {
  selection.signal.throwIfAborted()
  const vectors = source.kind === 'pdf' ? await vectorPdf(source, selection).catch(() => null) : null
  selection.signal.throwIfAborted()
  const bytes = vectors ?? await rasterPdf(source, selection)
  selection.signal.throwIfAborted()
  return new Blob([new Uint8Array(bytes)], { type: 'application/pdf' })
}
