import { useQuery } from "@tanstack/react-query"
import { canDeleteJobFile, type StoredFile } from "@x-printer/shared"
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileSearch,
  FileText,
  FileUp,
  HardDrive,
  LockKeyhole,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X
} from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { Busy, ErrorText } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { date } from "@/features/admin/forms"
import { JobStatus, PdfPreview } from "@/features/admin/jobs"
import { RowActions } from "@/features/admin/row-actions"
import { explain, request } from "@/lib/api"
import { m } from "@/paraglide/messages.js"

const pageSize = 25
const path = (file: StoredFile) => `/api/admin/${file.kind}/${file.id}/pdf`
const number = new Intl.NumberFormat("en", { maximumFractionDigits: 2 })
const expiry = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })

function size(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"]
  const index = bytes ? Math.min(units.length - 1, Math.floor(Math.log2(bytes) / 10)) : 0
  return `${number.format(bytes / 1024 ** index)} ${units[index]}`
}

function Usage({ files }: { files: StoredFile[] }) {
  const jobs = files.filter(file => file.kind === "jobs")
  const total = files.reduce((sum, file) => sum + file.storedBytes, 0)
  const jobBytes = jobs.reduce((sum, file) => sum + file.storedBytes, 0)
  return (
    <div className="storage-usage rounded-md border tabular-nums">
      <div>
        <p>{m.storage_used()}</p>
        <strong title={`${number.format(total)} B`}>{size(total)}</strong>
      </div>
      <div>
        <p>{m.storage_count()}</p>
        <strong>{number.format(files.length)}</strong>
      </div>
      <div className="grid gap-3">
        <div className="flex overflow-hidden rounded-full h-2 bg-muted" aria-hidden="true">
          <div className="bg-primary" style={{ flexGrow: jobBytes }} />
          <div className="bg-primary/50" style={{ flexGrow: total - jobBytes }} />
        </div>
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-[13px]">
          <div className="flex items-center gap-2">
            <span className="size-2 rounded-full bg-primary" />
            {m.storage_jobs()} ({jobs.length}) <span className="text-muted-foreground">{size(jobBytes)}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="size-2 rounded-full bg-primary/50" />
            {m.storage_uploads()} ({files.length - jobs.length}){" "}
            <span className="text-muted-foreground">{size(total - jobBytes)}</span>
          </div>
        </div>
      </div>
    </div>
  )
}

type Inspection = { file: StoredFile; action: "preview" | "delete" }

function FileRow({ file, inspect }: { file: StoredFile; inspect: (value: Inspection) => void }) {
  const job = file.kind === "jobs"
  const locked = job && !canDeleteJobFile(file.state)
  const named = file.name !== `${file.id}.pdf`
  return (
    <tr data-file={file.id}>
      <td>
        <div className="flex min-w-0 items-center gap-3">
          {job ? <FileText size={20} /> : <FileUp className="text-muted-foreground" size={20} />}
          <div className="min-w-0">
            <strong className="block truncate" title={file.name}>
              {file.name}
            </strong>
            {(!job || named) && (
              <p className="truncate" title={file.id}>
                {job ? file.id : m.storage_upload()}
                {!job && named && ` · ${file.id.slice(0, 8)}`}
              </p>
            )}
          </div>
        </div>
      </td>
      <td>
        {file.source}
        {job && (
          <p>
            <JobStatus job={file} />
          </p>
        )}
      </td>
      <td className="tabular-nums">
        <span title={`${number.format(file.bytes)} B`}>{size(file.bytes)}</span>
        <p>{file.pages === 1 ? m.storage_page() : m.storage_pages({ count: file.pages })}</p>
      </td>
      <td>
        <time dateTime={file.createdAt} title={date(file.createdAt)}>
          <span className="max-[350px]:hidden">{date(file.createdAt)}</span>
          <span className="min-[350px]:hidden">{expiry.format(new Date(file.createdAt))}</span>
        </time>
        {!job && (
          <p title={date(file.expiresAt)}>{m.storage_expires({ date: expiry.format(new Date(file.expiresAt)) })}</p>
        )}
      </td>
      <td>
        <RowActions
          name={file.name}
          actions={[
            { label: m.doc_preview(), icon: FileSearch, run: () => inspect({ file, action: "preview" }) },
            { label: m.download(), icon: Download, href: `${path(file)}?download=1`, download: file.name },
            {
              label: m.file_delete(),
              icon: locked ? LockKeyhole : Trash2,
              disabled: locked,
              destructive: !locked,
              separate: true,
              run: () => inspect({ file, action: "delete" })
            }
          ]}
        />
      </td>
    </tr>
  )
}

