import type { CapWidget } from "@cap.js/widget"
import { useContext, useEffect, useRef } from "react"
import { LanguageContext } from "@/components/preferences"
import { m } from "@/paraglide/messages.js"
import { getLocale, type Locale } from "@/paraglide/runtime.js"

function localizeWidget(widget: CapWidget, locale: Locale) {
  widget.setAttribute("data-cap-lang", locale)
  widget.setAttribute("data-cap-i18n-initial-state", widget.token ? m.verified() : m.verify())
  widget.setAttribute("data-cap-i18n-verify-aria-label", m.verify())
  widget.setAttribute("data-cap-i18n-verifying-label", m.verifying())
  widget.setAttribute("data-cap-i18n-solved-label", m.verified())
  widget.setAttribute("data-cap-i18n-error-label", m.verify_again())
}

export function Verification({ onToken }: { onToken: (value: string) => void }) {
  const locale = useContext(LanguageContext)
  const container = useRef<HTMLDivElement>(null)
  useEffect(() => {
    onToken("")
    const widget: CapWidget = document.createElement("cap-widget")
    widget.setAttribute("data-cap-api-endpoint", "/api/cap/")
    localizeWidget(widget, getLocale())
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
  useEffect(() => {
    const widget = container.current?.querySelector<CapWidget>("cap-widget")
    if (widget && widget.getAttribute("data-cap-lang") !== locale) localizeWidget(widget, locale)
  }, [locale, onToken])
  return (
    <>
      <script async src="/api/cap/widget.js" />
      <div ref={container} className="verification" />
    </>
  )
}
