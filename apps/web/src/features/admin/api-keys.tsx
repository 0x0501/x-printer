import { Check, KeyRound, Pause, PenLine, Play, Plus, Trash2, X } from "lucide-react"
import { useState, type FormEvent } from "react"
import type { ApiKey, Dashboard } from "@x-printer/shared"
import { CopyButton, ErrorText } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AccessStatus, date, printerLabel, useValidity, type Change } from "@/features/admin/forms"
import { RowActions } from "@/features/admin/row-actions"
import { IssuedKey } from "@/features/admin/stations"
import { explain, post } from "@/lib/api"
import { m } from "@/paraglide/messages.js"

export type KeyEdit = { kind: "key"; protocol: ApiKey["protocol"]; entry: ApiKey | null; remove?: boolean }

const protocols = ["mcp", "http"] as const
const printerOptionClass =
  "flex min-h-(--button-target) cursor-pointer items-center gap-2 px-3 py-2 wrap-anywhere has-disabled:cursor-default has-disabled:text-muted-foreground"

function endpoint(protocol: ApiKey["protocol"]) {
  return `${location.origin}/api/${protocol === "http" ? "v1" : "mcp"}`
}

export function ApiKeys({
  apiKeys,
  printers,
  now,
  edit,
  saving,
  change
}: Pick<Dashboard, "apiKeys" | "printers"> & {
  now: number
  edit: (edit: KeyEdit) => void
  saving: boolean
  change: Change
}) {
  const labels = new Map(printers.map(printer => [printer.id, printerLabel(printer)]))
  return (
    <Tabs defaultValue="mcp" className="min-w-0 gap-3">
      <TabsList aria-label={m.api_keys()} className="max-sm:w-full">
        {protocols.map(protocol => (
          <TabsTrigger key={protocol} value={protocol} className="min-w-20">
            {protocol.toUpperCase()}
          </TabsTrigger>
        ))}
      </TabsList>
      {protocols.map(protocol => {
        const entries = apiKeys.filter(key => key.protocol === protocol)
        const title = protocol.toUpperCase()
        return (
          <TabsContent key={protocol} value={protocol} className="min-w-0 gap-3 data-[state=active]:grid">
            <div className="admin-title">
              <div className="flex min-w-0 items-center gap-1 text-muted-foreground">
                <code className="wrap-anywhere text-[13px]">{endpoint(protocol)}</code>
                <CopyButton text={endpoint(protocol)} label={m.copy_field({ label: `${title} URL` })} />
              </div>
              <Button
                label={m.create_api_key({ protocol: title })}
                caption
                onClick={() => edit({ kind: "key", protocol, entry: null })}
              >
                <Plus />
              </Button>
            </div>
            <div className="directory">
              {!entries.length && <p className="px-4 py-6">{m.api_key_empty({ protocol: title })}</p>}
              {entries.map(entry => (
                <div className="code-row key-row" key={entry.id}>
                  <div className="code-name">
                    <strong>{entry.name}</strong>
                    <code className="text-xs text-muted-foreground">…{entry.suffix}</code>
                    <AccessStatus entry={entry} now={now} />
                    <p>
                      {entry.printerIds === null
                        ? m.all_printers()
                        : entry.printerIds.map(id => labels.get(id) ?? m.deleted_printer()).join(" / ")}
                    </p>
                    <p>
                      <span>{date(entry.startsAt)}</span> –{" "}
                      <span>{entry.expiresAt ? date(entry.expiresAt) : m.forever()}</span>
                    </p>
                  </div>
                  <RowActions
                    name={entry.name}
                    actions={[
                      { label: m.edit(), icon: PenLine, run: () => edit({ kind: "key", protocol, entry }) },
                      {
                        label: entry.enabled ? m.disable() : m.enable(),
                        icon: entry.enabled ? Pause : Play,
                        disabled: saving,
                        run: () => void change(`keys/${entry.id}`, { enabled: !entry.enabled }, "PATCH")
                      },
                      {
                        label: m.api_key_delete(),
                        icon: Trash2,
                        destructive: true,
                        separate: true,
                        disabled: saving,
                        run: () => edit({ kind: "key", protocol, entry, remove: true })
                      }
                    ]}
                  />
                </div>
              ))}
            </div>
          </TabsContent>
        )
      })}
    </Tabs>
  )
}

