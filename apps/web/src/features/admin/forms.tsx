import { useQuery } from "@tanstack/react-query"
import { ArrowRight, Check, Copy, Download, ExternalLink, LoaderCircle, Pause, PenLine, Play, Trash2 } from "lucide-react"
import QRCode from "qrcode"
import { useRef, useState, type FormEvent } from "react"
import { colorModes, type Code, type ColorMode, type Dashboard } from "../../../domain"
import { CopyButton, ErrorText, useCopy } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Switch } from "@/components/ui/switch"
import { ApiError, explain, post } from "@/lib/api"
import { m } from "@/paraglide/messages.js"
import { getLocale } from "@/paraglide/runtime.js"
import { RowActions } from "./row-actions"

function localTime(iso: string) {
  const date = new Date(iso)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

export function date(iso: string) {
  return new Date(iso).toLocaleString(getLocale(), { dateStyle: "medium", timeStyle: "short" })
}

export function Login({ done }: { done: () => void }) {
  const [error, setError] = useState<unknown>()
  const invalid = error instanceof ApiError && [400, 401, 403].includes(error.status)
  const [waiting, setWaiting] = useState(false)
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setWaiting(true)
    const form = new FormData(event.currentTarget)
    try {
      await post("auth/sign-in/username", { username: form.get("username"), password: form.get("password") })
      done()
    } catch (error) {
      setError(error)
    } finally {
      setWaiting(false)
    }
  }
  return <div className="center-page"><form className="entry panel login" onSubmit={login}>
    <div className="entry-form">
      <h1>{m.signin()}</h1>
      <label>{m.username()}<Input name="username" autoComplete="username" required /></label>
      <label>{m.password()}<Input name="password" type="password" autoComplete="current-password" required /></label>
      <ErrorText text={invalid ? m.wrong() : error ? explain(error) : undefined} />
    </div>
    <div className="panel-footer">
      <Button type="submit" label={m.login()} caption disabled={waiting}>{waiting ? <LoaderCircle className="animate-spin" /> : <ArrowRight />}</Button>
    </div>
  </form></div>
}

function printerLabel(printer: Dashboard["printers"][number]) {
  const name = printer.name || `${printer.deviceId} · ${printer.localName}`
  if (!printer.enabled) return `${name} · ${m.paused()}`
  return printer.online ? name : `${name} · ${m.unavailable()}`
}

export type Change = (path: string, value: object, method?: string) => Promise<void>

export function CodeForm({ code, printers, close, change }: {
  code: Code | null; printers: Dashboard["printers"]; close: () => void; change: Change
}) {
  const [error, setError] = useState("")
  const [waiting, setWaiting] = useState(false)
  const [printerId, setPrinterId] = useState(code?.printerId ?? "")
  const [colorMode, setColorMode] = useState<ColorMode>(code?.colorMode ?? "both")
  const selected = printers.find(printer => printer.id === printerId)
  const choices = printers.filter(printer => printer.enabled || printer.id === code?.printerId || printer.id === printerId)
    .sort((left, right) => left.name.localeCompare(right.name, getLocale()))
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const startsAt = new Date(String(data.get("startsAt"))).toISOString()
    const expiresAt = data.get("expiresAt") ? new Date(String(data.get("expiresAt"))).toISOString() : null
    if (expiresAt && expiresAt <= startsAt) return setError(m.invalid())
    setWaiting(true)
    try {
      await change(code ? `codes/${code.id}` : "codes", {
        name: data.get("name"), enabled: code?.enabled ?? true, startsAt, expiresAt,
        printerId: printerId || null, colorMode
      }, code ? "PUT" : "POST")
      close()
    } catch (error) {
      setError(explain(error))
    } finally {
      setWaiting(false)
    }
  }
  return <form className="code-form" onSubmit={save}>
    <DialogHeader><DialogTitle>{code ? m.edit() : m.new_code()}</DialogTitle><DialogDescription className="sr-only">{m.access_hint()}</DialogDescription></DialogHeader>
    <label>{m.name()}<Input required name="name" maxLength={64} defaultValue={code?.name} /></label>
    <div className="field-pair">
      <label>{m.printer()}
        <NativeSelect name="printerId" value={printerId} onChange={event => {
          const next = printers.find(printer => printer.id === event.target.value)
          setPrinterId(event.target.value)
          if (next && !next.color) setColorMode("mono")
        }}>
          <option value="">{m.all_printers()}</option>
          {choices.map(printer => <option key={printer.id} value={printer.id}>{printerLabel(printer)}</option>)}
        </NativeSelect>
      </label>
      <label>{m.mode()}
        <NativeSelect name="colorMode" value={colorMode} onChange={event => setColorMode(event.target.value as ColorMode)}>
          {colorModes.map(mode => <option key={mode} value={mode} disabled={selected?.color === false && mode !== "mono"}>
            {m[`mode_${mode}`]()}
          </option>)}
        </NativeSelect>
      </label>
    </div>
    <div className="field-pair">
      <label>{m.starts()}<Input required type="datetime-local" name="startsAt" defaultValue={localTime(code?.startsAt ?? new Date().toISOString())} /></label>
      <label>{m.expires()}<Input type="datetime-local" name="expiresAt" defaultValue={code?.expiresAt ? localTime(code.expiresAt) : ""} /></label>
    </div>
    <ErrorText text={error} />
    <DialogFooter><Button label={m.save()} caption disabled={waiting} type="submit"><Check /></Button></DialogFooter>
  </form>
}

