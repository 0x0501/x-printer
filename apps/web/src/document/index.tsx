import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { IRangeStyle } from "@hufe921/canvas-editor"
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileWarning,
  LoaderCircle,
  Maximize,
  Minus,
  MoveHorizontal,
  Plus,
  RotateCw
} from "lucide-react"
import { MissingGlyphError, paperSize, pixelsPerPoint, type DocumentPreviewProps } from "@/document/paper"
import { configureEditor, isPdf, openFile, renderPage, type Source } from "@/document/source"
import { m } from "@/paraglide/messages.js"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tool } from "@/document/tool"
import { useWheelZoom, type Zoom } from "@/document/zoom"
import "@/styles/features/document.css"

export type { DocumentPreviewProps } from "@/document/paper"

const Toolbar = lazy(() => import("@/document/toolbar"))
type Failure = "bad_file" | "doc_locked" | "doc_invalid" | "doc_timeout"

function pageHeight(host: HTMLDivElement) {
  const first = host.querySelector("canvas[data-index]")
  if (!first) return 0
  return first.getBoundingClientRect().height + parseFloat(getComputedStyle(first).marginBottom)
}

export default function DocumentPreview(props: DocumentPreviewProps) {
  const { file, paper, orientation, margin, layout } = props
  const viewportId = useId()
  const viewport = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const pageContent = useRef<HTMLDivElement>(null)
  const latest = useRef(props)
  useLayoutEffect(() => {
    latest.current = props
  })

  const [loaded, setLoaded] = useState<{ file: File; source: Source; signal: AbortSignal } | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [loadingFonts, setLoadingFonts] = useState(false)
  const [pages, setPages] = useState(0)
  const [page, setPage] = useState(1)
  const [draft, setDraft] = useState<string | null>(null)
  const [zoom, setZoom] = useState<Zoom>("page")
  const [area, setArea] = useState({ width: 0, height: 0 })
  const [rotations, setRotations] = useState<Record<number, number>>({})
  const [style, setStyle] = useState<IRangeStyle | null>(null)
  const source = loaded?.file === file ? loaded.source : null
  const editor = source?.kind === "docx" ? source.editor : null
  const rotation = rotations[page] ?? 0
  const sheet = useMemo(() => paperSize(paper, orientation, margin, layout), [paper, orientation, margin, layout])
  const error = sheet ? failure : "doc_invalid"
  const fitWidth = sheet ? area.width / (sheet.width * pixelsPerPoint) : 0
  const fitHeight = sheet ? area.height / (sheet.height * pixelsPerPoint) : 0
  const scale = typeof zoom === "number" ? zoom : Math.min(3, fitWidth, zoom === "width" ? Infinity : fitHeight)

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setArea({ width, height })
    })
    observer.observe(viewport.current!)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const mount = host.current!
    setLoaded(null)
    setLoadingFonts(false)
    setFailure(null)
    setPages(0)
    setPage(1)
    setDraft(null)
    setRotations({})
    setStyle(null)
    setZoom("page")
    viewport.current!.scrollTo(0, 0)
    latest.current.onReady(null)
    // A worker can stop responding without settling the PDF.js loading promise.
    const timeout = isPdf(file)
      ? window.setTimeout(() => {
          controller.abort()
          setFailure("doc_timeout")
        }, 30_000)
      : undefined
    openFile(
      file,
      mount,
      viewportId,
      signal,
      source => {
        setLoadingFonts(true)
        setZoom("width")
        setLoaded({ file, source, signal })
      },
      () => {
        if (!signal.aborted) latest.current.onError("doc_font_failed")
      }
    )
      .then(result => {
        if (signal.aborted) return
        // Fetch the exporter while the user reviews the preview and print options.
        void import("@/document/export").catch(() => null)
        setLoadingFonts(false)
        if (result.kind === "docx") {
          result.editor.listener.rangeStyleChange = setStyle
          result.editor.listener.pageSizeChange = count => {
            if (signal.aborted) return
            setPages(count)
            setPage(current => Math.min(count, current))
          }
          setZoom("width")
        } else {
          setPages(result.kind === "pdf" ? result.pdf.numPages : 1)
        }
        setLoaded({ file, source: result, signal })
      })
      .catch(reason => {
        if (!signal.aborted) setFailure(reason?.name === "PasswordException" ? "doc_locked" : "bad_file")
      })
      .finally(() => window.clearTimeout(timeout))
    return () => {
      window.clearTimeout(timeout)
      controller.abort()
      mount.replaceChildren()
      latest.current.onReady(null)
    }
  }, [file, viewportId, attempt])

  useLayoutEffect(() => {
    if (!editor || !sheet || !scale) return
    const scroll = viewport.current!
    const height = pageHeight(host.current!)
    const offset = height ? scroll.scrollTop / height : 0
    configureEditor(editor, sheet)
    editor.command.executePageScale(scale)
    editor.command.executeSetLocale("en")
    scroll.scrollTop = offset * pageHeight(host.current!)
    setPages(host.current!.querySelectorAll("canvas[data-index]").length)
  }, [editor, sheet, scale])

  useWheelZoom(viewport, editor ? host : pageContent, source && !error ? scale : 0, setZoom)

  useLayoutEffect(() => {
    pageContent.current?.replaceChildren()
  }, [file, page])

  useEffect(() => {
    if (!source || source.kind === "docx" || !sheet || !scale) return
    const controller = new AbortController()
    const { signal } = controller
    const target = pageContent.current!
    const density = Math.min(3, Math.max(1, pixelsPerPoint * scale * window.devicePixelRatio))
    renderPage(source, page, rotation, sheet, density, signal)
      .then(({ canvas, box }) => {
        if (signal.aborted) return
        canvas.style.width = `${(100 * box.width) / sheet.width}%`
        canvas.style.height = `${(100 * box.height) / sheet.height}%`
        canvas.style.left = `${(100 * box.x) / sheet.width}%`
        canvas.style.bottom = `${(100 * box.y) / sheet.height}%`
        target.replaceChildren(canvas)
        setFailure(null)
      })
      .catch(() => {
        if (!signal.aborted) setFailure("bad_file")
      })
    return () => controller.abort()
  }, [source, page, rotation, sheet, scale])

  useLayoutEffect(() => {
    if (error) {
      latest.current.onReady(null)
      latest.current.onError(error)
      return
    }
    if (!source || !loaded || !sheet || !pages || loadingFonts) return
    const { signal } = loaded
    latest.current.onReady({
      pages,
      async exportPdf(selected) {
        if (!selected.length || selected.some(number => !Number.isInteger(number) || number < 1 || number > pages)) {
          throw new Error(m.bad_range())
        }
        const selection = { pages: [...selected], sheet, rotations, signal }
        try {
          const { exportPdf } = await import("@/document/export")
          return await exportPdf(source, selection)
        } catch (reason) {
          signal.throwIfAborted()
          if (reason instanceof MissingGlyphError) throw reason
          latest.current.onError("doc_export")
          throw new Error(m.doc_export(), { cause: reason })
        }
      }
    })
  }, [source, loaded, sheet, pages, rotations, error, loadingFonts])

  function goTo(number: number) {
    const target = Math.max(1, Math.min(pages, number))
    setDraft(null)
    setPage(target)
    const scroll = viewport.current!
    scroll.scrollTop = (target - 1) * pageHeight(host.current!)
  }

  function trackPage() {
    if (!editor) return
    const scroll = viewport.current!
    const height = pageHeight(host.current!)
    if (!height) return
    const center = scroll.scrollTop + Math.min(scroll.clientHeight, height) / 2
    setPage(Math.min(pages, Math.floor(center / height) + 1))
  }

  const fitPage = zoom === "page"
  const showPaper = !!source && !error && !!scale
  const rotate = () => setRotations({ ...rotations, [page]: (rotation + 90) % 360 })
  return (
    <section className="xp-document" aria-label={m.doc_preview()}>
      {loadingFonts && !error && (
        <div className="xp-toolbar" role="status">
          <LoaderCircle size={16} className="xp-spinner" />
          {m.doc_font_loading()}
        </div>
      )}
      {source?.kind === "docx" && !loadingFonts && !error && (
        <Suspense fallback={<div className="xp-toolbar" />}>
          <Toolbar editor={source.editor} fonts={source.fonts} style={style} pages={pages} page={page} goTo={goTo} />
        </Suspense>
      )}
      <ScrollArea
        className="xp-scroll"
        orientation="both"
        contentClassName="xp-sheets"
        viewportProps={{
          className: "xp-viewport",
          id: viewportId,
          ref: viewport,
          onScroll: trackPage,
          "aria-label": m.doc_preview()
        }}
      >
        <div ref={host} className="xp-editor" inert={loadingFonts} hidden={!editor || !showPaper} />
        <div
          className="xp-paper"
          ref={pageContent}
          hidden={!!editor || !showPaper}
          role="img"
          aria-label={`${file.name} · ${m.doc_page()} ${page} / ${pages}`}
          style={
            sheet
              ? { width: sheet.width * pixelsPerPoint * scale, height: sheet.height * pixelsPerPoint * scale }
              : undefined
          }
        />
      </ScrollArea>
      <div className="xp-tools" editor-component="menu" hidden={!source || !!error}>
        {!editor && (
          <div className="xp-rotate">
            <Tool icon={RotateCw} label={m.doc_rotate()} onClick={rotate} />
          </div>
        )}
        <div className="xp-pager">
          <Tool icon={ChevronLeft} label={m.doc_previous()} disabled={page <= 1} onClick={() => goTo(page - 1)} />
          <Input
            aria-label={m.doc_page()}
            inputMode="numeric"
            value={draft ?? page}
            onFocus={event => event.currentTarget.select()}
            onChange={event => setDraft(event.target.value.replace(/\D/g, ""))}
            onBlur={() => goTo(draft ? Number(draft) : page)}
            onKeyDown={event => {
              if (event.key === "Enter") {
                event.preventDefault()
                event.currentTarget.blur()
              }
            }}
          />
          <span>/</span>
          <span>{pages}</span>
          <Tool icon={ChevronRight} label={m.doc_next()} disabled={page >= pages} onClick={() => goTo(page + 1)} />
        </div>
        <div className="xp-zoom">
          <Tool
            icon={Minus}
            label={m.doc_zoom_out()}
            disabled={scale <= 0.15}
            onClick={() => setZoom(Math.max(0.15, scale / 1.25))}
          />
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" caption label={`${Math.round(scale * 100)}%`} aria-haspopup="menu">
                <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent editor-component="menu" className="min-w-32">
              <DropdownMenuItem onSelect={() => setZoom("width")}>
                <MoveHorizontal />
                {m.doc_width()}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setZoom("page")}>
                <Maximize />
                {m.doc_fit()}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {[0.5, 0.75, 1, 1.25, 1.5, 2, 3].map(value => (
                <DropdownMenuItem key={value} onSelect={() => setZoom(value)}>
                  {value * 100}%
                </DropdownMenuItem>
              ))}
              {!editor && (
                <DropdownMenuItem onSelect={rotate}>
                  <RotateCw />
                  {m.doc_rotate()}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          <Tool
            icon={Plus}
            label={m.doc_zoom_in()}
            disabled={scale >= 3}
            onClick={() => setZoom(Math.min(3, scale * 1.25))}
          />
          <span className="xp-divider" />
          <Tool
            icon={fitPage ? MoveHorizontal : Maximize}
            label={fitPage ? m.doc_width() : m.doc_fit()}
            onClick={() => setZoom(fitPage ? "width" : "page")}
          />
        </div>
        {props.action}
      </div>
      {!showPaper && (
        <div className="xp-message" role={error ? "alert" : "status"}>
          {error ? <FileWarning size={24} /> : <LoaderCircle size={24} className="xp-spinner" />}
          {error ? m[error]() : m.doc_loading()}
          {error === "doc_timeout" && (
            <Button
              label={m.doc_retry()}
              caption
              onClick={() => {
                props.onError("")
                setAttempt(value => value + 1)
              }}
            />
          )}
        </div>
      )}
    </section>
  )
}
