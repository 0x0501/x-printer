import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { IRangeStyle } from '@hufe921/canvas-editor'
import {
  Bold, ChevronLeft, ChevronRight, FileWarning, Italic, LoaderCircle, Maximize,
  Minus, MoveHorizontal, Plus, Redo2, RotateCw, Underline, Undo2, type LucideIcon,
} from 'lucide-react'
import { paperSize, pixelsPerPoint, type DocumentPreviewProps } from './paper'
import { configureEditor, openFile, renderPage, type Source } from './source'
import { m } from '../paraglide/messages.js'
import { Button } from '../components/ui/button'
import './document.css'

export type { DocumentPreviewProps } from './paper'

const messages = () => ({
  preview: m.doc_preview(), editing: m.doc_editing(), loading: m.doc_loading(),
  undo: m.doc_undo(), redo: m.doc_redo(), bold: m.doc_bold(), italic: m.doc_italic(), underline: m.doc_underline(),
  previous: m.doc_previous(), next: m.doc_next(), page: m.doc_page(), rotate: m.doc_rotate(),
  zoomIn: m.doc_zoom_in(), zoomOut: m.doc_zoom_out(), fit: m.doc_fit(), width: m.doc_width(),
})

type ToolProps = {
  icon: LucideIcon
  label: string
  onClick: () => void
  pressed?: boolean
  disabled?: boolean
}

function Tool({ icon: Icon, label, onClick, pressed, disabled }: ToolProps) {
  return (
    <Button variant="ghost" label={label} aria-pressed={pressed}
      disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={onClick}>
      <Icon />
    </Button>
  )
}

type Zoom = 'page' | 'width' | number
type Failure = 'bad_file' | 'doc_locked' | 'doc_invalid'

function pageHeight(host: HTMLDivElement) {
  const first = host.querySelector('canvas[data-index]')
  if (!first) return 0
  return first.getBoundingClientRect().height + parseFloat(getComputedStyle(first).marginBottom)
}

