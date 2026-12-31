import { useQuery } from "@tanstack/react-query"
import { m } from "@/paraglide/messages.js"

export class ApiError extends Error {
  constructor(
    public code: string,
    public status: number
  ) {
    super(code)
  }
}

export async function request<Result>(path: string, init?: RequestInit): Promise<Result> {
  const response = await fetch(`/api/${path}`, init)
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    throw new ApiError(payload?.error ?? "server", response.status)
  }
  return response.json()
}

export function post<Result>(path: string, body: object, method = "POST") {
  return request<Result>(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
}

export function useSetupStatus() {
  return useQuery({
    queryKey: ["setup"],
    queryFn: () => request<{ initialized: boolean }>("setup"),
    gcTime: 0
  })
}

export function explain(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "setup_code":
        return m.setup_code_invalid()
      case "submission_conflict":
        return m.submission_conflict()
      case "submission_storage":
        return m.submission_storage()
      case "pdf":
        return m.bad_file()
      case "captcha":
        return m.verify_again()
      case "expired":
        return m.expired()
      case "rate":
        return m.rate()
      case "large":
        return m.large()
      case "sheets":
        return m.sheets_limit()
      case "pages":
        return m.pages_limit()
      case "capability":
        return m.no_mode()
      case "restricted":
        return m.restricted()
      case "duplicate_name":
        return m.duplicate_name()
      case "duplicate_device":
        return m.duplicate_device()
      case "device_busy":
        return m.device_busy()
      case "file_busy":
        return m.file_busy()
      case "file_missing":
        return m.file_missing()
      case "stale_device":
        return m.stale_device()
      case "queue_changed":
        return m.queue_changed()
      case "missing":
        return m.no_job()
      case "code_missing":
        return m.code_missing()
      case "key_missing":
        return m.key_missing()
      case "stale":
        return m.stale()
      case "invalid":
        return m.invalid()
    }
  }
  return m.network()
}
