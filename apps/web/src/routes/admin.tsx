import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createFileRoute, Link } from "@tanstack/react-router"
import {
  Activity,
  Check,
  History,
  KeyRound,
  ListChecks,
  LogOut,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  RotateCcw,
  Trash2,
  X
} from "lucide-react"
import { useContext, useRef, useState } from "react"
import type { Code, Dashboard } from "@x-printer/shared"
import { Busy, ErrorText } from "@/components/shared"
import { LanguageContext } from "@/components/preferences"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog"
import { CodeForm, CodeRow, Login, type Change } from "@/features/admin/forms"
import { ApiKeyForm, ApiKeys, type KeyEdit } from "@/features/admin/api-keys"
import { Diagnostics } from "@/features/admin/diagnostics"
import { JobList, PrintHistory } from "@/features/admin/jobs"
import type { RowAction } from "@/features/admin/row-actions"
import { StationForm, Stations, type StationEdit } from "@/features/admin/stations"
import { ApiError, explain, post, request } from "@/lib/api"
import { m } from "@/paraglide/messages.js"

type Section = "codes" | "printers" | "queue" | "history" | "logs" | "keys"
export const Route = createFileRoute("/admin")({
  validateSearch: (search): { section?: Section } =>
    search.section === "printers" ||
    search.section === "keys" ||
    search.section === "queue" ||
    search.section === "history" ||
    search.section === "logs"
      ? { section: search.section }
      : {},
  component: Admin
})

type Edit =
  | StationEdit
  | KeyEdit
  | { kind: "code"; code: Code | null }
  | { kind: "delete-code"; code: Code }
  | { kind: "job"; job: Dashboard["jobs"][number]; state: "queued" | "completed" | "failed"; label: string }

