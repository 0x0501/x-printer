import { Link } from "@tanstack/react-router"
import {
  Activity,
  FilePlus2,
  HardDrive,
  History,
  KeyRound,
  ListChecks,
  LogOut,
  Menu,
  Printer,
  QrCode,
  Search,
  X
} from "lucide-react"
import { useLayoutEffect, useState } from "react"
import { createPortal } from "react-dom"
import { Button } from "@/components/ui/button"
import { Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { m } from "@/paraglide/messages.js"

export const sections = [
  { name: "codes", title: m.codes, icon: QrCode },
  { name: "printers", title: m.devices, icon: Printer },
  { name: "keys", title: m.api_keys, icon: KeyRound },
  { name: "queue", title: m.queue, icon: ListChecks },
  { name: "history", title: m.history, icon: History },
  { name: "storage", title: m.storage, icon: HardDrive },
  { name: "logs", title: m.diagnostics, icon: Activity }
] as const

export type Section = (typeof sections)[number]["name"]

export function AdminSidebar({ signOut }: { signOut: () => void }) {
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const compact = matchMedia("(max-width: 1080px)")
    const sync = () => {
      setOpen(false)
      setHost(compact.matches ? document.getElementById("admin-menu") : null)
    }
    sync()
    compact.addEventListener("change", sync)
    return () => compact.removeEventListener("change", sync)
  }, [])

  const links = (
    <nav aria-label={m.admin()}>
      {sections.map(({ name, title, icon: Icon }) => (
        <Link
          key={name}
          to="/admin"
          search={name === "codes" ? {} : { section: name }}
          activeOptions={{ exact: true }}
          data-section={name}
          onClick={() => setOpen(false)}
        >
          <Icon size={16} />
          <span>{title()}</span>
        </Link>
      ))}
    </nav>
  )
  const logout = (
    <Button
      variant="ghost"
      label={m.signout()}
      caption
      onClick={() => {
        setOpen(false)
        signOut()
      }}
    >
      <LogOut />
    </Button>
  )
  if (!host)
    return (
      <aside className="admin-nav">
        {links}
        {logout}
      </aside>
    )
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      {createPortal(
        <SheetTrigger
          render={
            <Button
              className="admin-trigger"
              variant="ghost"
              size="icon"
              label={m.admin_menu()}
              title={m.admin_menu()}
            />
          }
        >
          <Menu />
        </SheetTrigger>,
        host
      )}
      <SheetContent side="left" className="admin-nav admin-drawer">
        <div className="flex items-center justify-between border-b pl-5 pr-2">
          <SheetTitle className="text-foreground">{m.admin()}</SheetTitle>
          <SheetClose render={<Button variant="ghost" size="icon" label={m.doc_close()} title={m.doc_close()} />}>
            <X />
          </SheetClose>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
          {links}
          <nav aria-label="X Printer" className="mt-3 border-t pt-3">
            <Link to="/">
              <FilePlus2 size={16} />
              {m.home()}
            </Link>
            <Link to="/jobs">
              <Search size={16} />
              {m.track()}
            </Link>
          </nav>
        </div>
        <div className="grid border-t px-3 py-2">{logout}</div>
      </SheetContent>
    </Sheet>
  )
}
