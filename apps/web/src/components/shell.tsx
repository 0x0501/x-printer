import { Link, useLocation } from "@tanstack/react-router"
import { Tooltip } from "radix-ui"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Boot } from "@/components/boot"
import { ThemeButton } from "@/components/preferences"
import { ScrollArea } from "@/components/ui/scroll-area"
import { m } from "@/paraglide/messages.js"

export function Shell({ children }: { children: ReactNode }) {
  const path = useLocation({ select: location => location.pathname })
  const adminSearch = useLocation({ select: location => (location.pathname === "/admin" ? location.searchStr : "") })
  const viewport = useRef<HTMLDivElement>(null)
  useEffect(() => {
    viewport.current?.scrollTo(0, 0)
  }, [path, adminSearch])
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const root = document.documentElement
    const pointer = () => {
      root.dataset.input = "pointer"
    }
    const keyboard = () => {
      root.dataset.input = "keyboard"
    }
    document.addEventListener("pointerdown", pointer, true)
    document.addEventListener("keydown", keyboard, true)
    setReady(true)
    return () => {
      document.removeEventListener("pointerdown", pointer, true)
      document.removeEventListener("keydown", keyboard, true)
      delete root.dataset.input
    }
  }, [])
  const publicPage = path === "/" || path === "/jobs"
  return (
    <Tooltip.Provider delayDuration={350}>
      <Boot ready={ready} inline={publicPage} />
      <header className="topbar">
        {path === "/admin" && <div id="admin-menu" className="contents" />}
        <Link to="/" className="brand" aria-label="X Printer">
          <img src="/brand-mark.svg" width="20" height="20" alt="" />
          <span>X Printer</span>
        </Link>
        <nav>
          <Link to="/" activeOptions={{ exact: true }}>
            {m.home()}
          </Link>
          <Link to="/jobs">{m.track()}</Link>
          <span className="tab-indicator" aria-hidden="true" />
        </nav>
        <div className="tools">{ready && <ThemeButton />}</div>
      </header>
      <main>
        <ScrollArea className="h-[calc(100dvh-var(--header))]" viewportProps={{ ref: viewport }}>
          {(publicPage || ready) && children}
        </ScrollArea>
      </main>
    </Tooltip.Provider>
  )
}
