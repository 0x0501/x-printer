import { useLayoutEffect, useRef, type RefObject } from "react"

export type Zoom = "page" | "width" | number

type Anchor = {
  left: number
  top: number
  horizontal: number
  vertical: number
}

export function useWheelZoom(
  viewport: RefObject<HTMLDivElement | null>,
  paper: RefObject<HTMLDivElement | null>,
  scale: number,
  setZoom: (zoom: Zoom) => void
) {
  const anchor = useRef<Anchor | null>(null)
  useLayoutEffect(() => {
    const scroll = viewport.current
    const sheet = paper.current
    if (!scroll || !sheet || !scale) return
    const point = anchor.current
    if (point) {
      const bounds = sheet.getBoundingClientRect()
      scroll.scrollBy(
        bounds.left + point.horizontal * bounds.width - point.left,
        bounds.top + point.vertical * bounds.height - point.top
      )
      anchor.current = null
    }
    let frame = 0
    let delta = 0
    const wheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return
      event.preventDefault()
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? scroll.clientHeight
            : 1
      delta += event.deltaY * unit
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        const next = Math.max(0.15, Math.min(3, scale * Math.exp(-delta / 500)))
        delta = 0
        if (next === scale) return
        const bounds = sheet.getBoundingClientRect()
        if (!bounds.width || !bounds.height) return
        const { clientX: left, clientY: top } = event
        anchor.current = {
          left,
          top,
          horizontal: (left - bounds.left) / bounds.width,
          vertical: (top - bounds.top) / bounds.height
        }
        setZoom(next)
      })
    }
    scroll.addEventListener("wheel", wheel, { passive: false })
    return () => {
      cancelAnimationFrame(frame)
      scroll.removeEventListener("wheel", wheel)
    }
  }, [viewport, paper, scale, setZoom])
}
