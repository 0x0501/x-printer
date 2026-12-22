import { useQuery } from "@tanstack/react-query"
import { createFileRoute, Link } from "@tanstack/react-router"
import { ArrowRight, ChevronRight, Link2, Link2Off, ScanQrCode } from "lucide-react"
import { useContext, useEffect, useState } from "react"
import type { Access } from "@x-printer/shared"
import { Busy, ErrorText } from "@/components/shared"
import { LanguageContext } from "@/components/preferences"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ApiError, explain, request } from "@/lib/api"
import { m } from "@/paraglide/messages.js"
import { Workspace } from "@/features/print/workspace"

export const Route = createFileRoute("/")({ component: Home })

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
  const [key, setKey] = useState(readKey)
  const [invalid, setInvalid] = useState(false)
  const [link, setLink] = useState("")
  const access = useQuery({
    queryKey: ["access", key],
    queryFn: () => request<Access>("access", { headers: { "X-Print-Access": key } }),
    enabled: !!key,
    refetchInterval: 5000
  })
  useEffect(() => {
    const read = () => setKey(readKey())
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
      const url = new URL(link.trim())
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
  if (key && access.isPending) return <Busy />
  const revoked = access.error instanceof ApiError && access.error.status === 403
  if (access.data && !revoked)
    return <Workspace key={key} accessKey={key} access={access.data} disconnected={!!access.error} locale={locale} />
  const recent = localStorage.getItem("recent")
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
          <h1>{revoked ? m.link_inactive() : m.begin()}</h1>
          <p className={revoked ? "subtitle unavailable" : "subtitle"}>
            {revoked ? <Link2Off size={16} /> : <ScanQrCode size={16} />}
            {revoked ? m.expired() : m.scan()}
          </p>
          <label className="sr-only" htmlFor="link">
            {m.link()}
          </label>
          <div className="link-input">
            <div className="icon-input">
              <Link2 />
              <Input
                id="link"
                inputMode="url"
                value={link}
                aria-invalid={invalid}
                onChange={event => {
                  setLink(event.target.value)
                  setInvalid(false)
                }}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={m.paste()}
                required
              />
            </div>
            <Button type="submit" size="icon" label={m.enter()}>
              <ArrowRight />
            </Button>
          </div>
          <ErrorText text={invalid ? m.bad_link() : !revoked && access.error ? explain(access.error) : undefined} />
        </form>
        <div className="panel-footer">
          <span>{recent ? m.recent() : m.has_job()}</span>
          <Link className="continue" to="/jobs" search={recent ? { id: recent } : {}}>
            {recent ? <span className="font-mono">{recent}</span> : m.track()}
            <ChevronRight size={16} />
          </Link>
        </div>
      </section>
    </div>
  )
}
