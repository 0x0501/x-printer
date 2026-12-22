import { useQuery } from "@tanstack/react-query"
import {
  ArrowRight,
  Check,
  Copy,
  Download,
  ExternalLink,
  LoaderCircle,
  Pause,
  PenLine,
  Play,
  Trash2
} from "lucide-react"
import QRCode from "qrcode"
import { useEffect, useRef, useState, type FormEvent } from "react"
import { colorModes, type Code, type ColorMode, type Dashboard } from "@x-printer/shared"
import { Busy, CopyButton, ErrorText, useCopy } from "@/components/shared"
import { Verification } from "@/components/verification"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { DateTimePicker } from "@/components/ui/date-time-picker"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from "@/components/ui/dialog"
import { ApiError, explain, request, useSetupStatus } from "@/lib/api"
import { m } from "@/paraglide/messages.js"
import { getLocale } from "@/paraglide/runtime.js"
import { RowActions } from "@/features/admin/row-actions"

export function date(iso: string) {
  return new Date(iso).toLocaleString(getLocale(), { dateStyle: "medium", timeStyle: "short" })
}

export function Login({ done }: { done: () => Promise<unknown> }) {
  const status = useSetupStatus()
  useEffect(() => {
    if (status.data?.initialized === false) location.replace("/setup")
  }, [status.data])
  const [error, setError] = useState<unknown>()
  const invalid = error instanceof ApiError && error.code !== "captcha" && [400, 401, 403].includes(error.status)
  const [waiting, setWaiting] = useState(false)
  const [token, setToken] = useState("")
  const [challenge, setChallenge] = useState(0)
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (waiting || !token) return
    setWaiting(true)
    setError(undefined)
    const form = new FormData(event.currentTarget)
    try {
      await request("auth/sign-in/username", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Cap-Token": token },
        body: JSON.stringify({ username: form.get("username"), password: form.get("password") })
      })
      await done()
    } catch (error) {
      setError(error)
      setToken("")
      setChallenge(value => value + 1)
    } finally {
      setWaiting(false)
    }
  }
  if (status.isPending || status.data?.initialized === false) return <Busy />
  return (
    <div className="center-page">
      <form className="entry panel login" onSubmit={login}>
        <div className="entry-form">
          <h1>{m.signin()}</h1>
          <label>
            {m.username()}
            <Input name="username" autoComplete="username" required />
          </label>
          <label>
            {m.password()}
            <Input name="password" type="password" autoComplete="current-password" required />
          </label>
          <Verification key={challenge} onToken={setToken} />
          <ErrorText text={invalid ? m.wrong() : error ? explain(error) : undefined} />
        </div>
        <div className="panel-footer">
          <Button type="submit" label={m.login()} caption disabled={waiting || !token}>
            {waiting ? <LoaderCircle className="animate-spin" /> : <ArrowRight />}
          </Button>
        </div>
      </form>
    </div>
  )
}

export function printerLabel({ name, enabled, online }: Dashboard["printers"][number]) {
  if (!enabled) return `${name} · ${m.paused()}`
  return online ? name : `${name} · ${m.unavailable()}`
}

export type Change = (path: string, value: object, method?: string) => Promise<void>

export function useValidity(entry: Pick<Code, "startsAt" | "expiresAt"> | null) {
  const [startsAt, setStartsAt] = useState(() => new Date(entry?.startsAt ?? Math.floor(Date.now() / 60_000) * 60_000))
  const [expiresAt, setExpiresAt] = useState(() => (entry?.expiresAt ? new Date(entry.expiresAt) : undefined))
  return {
    values: { startsAt: startsAt.toISOString(), expiresAt: expiresAt?.toISOString() ?? null },
    invalid: expiresAt && expiresAt <= startsAt,
    fields: (
      <div className="field-pair">
        <DateTimePicker id="startsAt" label={m.starts()} value={startsAt} onChange={setStartsAt} />
        <DateTimePicker
          id="expiresAt"
          label={m.expires()}
          value={expiresAt}
          defaultDate={startsAt}
          onChange={setExpiresAt}
          onClear={() => setExpiresAt(undefined)}
        />
      </div>
    )
  }
}

export function AccessStatus({ entry, now }: { entry: Pick<Code, "enabled" | "startsAt" | "expiresAt">; now: number }) {
  const state = !entry.enabled
    ? "paused"
    : Date.parse(entry.startsAt) > now
      ? "scheduled"
      : entry.expiresAt && Date.parse(entry.expiresAt) <= now
        ? "ended"
        : "enabled"
  return <span className={`status ${state === "enabled" ? "good" : ""}`}>{m[state]()}</span>
}

