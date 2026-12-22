import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import {
  ElementType,
  ListStyle,
  ListType,
  RowFlex,
  TitleLevel,
  type Editor,
  type IRangeStyle
} from "@hufe921/canvas-editor"
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Baseline,
  Bold,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Eraser,
  Highlighter,
  ImagePlus,
  IndentDecrease,
  IndentIncrease,
  Italic,
  List,
  ListOrdered,
  ListTree,
  AArrowDown,
  AArrowUp,
  Minus,
  PaintRoller,
  ListChevronsUpDown,
  Redo2,
  Rows2,
  ScanText,
  ScissorsLineDashed,
  Search,
  Strikethrough,
  Subscript,
  Superscript,
  Table2,
  Trash2,
  Underline,
  Undo2,
  X,
  Monitor,
  FilePlus2,
  type LucideIcon
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { ScrollArea } from "@/components/ui/scroll-area"
import { m } from "@/paraglide/messages.js"
import { Tool } from "@/document/tool"
import { Outline, SearchBar } from "@/document/navigation"
import type { DocumentFonts } from "@/document/fonts"

type ToolbarProps = {
  editor: Editor
  fonts: DocumentFonts
  style: IRangeStyle | null
  page: number
  pages: number
  goTo: (page: number) => void
}

const sizes = [8, 9, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 32, 36, 42, 48, 56, 64, 72]
const levels = Object.values(TitleLevel)

