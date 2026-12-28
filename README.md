# X Printer

Scan a QR code, choose a destination, preview a document, and send it to a Windows printer. Progress updates automatically after submission. To check a job later, enter its 16-character reference at `/jobs` and complete Cap. Administrators open `/admin` directly and complete Cap at sign-in. A single server can serve multiple sites.

## Deploy on a VPS

Use a clean checkout with Docker Engine and Docker Compose 2.23.1 or newer. Point a DNS hostname at the VPS and allow inbound TCP 80 and 443. Copy [`.env.example`](.env.example) to `.env`. Set `APP_URL` to the public origin, such as `https://print.example.org`, and generate separate values for `DATABASE_PASSWORD`, `BETTER_AUTH_SECRET` and `S3_SECRET_ACCESS_KEY` with `openssl rand -hex 32`.

For external PostgreSQL, leave `DATABASE_PASSWORD` empty and set `DATABASE_URL` to the full connection string. A nonempty `DATABASE_PASSWORD` takes precedence and starts the bundled PostgreSQL service. Both configurations use the same Compose file.

```sh
docker compose up -d --wait
docker compose logs x-printer
```

Open `/setup` on your domain. Copy **Setup code** from the startup logs and choose an administrator username and password. Keep the code private until setup finishes. The server accepts it once per database, then redirects `/setup` to `/admin`. Sign in with the new credentials and complete Cap.

[`docker-compose.yaml`](docker-compose.yaml) starts the `x-printer` project. Caddy handles HTTPS and WebSockets. The Bun Web container serves TanStack Start, the print API and self-hosted Cap. RustFS and the bundled PostgreSQL service use separate persistent volumes. Only Caddy publishes ports. Docker builds the Web image by default. No Bun installation is required on the VPS.

