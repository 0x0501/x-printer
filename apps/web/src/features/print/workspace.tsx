import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { FileText, Image, LoaderCircle, Minus, Plus, Printer, Replace, Upload, X } from "lucide-react"
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react"
import { create } from "zustand"
import {
  compatible,
  jobColor,
  maxMargin,
  pageMargins,
  pageNumbers,
  papers,
  type Access,
  type Destination,
  type JobTracking,
  type PageSubset,
  type PrintLayout,
  type Settings
} from "@x-printer/shared"
import { Busy, ErrorText } from "@/components/shared"
import { Verification } from "@/components/verification"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetClose, SheetContent } from "@/components/ui/sheet"
import type { DocumentPreviewProps } from "@/document"
import { MissingGlyphError } from "@/document/paper"
import { ApiError, explain, request } from "@/lib/api"
import { m } from "@/paraglide/messages.js"

const Preview = lazy(() => import("@/document"))
type PreviewApi = Parameters<DocumentPreviewProps["onReady"]>[0]
type PrintFailure = Parameters<DocumentPreviewProps["onError"]>[0] | "large" | "proof_storage" | Error
const initial: Settings = {
  paper: "A4",
  kind: "pdf",
  orientation: "portrait",
  copies: 1,
  duplex: false,
  manualDuplex: undefined,
  reloadOrder: undefined,
  color: false,
  margin: 0,
  layout: undefined
}
const useSettings = create<{ settings: Settings; update: (patch: Partial<Settings>) => void }>(set => ({
  settings: initial,
  update: patch => set(state => ({ settings: { ...state.settings, ...patch } }))
}))

function submissionId() {
  return "10000000-1000-4000-8000-100000000000".replace(/[018]/g, digit =>
    (Number(digit) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(digit) / 4)))).toString(16)
  )
}

function pendingKey(scope: string) {
  try {
    return localStorage.getItem(scope)
  } catch {
    return null
  }
}

function saveItem(storage: "localStorage" | "sessionStorage", key: string, value: string) {
  try {
    window[storage].setItem(key, value)
    return true
  } catch {
    return false
  }
}

function withSubmissionLock<T>(scope: string, action: () => T) {
  return navigator.locks ? navigator.locks.request(scope, action) : action()
}

function reserve(scope: string) {
  return withSubmissionLock(scope, () => {
    try {
      const previous = localStorage.getItem(scope)
      const key = previous ?? submissionId()
      if (!previous) localStorage.setItem(scope, key)
      return { key, previous }
    } catch {
      throw new ApiError("submission_storage", 0)
    }
  })
}

function lookup(access: string, key: string) {
  return request<{ id: string | null }>("submission", {
    signal: AbortSignal.timeout(15_000),
    headers: { "X-Print-Access": access, "Idempotency-Key": key }
  })
}

function Options({
  title,
  selected,
  options,
  onChange
}: {
  title: string
  selected: boolean
  options: [string, boolean?][]
  onChange: (second: boolean) => void
}) {
  return (
    <div className="option setting">
      <span>{title}</span>
      <RadioGroup aria-label={title} value={String(selected)} onValueChange={value => onChange(value === "true")}>
        {options.map(([text, disabled], index) => (
          <label key={text}>
            <RadioGroupItem value={String(Boolean(index))} disabled={disabled} />
            {text}
          </label>
        ))}
      </RadioGroup>
    </div>
  )
}

function Measurement({
  id,
  label,
  value,
  unit = "mm",
  min = 0,
  max = maxMargin,
  onChange
}: {
  id: string
  label: string
  value: number
  unit?: string
  min?: number
  max?: number
  onChange: (value: number) => void
}) {
  const [empty, setEmpty] = useState(false)
  return (
    <div className="measurement">
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        aria-label={label}
        aria-describedby={`${id}-unit`}
        min={min}
        max={max}
        value={empty ? "" : value}
        onBlur={() => setEmpty(false)}
        onChange={event => {
          const number = event.target.valueAsNumber
          setEmpty(Number.isNaN(number))
          if (Number.isFinite(number)) onChange(Math.max(min, Math.min(max, Math.floor(number))))
        }}
      />
      <span id={`${id}-unit`}>{unit}</span>
    </div>
  )
}