function Menu({
  label,
  icon: Icon,
  caption,
  children,
  onOpen
}: {
  label: string
  icon?: LucideIcon
  caption?: string
  children: ReactNode
  onOpen?: () => void
}) {
  return (
    <DropdownMenu
      modal={false}
      onOpenChange={open => {
        if (open) onOpen?.()
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          aria-haspopup="menu"
          title={label}
          label={caption || label}
          caption={!!caption}
          aria-description={caption ? label : undefined}
        >
          {Icon ? <Icon /> : <ChevronDown />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        editor-component="menu"
        align="start"
        className="xp-menu min-w-32"
        onCloseAutoFocus={event => {
          if (document.documentElement.dataset.input === "pointer") event.preventDefault()
        }}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function FontMenu({ editor: { command }, fonts, style }: Pick<ToolbarProps, "editor" | "fonts" | "style">) {
  const current = style?.font || command.getOptions().defaultFont
  const selected = fonts.match(current)?.family ?? current
  const input = useRef<HTMLInputElement>(null)
  const [search, setSearch] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const choices = open
    ? fonts
        .list(current)
        .filter(({ family, label }) => `${family} ${label}`.toLowerCase().includes(search.trim().toLowerCase()))
    : []

  const refresh = useCallback(() => {
    if (fonts.signal.aborted) return
    const range = { ...command.getRange() }
    command.executeForceUpdate({ isSubmitHistory: false })
    command.executeReplaceRange(range)
  }, [command, fonts])

  const bold = style?.bold
  const italic = style?.italic
  const hasStyle = !!style
  useEffect(() => {
    if (!hasStyle || !fonts.needsPreview(current, bold, italic)) return
    fonts.preview(current, bold, italic).then(refresh, () => {
      if (!fonts.signal.aborted) setError(m.doc_font_failed())
    })
  }, [current, bold, italic, hasStyle, fonts, refresh])

  async function apply(value: string | File) {
    const range = { ...command.getRange() }
    const selection = command.getRangeContext()?.selectionElementList
    setBusy(true)
    setError("")
    try {
      const family = typeof value === "string" ? value : await fonts.addFile(value)
      if (selection?.length) {
        await fonts.prepare({ main: selection.map(element => ({ ...element, font: family })) }, family)
      } else {
        await fonts.preview(family, style?.bold, style?.italic)
      }
      fonts.signal.throwIfAborted()
      const next = command.getRange()
      if (range.startIndex === next.startIndex && range.endIndex === next.endIndex && range.tableId === next.tableId) {
        command.executeFont(family)
      }
    } catch {
      if (!fonts.signal.aborted) setError(m.doc_font_failed())
    } finally {
      setBusy(false)
    }
  }

  async function enableLocal() {
    setBusy(true)
    setError("")
    try {
      await fonts.enableLocal()
      await fonts.prepare(command.getValue().data, command.getOptions().defaultFont)
      fonts.signal.throwIfAborted()
      refresh()
    } catch {
      if (!fonts.signal.aborted) setError(fonts.localEnabled ? m.doc_font_failed() : m.doc_font_denied())
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <DropdownMenu
        modal={false}
        open={open}
        onOpenChange={next => {
          setOpen(next)
          setSearch("")
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            className="xp-font-trigger"
            variant="ghost"
            aria-haspopup="menu"
            title={m.doc_font()}
            label={selected}
            caption
            aria-description={m.doc_font()}
            aria-busy={busy}
            disabled={busy && !open}
          >
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          editor-component="menu"
          className="xp-menu xp-font-menu"
          align="start"
          onCloseAutoFocus={event => event.preventDefault()}
        >
          <div className="sticky top-0 z-10 bg-background p-1">
            <Input
              type="search"
              aria-label={m.doc_font_search()}
              placeholder={m.doc_font_search()}
              value={search}
              onChange={event => setSearch(event.target.value)}
              onKeyDown={event => {
                if (!["Escape", "ArrowDown", "ArrowUp", "Tab"].includes(event.key)) event.stopPropagation()
              }}
            />
          </div>
          {!search && (
            <>
              {fonts.canAccessLocal && !fonts.localEnabled && (
                <DropdownMenuItem
                  disabled={busy}
                  onSelect={event => {
                    event.preventDefault()
                    void enableLocal()
                  }}
                >
                  <Monitor />
                  {m.doc_font_local()}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem disabled={busy} onSelect={() => input.current?.click()}>
                <FilePlus2 />
                {m.doc_font_file()}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuRadioGroup value={selected} onValueChange={value => void apply(value)}>
            {choices.map(({ family, label }) => (
              <DropdownMenuRadioItem key={family} value={family} disabled={busy} textValue={family}>
                <span className="truncate">{label}</span>
                {family !== label && <small className="truncate text-muted-foreground">{family}</small>}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <Input
        hidden
        ref={input}
        type="file"
        accept=".ttf,font/ttf"
        onChange={event => {
          const file = event.target.files?.[0]
          if (file) void apply(file)
          event.target.value = ""
        }}
      />
      {error && (
        <div className="error xp-font-error" role="alert">
          {error}
          <Tool icon={X} label={m.doc_close()} onClick={() => setError("")} />
        </div>
      )}
    </>
  )
}

function TextTools({ editor, fonts, style }: Pick<ToolbarProps, "editor" | "fonts" | "style">) {
  const { command } = editor
  const defaults = command.getOptions()
  const size = style?.size || defaults.defaultSize
  const title = (level: TitleLevel) => m.doc_heading({ level: levels.indexOf(level) + 1 })
  return (
    <div className="xp-text-tools">
      <div className="xp-type">
        <Menu label={m.doc_paragraph()} caption={style?.level ? title(style.level) : m.doc_normal()}>
          <DropdownMenuRadioGroup
            value={style?.level ?? ""}
            onValueChange={value => command.executeTitle(value ? (value as TitleLevel) : null)}
          >
            <DropdownMenuRadioItem value="">{m.doc_normal()}</DropdownMenuRadioItem>
            {levels.map(level => (
              <DropdownMenuRadioItem key={level} value={level}>
                {title(level)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </Menu>
        <FontMenu editor={editor} fonts={fonts} style={style} />
        <Menu label={m.doc_size()} caption={String(size)}>
          <DropdownMenuRadioGroup value={String(size)} onValueChange={value => command.executeSize(Number(value))}>
            {sizes.map(value => (
              <DropdownMenuRadioItem key={value} value={String(value)}>
                {value}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </Menu>
      </div>
      <Tool icon={Bold} label={m.doc_bold()} pressed={!!style?.bold} onClick={() => command.executeBold()} />
      <Tool icon={Italic} label={m.doc_italic()} pressed={!!style?.italic} onClick={() => command.executeItalic()} />
      <Tool
        icon={Underline}
        label={m.doc_underline()}
        pressed={!!style?.underline}
        onClick={() => command.executeUnderline()}
      />
    </div>
  )
}

function Palette({
  highlight,
  command,
  value
}: {
  highlight?: boolean
  command: Editor["command"]
  value?: string | null
}) {
  const colors = [
    [m.doc_gray(), "#525252", "#e5e5e5"],
    [m.doc_red(), "#dc2626", "#fecaca"],
    [m.doc_orange(), "#ea580c", "#fed7aa"],
    [m.doc_yellow(), "#ca8a04", "#fef08a"],
    [m.doc_green(), "#15803d", "#bbf7d0"],
    [m.doc_blue(), "#2563eb", "#bfdbfe"],
    [m.doc_purple(), "#9333ea", "#e9d5ff"]
  ]
  return (
    <Menu label={highlight ? m.doc_highlight() : m.doc_color()} icon={highlight ? Highlighter : Baseline}>
      <DropdownMenuRadioGroup
        value={value ?? ""}
        onValueChange={color =>
          highlight ? command.executeHighlight(color || null) : command.executeColor(color || null)
        }
      >
        <DropdownMenuRadioItem value="">
          <Eraser />
          {m.doc_reset()}
        </DropdownMenuRadioItem>
        {colors.map(([label, ink, fill]) => {
          const color = highlight ? fill : ink
          return (
            <DropdownMenuRadioItem key={color} value={color}>
              <span className="size-4 rounded-sm" style={{ background: color }} />
              {label}
            </DropdownMenuRadioItem>
          )
        })}
      </DropdownMenuRadioGroup>
    </Menu>
  )
}

function TableMenu({ command }: { command: Editor["command"] }) {
  const [inside, setInside] = useState(false)
  return (
    <Menu label={m.doc_table()} icon={Table2} onOpen={() => setInside(!!command.getRangeContext()?.isTable)}>
      {inside ? (
        <>
          <DropdownMenuItem onSelect={() => command.executeInsertTableBottomRow()}>
            <Rows2 />
            {m.doc_add_row()}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => command.executeInsertTableRightCol()}>
            <Columns2 />
            {m.doc_add_column()}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => command.executeDeleteTableRow()}>
            <Minus />
            {m.doc_remove_row()}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => command.executeDeleteTableCol()}>
            <Minus />
            {m.doc_remove_column()}
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onSelect={() => command.executeDeleteTable()}>
            <Trash2 />
            {m.doc_remove_table()}
          </DropdownMenuItem>
        </>
      ) : (
        [2, 3, 4, 5, 6].map(rows => (
          <div key={rows} className="flex">
            {[2, 3, 4].map(columns => (
              <DropdownMenuItem
                className="flex-1 justify-center whitespace-nowrap"
                key={columns}
                onSelect={() => command.executeInsertTable(rows, columns)}
              >
                {rows} × {columns}
              </DropdownMenuItem>
            ))}
          </div>
        ))
      )}
    </Menu>
  )
}

function InsertImage({ editor }: { editor: Editor }) {
  const input = useRef<HTMLInputElement>(null)
  const [failed, setFailed] = useState(false)
  async function insert(file: File) {
    setFailed(false)
    if (file.size > 30 * 1024 * 1024 || !/^image\/(png|jpeg|webp)$/.test(file.type)) return setFailed(true)
    try {
      const reader = new FileReader()
      const image = new Image()
      image.src = await new Promise<string>((resolve, reject) => {
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = reject
        reader.readAsDataURL(file)
      })
      await image.decode()
      if (!input.current) return
      const { width, height, margins } = editor.command.getOptions()
      const ratio = Math.min(
        1,
        (width - margins[1] - margins[3]) / image.width,
        (height - margins[0] - margins[2]) / image.height
      )
      const inserted = editor.command.executeImage({
        value: image.src,
        width: image.width * ratio,
        height: image.height * ratio
      })
      if (!inserted) setFailed(true)
    } catch {
      setFailed(true)
    }
  }
  return (
    <>
      <Tool icon={ImagePlus} label={m.doc_image()} onClick={() => input.current?.click()} />
      <Input
        hidden
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        onChange={event => {
          const file = event.target.files?.[0]
          if (file) void insert(file)
          event.target.value = ""
        }}
      />
      {failed && (
        <div className="error" role="alert">
          {m.doc_image_error()}
          <Tool icon={X} label={m.doc_close()} onClick={() => setFailed(false)} />
        </div>
      )}
    </>
  )
}

export default function Toolbar({ editor, fonts, style, page, pages, goTo }: ToolbarProps) {
  const { command } = editor
  const defaults = command.getOptions()
  const [outline, setOutline] = useState(false)
  const [search, setSearch] = useState(false)
  const viewport = useRef<HTMLDivElement>(null)
  const alignments: [RowFlex, LucideIcon, string][] = [
    [RowFlex.LEFT, AlignLeft, m.doc_left()],
    [RowFlex.CENTER, AlignCenter, m.doc_center()],
    [RowFlex.RIGHT, AlignRight, m.doc_right()],
    [RowFlex.ALIGNMENT, AlignJustify, m.doc_justify()]
  ]
  const alignment = style?.rowFlex ?? RowFlex.LEFT
  function toggleSearch() {
    if (search) command.executeSearch(null)
    setSearch(!search)
  }
  function shift(direction: number) {
    const strip = viewport.current!
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches
    strip.scrollBy({ left: direction * Math.round(strip.clientWidth * 0.8), behavior: smooth ? "smooth" : "instant" })
  }
  useEffect(() => {
    const strip = viewport.current!
    function pan(event: WheelEvent) {
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.deltaX ||
        !event.deltaY ||
        strip.scrollWidth <= strip.clientWidth
      )
        return
      event.preventDefault()
      strip.scrollLeft += event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1)
    }
    strip.addEventListener("wheel", pan, { passive: false })
    return () => strip.removeEventListener("wheel", pan)
  }, [])

  return (
    <div editor-component="menu" className="xp-edit">
      <div className="xp-toolbar" role="group" aria-label={m.doc_editing()}>
        <Tool icon={ListTree} label={m.doc_outline()} pressed={outline} onClick={() => setOutline(true)} />
        <ScrollArea
          className="xp-strip"
          orientation="horizontal"
          viewportProps={{ ref: viewport }}
          contentClassName="xp-format"
          render={(props, state) => (
            <div className="xp-format-controls">
              <Tool
                icon={ChevronLeft}
                label={m.doc_previous_tools()}
                disabled={!state.overflowXStart}
                onClick={() => shift(-1)}
              />
              <div {...props} />
              <Tool
                icon={ChevronRight}
                label={m.doc_next_tools()}
                disabled={!state.overflowXEnd}
                onClick={() => shift(1)}
              />
            </div>
          )}
        >
          <Tool icon={Undo2} label={m.doc_undo()} disabled={!style?.undo} onClick={() => command.executeUndo()} />
          <Tool icon={Redo2} label={m.doc_redo()} disabled={!style?.redo} onClick={() => command.executeRedo()} />
          <span className="xp-divider" />
          <TextTools editor={editor} fonts={fonts} style={style} />
          <Tool
            icon={Strikethrough}
            label={m.doc_strike()}
            pressed={!!style?.strikeout}
            onClick={() => command.executeStrikeout()}
          />
          <Palette command={command} value={style?.color} />
          <Palette command={command} highlight value={style?.highlight} />
          <Tool icon={AArrowUp} label={m.doc_grow()} onClick={() => command.executeSizeAdd()} />
          <Tool icon={AArrowDown} label={m.doc_shrink()} onClick={() => command.executeSizeMinus()} />
          <Tool
            icon={Superscript}
            label={m.doc_super()}
            pressed={style?.type === ElementType.SUPERSCRIPT}
            onClick={() => command.executeSuperscript()}
          />
          <Tool
            icon={Subscript}
            label={m.doc_sub()}
            pressed={style?.type === ElementType.SUBSCRIPT}
            onClick={() => command.executeSubscript()}
          />
          <Tool
            icon={PaintRoller}
            label={m.doc_painter()}
            pressed={!!style?.painter}
            onClick={() => command.executePainter({ isDblclick: false })}
          />
          <Tool icon={Eraser} label={m.doc_clear()} onClick={() => command.executeFormat()} />
          <span className="xp-divider" />
          <Menu icon={alignments.find(([value]) => value === alignment)?.[1] ?? AlignLeft} label={m.doc_align()}>
            <DropdownMenuRadioGroup value={alignment} onValueChange={value => command.executeRowFlex(value as RowFlex)}>
              {alignments.map(([value, Icon, label]) => (
                <DropdownMenuRadioItem key={value} value={value}>
                  <Icon />
                  {label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </Menu>
          <Menu icon={ListChevronsUpDown} label={m.doc_spacing()}>
            <DropdownMenuRadioGroup
              value={String(style?.rowMargin ?? defaults.defaultRowMargin)}
              onValueChange={value => command.executeRowMargin(Number(value))}
            >
              {[1, 1.25, 1.5, 1.75, 2, 2.5, 3].map(value => (
                <DropdownMenuRadioItem key={value} value={String(value)}>
                  {value}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </Menu>
          <Tool
            icon={List}
            label={m.doc_bullets()}
            pressed={style?.listType === ListType.UL}
            onClick={() => command.executeList(ListType.UL, ListStyle.DISC)}
          />
          <Tool
            icon={ListOrdered}
            label={m.doc_numbers()}
            pressed={style?.listType === ListType.OL}
            onClick={() => command.executeList(ListType.OL)}
          />
          <Tool
            icon={IndentDecrease}
            label={m.doc_outdent()}
            onClick={() => command.executeIndentLeft(Math.max(0, (style?.indentLeft ?? 0) - 24))}
          />
          <Tool
            icon={IndentIncrease}
            label={m.doc_indent()}
            onClick={() => command.executeIndentLeft((style?.indentLeft ?? 0) + 24)}
          />
          <span className="xp-divider" />
          <TableMenu command={command} />
          <InsertImage editor={editor} />
          <Tool icon={Minus} label={m.doc_line()} onClick={() => command.executeSeparator([])} />
          <Tool icon={ScissorsLineDashed} label={m.doc_break()} onClick={() => command.executePageBreak()} />
          <Tool icon={ScanText} label={m.doc_select_all()} onClick={() => command.executeSelectAll()} />
        </ScrollArea>
        <Tool icon={Search} label={m.doc_search()} pressed={search} onClick={toggleSearch} />
      </div>
      <Outline editor={editor} open={outline} onOpenChange={setOutline} pages={pages} page={page} goTo={goTo} />
      {search && <SearchBar editor={editor} close={toggleSearch} />}
    </div>
  )
}
