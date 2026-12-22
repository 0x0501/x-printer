import { Drawer } from "@base-ui/react/drawer"
import type { Editor, ICatalog, ICatalogItem } from "@hufe921/canvas-editor"
import { ChevronDown, ChevronUp, Replace, ReplaceAll, X } from "lucide-react"
import { useEffect, useState } from "react"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { m } from "@/paraglide/messages.js"
import { Tool } from "@/document/tool"

type OutlineProps = {
  editor: Editor
  open: boolean
  onOpenChange: (open: boolean) => void
  page: number
  pages: number
  goTo: (page: number) => void
}

export function Outline({ editor, open, onOpenChange, page, pages, goTo }: OutlineProps) {
  const [catalog, setCatalog] = useState<ICatalog | null>(null)
  const [selected, setSelected] = useState<string>()
  useEffect(() => {
    if (!open) return
    let active = true
    editor.command
      .getCatalog()
      .catch(() => null)
      .then(items => {
        if (active) setCatalog(items ?? [])
      })
    return () => {
      active = false
      setCatalog(null)
    }
  }, [open, editor])

  function flatten(items: ICatalog): ICatalog {
    return items.flatMap(item => [item, ...flatten(item.subCatalog)])
  }
  const current = flatten(catalog ?? []).filter(item => item.pageNo + 1 === page)
  const active = current.find(item => item.id === selected) ?? current[0]
  function entry(number: number, heading?: ICatalogItem) {
    const name = heading?.name.trim() || m.doc_page_number({ page: number })
    return (
      <li key={heading?.id ?? number}>
        <a
          href={`#page-${number}`}
          aria-label={name}
          aria-description={heading && m.doc_page_number({ page: number })}
          aria-current={page === number && active === heading ? "page" : undefined}
          onClick={event => {
            event.preventDefault()
            setSelected(heading?.id)
            onOpenChange(false)
            goTo(number)
            if (heading) editor.command.executeLocationCatalog(heading.id)
          }}
        >
          <span>{name}</span>
          {heading && <small>{number}</small>}
        </a>
        {!!heading?.subCatalog.length && <ol>{heading.subCatalog.map(item => entry(item.pageNo + 1, item))}</ol>}
      </li>
    )
  }

  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange} swipeDirection="left">
      <Drawer.Portal>
        <Drawer.Backdrop className="xp-shade" />
        <Drawer.Viewport className="xp-side">
          <Drawer.Popup className="xp-outline" editor-component="menu">
            <div className="xp-outline-title">
              <Drawer.Title>{m.doc_outline()}</Drawer.Title>
              <Tool icon={X} label={m.doc_close()} onClick={() => onOpenChange(false)} />
            </div>
            <ScrollArea className="flex-1">
              <Drawer.Content>
                <nav aria-label={m.doc_outline()}>
                  {!catalog ? (
                    m.loading()
                  ) : (
                    <ol>
                      {catalog.length
                        ? catalog.map(item => entry(item.pageNo + 1, item))
                        : Array.from({ length: pages }, (_, index) => entry(index + 1))}
                    </ol>
                  )}
                </nav>
              </Drawer.Content>
            </ScrollArea>
          </Drawer.Popup>
        </Drawer.Viewport>
      </Drawer.Portal>
    </Drawer.Root>
  )
}

export function SearchBar({ editor, close }: { editor: Editor; close: () => void }) {
  const { command } = editor
  const [query, setQuery] = useState("")
  const [replacement, setReplacement] = useState("")
  const [match, setMatch] = useState<ReturnType<typeof command.getSearchNavigateInfo>>(null)
  useEffect(() => {
    const update = () => setMatch(command.getSearchNavigateInfo())
    editor.eventBus.on("contentChange", update)
    return () => {
      editor.eventBus.off("contentChange", update)
    }
  }, [editor, command])
  function find(value: string) {
    setQuery(value)
    command.executeSearch(value || null)
    if (value) command.executeSearchNavigateNext()
    setMatch(command.getSearchNavigateInfo())
  }
  function move(backward: boolean) {
    if (backward) command.executeSearchNavigatePre()
    else command.executeSearchNavigateNext()
    setMatch(command.getSearchNavigateInfo())
  }
  function replace(all: boolean) {
    if (!match) return
    command.executeReplace(replacement, all ? undefined : { index: Math.max(0, match.index - 1) })
    find(query)
  }
  return (
    <div
      className="xp-search"
      role="search"
      onKeyDown={event => {
        if (event.key === "Escape") close()
      }}
    >
      <div>
        <Input
          autoFocus
          aria-label={m.doc_find()}
          placeholder={m.doc_find()}
          value={query}
          onChange={event => find(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) move(event.shiftKey)
          }}
        />
        <output>
          {match?.index ?? 0}/{match?.count ?? 0}
        </output>
        <Tool icon={ChevronUp} label={m.doc_prev_match()} disabled={!match} onClick={() => move(true)} />
        <Tool icon={ChevronDown} label={m.doc_next_match()} disabled={!match} onClick={() => move(false)} />
        <Tool icon={X} label={m.doc_close()} onClick={close} />
      </div>
      <div>
        <Input
          aria-label={m.doc_replace_with()}
          placeholder={m.doc_replace_with()}
          value={replacement}
          onChange={event => setReplacement(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) replace(false)
          }}
        />
        <Tool icon={Replace} label={m.doc_replace()} disabled={!match} onClick={() => replace(false)} />
        <Tool icon={ReplaceAll} label={m.doc_replace_all()} disabled={!match} onClick={() => replace(true)} />
      </div>
    </div>
  )
}
