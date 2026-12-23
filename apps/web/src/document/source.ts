import type Editor from "@hufe921/canvas-editor"
import type { PDFDocumentProxy } from "pdfjs-dist"
import { fit, pixelsPerPoint, type Sheet } from "@/document/paper"
import type { DocumentFonts } from "@/document/fonts"

export type FixedSource =
  | { kind: "image"; bitmap: ImageBitmap; jpeg: boolean }
  | { kind: "pdf"; pdf: PDFDocumentProxy; file: File }

export type Source = FixedSource | { kind: "docx"; editor: Editor; fonts: DocumentFonts }

type WordSource = Extract<Source, { kind: "docx" }>

export function isPdf(file: File) {
  return /\.pdf$/i.test(file.name) || file.type === "application/pdf"
}

export async function openFile(
  file: File,
  host: HTMLDivElement,
  viewportId: string,
  signal: AbortSignal,
  onPreview: (source: WordSource) => void,
  onFontError: () => void
): Promise<Source> {
  if (
    /\.docx$/i.test(file.name) ||
    file.type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    const [canvas, { default: docx }, { DocumentFonts }, { docxFonts }, input] = await Promise.all([
      import("@hufe921/canvas-editor"),
      import("@hufe921/canvas-editor-plugin-docx"),
      import("@/document/fonts"),
      import("@/document/docxFonts"),
      file.arrayBuffer()
    ])
    signal.throwIfAborted()
    const fonts = new DocumentFonts(signal)
    const [{ arrayBuffer, split }] = await Promise.all([docxFonts(input, signal), fonts.discover().catch(onFontError)])
    signal.throwIfAborted()
    const container = document.createElement("div")
    host.append(container)
    let editor = new canvas.Editor(container, [], {
      scrollContainerSelector: `#${CSS.escape(viewportId)}`,
      pageNumber: { disabled: true },
      lineBreak: { disabled: true },
      marginIndicatorSize: 12,
      marginIndicatorColor: "#ccd5e2",
      shortcutDisableKeys: [canvas.INTERNAL_SHORTCUT_KEY.PAGE_SCALE]
    })
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      editor.destroy()
    }
    signal.addEventListener("abort", dispose, { once: true })
    try {
      editor.use(docx)
      await editor.command.executeImportDocx({ arrayBuffer })
      signal.throwIfAborted()
      const { data, options } = editor.command.getValue()
      const defaultFont = editor.command.getOptions().defaultFont
      const configuration = {
        ...options,
        defaultFont: split?.(data, defaultFont) ?? defaultFont,
        header: { ...options.header, disabled: !data.header?.length },
        footer: { ...options.footer, disabled: !data.footer?.length }
      }
      editor.command.executeUpdateOptions(configuration)
      editor.command.executePaperDirection(canvas.PaperDirection.VERTICAL)
      const breaks = data.main.filter(element => element.type === canvas.ElementType.PAGE_BREAK && !element.value)
      if (breaks.length || split) {
        for (const element of breaks) element.value = "\n"
        editor.command.executeSetValue(data)
      }
      const typefaces = fonts.prepare(data, configuration.defaultFont)
      onPreview({ kind: "docx", editor, fonts })
      const loaded = await typefaces.catch(() => {
        onFontError()
        return true
      })
      signal.throwIfAborted()
      if (loaded) {
        dispose()
        const target = document.createElement("div")
        host.replaceChildren(target)
        editor = new canvas.Editor(target, data, { ...configuration, paperDirection: canvas.PaperDirection.VERTICAL })
        disposed = false
        editor.use(docx)
      }
      return { kind: "docx", editor, fonts }
    } catch (error) {
      signal.removeEventListener("abort", dispose)
      if (!signal.aborted) dispose()
      throw error
    }
  }

  if (isPdf(file)) {
    // Mobile WebKit needs the PDF.js polyfills in both the window and the worker.
    const [pdfjs, { default: workerUrl }, { BinaryDataFactory }, data] = await Promise.all([
      import("pdfjs-dist/legacy/build/pdf.mjs"),
      import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"),
      import("@/document/pdfAssets"),
      file.arrayBuffer()
    ])
    signal.throwIfAborted()
    // Keep a handle so cancellation also stops a worker stalled before its first message.
    let port: Worker | undefined
    try {
      port = new Worker(workerUrl, { type: "module" })
    } catch {
      // Let PDF.js fall back to its main-thread implementation when workers are blocked.
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
    }
    const worker = port ? pdfjs.PDFWorker.create({ port }) : undefined
    const task = pdfjs.getDocument({ data, worker, BinaryDataFactory, useWorkerFetch: false })
    const dispose = () => {
      // PDF.js normally waits for the worker to acknowledge shutdown.
      const limit = window.setTimeout(() => port?.terminate(), 1000)
      const stop = () => {
        window.clearTimeout(limit)
        worker?.destroy()
        port?.terminate()
      }
      void task.destroy().then(stop, stop)
    }
    signal.addEventListener("abort", dispose, { once: true })
    try {
      const pdf = await task.promise
      return { kind: "pdf", pdf, file }
    } catch (error) {
      signal.removeEventListener("abort", dispose)
      if (!signal.aborted) dispose()
      throw error
    }
  }

  // The browser infers file.type from the extension. Preserve alpha on mislabeled PNGs.
  const header = new Uint8Array(await file.slice(0, 3).arrayBuffer())
  const jpeg = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff
  signal.throwIfAborted()
  const bitmap = await createImageBitmap(file)
  if (signal.aborted) bitmap.close()
  signal.throwIfAborted()
  signal.addEventListener("abort", () => bitmap.close(), { once: true })
  return { kind: "image", bitmap, jpeg }
}