export function CodeRow({ code, printer, edit, toggle, remove, saving }: {
  code: Code; printer?: Dashboard["printers"][number]; edit: () => void; toggle: () => void; remove: () => void; saving: boolean
}) {
  const title = useRef<HTMLHeadingElement>(null)
  const { copy, copied, fallback } = useCopy(code.url, m.copy_link())
  const qr = useQuery({
    queryKey: ["qr", code.url],
    queryFn: () => QRCode.toDataURL(code.url, { width: 640, margin: 4 }),
    staleTime: Infinity
  })
  const state = !code.enabled ? "paused" : Date.parse(code.startsAt) > Date.now() ? "scheduled" :
    code.expiresAt && Date.parse(code.expiresAt) <= Date.now() ? "ended" : "enabled"
  const status = <span className={`status ${state === "enabled" ? "good" : ""}`}>{m[state]()}</span>
  return <div className="code-row">
    {fallback}
    <Dialog>
      <DialogTrigger asChild>
        <Button className="qr" variant="outline" label={m.view_qr()} disabled={!qr.data}>
          {qr.data ? <img src={qr.data} alt="" /> : <LoaderCircle className="animate-spin" />}
        </Button>
      </DialogTrigger>
      <DialogContent className="qr-view" onOpenAutoFocus={event => {
        event.preventDefault()
        title.current?.focus()
      }}>
        <DialogHeader>
          <DialogTitle ref={title} tabIndex={-1} className="outline-none">{code.name}</DialogTitle>
          <DialogDescription>{status}</DialogDescription>
        </DialogHeader>
        <img src={qr.data} alt={code.name} />
        <DialogFooter>
          <CopyButton text={code.url} label={m.copy_link()} />
          <Button asChild label={m.download()}><a href={qr.data} download={`${code.name}.png`}><Download /></a></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <div className="code-name">
      <strong>{code.name}</strong>
      {copied ? <span className="inline-flex items-center gap-1 text-[13px] text-positive" role="status"><Check size={14} />{m.copied()}</span> : status}
      <p>{printer ? printerLabel(printer) : code.printerId ? m.unavailable() : m.all_printers()} · {m[`mode_${code.colorMode}`]()}</p>
      <p><span>{date(code.startsAt)}</span> – <span>{code.expiresAt ? date(code.expiresAt) : m.forever()}</span></p>
    </div>
    <RowActions name={code.name} actions={[
      { label: m.open(), icon: ExternalLink, href: code.url },
      { label: m.copy_link(), icon: Copy, run: copy },
      { label: m.download(), icon: Download, href: qr.data ?? "", download: `${code.name}.png`, disabled: !qr.data },
      { label: m.edit(), icon: PenLine, separate: true, run: edit },
      { label: code.enabled ? m.disable() : m.enable(), icon: code.enabled ? Pause : Play, disabled: saving, run: toggle },
      { label: m.delete_code(), icon: Trash2, destructive: true, separate: true, disabled: saving, run: remove }
    ]} />
  </div>
}

export function PrinterForm({ printer, change, close }: { printer: Dashboard["printers"][number]; change: Change; close: () => void }) {
  const [working, setWorking] = useState(false)
  const [error, setError] = useState("")
  const [enabled, setEnabled] = useState(printer.enabled)
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setWorking(true)
    setError("")
    try {
      await change(`printers/${printer.id}`, {
        name: data.get("name"), timeoutSeconds: Number(data.get("timeoutSeconds")), enabled
      }, "PUT")
      close()
    } catch (error) {
      setError(explain(error))
    } finally {
      setWorking(false)
    }
  }
  return <form className="device" data-printer={printer.id} onSubmit={save}>
    <DialogHeader><DialogTitle>{m.manage_device()}</DialogTitle>
      <DialogDescription>{printer.localName} · {printer.deviceId}</DialogDescription>
    </DialogHeader>
    <label>{m.display_name()}<Input name="name" defaultValue={printer.name} maxLength={80} /></label>
    <label>{m.health_timeout()}<Input required name="timeoutSeconds" type="number" min={20} max={3600} defaultValue={printer.timeoutSeconds} /></label>
    <label className="flex items-center justify-between">{m.allow_printing()}<Switch name="enabled" checked={enabled} onCheckedChange={setEnabled} /></label>
    <ErrorText text={error} />
    <DialogFooter><Button label={m.save()} caption type="submit" disabled={working}><Check /></Button></DialogFooter>
  </form>
}
