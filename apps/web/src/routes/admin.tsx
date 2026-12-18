import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createFileRoute, Link } from "@tanstack/react-router"
import { Check, KeyRound, ListChecks, LogOut, Plus, Printer, QrCode, RefreshCw, RotateCcw, Search, Settings2, Trash2, X } from "lucide-react"
import { useContext, useRef, useState } from "react"
import type { Code, Dashboard } from "../../domain"
import { Busy, ErrorText } from "@/components/shared"
import { LanguageContext } from "@/components/preferences"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { CodeForm, CodeRow, date, Login, PrinterForm, type Change } from "@/features/admin/forms"
import { RowActions, type RowAction } from "@/features/admin/row-actions"
import { StationForm, Stations, type StationEdit } from "@/features/admin/stations"
import { ApiError, explain, post, request } from "@/lib/api"
import { m } from "@/paraglide/messages.js"

type Section = "codes" | "printers" | "devices" | "queue"
export const Route = createFileRoute("/admin")({
  validateSearch: (search): { section?: Section } =>
    search.section === "printers" || search.section === "devices" || search.section === "queue" ? { section: search.section } : {},
  component: Admin
})

type Edit =
  | StationEdit
  | { kind: "code"; code: Code | null }
  | { kind: "delete-code"; code: Code }
  | { kind: "printer"; printer: Dashboard["printers"][number] }
  | { kind: "job"; job: Dashboard["jobs"][number]; state: "queued" | "completed" | "failed"; label: string }