export function configureEditor(editor: Editor, sheet: Sheet) {
  const { command } = editor
  const width = Math.round(sheet.width * pixelsPerPoint)
  const height = Math.round(sheet.height * pixelsPerPoint)
  const current = command.getOptions()
  if (current.width !== width || current.height !== height) command.executePaperSize(width, height)
  const options = command.getOptions()
  const { top, right, bottom, left } = sheet.margins
  const margins: typeof options.margins = [
    top * pixelsPerPoint,
    right * pixelsPerPoint,
    bottom * pixelsPerPoint,
    left * pixelsPerPoint
  ]
  if (
    options.margins.some((value, index) => value !== margins[index]) ||
    options.header.top !== margins[0] ||
    options.footer.bottom !== margins[2]
  ) {
    command.executeUpdateOptions({
      ...options,
      margins,
      header: { ...options.header, top: margins[0] },
      footer: { ...options.footer, bottom: margins[2] }
    })
  }
}

export async function renderPage(
  source: FixedSource,
  number: number,
  rotation: number,
  sheet: Sheet,
  density: number,
  signal: AbortSignal
) {
  const canvas = document.createElement("canvas")
  if (source.kind === "pdf") {
    const page = await source.pdf.getPage(number)
    signal.throwIfAborted()
    const angle = (page.rotate + rotation) % 360
    const view = page.getViewport({ scale: 1, rotation: angle })
    const box = fit(sheet, view.width, view.height)
    const viewport = page.getViewport({ scale: (density * box.width) / view.width, rotation: angle })
    canvas.width = Math.ceil(viewport.width)
    canvas.height = Math.ceil(viewport.height)
    const task = page.render({ canvas, viewport, intent: "print" })
    const cancel = () => task.cancel()
    signal.addEventListener("abort", cancel, { once: true })
    try {
      await task.promise
    } finally {
      signal.removeEventListener("abort", cancel)
    }
    return { canvas, box }
  }

  const { bitmap } = source
  const sideways = rotation % 180 !== 0
  const width = sideways ? bitmap.height : bitmap.width
  const height = sideways ? bitmap.width : bitmap.height
  const box = fit(sheet, width, height)
  const scale = Math.min(1, (density * box.width) / width)
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext("2d")!
  context.imageSmoothingQuality = "high"
  context.translate(canvas.width / 2, canvas.height / 2)
  context.rotate((rotation * Math.PI) / 180)
  const drawWidth = sideways ? canvas.height : canvas.width
  const drawHeight = sideways ? canvas.width : canvas.height
  context.drawImage(bitmap, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight)
  return { canvas, box }
}
