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
5. For a job in review, confirm the output before sending `POST /jobs/{id}/resolve` with the current attempt and chosen action, such as `{"attempt":1,"action":"mark_printed"}`.