In **Printer setup**, choose **Add device**, enter a label and click **Add**. Open the [Windows client built for this server](#build-windows-x64) and paste the pairing key into **Device token**. Keep the default device name, confirm the local printer selection and click **Save and enable**. Once it appears online, choose **… → Enable** in Printer setup. Users see the same printer label as administrators. Change the label and health timeout in **Printer settings**. If the station has several printers, configure and enable each on its own row. Under **Print links**, create a QR code for one printer or all enabled printers, choose a color mode and run a test job.

Each station has an independent key. Use its **…** menu to disable printing, regenerate the key, revoke access or delete the printer. Disabling preserves the key. Deletion retires the station and all its queues after outstanding jobs are resolved. Historical jobs remain accessible.

**Print queue** shows outstanding work. **Print history** includes every submission, newest first. Administrators can inspect the source device, IP address, time zone, region when available and browser details, and preview retained PDFs in either view.

**Storage** lists private print PDFs and temporary API uploads for this installation. Each job or upload has its own row. Storage used counts each RustFS object once, under print jobs if both groups use it. Use **Refresh** to read the current inventory. Search by file name, job number, upload ID, printer or API key label. Filter by file type and sort by time or size. Preview and download use the stored PDF, including for converted images and Word documents. Combined jobs use the job number as their file name.

Deleting an upload invalidates its key. Only completed, failed and cancelled jobs allow PDF deletion. Deletion leaves the job history and tracking status intact. The server removes the physical object when the last upload or job releases it.

**Track job** accepts job numbers from print links, MCP and REST. Anyone with the job number who completes verification can see the status, queue position, printer name, page and copy counts and submission time. Public lookup never returns visitor metadata, API key details or file access.

If a submission loses its response, reopen the same print link in the same browser. The browser saves a pending request ID before uploading and checks it against the server after reconnecting. The recovery screen offers the existing job and an explicit option to start another job. The pending record contains no document or print link. Clearing site data or switching browsers loses that record. Check the original job before submitting again.

In **Device logs**, administrators can search by device label, device IP, source IP, MAC address, job number, event code, HTTP status or error message. Network details reflect the time of upload. MAC searches accept either colons or hyphens. **Printers** shows paper, jam and connectivity alerts when Windows reports them. Each printer has an independent FIFO queue.

**Connected · Printer fault** means the station can reach the server but a selected printer needs attention. In **Printer setup**, open the affected printer’s **Windows queue** action to inspect the latest status codes and blocking job. An administrator can remove a verified stalled X Printer job after confirmation. Check the output before reprinting. See [Queue recovery](deploy/README.md#6-queue-recovery).

For **Awaiting review**, check the Windows queue and output tray. The sender can open **Track job** in the original browser and choose **Mark printed**, **Requeue** or **Cancel job**. This requires the submission proof saved in browser storage and a verified tracking session. A job number alone grants no control. Requeue requires an active print link that still allows the job. Administrators can resolve jobs from **Print queue** if the sender has lost the proof.

**Job activity** shows the state, time, attempt, source and reason for each transition. Waiting jobs show when an earlier review or a printer fault blocks them. Administrators can see the blocking job number and search **Device logs** for Windows details. Updated stations watch the same spooler job for up to 60 seconds after a recoverable fault and record its status flags, page counts, printer status and available driver message. Update the Web server before the Windows clients.

The [deployment guide](deploy/README.md) covers configuration, updates, backups, Windows installation, locked sessions, health checks and safe recovery. For a private origin behind Cloudflare, see [Worker and Tunnel setup](deploy/README.md#optional-cloudflare-worker-and-tunnel).

## MCP and REST API

Open **Admin → API keys** (`/admin?section=keys`) and select the **MCP** or **HTTP** tab. Each tab shows its own endpoint and keys. Choose **Create MCP key** or **Create HTTP key** and name the integration. Select individual printers to limit access to those printers, or check **Allow all printers** to include current and future printers automatically. Printing still requires an enabled, online printer.

Set the start time and an optional expiration in local time. Leaving the expiration blank allows ongoing access. The menu on each key lets you edit permissions, disable, re-enable or permanently revoke it. Revoking a key leaves submitted jobs in the queue.

Copy the token when it is issued. The server keeps its hash and the last six characters for identification. Use HTTPS and send `Authorization: Bearer <token>` on **every** request, including MCP discovery, initialization and notifications. HTTP and MCP keys are separate. A device token, print link or admin session cannot authorize these operations. A file or job belongs to the key that created it. Job lookup, cancellation and review require current permission for the printer.

Configure an MCP client with the Streamable HTTP URL `https://print.example.org/api/mcp` and the MCP bearer token. The same endpoint handles SDK v2 requests (`2026-07-28`, `server/discover`) and SDK v1 Streamable HTTP clients (`initialize`, including `2025-11-25`). Use the HTTP token with the REST base URL `https://print.example.org/api/v1`.

For agents that support skills, copy [skills/x-printer](skills/x-printer/SKILL.md) into the agent’s skills directory. It covers multi-file printing, lost responses, progress checks and human review. The server also advertises instructions, tool descriptions and input and output schemas directly over MCP.

| MCP tool | REST request relative to `/api/v1` | Input and result |
| --- | --- | --- |
| `list_printers` | `GET /printers` | Returns `printers` with the configured `name`, `id`, `color` and `duplex` for each authorized, enabled and online printer. |
| `get_printer_status` | `GET /printers/{printer}` | Use the exact `printer` name, URL-encoded in the path. Returns `online`, `fault`, `seen` and capabilities. |
| `upload_files` | `POST /files` | Send `{"files":[{"name":"report.pdf","data":"<base64>"}]}`. Returns `files` in order with `name`, `key`, `pages` and `expiresAt`. MCP also supplies a fresh `requestId`. REST also accepts repeated multipart `files` fields. |
| `print_files` | `POST /jobs` | Supply the chosen `printer`, ordered `fileKeys` and optional print settings. Use `requestId` on MCP or the `Idempotency-Key` header on REST for safe retries. Returns one `id` for the merged job. |
| `list_print_jobs` | `GET /jobs` | Pass `requestId` to find one submission, or list recent jobs with optional `printer` and `limit` (default 10, maximum 50). Returns `jobs` newest first, scoped to this key and its current printer permissions. |
| `get_print_progress` | `GET /jobs/{id}` | Pass `id` to see `state`, `attempt`, `ahead`, `blockedByReview`, `printerProblem`, `waitMinutes`, `events`, `destination`, `pages`, `copies` and `createdAt`. |
| `resolve_print_job` | `POST /jobs/{id}/resolve` | Pass the current `attempt` and the user's `action` of `mark_printed`, `requeue` or `cancel`. MCP takes `id` and lets you omit `action` to request a decision. REST requires `action`. Returns `id` and `state` after resolution. |
| `cancel_print` | `DELETE /jobs/{id}` | Pass `id`. Returns `cancelled` and `state`. Cancellation can stop `queued` and `leased` jobs until the server approves printing. |

Always ask the user which printer to use if they have not chosen one, even when only one is available. An MCP client supporting form elicitation can present this choice directly. Other clients receive a prompt to ask and retry with the selected name. REST requires `printer`.

Uploads accept unencrypted PDFs, PNG, JPEG and WebP. The server decodes images up to 25 megapixels, converts them to PDF and stores the PDFs in private RustFS storage. Use raw Base64 without a data URL prefix. Upload keys expire after 24 hours. The input batch, converted batch and final job PDF are each limited to 30 MiB. Each input document and the combined document can contain up to 200 pages, with at most 500 printed pages including copies.

The server uses SHA-256 of the PDF bytes to reuse identical content across uploads and print jobs. Each upload still sends the full file to the server and receives an independent key, file name and expiry. Access stays scoped to the issuing API key. Reuse an unexpired file key to avoid sending the bytes again. Repeated print requests still create separate jobs unless you reuse a request ID for a retry.

### Recover an MCP submission

Save the top-level `requestId` from `upload_files` and include it in the first `print_files` call. For each additional intended job, generate a fresh UUID v4. Keep the request ID and arguments until you receive the job `id`.

If the response is lost, call `list_print_jobs` with `{"requestId":"<original UUID>"}`. Use the matching job's `id` with `get_print_progress`. An empty list can mean the first call is still running. Retry only with the same MCP key, request ID and identical print arguments. Concurrent retries return the original job ID, even if the job has since finished or been cancelled. Reusing the ID with different arguments returns `submission_conflict`.

For an older submission without a request ID, call `list_print_jobs` with the original printer name. Compare the submission time, pages, copies and state with the user before taking action. A missing or ambiguous result requires confirmation before another print.

### Example REST workflow

Set `BASE` to the HTTP base URL and `HTTP_KEY` to the HTTP token. Check the available labels, then upload the files.

```sh
curl -fsS -H "Authorization: Bearer $HTTP_KEY" "$BASE/printers"
curl -fsS -H "Authorization: Bearer $HTTP_KEY" "$BASE/files" \
  -F 'files=@report.pdf' -F 'files=@photo.png'
```

Use the returned file keys in the desired order. Generate and persist a UUID v4 as `REQUEST_ID` for each intended print. The next request submits a real print job.

```sh
curl -fsS -H "Authorization: Bearer $HTTP_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $REQUEST_ID" \
  "$BASE/jobs" -d '{
    "printer": "Front desk printer",
    "fileKeys": ["<report-key>", "<photo-key>"],
    "range": "all",
    "orientation": "landscape",
    "copies": 1,
    "paper": "A4"
  }'
```

The four settings shown are the defaults. Page numbers run across the combined files starting at 1. `range` also accepts selections such as `1-3,5`. Use `portrait` for vertical printing, `1`–`99` copies, and `A3`, `A4`, `A5` or `Letter` paper. `color` and `duplex` default to `false` and require printer support when enabled. `margin` defaults to `0` and accepts 0–50 mm uniformly or `{ "top": 5, "right": 5, "bottom": 5, "left": 5 }`.

If the response is lost, look up the original request. An empty result can mean the request is still running. Retry with the same HTTP key, header and body. Matching retries return the original job ID even after cancellation or upload expiry. A different payload under the same key returns `409 submission_conflict`. Each submission without an identifier creates an independent job. For those submissions, check recent jobs and confirm ambiguous results before sending another print.

```sh
curl -fsS -H "Authorization: Bearer $HTTP_KEY" "$BASE/jobs?requestId=$REQUEST_ID"
```

Set `JOB_ID` to the returned `id` and check progress. Use the second command only when cancellation is intended.

```sh
curl -fsS -H "Authorization: Bearer $HTTP_KEY" "$BASE/jobs/$JOB_ID"
curl -fsS -X DELETE -H "Authorization: Bearer $HTTP_KEY" "$BASE/jobs/$JOB_ID"
```

For `queued` and `leased` jobs use `DELETE` or `cancel_print`. An already cancelled job returns `cancelled: true`. For a queued job, `waitMinutes` counts whole minutes since submission. Check both `blockedByReview` and `printerProblem` because both can apply at once. Progress includes ordered `events` with `state`, `attempt`, `source`, `reason` and `at`. Older jobs have a submission entry and, when available, a migration snapshot.

For `state: "review"`, read the current `attempt` and confirm the output with the sender. Use `mark_printed` if all copies printed, `requeue` to print the entire job again only after ruling out pending or partial output, or `cancel` to close the job in X Printer. Pages already sent to Windows can still print. For example, to confirm output on attempt 1 via REST, run

```sh
curl -fsS -H "Authorization: Bearer $HTTP_KEY" -H 'Content-Type: application/json' \
  -d '{"attempt":1,"action":"mark_printed"}' "$BASE/jobs/$JOB_ID/resolve"
```

Agents should call `get_print_progress` immediately after submitting, recovering or requeuing a job. Check every 5 seconds while `queued`, `leased` or `printing`, increasing the interval up to 30 seconds when progress is unchanged. Report blockers and state changes. Stop on `completed`, `failed` or `cancelled`. Only `completed` confirms success.

If the job itself enters `review`, pause polling and call `resolve_print_job` with the current ID and attempt, for example `{"id":"<job id>","attempt":1}`. Clients supporting form elicitation receive an `input_required` request. Dismissing the form leaves the decision pending. On `review_required`, ask the user in chat. Once they have chosen in chat, include their choice, for example `{"id":"<job id>","attempt":1,"action":"mark_printed"}`.

Check progress again after a decision, a lost response or `stale`. A new review attempt requires a fresh decision. REST errors include an `error` code. Check `401` for a missing or inactive key, `404` for unavailable resources, `409` for incompatible or changed printers, `413` for size limits and `415` for unsupported files. MCP tools report execution failures with `isError`.

### Place a PDF or image on the sheet

MCP `print_files` and REST `POST /jobs` accept the same optional `layout` object. By default, each selected page fits inside the margins and is centered on its own sheet. To put a wide invoice at the top of portrait A4, include these settings alongside `printer` and `fileKeys`.

```json
{
  "paper": "A4",
  "orientation": "portrait",
  "layout": { "vertical": "top" }
}
```

With zero margins, a 3:2 page occupies the top 210 × 140 mm and leaves 157 mm below. The original page's internal whitespace stays in place. The printer can add hardware margins.

| `layout` field | Meaning |
| --- | --- |
| `rotation` | Rotate content clockwise by `0` (default), `90`, `180` or `270` degrees in addition to any PDF page rotation. Sheet orientation stays fixed. |
| `width`, `height` | Optional maximum dimensions in mm (0.1–420). Each rotated page fits both the specified limits and the space inside the margins, preserving aspect ratio. |
| `scale` | Percentage of that fitted size (1–100, default 100). |
| `horizontal`, `vertical` | Align the scaled page inside the margins. Choose `left`, `center` or `right` and `top`, `center` or `bottom`. Both default to `center`. |
| `offsetX`, `offsetY` | Shift the result in mm (−420 to 420, decimals allowed). Positive values move right and down. Both default to zero. |

For example, `{"horizontal":"left","vertical":"top","width":100,"offsetX":5,"offsetY":8.5}` places a page up to 100 mm wide, 5 mm right and 8.5 mm down from the top-left margin. If an offset pushes any content beyond the margins, the whole job fails with `layout_out_of_bounds` before queuing. Reduce the offset or scale. Keep `layout` identical when retrying an existing request.

## Project layout

| Path | Contents |
| --- | --- |
| `assets/brand` | Original brand paths on the rounded white application tile |
| `apps/web/src/routes` | Entry, tracking and administration pages |
| `apps/web/src/components` | Application shell, shared controls and shadcn React components in `ui` |
| `apps/web/src/features` | Print workspace and administrator forms |
| `apps/web/src/document` | Document import, editing, preview and PDF export |
| `apps/web/src/styles` | Theme tokens, base rules, app shell, shared controls and motion |
| `apps/web/src/styles/features` | Entry and tracking pages, print workspace, document editor and admin styles |
| `apps/web/server.ts` | Starts Vite in development or serves the built pages and assets in production |
| `apps/api` | Hono routes, Better Auth, Cap, device WebSockets, the print queue and Drizzle migrations |
| `packages/shared` | Print settings, validation, API response types and TrueType helpers shared by Web and API |
| `apps/web/e2e` | Agent Browser and MyGo Automation scenarios |
| `apps/edge` | Standalone Cloudflare Worker and `wrangler.jsonc` for the private VPC origin |
| `apps/native` | Windows controller, view, worker, printer adapter, storage and startup |
| `apps/native/internal/controls` | MyGo layout tokens, buttons and Lucide rendering |
| `apps/native/assets` | Embedded translations, Lucide paths, PNGs and Windows icon |
| `deploy` | VPS guide, Caddy routes, PostgreSQL role initialization and deployment checks |

## Design and icons

The web interface uses English. The Windows client starts in Simplified Chinese on Chinese-language systems and in English elsewhere. Use the language button in the lower left to switch between Simplified Chinese and English. The theme button cycles through Auto → Light → Dark → Auto and remembers the selection. Auto is the default and follows system changes while the app is open. Paper previews and QR codes keep their white backgrounds in both modes.

Each browser stores its theme locally and shares it across tabs. Each Windows station saves preferences separately from the encrypted printer profile in SQLite. Language and theme changes preserve pending edits and the print queue.

Web and Windows use a 4-unit spacing scale. Use 4 for closely associated text, 8 between a label and control, 12 inside controls, 16 between fields and 24 between sections. The desktop header and sidebar share a 196-unit boundary. See `apps/web/src/styles/tokens.css` and `apps/native/internal/controls/theme.go`.

Keep Web stylesheets in `apps/web/src/styles`. The root route imports `index.css`, which lists shared styles before feature styles. Put reusable controls in `components.css` and keep each feature's responsive rules in its own file under `features/`. The document preview imports `features/document.css` on demand so pages without a preview skip that download.

Captioned actions use shadcn New York small button spacing on both platforms. The button is 32 units tall with 10 units of horizontal padding and a 6-unit gap between icon and label. Mobile Web extends the button hit area to 44 pixels and uses 40-pixel form controls. Keep the icon and label inside one clickable button. Show one or two row actions directly and group three or more in a single menu.

Navigation, document previews, job state updates and keyboard focus change in place. Pointer-opened menus expand from their trigger, while dialogs fade in without moving. Reduced motion keeps color and opacity feedback.

After changing `assets/brand/app-icon.svg` or the Lucide selection in `apps/web/scripts/icons.tsx`, run `bun run icons` at the root and include the generated resources with the change. The script renders the same SVG at nine sizes for the Windows ICO, produces separate PNGs for the tray, window and browser, and serializes the Lucide components for MyGo. The Go release build consumes the generated files directly.

Windows uses the ICO for the executable. For the running app, Go resamples the 256 px PNG before creating the window icons. At 100% scaling the small icon is 16 px and the large icon is 48 px, twice the 24 px taskbar size. This preserves smooth diagonal edges when the shell scales the icon. Window icons follow the window's display scale and the tray icon follows the primary display.

## Desktop and Web

- The Windows x64 download is `x-printer.exe`. One Go application runs the frameless MyGo window, tray, PDFium print worker and SQLite outbox. Windows DPAPI protects the saved settings. The app connects outbound and listens on no local HTTP port.
- The Web application uses TanStack Start, React, TanStack Query, Zustand, Tailwind CSS, shadcn components and Paraglide. Both clients use Lucide icons.
- The Web image runs one Bun process. `apps/api/index.ts` sends all `/api/` requests to Hono. The device router handles `/api/device/ws` through `@hono/bun`. It verifies the device token before upgrading and again when the socket opens. The API tracks each connection by device and token version so it can wake a specific device or disconnect revoked sessions. `apps/web/server.ts` supplies the static files and [TanStack Start server](https://tanstack.com/start/latest/docs/framework/react/guide/hosting) for other paths. PostgreSQL holds the queue and RustFS holds private PDFs. Device connections, Cap challenges, tracking grants and rate limits live in the API process.

| Input | Browser processing | Available settings |
| --- | --- | --- |
| Word `.docx` | canvas-editor editing and browser-side vector PDF export with embedded font subsets | Paper, orientation, pages, copies, duplex, uniform or custom margins and color |
| PDF | PDF.js preview and pdf-lib export, preserving vectors where possible | Paper, orientation, pages, position and print scale |
| PNG, JPEG, WebP | Browser image decoding and scaled PDF export | Paper, orientation, pages, position and print scale |

Each QR code allows **Monochrome and color**, **Monochrome only** or **Color only**. A link for a specific printer selects it automatically. If it goes offline or is disabled, the link cannot send a job to another printer. All-printer links show every enabled, healthy destination compatible with the link. See [printer and QR access](deploy/README.md#5-publish-printers-and-qr-codes).

For Word files, select text or place the cursor on the page to format text and paragraphs, insert images and tables, or find and replace text. The document outline opens on the left and lists headings or, for documents without headings, page numbers. Edits stay in the browser and are included in the submitted PDF. Replacing or closing the file discards the edits.

Hold Ctrl or Command and scroll over the preview to zoom, or choose a scale from the percentage menu. On small screens, swipe across the editing toolbar for more tools. Tap **Print** to choose a printer, review settings, complete verification and submit. Closing the drawer preserves the settings and any unexpired verification.

For a wide PDF or image at the top of portrait A4, choose **Portrait**, **Position → Top center** and **Print scale → 100%**. Position and print scale apply to every selected page. Preview zoom only changes the view.

DOCX margins start at 20 mm on all sides. Choose **Per side** under **Margins** to adjust the top, bottom, left and right independently in whole millimeters from 0 to 50. The first switch copies the uniform value to all four sides. Switching back and forth keeps both sets of values for the current document. The preview and exported PDF use the selected margins.

PDF and image jobs use one single-sided copy, monochrome by default and color on color-only links. Word options reflect the link and the selected printer. Supported paper sizes are A3, A4, A5 and Letter. The local driver must accept the requested size. Pages are one-based, for example `1-3,5,8`. Files and generated PDFs are limited to 30 MiB each, 200 pages per document and 500 pages including copies. Convert legacy `.doc` files to `.docx` first. Check the preview for complex layouts, text boxes, missing fonts and page breaks. Unlock encrypted PDFs before importing them.

### Word fonts and PDF output

To provide more fonts, put standalone `.ttf` files directly in `fonts/` at the repository root, beside `docker-compose.yaml`. Include separate regular, bold, italic and bold italic faces where available. Restart Bun after changing the files. The server reads family names and styles from the files. No manifest or frontend rebuild is needed. Git ignores this directory. Only provide fonts you may distribute to browsers and embed in PDFs. See [deploying optional fonts](deploy/README.md#optional-document-fonts).

Opening a DOCX starts a preview. X Printer resolves the imported font names, including localized aliases, and downloads the required faces in parallel. The editor measures and paginates the document again before enabling editing and submission. Searching the font menu does not download the catalogue's font files.

The font menu includes the canvas-editor choices and any fonts available from this deployment. On a supported browser over HTTPS or localhost, choose **Use installed fonts** to grant access to local fonts. You can also select text and choose **Open a TTF font**. The original DOCX and local font files stay in the browser. The job API receives one PDF containing subsets of the faces used on the requested pages.

Liberation Sans and Noto Sans SC provide fallback glyphs. Check the final preview when a face is unavailable. Latin, CJK, punctuation, tables, headers, footers and ordinary bold or italic runs remain searchable vector text. Supplementary-plane characters, emoji, combining-mark runs and scripts that need contextual shaping are rendered from the browser's loaded font at high resolution so their visual form is preserved even though those runs are not searchable as PDF text. The subsetter accepts standalone TrueType outlines. Unsupported font containers, restricted fonts and missing glyphs still require a compatible font or a PDF exported by the original editor.

`apps/web/src/document/wordPdf.ts` uses the page operations and renderer of `canvas-editor-pdf` to collect only the required glyphs before writing each selected page. This adapter depends on internal backend APIs. Keep the dependency pinned and verify the adapter, PDF font streams, images and pagination when upgrading.

## Local development

Use a separate checkout for development. The development and production environment files have different purposes. Run the following commands from the repository root with Bun, Node.js and Docker Compose installed.

```powershell
bun install --frozen-lockfile
bun run setup
docker compose -f docker-compose.dev.yaml up -d --wait
bun run dev
```

`bun run setup` creates `.env` from [`.env.dev.example`](.env.dev.example) with random secrets and preserves an existing file. The `x-printer-dev` project starts PostgreSQL and RustFS on loopback. Open `http://localhost:3000/setup`, enter the setup code printed by Bun and create the administrator. Subsequent visits go to `/admin`. To use an external PostgreSQL database, clear `DATABASE_PASSWORD` and provide `DATABASE_URL` before starting Compose.

Run `bun run dev` from the repository root or `apps/web`. Vite listens on port 3000, updates React components and styles as you edit them, and forwards `/api/` requests and device WebSockets to Bun. Bun restarts the development server when backend code changes. Set `APP_URL` to the origin you open in the browser.

For API-only development, stop the combined server and run `bun run --cwd apps/api dev` from the repository root with PostgreSQL and RustFS running. This starts the same API on port 3000 without Vite or a Web build. Check `http://localhost:3000/api/health`.

To test the production build locally, stop the development server with Ctrl+C, then run `bun run build` and `bun run start`. Signed downloads use `S3_ENDPOINT` by default. If a Windows station needs a different reachable address, add `S3_PUBLIC_ENDPOINT`. The production Compose stack serves the site and downloads from one domain.

Optional overrides include `S3_BUCKET` (`x-printer`), `S3_ACCESS_KEY_ID` (`xprinter`), `S3_REGION` (`us-east-1`) and the local `S3_ENDPOINT` (`http://127.0.0.1:9000`).

### Code quality

Use the aliases in `tsconfig.base.json` for source imports. `@/` resolves to `apps/web/src`, `@/api/` to `apps/api/src`, and `@/edge` to the Worker entry. Tests use `@/web/` and `@/native/` for files under those app roots. Import public workspace packages through `@x-printer/api` and `@x-printer/shared`.

Run `bun run fmt` to format authored TypeScript, React, CSS and configuration files with Oxfmt. Run `bun run lint:fix` to apply safe Oxlint fixes and review the diff. `bun run fmt:check` and `bun run lint` are read-only CI checks. Generated routes, translations, Drizzle history, native assets and local test data are excluded. Use `gofmt` for Go sources.

### PostgreSQL migrations

Edit `apps/api/src/schema.ts` for printing and `apps/api/src/auth-schema.ts` for Better Auth. Both files are inputs to `apps/api/drizzle.config.ts`. Keep authentication fields and plugins in sync with the adapter in `apps/api/src/auth.ts`.

Run these commands from the repository root after a schema change.

```sh
bun run db:generate --name=describe_the_change
bun run db:check
bun run db:migrate
```

Review the generated SQL and commit the schema, SQL, snapshot and journal in `apps/api/drizzle` together. Generation and snapshot checks work offline. `db:migrate` and API startup select the same database using `DATABASE_PASSWORD` or `DATABASE_URL`. API startup runs the Drizzle migrator before serving requests.

The project is in active development. Use a fresh PostgreSQL database and a new SQLite file for incompatible schema changes. Keep the API, Web and Native client on the same revision.

### Windows development

On Windows x64 with Go 1.27.3 or newer, run `bun run native:dev` from the root or `bun run dev` in `apps/native`. MyGo selects **X Printer Simulator** and reloads the window when Go sources change. No printer or driver is required. **Background printing** defaults on. Approve the Windows administrator prompt to install the automatic simulator service. Cancel to use foreground printing and select the checkbox later to retry. Clearing it stops and unregisters the service and remembers that choice. Ctrl+C or **Quit** closes the desktop app. An enabled service keeps printing.

Development builds expose **Server URL**. A new profile defaults to `X_PRINTER_URL`, then `APP_URL`, then `http://localhost:3000`. Saved profiles keep the address you entered.

To develop against installed Windows printers, run `bun run dev:system` in `apps/native`. This mode can print to physical devices. `bun run native` starts the ordinary client without the watcher. The simulator, development client and release install separate services named `XPrinterSimulator`, `XPrinterDev` and `XPrinter`. Use separate pairing keys.

With **Background printing** enabled, each development reload checks the new executable against the installed copy. If the contents differ, Windows asks for administrator approval to replace the executable and restart the corresponding service. If you cancel, the running service keeps its previous build. An unchanged build skips the restart.

### Simulate a printer

The default development command uses the in-process `goprint/virtualprinter` Office preset. To run the same simulator without the watcher, use `bun run native:simulate` from the root or `bun run simulate` in `apps/native`. Both commands share the simulator profile and queue. Run only one at a time.

1. In the test server's **Printer setup**, choose **Add device** and give it a distinct label such as `Test station`. Use a dedicated test pairing key and print link. The server records simulated jobs as completed.
2. Paste the server URL and pairing key into the simulator, leave its device name stable and click **Save and enable**. Enable the device in the dashboard and create a print link restricted to it.
3. Open the link, upload a DOCX, PDF or image, configure printing and complete Cap. Compare the job number in the browser, **Print history** and the MyGo window.
4. Open `%ProgramData%\XPrinterSimulator\output\<JOB_ID>.pdf` for service jobs or `apps/native/.mygo/simulator/output/<JOB_ID>.pdf` for foreground development jobs. Each file is the submitted PDF. The provider validates settings but leaves copies, duplex and color as job settings. Use the Windows queue tests for driver rendering. Delete sensitive test PDFs after inspection.

On first registration the simulator copies its encrypted profile and SQLite outbox from `apps/native/.mygo/simulator/` into `%ProgramData%\XPrinterSimulator`. The controller keeps using this database after opting out. Simulation only saves PDFs and never discovers physical queues. The default `office` preset supports color and duplex. Set `X_PRINTER_SIMULATOR_PROFILE` to `mono-duplex` or `color-simplex` before launching to test capability restrictions. Restart with `office` to restore defaults.

For a foreground or headless simulator, set `X_PRINTER_SIMULATOR_BEHAVIOR` before launch. Clear it and restart with the same device credentials and SQLite file to restore normal operation. A running Windows service keeps its own environment.

| Value | Expected behavior |
| --- | --- |
| `offline`, `paper_jam`, `paper_out` | Report the fault on every heartbeat. The printer disappears from the available list and rejects new jobs until recovery. |
| `jam-once` | Report a paper jam on the first submission. The next healthy heartbeat lets the worker retry the same job automatically. |
| `fault` | Fail the first submission and leave the job in review for the sender or an administrator. |
| `hold` | Wait for the file named by `X_PRINTER_SIMULATOR_RELEASE` before completing a job. |
| `latency` | Delay printing by `X_PRINTER_SIMULATOR_LATENCY_MS` (1–300000 ms). |

## Build Windows x64

Use Windows x64 and Go 1.27.3 or newer. Set `X_PRINTER_URL` to the public origin of your deployment. Use HTTPS for a public server. The build rejects an empty address, credentials, paths, queries and fragments. From the repository root in PowerShell, run

```powershell
$env:X_PRINTER_URL = "https://print.example.org"
bun run native:build
```

The equivalent Go command is `go run -mod=readonly ./cmd/build` in `apps/native` with the same environment variable. Add `-out dist/preview` to keep the existing binary. Untagged builds show `v0.0.0-dev` and have no update feed. For release builds, [configure the R2 domain and signing key](deploy/README.md#publish-windows-updates) before pushing a stable `win-vMAJOR.MINOR.PATCH` tag. Ordinary CI checks use disposable keys and a local HTTP server.

To preview the native updater on Windows, run `bun run --cwd apps/native preview:updater` from the repository root. The window simulates a check for v1.2.1. Choose **Update and restart** to watch the transfer, verification, print wait and installation. Click **v1.2.0** to replay, or use the footer to preview an error or an up-to-date result. This separate build uses temporary preferences, leaves the printer and service alone and downloads no update.

To exercise the live installer on Windows x64, run the following in PowerShell from `apps/native`. The foreground case works as a standard user. The other cases require an elevated terminal and a working Print Spooler.

```powershell
$env:CGO_ENABLED = "0"
foreach ($mode in "foreground", "service", "download", "disabled") {
  $env:X_PRINTER_TEST_UPDATE = $mode
  go test -mod=readonly -run '^TestWindowsOnlineUpdate$' -count=1 -timeout 6m -v ./cmd/build
  if ($LASTEXITCODE) { throw "Online update failed in $mode" }
}
Remove-Item Env:X_PRINTER_TEST_UPDATE
```

The test builds v1.2.0 and v1.2.1 with a disposable key, serves the signed release over loopback HTTP and operates the native update dialog through MyGo Automation. It checks the restarted tray, executable hash, saved pairing, history, PDF output and one completion per job. The foreground case rejects a damaged archive and waits for an active print. The service case locks the installed file to check recovery, then retries. The download case updates both running and installed copies. The disabled case upgrades a different v1.1.9 installation and leaves background printing off. Each machine test uses a unique `XPrinterTest-*` installation and cleans it up. These tests use the PDF simulator and need no R2 credentials.

The executable embeds the server origin. The release UI shows **Device name** and **Device token**. Runtime environment variables and saved settings cannot change the server. Changing the origin requires a new build and a new pairing. Never include a device key in the build.

Distribute `apps/native/dist/x-printer.exe`. The executable includes SQLite, Lucide resources and PDFium. The same executable runs the Windows service and the separate tray controller. No separate PDF reader or runtime is required on the station. See [Windows setup](deploy/README.md#using-the-windows-app) for permissions, upgrades and unattended printing checks.

The client uses `goprint` for printer discovery, capabilities and print settings. PDFium is the only PDF renderer for both foreground and background printing. The client records the Windows job ID as soon as `StartDocW` succeeds and tracks it through the spooler. Calling the default `goprint.Print` on a Windows queue would reintroduce the system PDF renderer, even for image input.

The Windows resource build downloads the x64 non-V8 archive from [pdfium-binaries](https://github.com/bblanchon/pdfium-binaries) and caches it in `apps/native/dist`. For offline builds, prepopulate `pdfium-win-x64-8230.tgz` there. Update the build number and both SHA-256 values in `apps/native/internal/pdfium/bundle.go` together when upgrading. The executable contains the verified archive, including its third-party notices. On first use, the printing account extracts `pdfium.dll` and `LICENSES.txt` under its own local app data directory in `x-printer/pdfium/<build>`. The client verifies the DLL before loading it.

For monochrome jobs, PDFium composites each page on white in horizontal bands at printer resolution. The client converts the finished pixels to 8-bit grayscale before sending them to GDI. This also covers transparent images with a colored matte. The rendering buffer uses up to 16 MiB. Rasterizing high-resolution pages can increase rendering time and spool size. Explicit color jobs keep the direct PDFium-to-GDI path.

If a driver accepts zero rows of an indexed band, the client sends that band and the rest of the document as smaller bottom-up 24-bit strips with equal red, green and blue values. This stays within the same Windows job. A partial write or failed compatibility transfer stops the job for review.

On color-capable printers the client also requests the matching driver mode and stops submission if the driver rejects it. Monochrome-only printers and the test-only Microsoft PDF queue use the driver's default color mode for monochrome jobs.

## Verification

Start the development services and build Web first. The full E2E suite uses Windows, Go, agent-browser, Chrome and MyGo Automation. `bun run e2e` runs without installed printers. `bun run e2e:native` additionally exercises Windows rendering and requires permission to create temporary printer queues and a working Microsoft Print to PDF driver.

```powershell
bun run check
bun run fmt:check
bun run lint
bun run e2e
bun run e2e --devices
bun run e2e --external
bun run e2e --access
bun run e2e --edge
bun run e2e:native
Set-Location apps/native
$env:CGO_ENABLED = "0"
go mod verify
go run -mod=readonly ./cmd/build -resources
go vet -tags virtual,simulator ./...
go test ./...
go test -tags virtual,simulator -count=1 ./...
Set-Location ../..
```

`go test -tags virtual -run '^TestWindowsOutput$' -count=1 -v .` in `apps/native` exercises PDFium with a temporary Microsoft Print to PDF queue. It checks that a damaged PDF produces no spooler job, then verifies the job ID, copy count, and monochrome and color output for vector graphics, an RGB image and a transparent image. The test requires the generated resources and permission to create a temporary queue.

Run `bun run e2e --storage` to verify the administrator file inventory, RustFS byte totals, filtering, preview, download, deletion safeguards and retained history with agent-browser.

Run `bun run e2e --external` to verify API key management, both MCP revisions, REST, RustFS, printer isolation, cancellation and simulator output. Run `bun run e2e --access` to verify Cap, administrator sign-in limits, job lookup and automatic tracking with the simulator. Run `bun run e2e --editor` for a focused check of DOCX formatting, navigation, find and replace, zoom, local TTF selection, fallback fonts and the mobile print drawer. Run `bun run e2e --edge` to check parallel font downloads, replacement during loading, mixed-width text runs, selected-page subsetting, PDF-only uploads and simulator output.

`apps/web/e2e/browser.ts` uses an isolated database, random port and disposable credentials. Agent Browser checks device registration, token rotation and revocation, HTTP and WebSocket isolation, keyboard navigation, dialogs, administrator approval, names, health expiry, QR access windows, restricted destinations, color modes, permission changes during upload, Cap, PDF conversion, mobile layout, job tracking, throttling, concurrent claims and lease recovery. Two simulated clients advertise the same Windows queue name at different sites.

Both suites pass PDF, DOCX and image submissions through the Go worker and compare the saved output hash, local SQLite receipt and final server state. Direct protocol probes force stale leases, simultaneous claims and rejected requests. A separate job goes through the actual Worker module with a local VPC substitute and signed download. Run `bun run e2e --edge` to isolate that scenario.

Two MyGo tray clients use independent credentials and SQLite files. The default suite pairs them through the GUI with goprint virtual printers. The Windows variant uses temporary Microsoft Print to PDF queues. MyGo Automation drives settings, validation, printer selection, pause, resume and history. The tests verify routing, PDF output, pixels, orientation and receipt replay. Local screenshots and test artifacts are under `.local/e2e/`. The release excludes the simulator, automation plugin, inspector and temporary queue creation.

`go test -run 'TestService|TestUnattended|TestBackground' -count=1 .` in `apps/native` tests migration, service controls, printing with the controller closed, and the checkbox without changing Windows startup. To test real service registration in an elevated PowerShell session, set `$env:X_PRINTER_TEST_SERVICE = "1"` and run `go test -tags simulator -run '^TestInstalledSimulatorService$' -count=1 .`. The test uses a temporary loopback server and a uniquely named service, checks the PDF and receipt, restarts the service and cleans up its own installation.

To reproduce the Web workflow's deployment check, run `docker build -t x-printer:ci .` and `bash deploy/smoke.sh x-printer:ci`. The script creates a disposable project with random loopback ports and removes its test volumes on exit.

## Releases

Branch pushes (including `main`), pull requests, manual runs and unrelated tags run CI only. To publish, push the tag for the component you want to release. Each workflow runs its own checks before publishing.

| Component | Example commands | Output |
| --- | --- | --- |
| Web server | `git tag web-v1.0.0` then `git push origin web-v1.0.0` | GHCR image tagged `v1.0.0` and the full commit SHA. After both pushes succeed, `latest` points to the same image. |
| Windows x64 | `git tag win-v1.2.0` then `git push origin win-v1.2.0` | [Latest installer, signed update and manifest in R2](deploy/README.md#publish-windows-updates). Use the manifest's `installer` URL for standalone downloads. |

Web releases run one at a time. `latest` follows the last successful publication, including a prerelease or a rerun of an older Web release. Pin a version or commit SHA to keep a deployment on a specific build.
