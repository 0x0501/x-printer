import type { CapWidget } from "@cap.js/widget"
import { useNavigate } from "@tanstack/react-router"
import { FileText, Image, LoaderCircle, Minus, Plus, Printer, Replace, ShieldCheck, Upload, X } from "lucide-react"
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
  type Settings
} from "../../../domain"
import { Busy, ErrorText } from "@/components/shared"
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
import { getLocale, type Locale } from "@/paraglide/runtime.js"

const Preview = lazy(() => import("@/document"))
type PreviewApi = Parameters<DocumentPreviewProps["onReady"]>[0]
type PrintFailure = Parameters<DocumentPreviewProps["onError"]>[0] | "large" | Error
const initial: Settings = {
  paper: "A4",
  kind: "pdf",
  orientation: "portrait",
  copies: 1,
  duplex: false,
  color: false,
  margin: 0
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

function MarginInput({
  id,
  label,
  value,
  onChange
}: {
  id: string
  label: string
  value: number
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
        min={0}
        max={maxMargin}
        value={empty ? "" : value}
        onBlur={() => setEmpty(false)}
        onChange={event => {
          const number = event.target.valueAsNumber
          setEmpty(Number.isNaN(number))
          if (Number.isFinite(number)) onChange(Math.max(0, Math.min(maxMargin, Math.floor(number))))
        }}
      />
      <span id={`${id}-unit`}>mm</span>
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
        <MarginInput id="margin" label={m.margin()} value={value} onChange={onChange} />
      ) : (
        <div className="margin-grid" role="group" aria-label={m.margin_custom()}>
          {sides.map(([side, label]) => (
            <div key={side}>
              <label htmlFor={`margin-${side}`}>{label}</label>
              <MarginInput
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

function localizeWidget(widget: CapWidget, locale: Locale) {
  widget.setAttribute("data-cap-lang", locale)
  widget.setAttribute("data-cap-i18n-initial-state", widget.token ? m.verified() : m.verify())
  widget.setAttribute("data-cap-i18n-verify-aria-label", m.verify())
  widget.setAttribute("data-cap-i18n-verifying-label", m.verifying())
  widget.setAttribute("data-cap-i18n-solved-label", m.verified())
  widget.setAttribute("data-cap-i18n-error-label", m.verify_again())
}

function Verification({ onToken, locale }: { onToken: (value: string) => void; locale: Locale }) {
  const container = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const widget: CapWidget = document.createElement("cap-widget")
    widget.setAttribute("data-cap-api-endpoint", "/api/cap/")
    localizeWidget(widget, getLocale())
    widget.addEventListener("solve", event => onToken(event.detail.token))
    widget.addEventListener("reset", () => {
      widget.setAttribute("data-cap-i18n-initial-state", m.verify())
      onToken("")
    })
    widget.addEventListener("error", () => onToken(""))
    container.current?.replaceChildren(widget)
    return () => widget.remove()
  }, [onToken])
  useEffect(() => {
    const widget = container.current?.querySelector<CapWidget>("cap-widget")
    if (widget && widget.getAttribute("data-cap-lang") !== locale) localizeWidget(widget, locale)
  }, [locale, onToken])
  return <div ref={container} className="verification" />
}

export function Workspace({
  access,
  accessKey,
  disconnected,
  locale
}: {
  access: Access
  accessKey: string
  disconnected: boolean
  locale: Locale
}) {
  const { settings: draft, update } = useSettings()
  const navigate = useNavigate()
  const [file, setFile] = useState<File>()
  const [preview, setPreview] = useState<PreviewApi>(null)
  const [custom, setCustom] = useState(false)
  const [range, setRange] = useState("")
  const alternateMargin = useRef<Settings["margin"]>(undefined)
  const [token, setToken] = useState("")
  const [challenge, setChallenge] = useState(0)
  const [sending, setSending] = useState(false)
  const [target, setTarget] = useState("")
  const [failure, setError] = useState<PrintFailure | "">("")
  const error = failure instanceof Error ? explain(failure) : failure && m[failure]()
  const [drag, setDrag] = useState(false)
  const submission = useRef("")
  const picker = useRef<HTMLInputElement>(null)
  const [compact, setCompact] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const hasPrinters = access.printers.length > 0
  const printer = access.fixedPrinter ? access.printers[0] : access.printers.find(item => item.id === target)
  const settings = { ...draft, color: jobColor(access.colorMode, draft) }
  const word = !!file && settings.kind === "docx"
  const pages = pageNumbers(custom ? range || " " : "", preview?.pages ?? 0)
  const tooMany = (preview?.pages ?? 0) > 200 || pages.length * settings.copies > 500
  const unavailable = printer ? !compatible(printer, settings) : hasPrinters && !!target && !access.fixedPrinter
  const problem = disconnected
    ? m.network()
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
    if (access.fixedPrinter) setTarget("")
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
    submission.current = submissionId()
    setFile(next)
    setPreview(null)
    setRange("")
    setCustom(false)
    setError("")
    setToken("")
    setChallenge(value => value + 1)
  }

  async function send() {
    if (!preview || !file || !token || !printer || sending || problem) return
    setSending(true)
    setError("")
    try {
      const pdf = await preview.exportPdf(pages)
      if (pdf.size > 30 * 1024 * 1024) throw new ApiError("large", 413)
      const result = await request<{ id: string }>("jobs", {
        method: "POST",
        body: pdf,
        headers: {
          "Content-Type": "application/pdf",
          "X-Print-Access": accessKey,
          "X-Printer-Id": printer.id,
          "X-Cap-Token": token,
          "X-Print-Settings": JSON.stringify(settings),
          "X-Print-Timezone": Intl.DateTimeFormat().resolvedOptions().timeZone,
          "Idempotency-Key": submission.current
        }
      })
      localStorage.setItem("recent", result.id)
      await navigate({ to: "/jobs", search: { id: result.id } })
    } catch (error) {
      setError(
        error instanceof MissingGlyphError
          ? "doc_font_missing"
          : error instanceof ApiError || error instanceof TypeError
            ? error
            : "doc_export"
      )
      setToken("")
      setChallenge(value => value + 1)
    } finally {
      setSending(false)
    }
  }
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
                locale={locale}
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
                      title={m.sides()}
                      options={[[m.single()], [m.double(), !printer?.duplex]]}
                      selected={settings.duplex}
                      onChange={duplex => update({ duplex })}
                    />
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
              <Verification key={challenge} onToken={setToken} locale={locale} />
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
          <div className="panel-footer">
            {problem ? (
              <ErrorText text={problem} />
            ) : (
              <div className="hint">
                <ShieldCheck size={16} />
                {m.safe()}
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  )
}