export function Storage() {
  const inventory = useQuery({
    queryKey: ["admin", "storage"],
    queryFn: ({ signal }) => request<StoredFile[]>("admin/storage", { signal }),
    gcTime: 0
  })
  const [search, setSearch] = useState("")
  const [kind, setKind] = useState("all")
  const [order, setOrder] = useState("newest")
  const [page, setPage] = useState(1)
  const [inspection, setInspection] = useState<Inspection>()
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState("")
  const trigger = useRef<HTMLElement | null>(null)
  const searchBox = useRef<HTMLInputElement>(null)
  const results = useMemo(() => {
    const term = search.trim().toLowerCase()
    const matches = (inventory.data ?? []).filter(
      file =>
        (kind === "all" || kind === file.kind) &&
        [file.name, file.id, file.source].some(field => field.toLowerCase().includes(term))
    )
    return matches.sort((left, right) => {
      if (order === "largest") return right.bytes - left.bytes
      if (order === "smallest") return left.bytes - right.bytes
      return order === "oldest"
        ? left.createdAt.localeCompare(right.createdAt)
        : right.createdAt.localeCompare(left.createdAt)
    })
  }, [inventory.data, search, kind, order])
  const pages = Math.max(1, Math.ceil(results.length / pageSize))
  const current = Math.min(page, pages)
  const start = (current - 1) * pageSize
  const visible = results.slice(start, start + pageSize)
  const selected = inspection?.file
  const preview = inspection?.action === "preview"
  function inspect(next: Inspection) {
    setError("")
    const menu = document.activeElement?.closest('[role="menu"]')?.getAttribute("aria-labelledby")
    trigger.current = menu ? document.getElementById(menu) : null
    setInspection(next)
  }
  async function remove() {
    if (!selected || removing) return
    setRemoving(true)
    setError("")
    try {
      await request(`admin/${selected.kind}/${selected.id}/pdf`, { method: "DELETE" })
      trigger.current = null
      setInspection(undefined)
      await inventory.refetch()
    } catch (error) {
      setError(explain(error))
    } finally {
      setRemoving(false)
    }
  }
  if (inventory.isPending) return <Busy />
  return (
    <>
      {inventory.data && <Usage files={inventory.data} />}
      <div className="storage-filters">
        <div className="icon-input">
          <Search />
          <Input
            ref={searchBox}
            type="search"
            aria-label={m.storage_search()}
            placeholder={m.storage_search()}
            value={search}
            onChange={event => {
              setSearch(event.target.value)
              setPage(1)
            }}
          />
        </div>
        <Select
          value={kind}
          onValueChange={value => {
            setKind(value)
            setPage(1)
          }}
        >
          <SelectTrigger aria-label={m.storage_kind()}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{m.storage_all()}</SelectItem>
            <SelectItem value="jobs">{m.storage_jobs()}</SelectItem>
            <SelectItem value="uploads">{m.storage_uploads()}</SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={order}
          onValueChange={value => {
            setOrder(value)
            setPage(1)
          }}
        >
          <SelectTrigger className="storage-sort" aria-label={m.storage_sort()}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="newest">{m.storage_newest()}</SelectItem>
            <SelectItem value="oldest">{m.storage_oldest()}</SelectItem>
            <SelectItem value="largest">{m.storage_largest()}</SelectItem>
            <SelectItem value="smallest">{m.storage_smallest()}</SelectItem>
          </SelectContent>
        </Select>
        <Button
          label={m.refresh()}
          variant="outline"
          size="icon"
          disabled={inventory.isFetching}
          onClick={() => void inventory.refetch()}
        >
          <RefreshCw className={inventory.isFetching ? "animate-spin" : undefined} />
        </Button>
      </div>
      {inventory.error && <ErrorText text={explain(inventory.error)} />}
      {inventory.data && (
        <div className="directory storage-files">
          {!visible.length ? (
            <div className="empty">
              <HardDrive />
              {inventory.data.length ? m.storage_no_matches() : m.storage_empty()}
              {!!inventory.data.length && (
                <Button
                  label={m.storage_reset()}
                  variant="outline"
                  caption
                  onClick={() => {
                    setSearch("")
                    setKind("all")
                    setPage(1)
                  }}
                >
                  <RotateCcw />
                </Button>
              )}
            </div>
          ) : (
            <table aria-label={m.storage()}>
              <thead>
                <tr>
                  <th>{m.storage_file()}</th>
                  <th>{m.storage_source()}</th>
                  <th>{m.storage_size()}</th>
                  <th>{m.storage_date()}</th>
                  <th aria-label={m.storage_file()} />
                </tr>
              </thead>
              <tbody>
                {visible.map(file => (
                  <FileRow key={file.id} file={file} inspect={inspect} />
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      {pages > 1 && (
        <nav aria-label={m.storage()} className="flex items-center justify-end gap-2 text-[13px] tabular-nums">
          <span className="mr-auto">
            {m.storage_results({ start: start + 1, end: start + visible.length, count: results.length })}
          </span>
          <Button
            label={m.previous_page()}
            variant="outline"
            disabled={current === 1}
            onClick={() => setPage(current - 1)}
          >
            <ChevronLeft />
          </Button>
          {m.history_page({ page: current })}
          <Button
            label={m.next_page()}
            variant="outline"
            disabled={current === pages}
            onClick={() => setPage(current + 1)}
          >
            <ChevronRight />
          </Button>
        </nav>
      )}
      <Dialog
        open={!!selected}
        onOpenChange={open => {
          if (!open && !removing) setInspection(undefined)
        }}
      >
        <DialogContent
          showCloseButton={preview}
          className={preview ? "sm:max-w-[min(960px,100%-32px)]" : undefined}
          onCloseAutoFocus={event => {
            event.preventDefault()
            const target = trigger.current?.isConnected ? trigger.current : searchBox.current
            target?.focus()
          }}
        >
          {selected && (
            <>
              <DialogTitle>{preview ? selected.name : m.file_delete_title({ name: selected.name })}</DialogTitle>
              <DialogDescription className="-mt-3 wrap-anywhere">
                {selected.id} · {selected.source} · {size(selected.bytes)}
              </DialogDescription>
              {preview ? (
                <PdfPreview
                  path={path(selected)}
                  name={selected.name}
                  settings={selected.kind === "jobs" ? selected.settings : undefined}
                />
              ) : (
                <>
                  <p>{selected.kind === "jobs" ? m.file_delete_job() : m.file_delete_upload()}</p>
                  <ErrorText text={error} />
                  <DialogFooter>
                    <Button
                      label={m.cancel()}
                      variant="outline"
                      caption
                      disabled={removing}
                      onClick={() => setInspection(undefined)}
                    >
                      <X />
                    </Button>
                    <Button
                      label={m.file_delete()}
                      variant="destructive"
                      caption
                      disabled={removing}
                      onClick={() => void remove()}
                    >
                      <Trash2 />
                    </Button>
                  </DialogFooter>
                </>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
