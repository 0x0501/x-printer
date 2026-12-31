import { reloadMessage } from "@/components/job-activity"
import { useQueryClient } from "@tanstack/react-query"
import { Check, Plus, QrCode, RotateCcw, Trash2, X } from "lucide-react"
import { useRef, useState } from "react"
import type { Code, Dashboard } from "@x-printer/shared"
import { ErrorText } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog"
import { CodeForm, CodeRow, type Change } from "@/features/admin/forms"
import { ApiKeyForm, ApiKeys, type KeyEdit } from "@/features/admin/api-keys"
import { Diagnostics } from "@/features/admin/diagnostics"
import { JobList, PrintHistory } from "@/features/admin/jobs"
import type { RowAction } from "@/features/admin/row-actions"
import { AdminSidebar, sections, type Section } from "@/features/admin/sidebar"
import { StationForm, Stations, type StationEdit, type WindowsEdit } from "@/features/admin/stations"
import { WindowsQueueDialog } from "@/features/admin/windows-queue"
import { Storage } from "@/features/admin/storage"
import { explain, post } from "@/lib/api"
import { m } from "@/paraglide/messages.js"

type Edit =
  | StationEdit
  | WindowsEdit
  | KeyEdit
  | { kind: "code"; code: Code | null }
  | { kind: "delete-code"; code: Code }
  | { kind: "job"; job: Dashboard["jobs"][number]; state: "queued" | "completed" | "failed"; label: string }

export default function AdminDashboard({
  data,
  updatedAt,
  section,
  refresh
}: {
  data: Dashboard
  updatedAt: number
  section: Section
  refresh: () => Promise<unknown>
}) {
  const client = useQueryClient()
  const [editing, setEdit] = useState<Edit>()
  const returnFocus = useRef<HTMLElement | null>(null)
  const createButton = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<unknown>()
  const [saving, setSaving] = useState(false)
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
    void change("resolve", { id: job.id, attempt: job.attempt, state, from: job.state }).catch(setError).finally(close)
  }
  function jobActions(job: Dashboard["jobs"][number]): RowAction[] {
    const cancel: RowAction = {
      label: m.stop(),
      icon: X,
      destructive: true,
      separate: true,
      run: () => setEditing({ kind: "job", job, state: "failed", label: m.stop() })
    }
    if (job.state === "awaiting_reload")
      return [
        {
          label: m.reload_confirm(),
          icon: Check,
          run: () => setEditing({ kind: "job", job, state: "queued", label: m.reload_confirm() })
        },
        cancel
      ]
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
  const { codes, printers, stations, jobs } = data
  const printerById = new Map(printers.map(printer => [printer.id, printer]))
  const queuePrinter = editing?.kind === "windows" ? printerById.get(editing.printerId) : undefined
  return (
    <div className="admin">
      <AdminSidebar signOut={() => logout().catch(setError)} />
      <section className="admin-content" key={section}>
        <div className="admin-title">
          <h1>{sections.find(item => item.name === section)?.title()}</h1>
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
            apiKeys={data.apiKeys}
            printers={printers}
            now={updatedAt}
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
                now={updatedAt}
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
        {section === "storage" && <Storage />}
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
          {editing?.kind === "windows" && (
            <WindowsQueueDialog
              key={JSON.stringify([editing.printerId, queuePrinter?.windows?.blocker, queuePrinter?.removal?.id])}
              edit={editing}
              printer={queuePrinter}
              station={stations.find(station => station.id === editing.station.id)}
              close={close}
              refresh={refresh}
            />
          )}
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
              <DialogDescription>
                {editing.job.state === "awaiting_reload" && editing.job.manualDuplex && editing.state === "queued"
                  ? reloadMessage(editing.job.manualDuplex)
                  : m.warning()}
              </DialogDescription>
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