function MarginSettings({
  value,
  onChange,
  onToggle
}: {
  value: Settings["margin"]
  onChange: (value: Settings["margin"]) => void
  onToggle: () => void
}) {
  const sides = [
    ["top", m.margin_top()],
    ["bottom", m.margin_bottom()],
    ["left", m.margin_left()],
    ["right", m.margin_right()]
  ] as const
  return (
    <div className="page-margins">
      <Options
        title={m.margin()}
        options={[[m.margin_uniform()], [m.margin_custom()]]}
        selected={typeof value !== "number"}
        onChange={onToggle}
      />
      {typeof value === "number" ? (
        <Measurement id="margin" label={m.margin()} value={value} onChange={onChange} />
      ) : (
        <div className="margin-grid" role="group" aria-label={m.margin_custom()}>
          {sides.map(([side, label]) => (
            <div key={side}>
              <label htmlFor={`margin-${side}`}>{label}</label>
              <Measurement
                id={`margin-${side}`}
                label={label}
                value={value[side]}
                onChange={distance => onChange({ ...value, [side]: distance })}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function LayoutSettings({
  layout = {},
  disabled,
  onChange
}: {
  layout?: PrintLayout
  disabled: boolean
  onChange: (layout: PrintLayout) => void
}) {
  const positions = [
    ["top", "left", m.top_left()],
    ["top", "center", m.top_center()],
    ["top", "right", m.top_right()],
    ["center", "left", m.middle_left()],
    ["center", "center", m.doc_center()],
    ["center", "right", m.middle_right()],
    ["bottom", "left", m.bottom_left()],
    ["bottom", "center", m.bottom_center()],
    ["bottom", "right", m.bottom_right()]
  ] as const
  return (
    <>
      <div className="setting">
        <label htmlFor="position">{m.print_position()}</label>
        <Select
          disabled={disabled}
          value={`${layout.vertical ?? "center"}-${layout.horizontal ?? "center"}`}
          onValueChange={value => {
            const position = positions.find(([vertical, horizontal]) => `${vertical}-${horizontal}` === value)
            if (position) onChange({ ...layout, vertical: position[0], horizontal: position[1] })
          }}
        >
          <SelectTrigger id="position">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {positions.map(([vertical, horizontal, label]) => (
              <SelectItem key={`${vertical}-${horizontal}`} value={`${vertical}-${horizontal}`}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="setting">
        <label htmlFor="print-scale">{m.print_scale()}</label>
        <Measurement
          id="print-scale"
          label={m.print_scale()}
          value={layout.scale ?? 100}
          unit="%"
          min={1}
          max={100}
          onChange={scale => onChange({ ...layout, scale })}
        />
      </div>
    </>
  )
}

type WorkspaceProps = {
  accessKey: string
  disconnected: boolean
}

export default function Workspace({ access, ...props }: WorkspaceProps & { access?: Access }) {
  return access ? <PrintWorkspace access={access} {...props} /> : <Busy />
}

function PrintWorkspace({ access, accessKey, disconnected }: WorkspaceProps & { access: Access }) {
  const { settings: draft, update } = useSettings()
  const navigate = useNavigate()
  const client = useQueryClient()
  const [file, setFile] = useState<File>()
  const [preview, setPreview] = useState<PreviewApi>(null)
  const [custom, setCustom] = useState(false)
  const [subset, setSubset] = useState<PageSubset>("all")
  const [range, setRange] = useState("")
  const alternateMargin = useRef<Settings["margin"]>(undefined)
  const [token, setToken] = useState("")
  const [challenge, setChallenge] = useState(0)
  const submitting = useRef(false)
  const [sending, setSending] = useState(false)
  const [slowUpload, setSlowUpload] = useState<{ key: string; controller: AbortController }>()
  const [target, setTarget] = useState("")
  const lastPrinter = useRef<string | undefined>(undefined)
  const [failure, setError] = useState<PrintFailure | "">("")
  const error = failure instanceof Error ? explain(failure) : failure && m[failure]()
  const [drag, setDrag] = useState(false)
  const scope = `pending-print:${access.submissionScope}`
  const [pending, setPending] = useState(() => pendingKey(scope))
  const previous = useQuery({
    queryKey: ["submission", scope, pending],
    queryFn: () => lookup(accessKey, pending!),
    enabled: !!pending && (!sending || slowUpload?.key === pending),
    refetchInterval: query => (query.state.data?.id ? false : 5000),
    gcTime: 0
  })
  const recovered = pending && previous.data?.id
  useEffect(() => {
    // The server may have committed the job even if the POST response never arrives.
    if (recovered && slowUpload?.key === pending) slowUpload.controller.abort()
  }, [pending, recovered, slowUpload])
  const picker = useRef<HTMLInputElement>(null)
  const [compact, setCompact] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const hasPrinters = access.printers.length > 0
  const printer = access.fixedPrinter ? access.printers[0] : access.printers.find(item => item.id === target)
  const settings = { ...draft, color: jobColor(access.colorMode, draft) }
  const word = !!file && settings.kind === "docx"
  const pages = pageNumbers(custom ? range || " " : "", preview?.pages ?? 0, subset)
  const tooMany = (preview?.pages ?? 0) > 200 || pages.length * settings.copies > 500
  const unavailable = printer ? !compatible(printer, settings) : hasPrinters && !!target && !access.fixedPrinter
  const problem = disconnected
    ? m.network()
    : settings.manualDuplex && Math.ceil(pages.length / 2) * settings.copies > 200
      ? m.sheets_limit()
      : tooMany
        ? m.pages_limit()
        : preview && !pages.length
          ? m.bad_range()
          : unavailable
            ? m.no_mode()
            : ""

  useLayoutEffect(() => {
    const media = matchMedia("(max-width: 840px)")
    const sync = () => {
      setCompact(media.matches)
      setDrawerOpen(false)
    }
    sync()
    media.addEventListener("change", sync)
    return () => media.removeEventListener("change", sync)
  }, [])

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === scope) setPending(event.newValue)
    }
    window.addEventListener("storage", sync)
    return () => window.removeEventListener("storage", sync)
  }, [scope])

  useEffect(() => {
    if (access.fixedPrinter) setTarget("")
    // Polling may temporarily omit an offline printer. Keep the user's settings
    // when that same queue comes back.
    if (!printer?.id || printer.id === lastPrinter.current) return
    lastPrinter.current = printer.id
    update({ color: false, duplex: false })
  }, [access.fixedPrinter, printer?.id, update])

  useEffect(() => {
    update({ color: false })
  }, [access.colorMode, update])

  function destinationLabel(item: Destination) {
    if (!item.color) return `${item.name} · ${m.mono()}`
    if (access.colorMode === "color") return `${item.name} · ${m.color()}`
    return `${item.name} · ${file && !word ? m.mono() : m.mode_both()}`
  }

  function removeFile() {
    setFile(undefined)
    setPreview(null)
    setRange("")
    setCustom(false)
    setToken("")
    setError("")
    update(initial)
  }

  function select(next?: File) {
    if (!next || sending) return
    if (next.size > 30 * 1024 * 1024 || !/\.(docx|pdf|png|jpe?g|webp)$/i.test(next.name)) {
      removeFile()
      return setError(next.size > 30 * 1024 * 1024 ? "large" : "bad_file")
    }
    const kind = /\.docx$/i.test(next.name) ? "docx" : /\.pdf$/i.test(next.name) ? "pdf" : "image"
    alternateMargin.current = undefined
    update({ ...initial, kind, margin: kind === "docx" ? 20 : 0 })
    setFile(next)
    setPreview(null)
    setRange("")
    setCustom(false)
    setSubset("all")
    setError("")
    setToken("")
    setChallenge(value => value + 1)
  }

  async function finishSubmission(key: string, id: string, next: "track" | "new") {
    const proof = `job-submission:${id}`
    const saved = saveItem("localStorage", proof, key) || saveItem("sessionStorage", proof, key)
    saveItem("localStorage", "recent", id)
    if (next === "track") await navigate({ to: "/jobs", search: { id } })
    // Keep the pending UUID recoverable if neither store could save the proof.
    if (!saved) return setError("proof_storage")
    await withSubmissionLock(scope, () => {
      if (pendingKey(scope) === key) localStorage.removeItem(scope)
      setPending(pendingKey(scope))
      setError("")
    })
  }

  async function send() {
    if (!preview || !file || !token || !printer || submitting.current || problem) return
    submitting.current = true
    setSending(true)
    setError("")
    try {
      // Reserve before export so overlapping tabs share a key even when one export is slow.
      const { key, previous } = await reserve(scope)
      setPending(key)
      if (previous) {
        const saved = await lookup(accessKey, key)
        if (saved.id) {
          client.setQueryData(["submission", scope, key], saved)
          return
        }
      }
      const pdf = await preview.exportPdf(pages)
      if (pdf.size > 30 * 1024 * 1024) throw new ApiError("large", 413)
      if (pendingKey(scope) !== key) throw new ApiError("submission_conflict", 409)
      const controller = new AbortController()
      const check = window.setTimeout(() => setSlowUpload({ key, controller }), 12_000)
      // Allow a slow uplink (16 KiB/s) plus time for connection and server processing.
      const limit = window.setTimeout(() => controller.abort(), 90_000 + Math.ceil(pdf.size / 16_384) * 1000)
      const result = await request<JobTracking | { id: string }>("jobs", {
        method: "POST",
        signal: controller.signal,
        body: pdf,
        headers: {
          "Content-Type": "application/pdf",
          "X-Print-Access": accessKey,
          "X-Printer-Id": printer.id,
          "X-Cap-Token": token,
          "X-Print-File": encodeURIComponent(file.name),
          "X-Print-Settings": JSON.stringify(settings),
          "X-Print-Timezone": Intl.DateTimeFormat().resolvedOptions().timeZone,
          "Idempotency-Key": key
        }
      }).finally(() => {
        window.clearTimeout(check)
        window.clearTimeout(limit)
        setSlowUpload(undefined)
      })
      if ("trackingToken" in result) client.setQueryData(["status", result.id], result)
      await finishSubmission(key, result.id, "track")
    } catch (error) {
      setError(
        error instanceof MissingGlyphError
          ? "doc_font_missing"
          : error instanceof ApiError ||
              error instanceof TypeError ||
              (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError"))
            ? error
            : "doc_export"
      )
      setToken("")
      setChallenge(value => value + 1)
    } finally {
      submitting.current = false
      setSending(false)
    }
  }
  if (pending && recovered && !sending)
    return (
      <div className="center-page">
        <section className="entry panel" role="status">
          <div className="entry-form">
            <h1>{m.submission_found()}</h1>
            <p>{m.submission_explanation()}</p>
            {failure === "proof_storage" && <ErrorText text={error} />}
            <Button
              label={`${m.track()} · ${recovered}`}
              caption
              onClick={() => void finishSubmission(pending, recovered, "track")}
            >
              <FileText />
            </Button>
            <Button
              variant="outline"
              label={m.submission_new()}
              caption
              onClick={() => void finishSubmission(pending, recovered, "new")}
            >
              <Plus />
            </Button>
          </div>
        </section>
      </div>
    )
  const availability = hasPrinters && !disconnected && (
    <span className="status good">{m.online({ count: access.printers.length })}</span>
  )
  const printAction = (
    <Button
      className="print-trigger"
      label={m.doc_print()}
      caption
      aria-haspopup="dialog"
      disabled={sending}
      onClick={() => setDrawerOpen(true)}
    >
      <Printer />
    </Button>
  )
  const destination = (
    <div className="destination">
      <label htmlFor="destination">{m.printer()}</label>
      <div className="icon-input">
        <Printer />
        {access.fixedPrinter || !hasPrinters ? (
          <output id="destination">{printer ? destinationLabel(printer) : m.offline()}</output>
        ) : (
          <Select
            value={printer?.id ?? ""}
            disabled={sending}
            onValueChange={id => {
              setTarget(id)
              setError("")
            }}
          >
            <SelectTrigger id="destination">
              <SelectValue placeholder={m.select_printer()} />
            </SelectTrigger>
            <SelectContent>
              {access.printers.map(item => (
                <SelectItem key={item.id} value={item.id}>
                  {destinationLabel(item)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
    </div>
  )
  return (
    <div className={file ? "desk" : "desk intake panel"}>
      <h1 className="sr-only">{m.ready()}</h1>
      <section className="upload">
        <Input
          type="file"
          ref={picker}
          hidden
          id="file"
          accept=".pdf,.docx,.png,.jpg,.jpeg,.webp"
          disabled={sending}
          onChange={event => {
            select(event.target.files?.[0])
            event.target.value = ""
          }}
        />
        {file ? (
          <div className="file-bar">
            <h2>
              {settings.kind === "image" ? <Image /> : <FileText />}
              <span className="truncate" title={file.name}>
                {file.name}
              </span>
            </h2>
            <Button variant="ghost" label={m.replace()} disabled={sending} onClick={() => picker.current?.click()}>
              <Replace />
            </Button>
            <Button variant="ghost" label={m.remove_file()} disabled={sending} onClick={removeFile}>
              <X />
            </Button>
          </div>
        ) : (
          <div className="intake-title">
            <h2>{access.name}</h2>
            {availability}
          </div>
        )}
        {!file ? (
          <div
            className={`drop ${drag ? "over" : ""}`}
            onClick={() => picker.current?.click()}
            onDragOver={event => {
              event.preventDefault()
              setDrag(true)
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={event => {
              event.preventDefault()
              setDrag(false)
              select(event.dataTransfer.files[0])
            }}
          >
            <Button label={m.choose()} caption>
              <Upload />
            </Button>
            <p>
              <span>{m.drop()} · </span>
              {m.format()}
            </p>
            <ErrorText text={error} />
          </div>
        ) : (
          <div className="preview" inert={sending}>
            <Suspense fallback={<Busy />}>
              <Preview
                file={file}
                paper={settings.paper}
                orientation={settings.orientation}
                margin={settings.margin}
                layout={settings.layout}
                action={printAction}
                onReady={setPreview}
                onError={setError}
              />
            </Suspense>
          </div>
        )}
      </section>
      {file ? (
        <Sheet
          open={compact && drawerOpen}
          onOpenChange={open => {
            if (!sending) setDrawerOpen(open)
          }}
        >
          <SheetContent inline={!compact} className="settings" aria-label={m.settings()}>
            <div className="settings-title">
              <h2 className="truncate" title={access.name}>
                {access.name}
              </h2>
              {availability}
              <SheetClose
                render={
                  <Button
                    className="print-close"
                    variant="ghost"
                    label={m.doc_close()}
                    title={m.doc_close()}
                    disabled={sending}
                  >
                    <X />
                  </Button>
                }
              />
            </div>
            <ScrollArea className="settings-scroll" contentClassName="settings-body">
              {destination}
              <fieldset disabled={sending}>
                <legend>{m.settings()}</legend>
                <div className="setting">
                  <label htmlFor="paper">{m.paper()}</label>
                  <Select
                    value={settings.paper}
                    disabled={sending}
                    onValueChange={paper => update({ paper: paper as Settings["paper"] })}
                  >
                    <SelectTrigger id="paper">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {papers.map(size => (
                        <SelectItem key={size} value={size}>
                          {size}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <Options
                  title={m.orientation()}
                  options={[[m.portrait()], [m.landscape()]]}
                  selected={settings.orientation === "landscape"}
                  onChange={horizontal => update({ orientation: horizontal ? "landscape" : "portrait" })}
                />
                <div className="page-range">
                  <Options
                    title={m.range()}
                    options={[[m.all()], [m.custom()]]}
                    selected={custom}
                    onChange={setCustom}
                  />
                  <div className="range-input" inert={!custom}>
                    <div>
                      <Input
                        aria-label={m.range()}
                        disabled={!custom}
                        placeholder={m.page_hint()}
                        value={range}
                        maxLength={800}
                        onChange={event => setRange(event.target.value)}
                      />
                    </div>
                  </div>
                </div>
                {settings.kind !== "image" && (
                  <>
                    <div className="setting">
                      <label htmlFor="subset">{m.subset()}</label>
                      <Select value={subset} disabled={sending} onValueChange={value => setSubset(value as PageSubset)}>
                        <SelectTrigger id="subset">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">{m.both_pages()}</SelectItem>
                          <SelectItem value="odd">{m.odd_pages()}</SelectItem>
                          <SelectItem value="even">{m.even_pages()}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <Options
                      title={m.sides()}
                      options={[[m.single()], [m.double()]]}
                      selected={!!settings.manualDuplex || settings.duplex}
                      onChange={two =>
                        update({ duplex: false, manualDuplex: two || undefined, reloadOrder: undefined })
                      }
                    />
                    {(settings.manualDuplex || settings.duplex) && (
                      <>
                        {word && printer?.duplex && (
                          <div className="setting">
                            <label htmlFor="duplex-mode">{m.duplex_mode()}</label>
                            <Select
                              value={settings.duplex ? "hardware" : "managed"}
                              disabled={sending}
                              onValueChange={mode =>
                                update({
                                  duplex: mode === "hardware",
                                  manualDuplex: mode === "managed" || undefined,
                                  reloadOrder: undefined
                                })
                              }
                            >
                              <SelectTrigger id="duplex-mode">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="managed">{m.managed()}</SelectItem>
                                <SelectItem value="hardware">{m.hardware()}</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        )}
                        {settings.manualDuplex && (
                          <div className="setting">
                            <label htmlFor="feed-order">{m.feed_order()}</label>
                            <Select
                              value={settings.reloadOrder ?? "reverse"}
                              disabled={sending}
                              onValueChange={value => update({ reloadOrder: value === "same" ? "same" : "reverse" })}
                            >
                              <SelectTrigger id="feed-order">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="reverse">{m.last_first()}</SelectItem>
                                <SelectItem value="same">{m.first_first()}</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        )}
                        <p className="text-xs text-muted-foreground">
                          {settings.duplex
                            ? m.hardware_hint()
                            : preview && pages.length === 1
                              ? m.no_backs()
                              : m.managed_hint()}
                        </p>
                      </>
                    )}
                  </>
                )}
                {!word && (
                  <LayoutSettings layout={settings.layout} disabled={sending} onChange={layout => update({ layout })} />
                )}
                {word && (
                  <>
                    <MarginSettings
                      value={settings.margin}
                      onChange={margin => update({ margin })}
                      onToggle={() => {
                        const margin = alternateMargin.current ?? pageMargins(settings.margin)
                        alternateMargin.current = settings.margin
                        update({ margin })
                      }}
                    />
                    <hr />
                    <Options
                      title={m.mode()}
                      options={[
                        [m.mono(), access.colorMode === "color"],
                        [m.color(), !printer?.color]
                      ]}
                      selected={settings.color}
                      onChange={color => update({ color })}
                    />
                    <div className="setting">
                      <label htmlFor="copies">{m.copies()}</label>
                      <div className="counter">
                        <Button
                          variant="ghost"
                          label={m.fewer_copies()}
                          disabled={settings.copies <= 1}
                          onClick={() => update({ copies: settings.copies - 1 })}
                        >
                          <Minus />
                        </Button>
                        <Input
                          id="copies"
                          type="number"
                          min={1}
                          max={99}
                          className="h-8 border-0 shadow-none"
                          value={settings.copies}
                          onChange={event =>
                            update({ copies: Math.max(1, Math.min(99, Math.floor(+event.target.value))) })
                          }
                        />
                        <Button
                          variant="ghost"
                          label={m.more_copies()}
                          disabled={settings.copies >= 99}
                          onClick={() => update({ copies: settings.copies + 1 })}
                        >
                          <Plus />
                        </Button>
                      </div>
                    </div>
                  </>
                )}
              </fieldset>
            </ScrollArea>
            <div className="send">
              <Verification key={challenge} onToken={setToken} />
              <ErrorText text={error || problem} />
              <div className="submit-row">
                <p className="caption" role="status">
                  {preview ? m.summary({ pages: pages.length, copies: settings.copies }) : m.pending()}
                </p>
                <Button
                  label={sending ? m.sending() : m.submit()}
                  caption
                  disabled={!printer || !token || !preview || !!problem || sending}
                  onClick={send}
                >
                  {sending ? <LoaderCircle className="animate-spin" /> : <Printer />}
                </Button>
              </div>
            </div>
          </SheetContent>
        </Sheet>
      ) : (
        <section className="settings">
          <div className="settings-body">{destination}</div>
          {problem && (
            <div className="panel-footer">
              <ErrorText text={problem} />
            </div>
          )}
        </section>
      )}
    </div>
  )
}