export function ApiKeyForm({
  edit,
  printers,
  close,
  refresh,
  saving,
  setSaving
}: {
  edit: KeyEdit
  printers: Dashboard["printers"]
  close: () => void
  refresh: () => Promise<unknown>
  saving: boolean
  setSaving: (saving: boolean) => void
}) {
  const { entry, protocol, remove } = edit
  const title = protocol.toUpperCase()
  const [allowAll, setAllowAll] = useState(entry?.printerIds === null)
  const [selected, setSelected] = useState(entry?.printerIds ?? [])
  const [enabled, setEnabled] = useState(entry?.enabled ?? true)
  const [error, setError] = useState("")
  const [credential, setCredential] = useState<{ id: string; token: string }>()
  const validity = useValidity(entry)
  const printerIds = allowAll
    ? null
    : printers.filter(printer => selected.includes(printer.id)).map(printer => printer.id)
  const invalid = (printerIds !== null && !printerIds.length) || validity.invalid
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || (!remove && invalid)) return
    const name = new FormData(event.currentTarget).get("name")
    const body = { name, enabled, printerIds, ...validity.values }
    setSaving(true)
    setError("")
    try {
      if (entry) {
        await post(`admin/keys/${entry.id}`, remove ? {} : body, remove ? "DELETE" : "PUT")
      } else {
        setCredential(await post<{ id: string; token: string }>("admin/keys", { ...body, protocol }))
      }
      await refresh()
      if (entry) close()
    } catch (error) {
      setError(explain(error))
    } finally {
      setSaving(false)
    }
  }
  if (credential)
    return (
      <IssuedKey
        credential={credential}
        close={close}
        title={m.api_key({ protocol: title })}
        description={m.api_key_once()}
        url={endpoint(protocol)}
      />
    )
  if (remove && entry)
    return (
      <form className="code-form" onSubmit={submit}>
        <DialogTitle className="wrap-anywhere">{m.api_key_delete_title({ name: entry.name })}</DialogTitle>
        <DialogDescription>{m.api_key_delete_warning()}</DialogDescription>
        <ErrorText text={error} />
        <DialogFooter>
          <Button label={m.cancel()} caption variant="outline" disabled={saving} onClick={close}>
            <X />
          </Button>
          <Button label={m.api_key_delete()} caption type="submit" variant="destructive" disabled={saving}>
            <Trash2 />
          </Button>
        </DialogFooter>
      </form>
    )
  return (
    <form className="code-form" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>{entry ? `${m.edit()} · ${title}` : m.create_api_key({ protocol: title })}</DialogTitle>
        <DialogDescription>{m.api_key_hint()}</DialogDescription>
      </DialogHeader>
      <label>
        {m.name()}
        <Input required name="name" maxLength={64} defaultValue={entry?.name} />
      </label>
      <fieldset className="min-w-0">
        <legend className="mb-2">{m.api_key_printers()}</legend>
        <div className="rounded-md border">
          <label className={printerOptionClass}>
            <Checkbox checked={allowAll} onCheckedChange={checked => setAllowAll(checked === true)} />
            {m.api_key_allow_all()}
          </label>
          {!printers.length ? (
            <p className="border-t px-3 py-2 text-[13px] text-muted-foreground">{m.api_key_no_printers()}</p>
          ) : (
            <ScrollArea className="border-t" viewportProps={{ className: "max-h-40" }}>
              {printers.map(printer => (
                <label key={printer.id} className={printerOptionClass}>
                  <Checkbox
                    disabled={allowAll}
                    checked={allowAll || selected.includes(printer.id)}
                    onCheckedChange={checked =>
                      setSelected(ids => (checked ? [...ids, printer.id] : ids.filter(id => id !== printer.id)))
                    }
                  />
                  {printerLabel(printer)}
                </label>
              ))}
            </ScrollArea>
          )}
        </div>
      </fieldset>
      {validity.fields}
      <ErrorText text={validity.invalid ? m.invalid_expiry() : error} />
      <DialogFooter>
        <label className="mr-auto flex min-h-(--button-target) cursor-pointer items-center gap-2">
          <Checkbox checked={enabled} onCheckedChange={checked => setEnabled(checked === true)} />
          {m.enable()}
        </label>
        <Button label={entry ? m.save() : m.issue_key()} caption type="submit" disabled={saving || invalid}>
          {entry ? <Check /> : <KeyRound />}
        </Button>
      </DialogFooter>
    </form>
  )
}
