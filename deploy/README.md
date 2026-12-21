# Deploy X Printer

Run one server on a Linux VPS and one Windows client on each trusted print station. A station can serve multiple Windows queues. Stations can be in separate buildings or networks. Each station makes outbound HTTPS and WebSocket connections to the same public hostname. No inbound connection to a Windows PC is needed.

## 1. Prepare the VPS

Use a Linux x86-64 host with persistent storage, Docker Engine and the Docker Compose v2 plugin. Run all server commands from the checkout root, alongside `compose.yaml`. Use an account authorized to operate Docker. Install `curl`, `openssl` and Bash on the host for the verification steps.

For an existing `cloudflared` tunnel, skip steps 1–3, use the [Worker configuration](#optional-cloudflare-worker-and-tunnel) and keep the origin private. For a direct deployment, follow all steps.

1. Choose a dedicated hostname such as `print.example.org`. Create an A record pointing to the public IPv4 address. Publish an AAAA record only if IPv6 also reaches this VPS.
2. Allow inbound TCP 80 and 443 through the provider firewall and host firewall. Keep SSH restricted to trusted administrators. Free both web ports before starting Compose. Allow outbound DNS, HTTPS and time synchronization.
3. Point DNS directly at this host. The supplied Caddy configuration expects to see the actual client IP. A CDN or another proxy may combine unrelated clients under one rate limit and may invalidate signed download URLs.
4. Check the clock and the disk. The volume contains both PDF files and the database. Monitor disk space and plan encrypted off-host backups before accepting real documents.
5. Copy a clean release checkout to the VPS. Keep development credentials, local SQLite files, browser screenshots and test PDFs off the host. Do not run `bun run setup` on the VPS.

```sh
docker version
docker compose version
date -u
df -h
umask 077
cp -n .env.example .env
chmod 600 .env
```

## 2. Configure `.env`

Generate four independent secrets. Run `openssl rand -hex 32` four times in a private terminal or use a password manager. Paste a different result into each empty secret field. Hex avoids interpolation and quoting problems in Compose. Store the values in a protected password manager. Never paste `.env`, expanded Compose configuration, QR links, signed object URLs or live tokens into issue reports.

| Setting | Production value |
| --- | --- |
| `DOMAIN` | A hostname such as `print.example.org`, without a scheme, path, port or trailing slash. |
| `ADMIN_USERNAME` | Initial administrator login. The default is `admin`. Use a simple username. |
| `ADMIN_PASSWORD` | Secret 1. First administrator password, at least 8 characters. Use the full random value. |
| `BETTER_AUTH_SECRET` | Secret 2. At least 32 characters for Better Auth. Keep this stable across restarts. |
| `POSTGRES_PASSWORD` | Secret 3. Password for the internal `xprinter` database role. Keep it with the database backup. |
| `S3_ACCESS_KEY_ID` | Internal RustFS access key name. The default is `xprinter`. |
| `S3_SECRET_ACCESS_KEY` | Secret 4. Internal RustFS signing secret. Keep this on the server. |
| `S3_BUCKET` | Private bucket. Keep `x-printer` unless there is a reason to change it. Use a unique lowercase name that does not overlap a site route. |
| `X_PRINTER_IMAGE` | `x-printer:local` for a local build or a published GHCR image reference. |
| `PULL_POLICY` | `build` for the default source deployment or `always` for a published image. |

All four secrets are required. The gateway and server derive their HTTPS origin and object endpoint from `DOMAIN`. No separate Caddy, database, bucket, Redis or Cap configuration is needed.

Better Auth creates the first administrator only when the database has no administrator. Changing the bootstrap username or password on an initialized volume leaves the existing login unchanged. Public registration is disabled. Preserve access to the initial credentials. PostgreSQL likewise creates its role only on first initialization. Editing `POSTGRES_PASSWORD` alone on an existing deployment will prevent startup. Coordinate a role password change with the environment update during maintenance.

Issue station tokens in the administrator dashboard after startup. Keep them out of the server environment. Rotating `BETTER_AUTH_SECRET` can invalidate existing administrator sessions.

### Optional Cloudflare Worker and Tunnel

The server uses the same `compose.yaml`, public `DOMAIN` and application credentials with any ingress. Configure the tunnel and HTTP VPC Service in Cloudflare. If `cloudflared` runs directly on the VPS and HTTPS terminates upstream, the following optional gateway settings in the server's existing `.env` give it a private HTTP listener.

```dotenv
GATEWAY_SCHEME=http
HTTP_BIND=127.0.0.1:8080
HTTPS_BIND=127.0.0.1:8443
```

Keep the HTTP listener private. Match its port to the service target, for example `127.0.0.1:8080`. If a port is occupied, choose a free loopback port. Only the connector and trusted processes should reach this listener. Do not publish a separate tunnel hostname for it.

Create an HTTP VPC Service targeting the loopback port through the connected tunnel. Set the public hostname and service UUID in `apps/edge/wrangler.jsonc`. Follow the [Worker guide](../apps/edge/README.md) to deploy from a workstation or CI. The server image and Worker deploy independently.

The Worker reads [Cloudflare visitor headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/) and location fields before forwarding the request. It replaces untrusted visitor metadata. Caddy accepts these fields only over HTTP from private addresses. The application uses the forwarded visitor IP for rate limits, sign-in and job records. Missing visitor metadata falls back to the gateway's network peer.

In direct mode Caddy overwrites the private client address header using its network peer. Keep Bun reachable only from the gateway when `BEHIND_CADDY=true`. A standalone development server uses its own TCP peer. Incoming `X-Forwarded-For`, `X-Real-IP` and `CF-Connecting-IP` are ignored by Bun.

### Optional document fonts

The application works with an empty `fonts/` directory. To make additional fonts available to every browser, create the directory beside `compose.yaml` and place standalone TrueType files directly inside it. An example deployment looks like this.

```text
x-printer/
  .env
  compose.yaml
  fonts/
    Example-Regular.ttf
    Example-Bold.ttf
    Example-Italic.ttf
    Example-BoldItalic.ttf
```

Compose mounts this directory read-only at `/app/fonts`. Allow the container's `bun` user to traverse the directory and read the files. A directory mode of `0755` and file modes of `0644` work for public fonts. Keep a separate copy for redeployments. Git, the Docker build context and the database volume exclude these files.

**The catalogue and individual font downloads are public.** Only install files licensed for web distribution and PDF embedding. The server checks TrueType embedding flags and skips restricted, bitmap-only and no-subsetting faces. Check the actual license terms as well. The included fallback fonts ship with their notices at `/licenses/liberation-sans.txt` and `/licenses/noto-sans-sc.txt`.

On startup the server reads the family names, weight and italic flag from each `.ttf`. It ignores subdirectories, symbolic links and manifests. Use separate static TrueType files for each style. Collections, CFF outlines and web font containers are unsupported. After adding, replacing or removing fonts, run `docker compose restart server` during a maintenance window. Reopen the document to fetch the current catalogue. Browsers can privately cache a font file for one day. Its URL changes with its filename, size or modification time.

After startup, check the catalogue and startup logs with the following commands. Replace the hostname with your own.

```sh
curl -fsS https://print.example.org/api/fonts
docker compose logs --tail=80 server
```

An empty array means no optional faces were discovered. For a functional check, import a DOCX that uses two installed families. The browser should request the corresponding faces in parallel, then update the preview and page count. Print one page and verify the appearance on the target station. Users can also grant local font access in a supporting browser on HTTPS or select a local `.ttf` from the editor. The browser submits only the PDF with the glyph subsets needed for the selected pages.

## 3. Start and verify

Once `.env` is complete, deployment takes one command.

```sh
docker compose up -d --wait
```

The `server` image contains Bun, the Web application, PostgreSQL 17 and RustFS. On first start it initializes the database and bucket, runs migrations and provisions the administrator. A process supervisor exits if any required service dies. Compose restarts the container. Use one server replica per data volume. The application locks `/data` and keeps Cap challenges and request counters in process memory.

The `gateway` service starts after the server passes its health check. In direct mode Caddy obtains and renews the public certificate, redirects HTTP to HTTPS and forwards WebSocket upgrades. Only ports 80 and 443 are published. Leave database port 5432, application port 3000 and object store port 9000 private. Do not expose the RustFS console.

```sh
docker compose ps
docker compose logs --tail=80 server gateway
bash deploy/verify.sh
```

Allow time for initial certificate issuance. The verification script reads the running origin, checks the public pages and database health, and expects anonymous admin and device access to be denied. It creates a temporary PDF in RustFS, checks that its unsigned URL returns 404, downloads it over HTTPS using a signature and removes it. It sends no print job. If certificate issuance is still pending, check the gateway logs, resolve DNS or firewall issues and run verification again.

Open `https://print.example.org/admin` using your own domain. Sign in with the bootstrap username and password. Test from a separate network as well. The site defaults to Simplified Chinese and offers English in the header.

### Optional prebuilt image

The image workflow tests the server image before publishing on pushes to the default branch or version tags. Keep the matching `compose.yaml`, `deploy/Caddyfile` and verification scripts on the host. For a private GHCR package, authenticate the deployment account with read access using `docker login ghcr.io`. Change these two lines in `.env`, substituting the published owner, repository and immutable commit tag.

```dotenv
X_PRINTER_IMAGE=ghcr.io/owner/x-printer:commit-sha
PULL_POLICY=always
```

Run `docker compose up -d --wait` and `bash deploy/verify.sh`. A local source build needs no registry credentials for the application image. The prebuilt option avoids compiling the Web bundle on a small VPS.

## 4. Install a Windows station

### Authorize the device

1. Sign in at `/admin` and select **Printer setup → Add device**. Enter a unique label such as `North reception`. Use a separate device for each Windows installation. All queues it serves share one pairing key.
2. Click **Add**. Copy the server URL and pairing key to the intended operator through a secure channel. The key is visible only in this dialog. Close the dialog after copying and clear any shared clipboard.
3. Each new key binds to the local device name on its first successful heartbeat. Keep that name stable in Windows. You can change the label in **Printer settings** without pairing again. The server stores a SHA-256 digest of each random 256-bit key. It checks credentials for HTTP requests and WebSocket connections and verifies the binding on queue operations.

### Using the Windows app

Use a supported Windows x64 desktop session with the Print Spooler running. Install each manufacturer's driver and print a Windows test page under the same Windows account that will run X Printer. Disable driver prompts for filenames, PINs and per-job confirmation. Use a dedicated, least-privileged Windows account where practical.

Download `x-printer.exe` from the Windows workflow artifact for the matching release, or build it using the [project instructions](../README.md#build-windows-x64). The local output is `apps/native/dist/x-printer.exe`. Distribute this single file. SQLite, the MyGo interface, icons and the Go worker are included. The client uses Windows PDF rendering and printer drivers. Verify the source of the executable before running it.

1. Open the downloaded executable. Under **Station settings**, enter the HTTPS server origin, for example `https://print.example.org`. Omit `/admin`, paths and query parameters.
2. Keep the default device name and paste the pairing key into **Device token**. The local name can differ from the dashboard label. Use the eye button to verify the entry privately and click it again to hide the token. The application uses Windows DPAPI for saved settings. Never enter the administrator password or the S3 secret here.
3. Select only queues that print without interaction. File pickers, fax queues and offline or paused queues are excluded. Click **Save and enable** and wait for the connected printer count. Use **Pause printing** or **Resume printing** in the footer or the tray menu to change availability.
4. Click **Install for this user**. The application saves the settings, waits for current work, copies itself to `%LOCALAPPDATA%\x-printer\bin\x-printer.exe` and starts the installed copy. It preserves the current enabled or paused state.
5. Click the white and purple X Printer tray icon to check connectivity. Select **Job history** to see recent job numbers, Windows printer names and results. Right-click the tray icon to pause, resume or quit. Closing the window hides it. Pausing stops new claims. Allow an approved print to finish before moving paper, changing drivers or powering down the PC.

**Cancel edits** and **Save and enable** appear only when connection details or printer selections change. **Cancel edits** restores those settings and hides the token. Pausing or resuming printing preserves pending edits. The language and theme controls in the lower left save your preferences immediately.

The header shows the server connection. The footer shows printing activity. A paused station stays connected and reports its status without claiming new jobs. Only paused stations offer **Resume printing**. Until setup is complete, or if the server rejects the device credentials, the tray menu offers **Open X Printer** and **Quit**. Open the app to finish setup or update the device credentials.

The installer registers `x-printer-<Windows SID>` through the Windows Task Scheduler API. The task uses the signed-in user's interactive token with least privilege, an unlimited execution time, a single instance and a one-minute restart interval on failure. If Windows denies new task registration with `0x80070005`, the installer places `x-printer.lnk` in the current user's Startup folder. That shortcut starts the same executable with `--supervise`. The supervisor restarts a failed worker after increasing delays up to 60 seconds and stops after ten rapid retries. An intentional tray quit stops the current run. Launch the installed copy to resume or sign in again.

**Locked sessions** work by keeping the signed-in application running in the tray. On AC power the enabled installed worker requests protection against idle sleep. The display can turn off. A lock does not sign out the account. Sleep, hibernation, lid-close policies, forced updates, sign-out and power loss can still interrupt jobs. This is a per-user application. After a reboot, a user must sign in before printing resumes. Do not disable Windows authentication to work around this limitation. Test an actual locked session with each driver before relying on unattended printing.

### Manage a device

Open the **…** menu on the device in **Printer setup**.

- **Printer settings** lets you edit the label users see and the health timeout. Saving these settings preserves the printer's enabled state.
- **Disable** stops new submissions, claims and print approvals for that printer while preserving the key. The station can still report health and finish approved work. Choose **Enable** to resume. Stations with multiple queues have separate settings and enable controls on each indented row.
- **Regenerate key** immediately invalidates the old key. Paste the new one into the Windows profile and click **Save and enable**. For planned changes, drain active work first.
- **Revoke access** disconnects the station's WebSockets, rejects its key and takes all its printers offline. Other stations keep their credentials. Use **Generate key** on the same row when the station is trusted again.
- **Delete printer** permanently retires the device, its key and all its queues. Resolve all queued, leased, printing and review jobs first. The database retains the retired records for job history and QR assignments. Fixed QR codes stay bound to the retired printer and cannot print until you select a new destination. Reusing the label creates a separate device.
- Queued jobs stay assigned to their original device. Unapproved leases expire normally. Approved jobs may already be printing. Check the physical output and spooler before resolving any job in review. Previously issued PDF download links remain valid for up to 120 seconds.

### Command-line installation and upgrades

Run these commands from the directory containing the downloaded copy in PowerShell. Choose one action at a time. `-Wait` lets you check the setup process exit code. The worker is launched independently.

```powershell
Start-Process -FilePath .\x-printer.exe -ArgumentList '--install' -WindowStyle Hidden -Wait -PassThru
Get-Content -Encoding UTF8 "$env:LOCALAPPDATA\x-printer\setup.log"
```

| Switch | Effect |
| --- | --- |
| `--install` | Install or replace the current user's executable, register startup and launch it. A new profile opens the configuration window. |
| `--register` | Copy and register without launching. Useful for provisioning. |
| `--uninstall` | Remove the owned startup entry and installed binary. Run from the downloaded copy after quitting the tray. Settings and print history remain. |
| `--background` | Run the tray worker using saved settings. A configured worker starts hidden. |
| `--headless` | Supply `X_PRINTER_URL`, `X_PRINTER_DEVICE_ID`, the station's `X_PRINTER_DEVICE_TOKEN` and the exact Windows queue name in `X_PRINTER_PRINTER`. Restart the process after changing the token. |
| `--headless --once` | Report pending receipts, perform one claim cycle and exit. |

If several printers on one PC need independently revocable tokens, run a separate `--headless` process for each printer. Give each process its own device name, token, `X_PRINTER_DB` file and `X_PRINTER_PRINTER` queue. Set these values in the process environment and exclude those queues from any other worker. Each device processes its own jobs in order. Keep a single station for queues that must share one serial print order.

For upgrades, drain current work, quit from the tray, back up the station data while stopped and run the new downloaded copy with `--install`. Keep the same Windows account, device ID and local printer names. The existing SQLite profile and pending receipts are reused. Do not copy the profile to another account. `X_PRINTER_DB` overrides the local database location for isolated tests. The default is `%LOCALAPPDATA%\x-printer\queue.sqlite3`. A lock prevents two workers using the same database.

## 5. Publish printers and QR codes

1. Open **Printer setup** in `/admin`. Search by label and check connectivity, the last report and capabilities. The Web interface hides Windows device and queue names. Newly discovered printers start disabled.
2. Check the label in **Printer settings**, then choose **… → Enable** on the printer row. Users can select the printer when it is online and the print link permits it. A single printer shares its device label. For multiple queues, the device label identifies the group and each indented row has its own label and **Enable** action. To identify similar printers, connect and name one queue at a time. Enabled printer labels must be unique regardless of case.
3. Start with the default 45-second timeout. The allowed range is 20 to 3600 seconds. Local discovery refreshes about every 15 seconds. Stations report health every 10 seconds. A station explicitly reporting a pause or missing queue makes it unavailable immediately. After a lost connection the timeout determines when users stop seeing it. A stale Windows status can still require physical inspection.
4. Under **Print links**, select **Create QR code**. Set its name, start time and optional expiry. Choose a **Printer** and **Color mode**. Save and check the scope displayed beside the QR image.
5. Open the **…** menu on the row to edit permissions, enable or disable access, copy or open the link, or download the image. Test the image on a phone. Keep the entire link including `#access=...`. Anyone with a copy can use it during its validity window.

Choose **Disable** to suspend access temporarily. To retire a code, choose **Delete QR code**, verify its name and confirm. This immediately invalidates the link and downloaded copies of the QR image. The code disappears from the dashboard and cannot be re-enabled. The database retains the record for existing print jobs, which keep their queue positions and tracking numbers. If a link leaks, delete it and issue a new one.
6. Scan, check the destination, upload a document, check the preview, complete Cap and submit. Record the 16-character reference. Check progress at `/jobs`. The job view refreshes every 2.5 seconds.

**All printers** includes newly published printers as they come online. To keep a poster tied to one location, select a named printer. The link follows its registry ID across display name changes. Users see the destination automatically. Disabling it, pausing the station or exceeding the health timeout makes the link unavailable for printing until that same printer returns or an administrator edits the link.

| Color mode | Eligible printers | Word documents | PDFs and images |
| --- | --- | --- | --- |
| Monochrome and color | All permitted printers | Monochrome by default, color where supported | Monochrome |
| Monochrome only | All permitted printers | Monochrome | Monochrome |
| Color only | Color-capable printers | Color | Color |

Existing QR codes retain **All printers** and **Monochrome and color** after the automatic database migration. Review them before publishing additional locations. Editing the permissions keeps the same URL and QR image. Open workspaces refresh every five seconds. The server checks permissions before storing the PDF and again when enqueuing. A restriction or revocation leaves previously accepted jobs in the queue.

Word input is `.docx`. Convert legacy `.doc` first. PDF, PNG, JPEG and WebP inputs offer paper, orientation and page selection. They use one single-sided copy. DOCX adds margins, copies, duplex and color controls. Monochrome-only devices use their driver default. Color-capable devices receive an explicit color or monochrome request. The client does not convert the PDF to grayscale. Check the printer's driver and default settings if physical output differs.

Test at least two stations before rollout. Send distinguishable documents to different locations, confirm the output at each, pause one station and verify that the other continues. Test a locked desktop and a sign-out separately. Check the physical output for copies, orientation, supported media, color and duplex.

## 6. Queue recovery

Open **Print queue** for pending, downloading, printing and review jobs in submission order. Match the job number to **Job history** on the station. For jobs awaiting review, open the **…** menu on the row to choose **Mark printed**, **Requeue** or **Cancel job**. Check the physical printer before confirming any manual action.

**Print history** lists all submissions in reverse order, 25 per page. Each record keeps the public printer name at submission. Use **Job details** for the status, timestamps and source information, or **Document preview** to inspect the submitted PDF. Rows with three or more actions group them under **…**. The finish time records the server's first terminal transition, including failure or cancellation. Timestamps use the administrator's local time. A submission's time zone is shown separately. Earlier records may lack the finish time and visitor information.

PostgreSQL assigns work in FIFO order per device. A blocked job holds subsequent work on that station, including its other local printers. Other stations continue independently. A job keeps its chosen destination. Renaming the public label does not reroute it. Renaming a Windows queue creates a new directory entry. Changing the local device name requires a new key. Drain or cancel old work before changing either identifier.

WebSockets wake workers and carry event notifications. A five-second polling fallback remains active. A claimed job has a 60-second lease, renewed every 15 seconds with a ten-minute maximum. The station downloads a PDF through a 120-second signed URL and checks its SHA-256 digest. It records the lease in SQLite before printing. The server rechecks the target before granting print approval.

| State | Action |
| --- | --- |
| `queued` | Check that the exact target remains enabled, online and compatible. Restore that printer or cancel the waiting job. |
| `leased` | Allow time for the download. An interrupted lease before approval can return to the queue. After three failed attempts it fails. |
| `printing` | Inspect the Windows queue before touching the job. The client waits for the spooler. Never submit a second copy solely because the Web page is slow. |
| `review` | Stop the affected station from claiming work. Inspect the output tray and Windows spooler. Confirm completion if printed, retry only after excluding a pending or partially printed copy, or cancel. |
| `completed` | Windows reported completion. This is not a physical page sensor. Confirm paper delivery separately when required. |
| `failed` | Check the reason in the dashboard. Correct the problem before submitting another job. |

After an interrupted submission, SQLite replays saved outcomes to the original server and device. Uncertain output goes to review to limit duplicates. Do not delete SQLite, its WAL or pending receipts to clear an error. A restored server snapshot can predate a physical print. Keep stations offline until all affected jobs are reconciled.

## 7. Backup, restore and rollback

Compose uses three named volumes. `data` holds `/data/postgres` and `/data/rustfs`, `certificates` holds Caddy keys and certificates, and `config` holds gateway state. The default project name is `x-printer-vps`. Keep the project name stable across upgrades. `docker compose down -v` removes persistent volumes and can destroy the entire deployment.

### Cold backup

Disable QR codes temporarily and drain all work. Pause stations. Take the database and object store together so that job records match their PDFs. The commands below use a stopped server and stream a tar archive to a private folder outside the checkout.

```sh
set -eu
umask 077
backup="$HOME/x-printer-backups/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$backup"
cp .env compose.yaml deploy/Caddyfile "$backup/"
docker compose images > "$backup/images.txt"
docker compose stop
PULL_POLICY=never docker compose run --rm -T --no-deps --entrypoint tar server -C /data -cf - . > "$backup/data.tar"
docker compose run --rm -T --no-deps --entrypoint tar gateway -C /data -cf - . > "$backup/certificates.tar"
docker compose run --rm -T --no-deps --entrypoint tar gateway -C /config -cf - . > "$backup/config.tar"
(cd "$backup" && sha256sum *.tar > SHA256SUMS && tar -tf data.tar > contents.txt)
docker compose up -d --wait
bash deploy/verify.sh
```

Check the archive list for `postgres` and `rustfs`. Record the release commit and image digest alongside the backup. Encrypt the entire backup before copying it off-host. It contains private documents, credentials and TLS keys. If a backup command fails after the stop, restart the existing deployment with `docker compose up -d --wait` and investigate. Resume the stations and re-enable QR codes only after a successful check.

### Restore into empty volumes

Use a clean recovery host or a separate project with empty volumes. Keep the old installation stopped and the stations disconnected. Use the same release, PostgreSQL major version, bucket name and credentials that produced the backup. Restore `.env` with mode `600`, `compose.yaml` and `deploy/Caddyfile`. Prepare the matching image with `docker compose build server` for a source release or `docker compose pull server` for GHCR. Run `docker compose pull gateway`. Adjust `backup` to the actual archive directory. The following commands refuse to extract over existing data.

```sh
set -eu
backup="$HOME/x-printer-backups/REPLACE_WITH_TIMESTAMP"
(cd "$backup" && sha256sum -c SHA256SUMS)
PULL_POLICY=never docker compose run --rm -T --no-deps --entrypoint sh server \
  -ec 'test -z "$(ls -A /data)" && tar -C /data -xf -' < "$backup/data.tar"
docker compose run --rm -T --no-deps --entrypoint sh gateway \
  -ec 'test -z "$(find /data ! -type d -print)" && tar -C /data -xf -' < "$backup/certificates.tar"
docker compose run --rm -T --no-deps --entrypoint sh gateway \
  -ec 'test -z "$(find /config ! -type d -print)" && tar -C /config -xf -' < "$backup/config.tar"
docker compose up -d --wait
bash deploy/verify.sh
```

Verify the administrator login, printer names, QR validity and historical jobs. A restored database also restores the device authorizations present at backup time. Revoke or reset affected tokens before exposing the restored service. Review all nonterminal jobs against actual Windows output. Reconnect one station, run a test print and then resume the remaining stations.

### Upgrade or roll back

Before upgrading, drain the queues, take a cold backup and keep the previous release and environment file. Older jobs without a destination ID cannot be safely assigned to a location. Cancel such jobs and have users resubmit them to an explicit destination. Deploy the new checkout or pinned image, run the startup and verification commands, then upgrade one Windows station at a time. Compare a test print before expanding the rollout.

**PostgreSQL migrations** ship in the server image. At startup the Web service takes a database lock and applies pending Drizzle migrations before accepting requests. Compose requires no extra migration command. The first upgrade adopts the existing printing and Better Auth tables. It keeps administrators, passwords and sessions. PostgreSQL records applied migrations in `drizzle.__drizzle_migrations`. If startup fails, inspect `docker compose logs server`, correct the cause and restart the service. Leave the migration journal intact.

**Upgrading printer settings** keeps pairing keys, QR assignments and historical job names. Review device labels before upgrading because each single-printer station now uses its label as the public printer name. Queues on a previously disabled station stay disabled. Multi-printer stations keep their existing queue labels. If a name change would conflict with another enabled printer, the affected printer stays disabled until you give it a unique label and choose **Enable**.

**Upgrading from the shared token** requires a one-time change on every station. Remove `DEVICE_TOKEN` from the server environment. The server ignores it even if present. In **Printer setup**, select **Generate key** for each existing device marked **Awaiting authorization**. Keep the local device and Windows queue names unchanged. Update its Windows settings or headless environment, reconnect and verify the next report. Creating a new device would leave the original assignments behind.

If the new release fails and the schema is compatible, restore the previous checkout and image reference and start Compose again. If migrations changed compatibility, restore the matching backup into fresh volumes. Never run two active servers with the same public identity. Never reuse a PostgreSQL data directory across incompatible major versions.

## 8. Operations and troubleshooting

| Symptom | Check |
| --- | --- |
| Server restarts repeatedly | Run `docker compose logs --tail=100 server`. Check required values, disk space, existing database password and access to the volume. A second instance cannot own `/data`. |
| HTTPS unavailable | Inspect `docker compose logs --tail=100 gateway`, DNS, both firewalls, port conflicts and system time. Check that IPv6 reaches the same host. |
| Admin login fails after editing `.env` | Use the original account created on the first boot. Check the configured HTTPS origin. Preserve the existing volume. |
| No printer in the dashboard | Check the station's origin, authorization, local selection and Windows spooler. Check that a compatible driver is installed for that account. |
| Check device name and token | Check the original local name and key. If needed, regenerate the key in **Printer setup**, update the Windows client and click **Save and enable**. |
| Printer appears only in admin | Choose **Enable** on its row, check the print link permissions and verify the last heartbeat. Inspect offline, paused, out-of-paper or user-intervention flags. |
| Jobs reach the wrong site | Pause the stations, verify that each uses its own key and check local queue selection against the public labels. |
| Download fails with 403 or hash mismatch | Run `bash deploy/verify.sh`. Check time synchronization, bucket, public hostname and whether a proxy rewrites signed query strings or the Host header. |
| Client does not start at logon | Inspect `%LOCALAPPDATA%\x-printer\setup.log`, the per-user task and the Startup folder. Verify the correct Windows account is signed in and startup is allowed by policy. |
| Printing stops when locked | Check sleep, power, sign-out and driver prompts. Read `%LOCALAPPDATA%\x-printer\logs`. The local log writer keeps roughly seven days. |
| A driver changes paper, duplex or color | Verify that the driver accepts the explicit job settings. Resolve the affected job only after checking Windows and the output tray. |
| Cap expired or HTTP 429 | Wait for the next rate-limit window, refresh the page and complete a new challenge. Server restarts clear outstanding challenges and counters. |

The browser uploads the finished PDF and job settings. The server limits the PDF to 30 MiB, 200 pages and 500 pages including copies. The object bucket is private. Caddy passes signed GET requests under `/<bucket>/jobs/*.pdf` to RustFS and blocks other bucket routes. Treat signed URLs as temporary credentials. Cap raises the cost of automated submissions and cannot guarantee that the visitor is human. Protect QR images and job references accordingly.

Accepted jobs record the submitting IP, browser user agent, inferred platform and browser, preferred language and time zone. The Worker can provide an approximate IP-based region and a fallback time zone. Direct mode leaves the region empty. Browsers cannot supply a network adapter's MAC address. The sample Worker removes any submitted MAC. Only a trusted, managed ingress with independently verified inventory data can set `X-Printer-Edge-MAC` in colon-separated hexadecimal form. Browser fields can be altered, and multiple people may share a public IP. Restrict admin access and inform users of the collection and retention policy. Job lookup by number excludes this metadata and never authorizes a preview.

**Retention is indefinite by default.** There is no scheduled purge of PDFs, job history or local SQLite receipts. Establish a retention policy, monitor storage and include backups in deletion procedures. Never purge documents that may still be needed for queued work, a retry or review. Keep Windows and printer drivers patched. Restrict host, Docker and backup access to authorized operators.
