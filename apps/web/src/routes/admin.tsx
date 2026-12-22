import { useQuery } from "@tanstack/react-query"
import { createFileRoute } from "@tanstack/react-router"
import { ArrowRight, LoaderCircle, RefreshCw } from "lucide-react"
import { lazy, Suspense, useContext, useEffect, useState, type FormEvent } from "react"
import type { Dashboard } from "@x-printer/shared"
import { LanguageContext } from "@/components/preferences"
import { Busy, ErrorText } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Verification } from "@/components/verification"
import type { Section } from "@/features/admin/dashboard"
import { ApiError, explain, request, useSetupStatus } from "@/lib/api"
import { m } from "@/paraglide/messages.js"

export const Route = createFileRoute("/admin")({
  validateSearch: (search): { section?: Section } =>
    search.section === "printers" ||
    search.section === "keys" ||
    search.section === "queue" ||
    search.section === "history" ||
    search.section === "logs"
      ? { section: search.section }
      : {},
  component: Admin
})

const AdminDashboard = lazy(() => import("@/features/admin/dashboard"))

function Admin() {
  useContext(LanguageContext)
  const { section = "codes" } = Route.useSearch()
  const dashboard = useQuery({
    queryKey: ["admin"],
    queryFn: () => request<Dashboard>("admin"),
    refetchInterval: query => (query.state.error ? false : 5000),
    gcTime: 0
  })
  const refresh = () => dashboard.refetch()
  if (dashboard.error instanceof ApiError && dashboard.error.status === 401) return <Login done={refresh} />
  if (dashboard.error)
    return (
      <div className="grid gap-4 justify-center py-12">
        <ErrorText text={explain(dashboard.error)} />
        <Button label={m.refresh()} caption onClick={() => void refresh()}>
          <RefreshCw />
        </Button>
      </div>
    )
  if (!dashboard.data) return <Busy />
  return (
    <Suspense fallback={<Busy />}>
      <AdminDashboard data={dashboard.data} updatedAt={dashboard.dataUpdatedAt} section={section} refresh={refresh} />
    </Suspense>
  )
}

function Login({ done }: { done: () => Promise<unknown> }) {
  const status = useSetupStatus()
  useEffect(() => {
    if (status.data?.initialized === false) location.replace("/setup")
  }, [status.data])
  const [error, setError] = useState<unknown>()
  const invalid = error instanceof ApiError && error.code !== "captcha" && [400, 401, 403].includes(error.status)
  const [waiting, setWaiting] = useState(false)
  const [token, setToken] = useState("")
  const [challenge, setChallenge] = useState(0)
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (waiting || !token) return
    setWaiting(true)
    setError(undefined)
    const form = new FormData(event.currentTarget)
    try {
      await request("auth/sign-in/username", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Cap-Token": token },
        body: JSON.stringify({ username: form.get("username"), password: form.get("password") })
      })
      await done()
    } catch (error) {
      setError(error)
      setToken("")
      setChallenge(value => value + 1)
    } finally {
      setWaiting(false)
    }
  }
  if (status.isPending || status.data?.initialized === false) return <Busy />
  return (
    <div className="center-page">
      <form className="entry panel login" onSubmit={login}>
        <div className="entry-form">
          <h1>{m.signin()}</h1>
          <label>
            {m.username()}
            <Input name="username" autoComplete="username" required />
          </label>
          <label>
            {m.password()}
            <Input name="password" type="password" autoComplete="current-password" required />
          </label>
          <Verification key={challenge} onToken={setToken} />
          <ErrorText text={invalid ? m.wrong() : error ? explain(error) : undefined} />
        </div>
        <div className="panel-footer">
          <Button type="submit" label={m.login()} caption disabled={waiting || !token}>
            {waiting ? <LoaderCircle className="animate-spin" /> : <ArrowRight />}
          </Button>
        </div>
      </form>
    </div>
  )
}
