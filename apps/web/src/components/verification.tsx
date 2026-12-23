import type { CapWidget } from "@cap.js/widget"
import { useEffect, useRef } from "react"
import { m } from "@/paraglide/messages.js"

function localizeWidget(widget: CapWidget) {
  widget.setAttribute("data-cap-lang", "en")
  widget.setAttribute("data-cap-i18n-initial-state", m.verify())
  widget.setAttribute("data-cap-i18n-verify-aria-label", m.verify())
  widget.setAttribute("data-cap-i18n-verifying-label", m.verifying())
  widget.setAttribute("data-cap-i18n-solved-label", m.verified())
  widget.setAttribute("data-cap-i18n-error-label", m.verify_again())
}

export function Verification({ onToken }: { onToken: (value: string) => void }) {
  const container = useRef<HTMLDivElement>(null)
  useEffect(() => {
    onToken("")
    const widget: CapWidget = document.createElement("cap-widget")
    widget.setAttribute("data-cap-api-endpoint", "/api/cap/")
    localizeWidget(widget)
    widget.addEventListener("solve", event => {
      if (widget.isConnected) onToken(event.detail.token)
    })
    widget.addEventListener("reset", () => {
      widget.setAttribute("data-cap-i18n-initial-state", m.verify())
      if (widget.isConnected) onToken("")
    })
    widget.addEventListener("error", () => {
      if (widget.isConnected) onToken("")
    })
    container.current?.replaceChildren(widget)
    return () => widget.remove()
  }, [onToken])
  return (
    <>
      <script async src="/api/cap/widget.js" />
      <div ref={container} className="verification" />
    </>
  )
}
