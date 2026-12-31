# X Printer

Scan a QR code, preview a file in your browser and send it to a Windows printer. One self-hosted server can serve multiple sites.

- **Files** — DOCX, unencrypted PDF, PNG, JPEG and WebP. Each document can be up to 30 MiB and 200 pages. Each job can print up to 500 pages including copies.
- **Tracking** — Enter the 16-character job reference at `/jobs`. If submission is interrupted, reopen the same link in the same browser before printing again.

## Deploy on a VPS

1. Point a domain at a Linux x64 VPS with Docker Engine and Docker Compose 2.23.1 or newer. Open TCP ports 80 and 443.
2. Copy [`.env.example`](.env.example) to `.env` and set `APP_URL` to your public origin, such as `https://print.example.org`.
3. Run `openssl rand -hex 32` separately for `DATABASE_PASSWORD`, `BETTER_AUTH_SECRET` and `S3_SECRET_ACCESS_KEY`. For external PostgreSQL, leave `DATABASE_PASSWORD` empty and set `DATABASE_URL`.
4. Start the server from the repository root and read the private **Setup code** from the logs.

```sh
docker compose up -d --wait
docker compose logs x-printer
```

Open `/setup` on your domain and enter the code to create the first administrator. See the [deployment guide](deploy/README.md) for verification, backups, updates and troubleshooting.

## Build Windows x64

Use Bun and Go 1.27.3 or newer. From the repository root in PowerShell, build the client with your server's `APP_URL`.

```powershell
$env:X_PRINTER_URL = "https://print.example.org"
bun run native:build
```

Distribute `apps/native/dist/x-printer.exe` to each [Windows station](deploy/README.md#using-the-windows-app). The executable embeds the server address. If it changes, rebuild and pair again.

## Print a test page

1. Sign in at `/admin`, choose **Printer setup → Add device** and copy the pairing key.
2. Open `x-printer.exe`, paste the key into **Device token**, select a local printer and click **Save and enable**.
3. Once the printer appears online, choose **… → Enable** in **Printer setup**.
4. Create a QR code under **Print links**, scan it and submit a one-page document.

If a job shows **Awaiting review**, check the Windows queue and output tray before requeuing. See [queue recovery](deploy/README.md#6-queue-recovery).

## Two-sided and odd or even pages

In a PDF or DOCX, **Print pages** filters the original page numbers within the selected range. **Two-sided** uses X Printer to run two single-sided passes by default. Keep the tracking page open. When **Reload paper** appears, wait for all sheets, reload the entire stack for the blank sides and click **Paper loaded · Print backs**. The station receives the second PDF automatically. No one needs to use the Windows desktop.

Choose **Last sheet first** if the printer will feed the last front sheet first after reloading. Choose **First sheet first** for the opposite path. With three selected pages the fronts are 1 and 3. The default back order is blank then 2. Keep blank-page skipping off. Each copy starts on a new sheet. A single selected page needs no reload. Each pass fits the station's 200-page PDF limit, so managed duplex supports up to 200 sheets including copies.

X Printer keeps the printer reserved for this job until it finishes or is stopped. This covers jobs sent through the same X Printer queue. Keep other sources away from the tray. See [setup and recovery](deploy/README.md#6-queue-recovery) and [verification](verification/duplex/README.md).

## Local development

Use a separate checkout with Bun, Node.js and Docker Compose. Run from the repository root.

```sh
bun install --frozen-lockfile
bun run setup
docker compose -f docker-compose.dev.yaml up -d --wait
bun run dev
```

`bun run setup` creates `.env` from [`.env.dev.example`](.env.dev.example). If you already have a development `.env`, skip that step. Open `http://localhost:3000/setup` and enter the code printed by Bun.

**Checks** — `bun run check`, `bun run lint`, `bun run fmt:check`.

### Simulate a printer

On Windows x64 with Go 1.27.3 or newer, run `bun run native:dev` in a second terminal. [Pair the simulator](#print-a-test-page) with a dedicated test device and print link. Simulated jobs appear as completed.

Find the submitted PDF in `%ProgramData%\XPrinterSimulator\output\<JOB_ID>.pdf` for service jobs or `apps/native/.mygo/simulator/output/<JOB_ID>.pdf` for foreground jobs.

## MCP and REST API

Create a key under **Admin → API keys** and grant access to the target printers. Use separate keys for [MCP](skills/x-printer/SKILL.md) (`/api/mcp`) and [REST](apps/api/src/routes/external.ts) (`/api/v1`). Send `Authorization: Bearer <token>` with every request over HTTPS.

For REST, use paths relative to `/api/v1` and the same HTTP key throughout.

1. Choose a printer by name from `GET /printers`.
2. Upload a PDF, PNG, JPEG or WebP to `POST /files` using the multipart field `files`.
3. Submit `POST /jobs` with `{"printer":"Front desk","fileKeys":["<file-key>"]}` and a fresh UUID v4 in `Idempotency-Key`.
4. Check `GET /jobs/{id}` for progress. If the submission response was lost, look up `GET /jobs?requestId=<uuid>` and reuse the same UUID and body for any retry.
5. For managed duplex, wait for `awaiting_reload` and follow the instructions below.
6. For a job in review, confirm the output before sending `POST /jobs/{id}/resolve` with the current attempt and chosen action, such as `{"attempt":1,"action":"mark_printed"}`. Review applies only to the current pass.

### Example with a managed reload

Send the same options to `POST /jobs` or MCP `print_files`. Use a fresh request ID per intended job.

```json
{
  "printer": "Front desk",
  "fileKeys": ["<file-key>"],
  "range": "2-8",
  "pageSubset": "odd",
  "manualDuplex": true,
  "reloadOrder": "reverse"
}
```

- `pageSubset` accepts `all`, `odd` or `even`. Page numbers span files in merge order. This example selects 3, 5 and 7. Omit `manualDuplex` to print the selection single-sided. With no numeric range, `range: "odd"` and `range: "even"` also work.
- Use `manualDuplex: true` even if the printer advertises duplex but its driver asks for confirmation. The existing `duplex: true` requests the driver's own duplex mode and cannot be combined with managed reloads. `reloadOrder` accepts `reverse` (default) or `same`.
- Poll `GET /jobs/{id}` or `get_print_progress`. A two-pass job includes `manualDuplex.side`, `sheets` and `reloadOrder`. Only prompt for this job at `awaiting_reload`. A queued job with `blockedByReload` is waiting for another job.
- Once the user has reloaded, send `POST /jobs/{id}/confirm-reload` with `{"attempt":1,"confirmed":true}`, using the actual attempt. On HTTP 409 or lost response, read progress again. In MCP call `confirm_paper_reload` with `id` and `attempt` for a form. If forms are unavailable, ask in chat and supply `confirmed: true` only after explicit confirmation. Resume polling the original job. Only `completed` means both passes finished.
- To stop while waiting, use `DELETE /jobs/{id}` or `cancel_print`. Remove any reloaded paper before releasing the queue.
