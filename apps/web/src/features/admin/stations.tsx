import {
  ListChecks,
  Check,
  KeyRound,
  LoaderCircle,
  Pause,
  Play,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Settings2,
  ShieldOff,
  Trash2,
  X
} from "lucide-react"
import { Fragment, useState, type FormEvent } from "react"
import type { Dashboard, Station } from "@x-printer/shared"
import { CopyButton, ErrorText } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { explain, post } from "@/lib/api"
import { m } from "@/paraglide/messages.js"
import { date, type Change } from "@/features/admin/forms"
import { RowActions, type RowAction } from "@/features/admin/row-actions"

export type StationEdit = { kind: "station" } & (
  | { action: "create" }
  | { action: "settings"; station: Station; printer?: Queue }
  | { action: "rotate" | "revoke" | "delete"; station: Station }
)

type Queue = Dashboard["printers"][number]
export type WindowsEdit = { kind: "windows"; station: Station; printerId: string }

function StationRow({
  station,
  printer,
  nested,
  group = [],
  actions
}: {
  station: Station
  printer?: Queue
  nested?: boolean
  group?: Queue[]
  actions: RowAction[]
}) {
  const title = printer?.name ?? station.remark
  const seen = printer?.seen ?? station.seen
  const online = printer?.online ?? group.some(item => item.online)
  const status = !station.authorized
    ? m.revoked()
    : !station.paired
      ? m.pair_pending()
      : online
        ? m.healthy()
        : printer?.fault
          ? m[`fault_${printer.fault}`]()
          : m.unavailable()
  const capability = printer
    ? [m.mono(), printer.color && m.color(), printer.duplex ? m.double() : m.single()].filter(Boolean).join(" · ")
    : group.length
      ? m.paired_count({ count: group.length })
      : "—"
  return (
    <tr
      className={`printer-row${nested ? " nested" : ""}`}
      data-station={nested ? undefined : station.id}
      data-device={printer?.id}
    >
      <td>
        <strong>{title}</strong>
      </td>
      <td>
        <span className={`status ${online ? "good" : printer?.fault ? "warning" : ""}`}>{status}</span>
        {printer?.windows?.blocker && <p>{m.windows_blocked({ id: printer.windows.blocker.id })}</p>}
        {printer?.removal && ["pending", "sent"].includes(printer.removal.state) && (
          <p>{m[`removal_${printer.removal.state}`]()}</p>
        )}
        {seen && (
          <p>
            <span className="sr-only">{m.last_seen()} </span>
            {date(seen)}
          </p>
        )}
      </td>
      <td>{capability}</td>
      <td className={station.authorized && printer?.enabled ? "" : "text-muted-foreground"}>
        {!station.authorized || !printer ? "—" : printer.enabled ? m.printer_enabled() : m.paused()}
      </td>
      <td>
        <RowActions name={title} actions={actions} />
      </td>
    </tr>
  )
}

