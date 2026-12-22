import { createFileRoute } from "@tanstack/react-router"
import { ArrowRight, LoaderCircle, RefreshCw } from "lucide-react"
import { useContext, useEffect, useState, type FormEvent } from "react"
import { LanguageContext } from "@/components/preferences"
import { Busy, ErrorText } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ApiError, explain, post, useSetupStatus } from "@/lib/api"
import { m } from "@/paraglide/messages.js"

export const Route = createFileRoute("/setup")({ component: Setup })

function Setup() {
  useContext(LanguageContext)
  const status = useSetupStatus()
  const [error, setError] = useState<unknown>()
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (status.data?.initialized) location.replace("/admin")
  }, [status.data])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const form = new FormData(event.currentTarget)
    const password = form.get("password")
    if (password !== form.get("confirmation")) {
      setError("password_mismatch")
      return
    }
    setSaving(true)
    setError(undefined)
    try {
      await post("setup", { code: form.get("code"), username: form.get("username"), password })
      location.replace("/admin")
    } catch (error) {
      if (error instanceof ApiError && error.code === "initialized") return location.replace("/admin")
      setError(error)
      setSaving(false)
    }
  }

  if (status.error && !status.data)
    return (
      <div className="grid gap-4 justify-center py-12">
        <ErrorText text={explain(status.error)} />
        <Button label={m.refresh()} caption onClick={() => void status.refetch()}>
          <RefreshCw />
        </Button>
      </div>
    )
  if (!status.data || status.data.initialized) return <Busy />
  return (
    <div className="center-page">
      <form className="entry panel setup" onSubmit={submit}>
        <div className="entry-form">
          <div className="grid gap-2">
            <h1>{m.setup_title()}</h1>
            <p className="text-muted-foreground">{m.setup_once()}</p>
          </div>
          <label>
            {m.setup_code()}
            <Input name="code" autoComplete="one-time-code" autoCapitalize="none" spellCheck={false} required />
            <span>{m.setup_code_hint()}</span>
          </label>
          <label>
            {m.username()}
            <Input
              name="username"
              defaultValue="admin"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              pattern="[a-zA-Z0-9_.]{3,30}"
              title={m.setup_username_hint()}
              required
            />
            <span>{m.setup_username_hint()}</span>
          </label>
          <label>
            {m.password()}
            <Input
              name="password"
              type="password"
              autoComplete="new-password"
              minLength={8}
              maxLength={128}
              pattern=".*\S.*"
              placeholder={m.setup_password_hint()}
              required
            />
          </label>
          <label>
            {m.confirm_password()}
            <Input name="confirmation" type="password" autoComplete="new-password" required />
          </label>
          <ErrorText
            text={error === "password_mismatch" ? m.password_mismatch() : error ? explain(error) : undefined}
          />
        </div>
        <div className="panel-footer">
          <Button type="submit" label={m.setup_create()} caption disabled={saving}>
            {saving ? <LoaderCircle className="animate-spin" /> : <ArrowRight />}
          </Button>
        </div>
      </form>
    </div>
  )
}