function Admin() {
  useContext(LanguageContext)
  const client = useQueryClient()
  const dashboard = useQuery({
    queryKey: ["admin"],
    queryFn: () => request<Dashboard>("admin"),
    refetchInterval: query => (query.state.error ? false : 5000),
    gcTime: 0
  })
  const [editing, setEdit] = useState<Edit>()
  const returnFocus = useRef<HTMLElement | null>(null)
  const createButton = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const { section = "codes" } = Route.useSearch()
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
    void change("resolve", { id: job.id, attempt: job.attempt, state }).catch(setError).finally(close)
  }
  function jobActions(job: Dashboard["jobs"][number]): RowAction[] {
    const cancel: RowAction = {
      label: m.stop(),
      icon: X,
      destructive: true,
      separate: true,
      run: () => setEditing({ kind: "job", job, state: "failed", label: m.stop() })
    }
    if (job.state === "queued") return [cancel]
    if (job.state !== "review") return []
    return [
      {
        label: m.confirm(),
        icon: Check,
        run: () => setEditing({ kind: "job", job, state: "completed", label: m.confirm() })
      },
      {
        label: m.retry(),
        icon: RotateCcw,
        run: () => setEditing({ kind: "job", job, state: "queued", label: m.retry() })
      },
      cancel
    ]
  }
  if (dashboard.error instanceof ApiError && dashboard.error.status === 401) return <Login done={refresh} />
  if (dashboard.error)
    return (
      <div className="grid gap-4 justify-center py-12">
        <ErrorText text={explain(dashboard.error)} />
        <Button label={m.refresh()} caption onClick={() => void refresh()}>
          <RefreshCw />
        </Button>
      </div>
    )
  if (!dashboard.data) return <Busy />
  const { codes, printers, stations, jobs } = dashboard.data
  const printerById = new Map(printers.map(printer => [printer.id, printer]))
  const sections = [
    { name: "codes", title: m.codes(), short: m.links_nav(), icon: QrCode },
    { name: "printers", title: m.devices(), short: m.device_nav(), icon: Printer },
    { name: "keys", title: m.api_keys(), short: m.keys_nav(), icon: KeyRound },
    { name: "queue", title: m.queue(), short: m.queue_nav(), icon: ListChecks },
    { name: "history", title: m.history(), short: m.history_nav(), icon: History },
    { name: "logs", title: m.diagnostics(), short: m.logs_nav(), icon: Activity }
  ] as const
  return (
    <div className="admin">
      <aside className="admin-nav">
        <nav aria-label={m.admin()}>
          {sections.map(({ name, title, short, icon: Icon }) => (
            <Link
              key={name}
              to="/admin"
              search={name === "codes" ? {} : { section: name }}
              activeOptions={{ exact: true }}
              data-section={name}
              aria-label={title}
            >
              <Icon size={16} />
              <span className="nav-title">{title}</span>
              <span className="nav-short">{short}</span>
            </Link>
          ))}
        </nav>
        <Button variant="ghost" label={m.signout()} caption onClick={() => logout().catch(setError)}>
          <LogOut />
        </Button>
      </aside>
      <section className="admin-content" key={section}>
        <div className="admin-title">
          <h1>{sections.find(item => item.name === section)?.title}</h1>
          {section === "codes" && (
            <Button
              ref={createButton}
              label={m.new_code()}
              caption
              onClick={() => setEditing({ kind: "code", code: null })}
            >
              <Plus />
            </Button>
          )}
          {section === "printers" && (
            <Button
              ref={createButton}
              label={m.add_device()}
              caption
              onClick={() => setEditing({ kind: "station", action: "create" })}
            >
              <Plus />
            </Button>
          )}
        </div>
        <ErrorText text={error && !open ? explain(error) : undefined} />
        {section === "keys" && (
          <ApiKeys
            apiKeys={dashboard.data.apiKeys}
            printers={printers}
            now={dashboard.dataUpdatedAt}
            edit={setEditing}
            saving={saving}
            change={(path, values, method) => change(path, values, method).catch(setError)}
          />
        )}
        {section === "printers" && (
          <Stations
            stations={stations}
            printers={printers}
            edit={setEditing}
            saving={saving}
            change={(path, values, method) => change(path, values, method).catch(setError)}
          />
        )}
        {section === "codes" && (
          <div className="directory codes">
            {!codes.length && (
              <div className="empty">
                <QrCode />
                {m.no_codes()}
              </div>
            )}
            {codes.map(code => (
              <CodeRow
                key={code.id}
                code={code}
                now={dashboard.dataUpdatedAt}
                printer={printerById.get(code.printerId ?? "")}
                saving={saving}
                edit={() => setEditing({ kind: "code", code })}
                remove={() => setEditing({ kind: "delete-code", code })}
                toggle={() => {
                  if (!saving) void change(`codes/${code.id}`, { enabled: !code.enabled }, "PATCH").catch(setError)
                }}
              />
            ))}
          </div>
        )}
        {section === "queue" && <JobList jobs={jobs} actions={jobActions} />}
        {section === "history" && <PrintHistory />}
        {section === "logs" && <Diagnostics />}
      </section>
      <Dialog
        open={open}
        onOpenChange={next => {
          if (editing?.kind === "delete-code" || editing?.kind === "key") {
            if (saving) return
            setError(undefined)
          }
          setOpen(next)
        }}
      >
        <DialogContent
          showCloseButton={
            editing?.kind !== "delete-code" &&
            !(editing?.kind === "station" && editing.action === "delete") &&
            !(editing?.kind === "key" && editing.remove)
          }
          onCloseAutoFocus={event => {
            const target = returnFocus.current?.isConnected ? returnFocus.current : createButton.current
            if (target) {
              event.preventDefault()
              target.focus()
            }
          }}
        >
          {editing?.kind === "code" && (
            <CodeForm code={editing.code} printers={printers} close={close} change={change} />
          )}
          {editing?.kind === "delete-code" && (
            <>
              <DialogTitle>{m.delete_code_title({ name: editing.code.name })}</DialogTitle>
              <DialogDescription>{m.delete_code_warning()}</DialogDescription>
              <ErrorText text={error ? explain(error) : undefined} />
              <DialogFooter>
                <Button
                  label={m.cancel()}
                  caption
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    setError(undefined)
                    close()
                  }}
                >
                  <X />
                </Button>
                <Button
                  label={m.delete_code()}
                  caption
                  variant="destructive"
                  disabled={saving}
                  onClick={() => void change(`codes/${editing.code.id}`, {}, "DELETE").then(close).catch(setError)}
                >
                  <Trash2 />
                </Button>
              </DialogFooter>
            </>
          )}
          {editing?.kind === "station" && <StationForm edit={editing} close={close} refresh={refresh} />}
          {editing?.kind === "key" && (
            <ApiKeyForm
              edit={editing}
              printers={printers}
              close={close}
              refresh={refresh}
              saving={saving}
              setSaving={setSaving}
            />
          )}
          {editing?.kind === "job" && (
            <>
              <DialogTitle>
                {editing.label} · {editing.job.id}
              </DialogTitle>
              <DialogDescription>{m.warning()}</DialogDescription>
              <DialogFooter>
                <Button
                  label={editing.label}
                  caption
                  variant={editing.state === "failed" ? "destructive" : "default"}
                  disabled={saving}
                  onClick={resolve}
                >
                  {editing.state === "failed" ? <X /> : editing.state === "queued" ? <RotateCcw /> : <Check />}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