export function Stations({
  stations,
  printers,
  edit,
  change,
  saving
}: Pick<Dashboard, "stations" | "printers"> & {
  edit: (edit: StationEdit | WindowsEdit) => void
  change: Change
  saving: boolean
}) {
  const [filter, setFilter] = useState("")
  if (!stations.length)
    return (
      <div className="directory empty">
        <Printer />
        {m.no_stations()}
      </div>
    )
  const queues = new Map<string, Queue[]>()
  for (const printer of printers) {
    const group = queues.get(printer.deviceId) ?? []
    group.push(printer)
    queues.set(printer.deviceId, group)
  }
  const search = filter.trim().toLowerCase()
  const matches = stations.filter(
    station =>
      station.remark.toLowerCase().includes(search) ||
      queues.get(station.id)?.some(printer => printer.name.toLowerCase().includes(search))
  )
  const online = printers.filter(printer => printer.online).length
  function printerActions(station: Station, printer?: Queue): RowAction[] {
    const actions: RowAction[] = [
      {
        label: m.manage_device(),
        icon: Settings2,
        run: () => edit({ kind: "station", action: "settings", station, printer })
      }
    ]
    if (station.authorized && printer && (printer.windows || printer.removal))
      actions.push({
        label: m.windows_queue(),
        icon: ListChecks,
        run: () => edit({ kind: "windows", station, printerId: printer.id })
      })
    if (station.authorized && printer)
      actions.push({
        label: printer.enabled ? m.disable() : m.enable(),
        icon: printer.enabled ? Pause : Play,
        disabled: saving,
        run: () =>
          void change(
            "devices",
            {
              deviceId: station.id,
              version: station.version,
              printerId: printer.id,
              enabled: !printer.enabled
            },
            "PATCH"
          )
      })
    return actions
  }
  return (
    <>
      <div className="admin-bar">
        <div className="icon-input">
          <Search />
          <Input
            type="search"
            value={filter}
            aria-label={m.filter_printers()}
            placeholder={m.filter_printers()}
            onChange={event => setFilter(event.target.value)}
          />
        </div>
        <span className={online ? "status good" : "status"}>{m.online({ count: online })}</span>
      </div>
      <div className="directory">
        {!matches.length ? (
          <div className="empty">
            <Printer />
            {m.no_matches()}
          </div>
        ) : (
          <table aria-label={m.devices()}>
            <thead>
              <tr>
                <th>{m.device_name()}</th>
                <th>{m.status()}</th>
                <th>{m.capability()}</th>
                <th>{m.availability()}</th>
                <th aria-label={m.edit()} />
              </tr>
            </thead>
            <tbody>
              {matches.map(station => {
                const group = queues.get(station.id) ?? []
                const single = group.length === 1 ? group[0] : undefined
                const actions = printerActions(station, single)
                actions.push({
                  label: station.authorized ? m.rotate_key() : m.issue_key(),
                  icon: station.authorized ? RefreshCw : KeyRound,
                  separate: true,
                  run: () => edit({ kind: "station", action: "rotate", station })
                })
                if (station.authorized)
                  actions.push({
                    label: m.revoke_access(),
                    icon: ShieldOff,
                    run: () => edit({ kind: "station", action: "revoke", station })
                  })
                actions.push({
                  label: m.delete_printer(),
                  icon: Trash2,
                  destructive: true,
                  separate: true,
                  run: () => edit({ kind: "station", action: "delete", station })
                })
                return (
                  <Fragment key={station.id}>
                    <StationRow station={station} printer={single} group={group} actions={actions} />
                    {group.length > 1 &&
                      group.map(printer => (
                        <StationRow
                          key={printer.id}
                          station={station}
                          nested
                          printer={printer}
                          actions={printerActions(station, printer)}
                        />
                      ))}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  )
}

type Credential = { id: string; token: string }

export function IssuedKey({
  credential,
  close,
  title = m.device_key(),
  description = m.key_once(),
  url = location.origin
}: {
  credential: Credential
  close: () => void
  title?: string
  description?: string
  url?: string
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      {[
        [m.server_url(), url],
        [title, credential.token]
      ].map(([label, value]) => (
        <div key={label} className="grid min-w-0 gap-2">
          <span className="text-[13px] font-medium">{label}</span>
          <div className="flex items-center gap-2">
            <Input
              aria-label={label}
              value={value}
              readOnly
              autoComplete="off"
              spellCheck={false}
              className="font-mono md:text-[13px]"
              onFocus={event => event.target.select()}
            />
            <CopyButton text={value} label={m.copy_field({ label })} />
          </div>
        </div>
      ))}
      <DialogFooter>
        <Button label={m.step_done()} caption onClick={close}>
          <Check />
        </Button>
      </DialogFooter>
    </>
  )
}

export function StationForm({
  edit,
  close,
  refresh
}: {
  edit: StationEdit
  close: () => void
  refresh: () => Promise<unknown>
}) {
  const [error, setError] = useState("")
  const [waiting, setWaiting] = useState(false)
  const [credential, setCredential] = useState<Credential>()
  const create = edit.action === "create"
  const settings = edit.action === "settings"
  const printer = settings ? edit.printer : undefined
  const revoke = edit.action === "revoke"
  const remove = edit.action === "delete"
  const rotate = edit.action === "rotate" && edit.station.authorized
  const label = create
    ? m.add()
    : settings
      ? m.save()
      : remove
        ? m.delete_printer()
        : revoke
          ? m.revoke_access()
          : rotate
            ? m.rotate_key()
            : m.issue_key()

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (waiting) return
    setWaiting(true)
    setError("")
    try {
      const data = new FormData(event.currentTarget)
      const remark = data.get("remark")
      if (create) setCredential(await post<Credential>("admin/devices", { remark }))
      else {
        const target = { deviceId: edit.station.id, version: edit.station.version }
        if (edit.action === "rotate") setCredential(await post<Credential>("admin/devices/rotate", target))
        else {
          if (settings)
            await post(
              "admin/devices",
              {
                ...target,
                remark,
                printerId: printer?.id,
                timeoutSeconds: printer ? Number(data.get("timeoutSeconds")) : undefined
              },
              "PATCH"
            )
          else if (remove) await post("admin/devices", target, "DELETE")
          else await post("admin/devices/revoke", target)
        }
      }
      await refresh()
      if (!create && edit.action !== "rotate") close()
    } catch (error) {
      setError(explain(error))
    } finally {
      setWaiting(false)
    }
  }
  if (credential) return <IssuedKey credential={credential} close={close} />
  return (
    <form className="device" data-printer={printer?.id} onSubmit={submit}>
      <DialogHeader>
        <DialogTitle className="wrap-anywhere">
          {create
            ? m.add_device()
            : settings
              ? m.manage_device()
              : remove
                ? m.delete_printer_title({ name: edit.station.remark })
                : `${label} · ${edit.station.remark}`}
        </DialogTitle>
        <DialogDescription className={settings || (edit.action === "rotate" && !rotate) ? "sr-only" : undefined}>
          {settings
            ? (printer?.name ?? edit.station.remark)
            : remove
              ? m.delete_printer_warning()
              : revoke
                ? m.revoke_warning()
                : rotate
                  ? m.rotate_warning()
                  : m.device_hint()}
        </DialogDescription>
      </DialogHeader>
      {(create || settings) && (
        <label>
          {m.device_name()}
          <Input
            name="remark"
            required
            maxLength={80}
            defaultValue={settings ? (printer?.name ?? edit.station.remark) : ""}
            autoComplete="off"
          />
        </label>
      )}
      {printer && (
        <label>
          {m.health_timeout()}
          <Input
            name="timeoutSeconds"
            type="number"
            required
            min={20}
            max={3600}
            defaultValue={printer.timeoutSeconds}
          />
        </label>
      )}
      <ErrorText text={error} />
      <DialogFooter>
        {!create && (
          <Button label={m.cancel()} caption variant="outline" onClick={close} disabled={waiting}>
            <X />
          </Button>
        )}
        <Button
          label={label}
          caption
          type="submit"
          variant={revoke || remove ? "destructive" : "default"}
          disabled={waiting}
        >
          {waiting ? (
            <LoaderCircle className="animate-spin" />
          ) : remove ? (
            <Trash2 />
          ) : revoke ? (
            <ShieldOff />
          ) : create ? (
            <Plus />
          ) : settings ? (
            <Check />
          ) : (
            <KeyRound />
          )}
        </Button>
      </DialogFooter>
    </form>
  )
}
