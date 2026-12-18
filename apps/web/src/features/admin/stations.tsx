import { Check, KeyRound, LoaderCircle, Monitor, RefreshCw, ShieldOff, X } from "lucide-react"
import { useState, type FormEvent } from "react"
import type { Dashboard, Station } from "../../../domain"
import { CopyButton, ErrorText } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { explain, post } from "@/lib/api"
import { m } from "@/paraglide/messages.js"
import { date } from "./forms"
import { RowActions } from "./row-actions"

export type StationEdit = { kind: "station" } & (
  | { action: "create" }
  | { action: "rotate" | "revoke"; station: Station }
)

export function Stations({ stations, printers, edit }: Pick<Dashboard, "stations" | "printers"> & {
  edit: (edit: StationEdit) => void
}) {
  if (!stations.length) return <div className="directory empty"><Monitor />{m.no_stations()}</div>
  const queues = new Map<string, string[]>()
  for (const printer of printers) {
    const names = queues.get(printer.deviceId) ?? []
    names.push(printer.name || printer.localName)
    queues.set(printer.deviceId, names)
  }
  return <div className="directory stations">
    <table aria-label={m.device_access()}>
      <thead><tr><th>{m.device_name()}</th><th>{m.status()}</th><th>{m.last_seen()}</th><th aria-label={m.edit()} /></tr></thead>
      <tbody>{stations.map(station => {
        const names = queues.get(station.id)?.join(" · ")
        const issue = {
          label: station.authorized ? m.rotate_key() : m.issue_key(),
          icon: station.authorized ? RefreshCw : KeyRound,
          run: () => edit({ kind: "station", action: "rotate", station })
        }
        const revoke = {
          label: m.revoke_access(), icon: ShieldOff, destructive: true,
          run: () => edit({ kind: "station", action: "revoke", station })
        }
        return <tr key={station.id} data-station={station.id}>
          <td><strong>{station.id}</strong>{names && <p className="truncate" title={names}>{names}</p>}</td>
          <td><span className={`status ${station.authorized ? "good" : ""}`}>
            {station.authorized ? m.authorized() : station.version ? m.revoked() : m.needs_key()}
          </span></td>
          <td>{station.seen ? date(station.seen) : m.never_seen()}</td>
          <td><RowActions name={station.id} actions={station.authorized ? [issue, revoke] : [issue]} /></td>
        </tr>
      })}</tbody>
    </table>
  </div>
}

type Credential = { id: string; token: string }

function IssuedKey({ credential, close }: { credential: Credential; close: () => void }) {
  return <>
    <DialogHeader>
      <DialogTitle>{m.device_key()}</DialogTitle>
      <DialogDescription>{m.key_once()}</DialogDescription>
    </DialogHeader>
    {[[m.server_url(), location.origin], [m.device_name(), credential.id], [m.device_key(), credential.token]].map(([label, value]) =>
      <div key={label} className="grid min-w-0 gap-2">
        <span className="text-[13px] font-medium">{label}</span>
        <div className="flex items-center gap-2">
          <Input aria-label={label} value={value} readOnly autoComplete="off" spellCheck={false}
            className="font-mono md:text-[13px]" onFocus={event => event.target.select()} />
          <CopyButton text={value} label={m.copy_field({ label })} />
        </div>
      </div>)}
    <DialogFooter><Button label={m.done()} caption onClick={close}><Check /></Button></DialogFooter>
  </>
}

export function StationForm({ edit, close, refresh }: { edit: StationEdit; close: () => void; refresh: () => void }) {
  const [error, setError] = useState("")
  const [waiting, setWaiting] = useState(false)
  const [credential, setCredential] = useState<Credential>()
  const create = edit.action === "create"
  const revoke = edit.action === "revoke"
  const rotate = !create && !revoke && edit.station.authorized
  const label = revoke ? m.revoke_access() : rotate ? m.rotate_key() : m.issue_key()

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (waiting) return
    setWaiting(true)
    setError("")
    try {
      const result = create
        ? await post<Credential>("admin/devices", { deviceId: new FormData(event.currentTarget).get("deviceId") })
        : await post<Credential | { token: null }>(`admin/devices/${edit.action}`, { deviceId: edit.station.id, version: edit.station.version })
      if (result.token === null) close()
      else setCredential(result)
      refresh()
    } catch (error) {
      setError(explain(error))
    } finally {
      setWaiting(false)
    }
  }
  if (credential) return <IssuedKey credential={credential} close={close} />
  return <form className="device" onSubmit={submit}>
    <DialogHeader>
      <DialogTitle className="wrap-anywhere">{create ? m.add_device() : `${label} · ${edit.station.id}`}</DialogTitle>
      <DialogDescription>{revoke ? m.revoke_warning() : rotate ? m.rotate_warning() : m.device_hint()}</DialogDescription>
    </DialogHeader>
    {create && <label>{m.device_name()}<Input name="deviceId" required maxLength={128} autoComplete="off" /></label>}
    <ErrorText text={error} />
    <DialogFooter>
      {!create && <Button label={m.cancel()} caption variant="outline" onClick={close} disabled={waiting}><X /></Button>}
      <Button label={label} caption type="submit" variant={revoke ? "destructive" : "default"} disabled={waiting}>
        {waiting ? <LoaderCircle className="animate-spin" /> : revoke ? <ShieldOff /> : <KeyRound />}
      </Button>
    </DialogFooter>
  </form>
}