export default function DocumentPreview(props: DocumentPreviewProps) {
  const { file, paper, orientation, margin, locale } = props
  const text = useMemo(messages, [locale])
  const viewportId = useId()
  const viewport = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const pageContent = useRef<HTMLDivElement>(null)
  const latest = useRef(props)
  useLayoutEffect(() => { latest.current = props })

  const [loaded, setLoaded] = useState<{ file: File; source: Source; signal: AbortSignal } | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [pages, setPages] = useState(0)
  const [page, setPage] = useState(1)
  const [draft, setDraft] = useState<string | null>(null)
  const [zoom, setZoom] = useState<Zoom>('page')
  const [area, setArea] = useState({ width: 0, height: 0 })
  const [rotations, setRotations] = useState<Record<number, number>>({})
  const [style, setStyle] = useState<IRangeStyle | null>(null)
  const source = loaded?.file === file ? loaded.source : null
  const editor = source?.kind === 'docx' ? source.editor : null
  const rotation = rotations[page] ?? 0
  const sheet = useMemo(() => paperSize(paper, orientation, margin), [paper, orientation, margin])
  const error = sheet ? failure : 'doc_invalid'
  const fitWidth = sheet ? area.width / (sheet.width * pixelsPerPoint) : 0
  const fitHeight = sheet ? area.height / (sheet.height * pixelsPerPoint) : 0
  const scale = typeof zoom === 'number' ? zoom : zoom === 'width' ? fitWidth : Math.min(fitWidth, fitHeight)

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
    setFailure(null)
    setPages(0)
    setPage(1)
    setDraft(null)
    setRotations({})
    setStyle(null)
    setZoom('page')
    viewport.current!.scrollTo(0, 0)
    latest.current.onReady(null)
    openFile(file, mount, signal).then(result => {
      if (signal.aborted) return
      if (result.kind === 'docx') {
        result.editor.listener.rangeStyleChange = setStyle
        result.editor.listener.pageSizeChange = count => {
          if (signal.aborted) return
          setPages(count)
          setPage(current => Math.min(count, current))
        }
        setZoom('width')
      } else {
        setPages(result.kind === 'pdf' ? result.pdf.numPages : 1)
      }
      setLoaded({ file, source: result, signal })
    }).catch(reason => {
      if (!signal.aborted) setFailure(reason?.name === 'PasswordException' ? 'doc_locked' : 'bad_file')
    })
    return () => {
      controller.abort()
      mount.replaceChildren()
      latest.current.onReady(null)
    }
  }, [file])

  useLayoutEffect(() => {
    if (!editor || !sheet || !scale) return
    const scroll = viewport.current!
    const height = pageHeight(host.current!)
    const offset = height ? scroll.scrollTop / height : 0
    configureEditor(editor, sheet)
    editor.command.executePageScale(scale)
    editor.command.executeSetLocale(locale === 'zh' ? 'zhCN' : 'en')
    scroll.scrollTop = offset * pageHeight(host.current!)
    setPages(host.current!.querySelectorAll('canvas[data-index]').length)
  }, [editor, sheet, scale, locale])

  useLayoutEffect(() => {
    pageContent.current?.replaceChildren()
  }, [file, page])

  useEffect(() => {
    if (!source || source.kind === 'docx' || !sheet || !scale) return
    const controller = new AbortController()
    const { signal } = controller
    const target = pageContent.current!
    const density = Math.min(3, Math.max(1, pixelsPerPoint * scale * window.devicePixelRatio))
    renderPage(source, page, rotation, sheet, density, signal).then(({ canvas, box }) => {
      if (signal.aborted) return
      canvas.style.width = `${100 * box.width / sheet.width}%`
      canvas.style.height = `${100 * box.height / sheet.height}%`
      target.replaceChildren(canvas)
      setFailure(null)
    }).catch(() => {
      if (!signal.aborted) setFailure('bad_file')
    })
    return () => controller.abort()
  }, [source, page, rotation, sheet, scale])

  useLayoutEffect(() => {
    if (error) {
      latest.current.onReady(null)
      latest.current.onError(error)
      return
    }
    if (!source || !loaded || !sheet || !pages) return
    const { signal } = loaded
    latest.current.onReady({
      pages,
      async exportPdf(selected) {
        if (!selected.length || selected.some(number => !Number.isInteger(number) || number < 1 || number > pages)) {
          throw new Error(m.bad_range())
        }
        const selection = { pages: [...selected], sheet, rotations, signal }
        try {
          const { exportPdf } = await import('./export')
          return await exportPdf(source, selection)
        } catch (reason) {
          signal.throwIfAborted()
          latest.current.onError('doc_export')
          throw new Error(m.doc_export(), { cause: reason })
        }
      },
    })
  }, [source, loaded, sheet, pages, rotations, error])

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

  const fitPage = zoom === 'page'
  const showPaper = !!source && !error && !!scale
  return (
    <section className="xp-document" aria-label={text.preview} lang={locale}>
      <div className="xp-tools" editor-component="menu" hidden={!source || !!error}>
        {editor ? (
          <div role="group" aria-label={text.editing} className="xp-edit">
            <Tool icon={Undo2} label={text.undo} disabled={!style?.undo} onClick={() => editor.command.executeUndo()} />
            <Tool icon={Redo2} label={text.redo} disabled={!style?.redo} onClick={() => editor.command.executeRedo()} />
            <span className="xp-divider" />
            <Tool icon={Bold} label={text.bold} pressed={!!style?.bold} onClick={() => editor.command.executeBold()} />
            <Tool icon={Italic} label={text.italic} pressed={!!style?.italic} onClick={() => editor.command.executeItalic()} />
            <Tool icon={Underline} label={text.underline} pressed={!!style?.underline} onClick={() => editor.command.executeUnderline()} />
          </div>
        ) : (
          <Tool icon={RotateCw} label={text.rotate} onClick={() => setRotations({ ...rotations, [page]: (rotation + 90) % 360 })} />
        )}
        <div className="xp-pager">
          <Tool icon={ChevronLeft} label={text.previous} disabled={page <= 1} onClick={() => goTo(page - 1)} />
          <input aria-label={text.page} inputMode="numeric" value={draft ?? page}
            onFocus={event => event.currentTarget.select()}
            onChange={event => setDraft(event.target.value.replace(/\D/g, ''))}
            onBlur={() => goTo(draft ? Number(draft) : page)}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                event.currentTarget.blur()
              }
            }} />
          <span>/</span><span>{pages}</span>
          <Tool icon={ChevronRight} label={text.next} disabled={page >= pages} onClick={() => goTo(page + 1)} />
        </div>
        <div className="xp-zoom">
          <Tool icon={Minus} label={text.zoomOut} disabled={scale <= 0.15} onClick={() => setZoom(Math.max(0.15, scale / 1.25))} />
          <span>{Math.round(scale * 100)}%</span>
          <Tool icon={Plus} label={text.zoomIn} disabled={scale >= 3} onClick={() => setZoom(Math.min(3, scale * 1.25))} />
          <span className="xp-divider" />
          <Tool icon={fitPage ? MoveHorizontal : Maximize} label={fitPage ? text.width : text.fit}
            onClick={() => setZoom(fitPage ? 'width' : 'page')} />
        </div>
      </div>
      <div className="xp-viewport" id={viewportId} ref={viewport} onScroll={trackPage}>
        <div ref={host} className="xp-editor" hidden={!editor || !showPaper} />
        <div className="xp-paper" ref={pageContent} hidden={!!editor || !showPaper} role="img"
          aria-label={`${file.name} · ${text.page} ${page} / ${pages}`}
          style={sheet ? { width: sheet.width * pixelsPerPoint * scale, height: sheet.height * pixelsPerPoint * scale } : undefined} />
      </div>
      {!showPaper && (
        <div className="xp-message" role={error ? 'alert' : 'status'}>
          {error ? <FileWarning size={24} /> : <LoaderCircle size={24} className="xp-spinner" />}
          {error ? m[error]() : text.loading}
        </div>
      )}
    </section>
  )
}