export function CodeForm({
  code,
  printers,
  close,
  change
}: {
  code: Code | null
  printers: Dashboard["printers"]
  close: () => void
  change: Change
}) {
  const [error, setError] = useState("")
  const [waiting, setWaiting] = useState(false)
  const [printerId, setPrinterId] = useState(code?.printerId ?? "all")
  const [colorMode, setColorMode] = useState<ColorMode>(code?.colorMode ?? "both")
  const { values, fields, invalid: invalidExpiry } = useValidity(code)
  const selected = printers.find(printer => printer.id === printerId)
  const choices = printers
    .filter(printer => printer.enabled || printer.id === code?.printerId || printer.id === printerId)
    .sort((left, right) => left.name.localeCompare(right.name, getLocale()))
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    if (invalidExpiry) return
    setWaiting(true)
    try {
      await change(
        code ? `codes/${code.id}` : "codes",
        {
          name: data.get("name"),
          enabled: code?.enabled ?? true,
          ...values,
          printerId: printerId === "all" ? null : printerId,
          colorMode
        },
        code ? "PUT" : "POST"
      )
      close()
    } catch (error) {
      setError(explain(error))
    } finally {
      setWaiting(false)
    }
  }
  return (
    <form className="code-form" onSubmit={save}>
      <DialogHeader>
        <DialogTitle>{code ? m.edit() : m.new_code()}</DialogTitle>
        <DialogDescription className="sr-only">{m.access_hint()}</DialogDescription>
      </DialogHeader>
      <label>
        {m.name()}
        <Input required name="name" maxLength={64} defaultValue={code?.name} />
      </label>
      <div className="field-pair">
        <div>
          <label htmlFor="printerId">{m.printer()}</label>
          <Select
            value={printerId}
            onValueChange={id => {
              const next = printers.find(printer => printer.id === id)
              setPrinterId(id)
              if (next && !next.color) setColorMode("mono")
            }}
          >
            <SelectTrigger id="printerId">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{m.all_printers()}</SelectItem>
              {printerId !== "all" && !selected && (
                <SelectItem value={printerId} disabled>
                  {m.deleted_printer()}
                </SelectItem>
              )}
              {choices.map(printer => (
                <SelectItem key={printer.id} value={printer.id}>
                  {printerLabel(printer)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div>
          <label htmlFor="colorMode">{m.mode()}</label>
          <Select value={colorMode} onValueChange={mode => setColorMode(mode as ColorMode)}>
            <SelectTrigger id="colorMode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {colorModes.map(mode => (
                <SelectItem key={mode} value={mode} disabled={selected?.color === false && mode !== "mono"}>
                  {m[`mode_${mode}`]()}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {fields}
      <ErrorText text={invalidExpiry ? m.invalid_expiry() : error} />
      <DialogFooter>
        <Button
          label={m.save()}
          caption
          disabled={waiting || invalidExpiry || (printerId !== "all" && !selected)}
          type="submit"
        >
          <Check />
        </Button>
      </DialogFooter>
    </form>
  )
}

export function CodeRow({
  code,
  now,
  printer,
  edit,
  toggle,
  remove,
  saving
}: {
  code: Code
  now: number
  printer?: Dashboard["printers"][number]
  edit: () => void
  toggle: () => void
  remove: () => void
  saving: boolean
}) {
  const title = useRef<HTMLHeadingElement>(null)
  const { copy, copied, fallback } = useCopy(code.url, m.copy_link())
  const qr = useQuery({
    queryKey: ["qr", code.url],
    queryFn: () => QRCode.toDataURL(code.url, { width: 640, margin: 4 }),
    staleTime: Infinity
  })
  const status = <AccessStatus entry={code} now={now} />
  return (
    <div className="code-row">
      {fallback}
      <Dialog>
        <DialogTrigger asChild>
          <Button className="qr" variant="outline" label={m.view_qr()} disabled={!qr.data}>
            {qr.data ? <img src={qr.data} alt="" /> : <LoaderCircle className="animate-spin" />}
          </Button>
        </DialogTrigger>
        <DialogContent
          className="qr-view"
          onOpenAutoFocus={event => {
            event.preventDefault()
            title.current?.focus()
          }}
        >
          <DialogHeader>
            <DialogTitle ref={title} tabIndex={-1} className="outline-none">
              {code.name}
            </DialogTitle>
            <DialogDescription>{status}</DialogDescription>
          </DialogHeader>
          <img src={qr.data} alt={code.name} />
          <DialogFooter>
            <CopyButton text={code.url} label={m.copy_link()} />
            <Button asChild label={m.download()}>
              <a href={qr.data} download={`${code.name}.png`}>
                <Download />
              </a>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <div className="code-name">
        <strong>{code.name}</strong>
        {copied ? (
          <span className="inline-flex items-center gap-1 text-[13px] text-positive" role="status">
            <Check size={14} />
            {m.copied()}
          </span>
        ) : (
          status
        )}
        <p>
          {printer ? printerLabel(printer) : code.printerId ? m.deleted_printer() : m.all_printers()} ·{" "}
          {m[`mode_${code.colorMode}`]()}
        </p>
        <p>
          <span>{date(code.startsAt)}</span> – <span>{code.expiresAt ? date(code.expiresAt) : m.forever()}</span>
        </p>
      </div>
      <RowActions
        name={code.name}
        actions={[
          { label: m.open(), icon: ExternalLink, href: code.url },
          { label: m.copy_link(), icon: Copy, run: copy },
          {
            label: m.download(),
            icon: Download,
            href: qr.data ?? "",
            download: `${code.name}.png`,
            disabled: !qr.data
          },
          { label: m.edit(), icon: PenLine, separate: true, run: edit },
          {
            label: code.enabled ? m.disable() : m.enable(),
            icon: code.enabled ? Pause : Play,
            disabled: saving,
            run: toggle
          },
          { label: m.delete_code(), icon: Trash2, destructive: true, separate: true, disabled: saving, run: remove }
        ]}
      />
    </div>
  )
}