function Admin() {
  useContext(LanguageContext)
  const client = useQueryClient()
  const dashboard = useQuery({
    queryKey: ["admin"],
    queryFn: () => request<Dashboard>("admin"),
    refetchInterval: query => query.state.error ? false : 5000,
    gcTime: 0
  })
  const [editing, setEdit] = useState<Edit>()
  const returnFocus = useRef<HTMLElement | null>(null)
  const createCode = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const { section = "codes" } = Route.useSearch()
  const [filter, setFilter] = useState("")
  const [error, setError] = useState<unknown>()
  const [saving, setSaving] = useState(false)
  const refresh = () => dashboard.refetch()
  const close = () => setOpen(false)
  function setEditing(next: Edit) {
    setError(undefined)
    const active = document.activeElement
    const trigger = active?.closest('[role="menu"]')?.getAttribute("aria-labelledby")
    returnFocus.current = trigger ? document.getElementById(trigger) : active instanceof HTMLElement ? active : null
    setEdit(next)
    setOpen(true)
  }
  const change: Change = async (path, value, method) => {
    setError(undefined)
    setSaving(true)
    try {
      await post(`admin/${path}`, value, method)
      await refresh()
    } finally {
      setSaving(false)
    }
  }
  async function logout() {
    await post("auth/sign-out", {})
    client.clear()
    location.replace("/admin")
  }
  function resolve() {
    if (editing?.kind !== "job") return
    const { job, state } = editing
    void change("resolve", { id: job.id, attempt: job.attempt, state })
      .catch(setError).finally(close)
  }
  function jobActions(job: Dashboard["jobs"][number]): RowAction[] {
    const cancel: RowAction = {
      label: m.stop(), icon: X, destructive: true, separate: true,
      run: () => setEditing({ kind: "job", job, state: "failed", label: m.stop() })
    }
    if (job.state === "queued") return [cancel]
    if (job.state !== "review") return []
    return [
      { label: m.confirm(), icon: Check, run: () => setEditing({ kind: "job", job, state: "completed", label: m.confirm() }) },
      { label: m.retry(), icon: RotateCcw, run: () => setEditing({ kind: "job", job, state: "queued", label: m.retry() }) },
      cancel
    ]
  }
  if (dashboard.error instanceof ApiError && dashboard.error.status === 401) return <Login done={refresh} />
  if (dashboard.error) return <div className="grid gap-4 justify-center py-12"><ErrorText text={explain(dashboard.error)} /><Button label={m.refresh()} caption onClick={() => void refresh()}><RefreshCw /></Button></div>
  if (!dashboard.data) return <Busy />
  const { codes, printers, stations, jobs } = dashboard.data
  const printerById = new Map(printers.map(printer => [printer.id, printer]))
  const sections = [
    { name: "codes", title: m.codes(), icon: QrCode },
    { name: "printers", title: m.devices(), icon: Printer },
    { name: "devices", title: m.device_access(), icon: KeyRound },
    { name: "queue", title: m.queue(), icon: ListChecks }
  ] as const
  const results = printers.filter(item => [item.name, item.localName, item.deviceId].some(name => name.toLowerCase().includes(filter.trim().toLowerCase())))
  const online = printers.filter(printer => printer.online).length
  return <div className="admin">
    <aside className="admin-nav">
      <nav aria-label={m.admin()}>
        {sections.map(({ name, title, icon: Icon }) =>
          <Link key={name} to="/admin" search={name === "codes" ? {} : { section: name }} activeOptions={{ exact: true }} data-section={name}>
            <Icon size={16} />
            {name === "devices" || name === "queue" ? <>
              <span className="max-[441px]:hidden">{title}</span>
              <span className="min-[441px]:hidden">{name === "devices" ? m.device_nav() : m.queue_nav()}</span>
            </> : title}
          </Link>)}
      </nav>
      <Button variant="ghost" label={m.signout()} caption onClick={() => logout().catch(setError)}><LogOut /></Button>
    </aside>
    <section className="admin-content" key={section}>
      <div className="admin-title">
        <h1>{sections.find(item => item.name === section)?.title}</h1>
        {section === "codes" && <Button ref={createCode} label={m.new_code()} caption onClick={() => setEditing({ kind: "code", code: null })}><Plus /></Button>}
        {section === "devices" && <Button label={m.add_device()} caption onClick={() => setEditing({ kind: "station", action: "create" })}><Plus /></Button>}
        {section === "printers" && <span className={online ? "status good" : "status"}>{m.online({ count: online })}</span>}
      </div>
      <ErrorText text={error && !open ? explain(error) : undefined} />
      {section === "devices" && <Stations stations={stations} printers={printers} edit={setEditing} />}
      {section === "codes" &&
        <div className="directory codes">
          {!codes.length && <div className="empty"><QrCode />{m.no_codes()}</div>}
          {codes.map(code => <CodeRow key={code.id} code={code} printer={printerById.get(code.printerId ?? "")}
            saving={saving} edit={() => setEditing({ kind: "code", code })}
            remove={() => setEditing({ kind: "delete-code", code })}
            toggle={() => { if (!saving) void change(`codes/${code.id}`, { enabled: !code.enabled }, "PATCH").catch(setError) }} />)}
        </div>}
      {section === "printers" && <>
        <div className="admin-bar">
          <div className="icon-input"><Search /><Input type="search" value={filter} aria-label={m.filter_printers()} placeholder={m.filter_printers()} onChange={event => setFilter(event.target.value)} /></div>
        </div>
        <div className="directory">
          {!results.length ? <div className="empty"><Printer />{printers.length ? m.no_matches() : m.empty_devices()}</div> :
            <table aria-label={m.devices()}>
              <thead><tr><th>{m.printer()}</th><th>{m.last_seen()}</th><th>{m.capability()}</th><th>{m.availability()}</th><th aria-label={m.edit()} /></tr></thead>
              <tbody>{results.map(printer => <tr key={printer.id} className="printer-row" data-device={printer.id}>
                <td><strong>{printer.name || printer.localName}</strong><p className="truncate" title={`${printer.deviceId} · ${printer.localName}`}>{printer.deviceId} · {printer.localName}</p></td>
                <td><span className={`status ${printer.online ? "good" : ""}`}>{printer.online ? m.healthy() : m.unavailable()}</span><p>{date(printer.seen)}</p></td>
                <td>{[m.mono(), printer.color && m.color(), printer.duplex ? m.double() : m.single()].filter(Boolean).join(" · ")}</td>
                <td className={printer.enabled ? "" : "text-muted-foreground"}>{printer.enabled ? m.allow_printing() : m.paused()}</td>
                <td><RowActions name={printer.name || printer.localName} actions={[
                  { label: m.edit(), icon: Settings2, run: () => setEditing({ kind: "printer", printer }) }
                ]} /></td>
              </tr>)}</tbody>
            </table>}
        </div>
      </>}
      {section === "queue" &&
        <div className="directory jobs">
          {!jobs.length ? <div className="empty"><ListChecks />{m.empty_jobs()}</div> :
          <table aria-label={m.queue()}>
            <thead><tr><th>{m.job_id()}</th><th>{m.printer()}</th><th>{m.status()}</th><th aria-label={m.edit()} /></tr></thead>
            <tbody>{jobs.map(job => <tr key={job.id} className="job-row">
            <td><strong className="font-mono">{job.id}</strong><p>{date(job.createdAt)}</p></td>
            <td>{job.printer}</td>
            <td><span className={`status ${job.state === "completed" ? "good" : job.state === "review" ? "warning" : job.state === "failed" ? "failed" : ""}`}>{m[job.state]()}</span>
              {job.detail && job.detail !== "admin" && <p>{job.detail === "lease_timeout" ? m.timeout() : job.detail}</p>}
            </td>
            <td><RowActions name={job.id} actions={jobActions(job)} /></td>
          </tr>)}</tbody></table>}
        </div>}
    </section>
    <Dialog open={open} onOpenChange={next => {
      if (editing?.kind === "delete-code") {
        if (saving) return
        setError(undefined)
      }
      setOpen(next)
    }}>
      <DialogContent showCloseButton={editing?.kind !== "delete-code"} onCloseAutoFocus={event => {
        const target = returnFocus.current?.isConnected ? returnFocus.current : createCode.current
        if (target) {
          event.preventDefault()
          target.focus()
        }
      }}>
        {editing?.kind === "code" && <CodeForm code={editing.code} printers={printers} close={close} change={change} />}
        {editing?.kind === "delete-code" && <>
          <DialogTitle>{m.delete_code_title({ name: editing.code.name })}</DialogTitle>
          <DialogDescription>{m.delete_code_warning()}</DialogDescription>
          <ErrorText text={error ? explain(error) : undefined} />
          <DialogFooter>
            <Button label={m.cancel()} caption variant="outline" disabled={saving} onClick={() => { setError(undefined); close() }}><X /></Button>
            <Button label={m.delete_code()} caption variant="destructive" disabled={saving}
              onClick={() => void change(`codes/${editing.code.id}`, {}, "DELETE").then(close).catch(setError)}><Trash2 /></Button>
          </DialogFooter>
        </>}
        {editing?.kind === "station" && <StationForm edit={editing} close={close} refresh={refresh} />}
        {editing?.kind === "printer" && <PrinterForm printer={editing.printer} close={close} change={change} />}
        {editing?.kind === "job" && <>
          <DialogTitle>{editing.label} · {editing.job.id}</DialogTitle>
          <DialogDescription>{m.warning()}</DialogDescription>
          <DialogFooter><Button label={editing.label} caption variant={editing.state === "failed" ? "destructive" : "default"} disabled={saving} onClick={resolve}>
            {editing.state === "failed" ? <X /> : editing.state === "queued" ? <RotateCcw /> : <Check />}
          </Button></DialogFooter>
        </>}
      </DialogContent>
    </Dialog>
  </div>
}
