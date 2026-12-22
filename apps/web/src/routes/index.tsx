import { useQuery } from "@tanstack/react-query"
import { createFileRoute, Link, useHydrated } from "@tanstack/react-router"
import { ArrowRight, ChevronRight, Link2, Link2Off, ScanQrCode } from "lucide-react"
import { lazy, Suspense, useContext, useEffect, useRef, useState } from "react"
import type { Access } from "@x-printer/shared"
import { Busy, ErrorText } from "@/components/shared"
import { LanguageContext } from "@/components/preferences"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ApiError, explain, request } from "@/lib/api"
import { m } from "@/paraglide/messages.js"

export const Route = createFileRoute("/")({ component: Home })

const Workspace = lazy(() => import("@/features/print/workspace"))

function readKey() {
  const key = new URLSearchParams(location.hash.slice(1)).get("access")
  if (key !== null) {
    history.replaceState(history.state, "", "/")
    sessionStorage.setItem("access", key)
  }
  return sessionStorage.getItem("access") ?? ""
}

function Home() {
  const locale = useContext(LanguageContext)
  const hydrated = useHydrated()
  const [key, setKey] = useState("")
  const [invalid, setInvalid] = useState(false)
  const link = useRef<HTMLInputElement>(null)
  const access = useQuery({
    queryKey: ["access", key],
    queryFn: () => request<Access>("access", { headers: { "X-Print-Access": key } }),
    enabled: !!key,
    refetchInterval: 5000
  })
  useEffect(() => {
    const read = () => setKey(readKey())
    read()
    window.addEventListener("hashchange", read)
    return () => window.removeEventListener("hashchange", read)
  }, [])
  const expires = access.data?.expiresAt
  const { refetch } = access
  useEffect(() => {
    if (!expires) return
    const wait = Date.parse(expires) - Date.now()
    if (wait < 0 || wait > 2147483647) return
    const timer = setTimeout(() => void refetch(), wait + 1)
    return () => clearTimeout(timer)
  }, [expires, refetch])

  function openLink() {
    try {
      const url = new URL(link.current!.value.trim())
      const next = new URLSearchParams(url.hash.slice(1)).get("access")
      if (url.origin !== location.origin || !next || !/^[a-f\d-]{36}$/i.test(next)) throw new Error()
      sessionStorage.setItem("access", next)
      setKey(next)
      setInvalid(false)
      if (key === next) void access.refetch()
    } catch {
      setInvalid(true)
    }
  }
  const revoked = access.error instanceof ApiError && access.error.status === 403
  if (key && !revoked && (access.isPending || access.data))
    return (
      <Suspense fallback={<Busy />}>
        <Workspace key={key} accessKey={key} access={access.data} disconnected={!!access.error} locale={locale} />
      </Suspense>
    )
  const recent = hydrated && localStorage.getItem("recent")
  return (
    <div className="center-page">
      <section className="entry panel">
        <form
          onSubmit={event => {
            event.preventDefault()
            openLink()
          }}
          className="entry-form"
        >
          <h1>{revoked ? m.link_inactive() : m.begin({}, { locale })}</h1>
          <p className={revoked ? "subtitle unavailable" : "subtitle"}>
            {revoked ? <Link2Off size={16} /> : <ScanQrCode size={16} />}
            {revoked ? m.expired() : m.scan({}, { locale })}
          </p>
          <label className="sr-only" htmlFor="link">
            {m.link({}, { locale })}
          </label>
          <div className="link-input">
            <div className="icon-input">
              <Link2 />
              <Input
                id="link"
                inputMode="url"
                ref={link}
                aria-invalid={invalid}
                onChange={() => setInvalid(false)}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={m.paste({}, { locale })}
                required
              />
            </div>
            <Button type="submit" size="icon" label={m.enter({}, { locale })} disabled={!hydrated}>
              <ArrowRight />
            </Button>
          </div>
          <ErrorText text={invalid ? m.bad_link() : !revoked && access.error ? explain(access.error) : undefined} />
        </form>
        <div className="panel-footer">
          <span>{recent ? m.recent() : m.has_job({}, { locale })}</span>
          <Link className="continue" to="/jobs" search={recent ? { id: recent } : {}}>
            {recent ? <span className="font-mono">{recent}</span> : m.track({}, { locale })}
            <ChevronRight size={16} />
          </Link>
        </div>
      </section>
    </div>
  )
}
