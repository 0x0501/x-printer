import { useState } from "react"
import { LoaderCircle, Trash2, X } from "lucide-react"
import { windowsFlags, type Dashboard, type Station } from "@x-printer/shared"
import { ErrorText } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { date } from "@/features/admin/forms"
import type { WindowsEdit } from "@/features/admin/stations"
import { explain, post } from "@/lib/api"
import { m } from "@/paraglide/messages.js"

const hex = (value: number) => "0x" + value.toString(16).toUpperCase()

export function WindowsQueueDialog({
  edit,
  printer,
  station,
  close,
  refresh
}: {
  edit: WindowsEdit
  printer?: Dashboard["printers"][number]
  station?: Station
  close: () => void
  refresh: () => Promise<unknown>
}) {
  const [confirm, setConfirm] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState("")
  const report = printer?.windows
  const blocker = report?.blocker
  const removal = printer?.removal
  const pending = removal?.state === "pending" || removal?.state === "sent"
  const changed =
    !station?.authorized ||
    !station.paired ||
    station.version !== edit.station.version ||
    printer?.deviceId !== station.id
  const removable = !pending && !changed && blocker?.ref
  async function remove() {
    if (!removable || waiting) return
    if (!confirm) {
      setConfirm(true)
      setError("")
      return
    }
    setWaiting(true)
    try {
      await post("admin/devices/remove-job", {
        deviceId: edit.station.id,
        version: edit.station.version,
        printerId: edit.printerId,
        ref: removable,
        previousId: removal?.id ?? null
      })
      setConfirm(false)
      await refresh()
    } catch (failure) {
      setError(explain(failure))
      setConfirm(false)
    } finally {
      setWaiting(false)
    }
  }
  return (
    <>
      <DialogHeader>
        <DialogTitle className="wrap-anywhere">
          {m.windows_queue()} · {printer?.name ?? edit.station.remark}
        </DialogTitle>
        <DialogDescription>
          {printer?.online ? m.healthy() : printer?.fault ? m[`fault_${printer.fault}`]() : m.unavailable()}
          {printer && " · " + date(printer.seen)}
        </DialogDescription>
      </DialogHeader>
      {report && (
        <dl className="job-details">
          <div>
            <dt>{m.windows_status()}</dt>
            <dd className="font-mono">
              {hex(report.status)} {windowsFlags("printer", report.status)}
            </dd>
          </div>
          <div>
            <dt>{m.windows_attributes()}</dt>
            <dd className="font-mono">
              {hex(report.attributes)} {report.attributes & 0x400 ? "WORK_OFFLINE" : ""}
            </dd>
          </div>
          {blocker && (
            <>
              {blocker.job && (
                <div>
                  <dt>{m.job_id()}</dt>
                  <dd className="font-mono">{blocker.job}</dd>
                </div>
              )}
              <div>
                <dt>{m.windows_job()}</dt>
                <dd>#{blocker.id}</dd>
              </div>
              {blocker.status !== undefined && (
                <>
                  <div>
                    <dt>{m.windows_job_status()}</dt>
                    <dd className="font-mono">
                      {hex(blocker.status)} {windowsFlags("job", blocker.status)}
                    </dd>
                  </div>
                  <div>
                    <dt>{m.windows_printed()}</dt>
                    <dd>{blocker.printed}</dd>
                  </div>
                </>
              )}
            </>
          )}
        </dl>
      )}
      <div className="grid gap-2 text-sm" aria-live="polite">
        {removal && (
          <p className="text-muted-foreground">
            {m.queue_last_request()} · {date(new Date(removal.requestedAt).toISOString())}
            <br />
            {m.windows_blocked({ id: removal.spoolId })} · {removal.job}
            <br />
            {m[`removal_${removal.state}`]()}
            {removal.error ? ` (Win32 ${removal.error})` : ""}
          </p>
        )}
        {changed ? (
          <ErrorText text={m.stale_device()} />
        ) : (
          report &&
          !pending && (
            <p>
              {report.unreadable
                ? m.queue_unreadable()
                : !removable
                  ? m.queue_unavailable()
                  : confirm
                    ? m.queue_warning()
                    : m.queue_allowed()}
            </p>
          )
        )}
        <ErrorText text={error} />
      </div>
      <DialogFooter>
        <Button
          label={confirm ? m.cancel() : m.doc_close()}
          variant="outline"
          caption
          disabled={waiting}
          onClick={close}
        >
          <X />
        </Button>
        {removable && (
          <Button
            label={confirm ? m.queue_confirm() : m.queue_remove()}
            variant="destructive"
            caption
            disabled={waiting}
            onClick={remove}
          >
            {waiting ? <LoaderCircle className="animate-spin" /> : <Trash2 />}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}
