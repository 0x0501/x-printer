# Deploy X Printer

Run one server on a Linux VPS and one Windows client on each trusted print station. A station can serve multiple Windows queues. Stations can be in separate buildings or networks. Each station makes outbound HTTPS and WebSocket connections to the same public hostname. No inbound connection to a Windows PC is needed.

Start with empty volumes, configure the [production environment](../.env.example) and run `docker compose up -d --wait`.

| Service | Runtime and responsibility | Persistent storage |
| --- | --- | --- |
| `caddy` | Caddy Alpine terminates HTTPS, forwards WebSockets and routes signed downloads | `certificates`, `config` |
| `x-printer` | Bun Alpine runs TanStack Start, authentication, print scheduling and Cap as the unprivileged `bun` user | Optional read-only `./fonts` |
| `postgres` | Bundled PostgreSQL 17 Alpine stores user accounts, device grants, links and jobs when `DATABASE_PASSWORD` is set | `database` |
| `rustfs` | RustFS on Alpine serves private PDF objects | `objects` |

Only Caddy publishes host ports. The Web service reaches bundled PostgreSQL over a private network or joins a network with outbound access for an external database. Caddy and Web reach RustFS on the internal storage network. Cap uses an in-memory single-use challenge store inside Web. Run one Web replica to keep challenges, rate limits and device notifications consistent.

## 1. Prepare the VPS

Use a Linux x86-64 host with persistent storage, Docker Engine and Docker Compose 2.23.1 or newer. The RustFS bootstrap uses [inline Compose configs](https://docs.docker.com/reference/compose-file/configs/). Run all server commands from the checkout root, alongside `docker-compose.yaml`. Use an account authorized to operate Docker. Install `curl`, `openssl` and Bash on the host for the verification steps.

For an existing `cloudflared` tunnel, skip steps 1–3, use the [Worker configuration](#optional-cloudflare-worker-and-tunnel) and keep the origin private. For a direct deployment, follow all steps.

1. Choose a dedicated hostname such as `print.example.org`. Create an A record pointing to the public IPv4 address. Publish an AAAA record only if IPv6 also reaches this VPS.
2. Allow inbound TCP 80 and 443 through the provider firewall and host firewall. Keep SSH restricted to trusted administrators. Free both web ports before starting Compose. Allow outbound DNS, HTTPS and time synchronization.
3. Point DNS directly at this host. The supplied Caddy configuration expects to see the actual client IP. A CDN or another proxy may combine unrelated clients under one rate limit and may invalidate signed download URLs.
4. Check the clock and the disk. Allow space for both PDF files and the database. Monitor disk space and plan encrypted off-host backups before accepting real documents.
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

Set the public origin and choose one database option. For bundled PostgreSQL, generate three independent secrets with `openssl rand -hex 32` or a password manager. For an external database, supply its connection string and generate the two remaining secrets. Store them privately. Never paste `.env`, expanded Compose configuration, setup codes, QR links, signed object URLs or live tokens into issue reports.

| Setting | Production value |
| --- | --- |
| `APP_URL` | Public HTTPS origin such as `https://print.example.org` without a path or trailing slash. |
| `DATABASE_PASSWORD` | A nonempty password starts bundled PostgreSQL and takes precedence over `DATABASE_URL`. Supply the raw password. |
| `DATABASE_URL` | For external PostgreSQL, leave `DATABASE_PASSWORD` empty and supply a full URL such as `postgres://user:password@db.example.org:5432/xprinter?sslmode=require`. URL-encode reserved characters in credentials. |
| `BETTER_AUTH_SECRET` | At least 32 characters for Better Auth. Keep this stable across restarts. |
| `S3_SECRET_ACCESS_KEY` | Internal RustFS signing secret. Keep this on the server. |

Both options use `docker-compose.yaml`. For external PostgreSQL, create a dedicated database reachable from the Web container, grant the application role permission to run migrations and configure TLS per your provider. Compose starts no local PostgreSQL container in that mode. Switching database settings does not migrate data.

Compose uses `APP_URL` for Caddy and signed downloads, sets `BEHIND_CADDY=true`, and supplies the internal RustFS address `http://rustfs:9000`. The application listens on port 3000 inside the Compose network.

The following settings are optional. Add only the ones you need to override.

| Setting | Default and usage |
| --- | --- |
| `S3_ACCESS_KEY_ID` | Internal RustFS access key name. The default is `xprinter`. |
| `S3_BUCKET` | Private bucket. Keep `x-printer` unless there is a reason to change it. Use a unique lowercase name that does not overlap a site route. |
| `S3_REGION` | Signing region shared by Web and RustFS. Default `us-east-1`. |
| `GATEWAY_ADDRESS` | Caddy site address. Defaults to `APP_URL`. Use a private HTTP address only for the connector below. |
| `HTTP_BIND`, `HTTPS_BIND` | Host ports `80` and `443` by default. Use `IP:port` to restrict the listener to a host interface. |
| `X_PRINTER_IMAGE` | `x-printer:local` for a local build or a published GHCR image reference. |
| `PULL_POLICY` | `build` for the default source deployment or `always` for a published image. |

The administrator is created at `/setup`. Public registration is disabled. Bundled PostgreSQL creates its role on first initialization. When rotating its password, update the role and `DATABASE_PASSWORD` together during maintenance.

Issue station tokens in the administrator dashboard after startup. Keep them out of the server environment. Rotating `BETTER_AUTH_SECRET` can invalidate existing administrator sessions.

### Optional Cloudflare Worker and Tunnel

Keep `APP_URL` set to your public HTTPS origin. Configure the tunnel and HTTP VPC Service in Cloudflare. If `cloudflared` runs directly on the VPS and HTTPS terminates upstream, add these three Caddy settings to `.env` for a private HTTP listener. Use the hostname from `APP_URL`.

```dotenv
GATEWAY_ADDRESS=http://print.example.org
HTTP_BIND=127.0.0.1:8080
HTTPS_BIND=127.0.0.1:8443
```

Keep the HTTP listener private. Match its port to the service target, for example `127.0.0.1:8080`. If a port is occupied, choose a free loopback port. Only the connector and trusted processes should reach this listener. Do not publish a separate tunnel hostname for it.

Create an HTTP VPC Service targeting the loopback port through the connected tunnel. Set the public hostname and service UUID in `apps/edge/wrangler.jsonc`. Follow the [Worker guide](../apps/edge/README.md) to deploy from a workstation or CI. The server image and Worker deploy independently.

The Worker reads [Cloudflare visitor headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/) and location fields before forwarding the request. It replaces untrusted visitor metadata. Caddy accepts these fields only over HTTP from private addresses. The application uses the forwarded visitor IP for rate limits, sign-in and job records. Missing visitor metadata falls back to the gateway's network peer.

In direct mode Caddy overwrites the private client address header using its network peer. Keep Bun reachable only from the gateway when `BEHIND_CADDY=true`. A standalone development server uses its own TCP peer. Incoming `X-Forwarded-For`, `X-Real-IP` and `CF-Connecting-IP` are ignored by Bun.

### Optional document fonts

The application works with an empty `fonts/` directory. To make additional fonts available to every browser, create the directory beside `docker-compose.yaml` and place standalone TrueType files directly inside it.

```text
x-printer/
  .env
  docker-compose.yaml
  fonts/
    Example-Regular.ttf
    Example-Bold.ttf
    Example-Italic.ttf
    Example-BoldItalic.ttf
```

Compose mounts this directory read-only at `/app/fonts`. Allow the container's `bun` user to traverse the directory and read the files. A directory mode of `0755` and file modes of `0644` work for public fonts. Keep a separate copy for redeployments. Git, the Docker build context and the database volume exclude these files.

**The catalogue and individual font downloads are public.** Only install files licensed for web distribution and PDF embedding. The server checks TrueType embedding flags and skips restricted, bitmap-only and no-subsetting faces. Check the actual license terms as well. The included fallback fonts ship with their notices at `/licenses/liberation-sans.txt` and `/licenses/noto-sans-sc.txt`.

On startup the server reads the family names, weight and italic flag from each `.ttf`. It ignores subdirectories, symbolic links and manifests. Use separate static TrueType files for each style. Collections, CFF outlines and web font containers are unsupported. After adding, replacing or removing fonts, run `docker compose restart x-printer` during a maintenance window. Reopen the document to fetch the current catalogue. Browsers can privately cache a font file for one day. Its URL changes with its filename, size or modification time.

After startup, check the catalogue and startup logs with the following commands. Replace the hostname with your own.

```sh
curl -fsS https://print.example.org/api/fonts
docker compose logs --tail=80 x-printer
```

An empty array means no optional faces were discovered. For a functional check, import a DOCX that uses two installed families. The browser should request the corresponding faces in parallel, then update the preview and page count. Print one page and verify the appearance on the target station. Users can also grant local font access in a supporting browser on HTTPS or select a local `.ttf` from the editor. The browser submits only the PDF with the glyph subsets needed for the selected pages.

## 3. Start and verify

Once `.env` is complete, deployment takes one command.

```sh
docker compose up -d --wait
```

On an empty volume, bundled PostgreSQL runs `deploy/init.sql` to create the `xprinter` login, transfer database ownership to it and disable password login for the `postgres` superuser. Local administration uses the PostgreSQL container's Unix socket. RustFS creates the configured bucket. Web runs Drizzle migrations and prints a private setup code for a fresh installation. Compose restarts individual containers if they exit. A failing health check alone does not restart a running container.

The `caddy` service starts after `x-printer` passes its health check. In direct mode Caddy obtains and renews the public certificate, redirects HTTP to HTTPS and forwards WebSocket upgrades. Leave database port 5432, application port 3000 and object store port 9000 private. Keep the RustFS console disabled.

```sh
docker compose ps
docker compose logs --tail=80 x-printer
bash deploy/verify.sh
```

Allow time for initial certificate issuance. The verification script reads the running origin, checks the public pages, Cap assets, challenge generation and database health, and expects anonymous admin and device access to be denied. It writes a temporary marker under the PDF path in RustFS, checks that its unsigned URL returns 404, verifies its contents over signed HTTPS and removes it. It sends no print job. If certificate issuance is still pending, check the Caddy logs, resolve DNS or firewall issues and run verification again.

Open `https://print.example.org/setup` on your domain and copy **Setup code** from `docker compose logs x-printer`. Keep this code private. Anyone with the code can claim the first account until setup succeeds. Choose a username of 3–30 letters, digits, periods or underscores, then enter and confirm a password of 8–128 characters. Save these credentials in a password manager.

Once the account is created, the code is invalidated and `/setup` redirects to `/admin`. Restarting the server, recreating containers or deleting the account cannot reopen setup on the same database. Existing deployments with an administrator skip setup.

Sign in at `/admin` and complete Cap. The public header omits the administrator link. A failed sign-in requires a fresh challenge. The server accepts up to five sign-in attempts per client IP in a rolling 60-second window, including attempts without a valid Cap token. Setup attempts have a separate limit of five per minute. HTTP 429 includes a `Retry-After` delay in seconds. Clients sharing a public IP share this limit. Signing out remains available.

Test from a separate network as well. Verify that the page loads in English.

### Optional prebuilt image

Push a `web-v*` tag to publish the Web image after the Compose checks pass. For example, `web-v1.0.0` publishes `v1.0.0` and the full commit SHA to GHCR, then updates `latest` to the same image. Keep the matching release checkout on the host, including `docker-compose.yaml`, `deploy/init.sql`, `deploy/Caddyfile` and the verification scripts. For a private GHCR package, authenticate the deployment account with read access using `docker login ghcr.io`. Add these two lines to `.env`, substituting the published owner, repository and commit tag.

```dotenv
X_PRINTER_IMAGE=ghcr.io/owner/x-printer:commit-sha
PULL_POLICY=always
```

Run `docker compose up -d --wait` and `bash deploy/verify.sh`. A local source build needs no registry credentials for the application image. The prebuilt option avoids compiling the Web bundle on a small VPS.

## 4. Install a Windows station

### Authorize the device

1. Sign in at `/admin` and select **Printer setup → Add device**. Enter a unique label such as `North reception`. Use a separate device for each Windows installation. All queues it serves share one pairing key.
2. Click **Add**. Give the intended operator the pairing key through a secure channel. The key is visible only in this dialog. Close the dialog after copying and clear any shared clipboard.
3. Each new key binds to the local device name on its first successful heartbeat. Keep that name stable in Windows. You can change the label in **Printer settings** without pairing again. The server stores a SHA-256 digest of each random 256-bit key. It checks credentials for HTTP requests and WebSocket connections and verifies the binding on queue operations.

### Using the Windows app

Use a Windows x64 station with Print Spooler running. Install each printer and driver for the machine, grant the service permission to print, and disable driver prompts for filenames, PINs and per-job confirmation. The service runs as `NT AUTHORITY\LocalService` with the `NT SERVICE\XPrinter` service SID. Network shares requiring the signed-in user's credentials and user-only printer connections may be unavailable. Verify each printer through the service before leaving the station unattended.

Build one `x-printer.exe` per server. For a signed build, [configure Windows releases](#publish-windows-updates). For a local build, follow the [Windows build instructions](../README.md#build-windows-x64).

The Windows build embeds this public address. It ignores runtime URL overrides, including in background and headless modes. If the server origin changes, rebuild and distribute the new executable. A profile from a different origin requires pairing again before it can print. Device tokens belong only on the stations. The VPS and Docker Compose do not require `X_PRINTER_URL`.

Distribute only `x-printer.exe`. SQLite, the MyGo interface, icons, the Go worker and PDFium are included. Verify the source of the executable before running it.

The foreground app and the background service both use the bundled PDFium renderer. The Windows PDF component is no longer required. Each job logs `PDFium` and the build number before rendering. The station still needs a working Windows printer driver and Print Spooler service. Check **Device logs** for the failing operation if a job fails. A job with uncertain output stays in review to prevent duplicate printing.

PDFium needs write access to the printing account's local app data folder for its verified DLL and notices. The service uses the LocalService profile. No download is required at runtime. When upgrading a station with an existing job in review, verify the queue and physical output before requesting a reprint.

1. Open the downloaded executable. **Background printing** is on by default. Approve the Windows administrator prompt to install and start the service. Cancel to print only while the app is open. Select the checkbox to retry. Under **Station settings**, confirm the **Device name**. The default is the computer name. The local name can differ from the dashboard label.
2. Paste the pairing key into **Device token**. Use the eye button to verify the entry privately and click it again to hide the token. The application uses Windows DPAPI for saved settings. Never enter the administrator password or the S3 secret here.
3. Review the local queues. The first setup preselects a single available printer. If multiple printers are available, select the queues that should accept jobs. File pickers, fax queues and offline or paused queues are excluded. Click **Save and enable** and wait for the connected printer count. Use **Pause printing** or **Resume printing** in the footer or the tray menu to change availability.
4. Confirm **Background printing** is checked and **X Printer** is running with automatic startup in Windows Services. The first installation copies the executable to `%ProgramFiles%\X Printer\x-printer.exe`, migrates the saved pairing and print history, and removes the previous X Printer logon task or Startup shortcut. Quit an older tray client before a manual upgrade.
5. Click the white and purple X Printer tray icon to check connectivity. Select **Job history** to see recent job numbers, times, Windows printer names and results. **Job time** shows when the station received the job in local time. If the receipt time is missing, the station shows the first available submission, completion or reporting time. Right-click the tray icon to pause, resume or quit. Closing the window hides it. Pausing stops new claims. Allow an approved print to finish before moving paper, changing drivers or powering down the PC.

**Cancel edits** and **Save and enable** appear only when connection details or printer selections change. **Cancel edits** restores those settings and hides the token. Pausing or resuming printing preserves pending edits. Use the language button in the lower left to switch between Simplified Chinese and English. The adjacent button cycles through themes. The client saves both preferences immediately.

The header shows the server connection. The footer shows printing activity. A paused station stays connected and reports its status without claiming new jobs. Only paused stations offer **Resume printing**. Until setup is complete, or if the server rejects the device credentials, the tray menu offers **Open X Printer** and **Quit**. Open the app to finish setup or update the device credentials.

When an error occurs, a panel opens above **Error details** in the footer. Press Escape or click outside to dismiss it. Use **Error details** to reopen it. The client retries network failures with exponential backoff and jitter, honors `Retry-After` and clears the warning when the connection recovers. With **Background printing** enabled, check `%ProgramData%\XPrinter\logs` for print errors. The tray controller writes to `%LOCALAPPDATA%\x-printer\logs`, which can contain just the startup line. Foreground printing uses the controller log or the `logs` folder beside a custom SQLite database.

The `XPrinter` service starts with Windows after Print Spooler. Windows restarts it after a failure. The current user's **X Printer** entry in Task Manager → Startup apps launches the tray controller at sign-in. Disabling that entry or choosing **Quit** leaves the service running. **Pause printing** keeps the service connected and stops new claims. Clear **Background printing** and approve the administrator prompt to remove the service and tray startup entry. The open app takes over printing until you quit. This preference persists across launches independently of the paused state.

**Unattended verification**. Submit a test job after signing out, then reboot and leave Windows at the sign-in screen. From a second device, confirm the station reconnects, submit another test job and verify physical output and one completion per job. The server and network must be reachable before sign-in. Test each driver. On AC power an enabled service requests protection against idle sleep. Sleep, hibernation, lid-close policies, updates and power loss can still interrupt printing.

### Update a Windows station

On Windows 10 or 11 x64, click the version beside the language and theme buttons. Wait for the check, compare the current and offered versions, then choose **Update and restart**. Save or discard edits first. The dialog shows the compressed download size, installer size, progress and transfer rate. You can cancel until installation starts. A station with an active print waits for a safe opportunity or asks you to retry.

The client checks the signed manifest against its server and download domain. An embedded helper runs MyGo Updater in a temporary directory. MyGo checks the archive signature, then the controller verifies the extracted executable before requesting administrator approval for a machine installation. Windows stops and removes the owned service, replaces the executable and recreates the automatic service if enabled. The tray restarts under the original user. A locked old image under Program Files may remain until reboot. The update keeps the database, pairing, pause state, print history and Windows print queue. Other headless stations and other users' downloads stay separate.

For a client without the version button, finish current jobs, quit the tray and open the first signed installer manually. Replace older downloaded copies so launching one later cannot reinstall an old service. A development build cannot use the production feed.

### Publish Windows updates

1. Create a dedicated Cloudflare R2 bucket for public Windows downloads. Keep print documents and credentials in private storage. Connect a public custom HTTPS domain, for example `https://downloads.example.org`. Make `/windows/v*/` eligible for caching with the origin TTL. Bypass cache for `/windows/update-windows-amd64.json`. The domain must serve the files directly without redirects or interactive challenges.
2. From `apps/native`, run `go tool mygo keygen` once on a trusted machine. Back up the generated Ed25519 key pair privately. Keep the same key, public download domain and server origin for future versions. A key or domain change requires a migration for existing installations.
3. Set the following repository values in **Settings → Secrets and variables → Actions**. Limit the R2 token to object read and write on this bucket. Restrict release tag creation to trusted maintainers.

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `X_PRINTER_URL` | Public server origin matching `APP_URL` |
| Variable | `X_PRINTER_UPDATE_URL` | Public R2 HTTPS origin without a path |
| Variable | `X_PRINTER_UPDATE_PUBLIC_KEY` | Base64 contents of `mygo-update.pub` |
| Variable | `R2_ACCOUNT_ID` | Cloudflare account ID |
| Variable | `R2_BUCKET` | Dedicated public bucket name |
| Secret | `MYGO_UPDATER_PRIVATE_KEY` | Base64 contents of `mygo-update.key` |
| Secret | `R2_ACCESS_KEY_ID` | R2 S3 access key ID |
| Secret | `R2_SECRET_ACCESS_KEY` | R2 S3 secret access key |

Push a stable tag such as `win-v1.2.0`. The **Windows x86_64** workflow queues releases, signs the build, uploads `windows/v1.2.0/x-printer.exe` and `windows/v1.2.0/x-printer.tar.gz`, verifies both through the public domain and conditionally advances `windows/update-windows-amd64.json`. Read the manifest's `installer` field for the current standalone download URL. An older tag cannot republish its files or roll back the feed.

R2 keeps only the latest published Windows release. After the public manifest matches the uploaded file, the workflow deletes older installers and archives. It skips unrelated keys and higher versions. The bucket token needs list, read, write and delete access. If cleanup fails, rerun the same release with identical packages. Failed uploads can leave staging files for a retry. The workflow skips GitHub artifact uploads. To revert a change, publish a fixed build under a higher version.

Package responses request five minutes of shared caching. An edge may still serve a deleted object until its cache expires. Purge the old URLs if they must disappear immediately, especially for older long-lived cache entries. A client that waited too long before starting a download can use **Retry** to check for the new release.

The signing key authenticates updates inside X Printer. Windows Authenticode signing for the first download is a separate step. For manual distribution verify the installer SHA-256 against the digest in the trusted release workflow log. Keep the private key and R2 credentials out of client configuration and the public bucket.

### Manage a device

Open the **…** menu on the device in **Printer setup**.

- **Printer settings** lets you edit the label users see and the health timeout. Saving these settings preserves the printer's enabled state.
- **Disable** stops new submissions, claims and print approvals for that printer while preserving the key. The station can still report health and finish approved work. Choose **Enable** to resume. Stations with multiple queues have separate settings and enable controls on each indented row.
- **Regenerate key** immediately invalidates the old key. Paste the new one into the Windows profile and click **Save and enable**. For planned changes, drain active work first.
- **Revoke access** disconnects the station's WebSockets, rejects its key and takes all its printers offline. Other stations keep their credentials. Use **Generate key** on the same row when the station is trusted again.
- **Delete printer** permanently retires the device, its key and all its queues. Resolve queued, leased, printing, paper reload and review jobs first. The database retains the retired records for job history and QR assignments. Fixed QR codes stay bound to the retired printer and cannot print until you select a new destination. Reusing the label creates a separate device.
- Queued jobs stay assigned to their original device. Unapproved leases expire normally. Approved jobs may already be printing. Check the physical output and spooler before resolving any job in review. Previously issued PDF download links remain valid for up to 120 seconds.

### Command-line installation and upgrades

Run these commands from the directory containing the downloaded copy in PowerShell. Choose one action at a time. `-Wait` lets you check the setup process exit code. The worker is launched independently.

```powershell
Start-Process -FilePath .\x-printer.exe -ArgumentList '--install' -WindowStyle Hidden -Wait -PassThru
Get-Content -Encoding UTF8 "$env:LOCALAPPDATA\x-printer\setup.log"
```

| Switch | Effect |
| --- | --- |
| `--install` | Install or update the automatic service, start it and launch the tray controller. A new profile opens the configuration window. |
| `--register` | Install or update and start the service without opening the controller. |
| `--uninstall` | Stop and remove the service, installed binary and tray startup entry. Run from the downloaded copy after quitting the tray. Settings, the opt-out and print history remain. |
| `--background` | Launch the controller at sign-in. A configured station starts hidden. A station that opted out stays closed. |
| `--headless` | Supply `X_PRINTER_DEVICE_ID`, the station's `X_PRINTER_DEVICE_TOKEN` and the exact Windows queue name in `X_PRINTER_PRINTER`. The release uses its built-in server. Restart the process after changing the token. |
| `--headless --once` | Report pending receipts, perform one claim cycle and exit. |

If several printers on one PC need independently revocable tokens, run a separate `--headless` process for each printer. Give each process its own device name, token, `X_PRINTER_DB` file and `X_PRINTER_PRINTER` queue. Set these values in the process environment and exclude those queues from any other worker. Each printer processes its own jobs in order.

Before installation, the profile lives in `%LOCALAPPDATA%\x-printer\station.sqlite3`. `X_PRINTER_DB` overrides the local path for development and headless use. After migration the controller and service share `%ProgramData%\XPrinter\station.sqlite3`, including after opting out. Machine-scoped DPAPI protects the pairing and directory permissions restrict access to the installing user, administrators, SYSTEM and the service. Keep backups private. The service writes logs under `%ProgramData%\XPrinter\logs`. A lock prevents two workers from using the same queue. Drain current work, quit the tray and stop the service before taking an offline backup.

## 5. Publish printers and QR codes

1. Open **Printer setup** in `/admin`. Search by label and check connectivity, the last report and capabilities. The Web interface hides Windows device and queue names. Newly discovered printers start disabled.
2. Check the label in **Printer settings**, then choose **… → Enable** on the printer row. Users can select the printer when it is online and the print link permits it. A single printer shares its device label. For multiple queues, the device label identifies the group and each indented row has its own label and **Enable** action. To identify similar printers, connect and name one queue at a time. Enabled printer labels must be unique regardless of case.
3. Start with the default 45-second timeout. The allowed range is 20 to 3600 seconds. Local discovery refreshes about every 15 seconds. Stations report health every 10 seconds. A station explicitly reporting a pause or missing queue makes it unavailable immediately. After a lost connection the timeout determines when users stop seeing it. A stale Windows status can still require physical inspection.
4. Under **Print links**, select **Create QR code**. Set its name, start time and optional expiry. Choose a **Printer** and **Color mode**. Save and check the scope displayed beside the QR image.
5. Open the **…** menu on the row to edit permissions, enable or disable access, copy or open the link, or download the image. Test the image on a phone. Keep the entire link including `#access=...`. Anyone with a copy can use it during its validity window.

6. Scan, check the destination, upload a document, check the preview, complete Cap and submit. Record the 16-character reference. The job view automatically refreshes every 2.5 seconds until completion or failure.

To look up a job later, open `/jobs`, enter the reference and complete Cap. A direct or recent job link only fills in the reference. Each verified submission or lookup grants access to one job so automatic progress updates can continue without repeated challenges. The browser keeps this authorization in memory. Reloading the page, restarting the server or leaving the grant idle for an hour requires fresh verification.

The submitting browser saves a per-job submission proof in local storage. If that write fails, it tries session storage, which limits recovery to the current tab's session. Anyone with the saved proof and verified tracking can confirm a reload or resolve that job during review. The browser removes the proof when it sees a terminal state. A different browser, cleared storage or an older submission may require administrator help. Requeue and reload confirmation check the original QR code's validity, printer and color permissions.

Choose **Disable** to suspend access temporarily. To retire a code, choose **Delete QR code**, verify its name and confirm. This immediately invalidates the link and downloaded copies of the QR image. The code disappears from the dashboard and cannot be re-enabled. The database retains the record for existing print jobs, which keep their queue positions and tracking numbers. If a link leaks, delete it and issue a new one.

**All printers** includes newly published printers as they come online. To keep a poster tied to one location, select a named printer. The link follows its registry ID across display name changes. Users see the destination automatically. Disabling it, pausing the station or exceeding the health timeout makes the link unavailable for printing until that same printer returns or an administrator edits the link.

| Color mode | Eligible printers | Word documents | PDFs and images |
| --- | --- | --- | --- |
| Monochrome and color | All permitted printers | Monochrome by default, color where supported | Monochrome |
| Monochrome only | All permitted printers | Monochrome | Monochrome |
| Color only | Color-capable printers | Color | Color |

Editing the permissions keeps the same URL and QR image. Open workspaces refresh every five seconds. The server checks permissions before storing the PDF and again when enqueuing. A restriction or revocation leaves previously accepted jobs in the queue.

Word input is `.docx`. Convert legacy `.doc` first. PDF, PNG, JPEG and WebP inputs offer paper, orientation and page selection. Images use one single-sided copy. PDF and DOCX support odd and even selection and X Printer managed two-sided output. DOCX adds margins, copies, optional driver duplex and color controls. Monochrome-only devices use their driver default. Color-capable devices receive an explicit color or monochrome request. The client does not convert the PDF to grayscale. Check the printer's driver and default settings if physical output differs.

Test at least two stations before rollout. Send distinguishable documents to different locations, confirm the output at each, pause one station and verify that the other continues. Test a locked desktop and a sign-out separately. Check the physical output for copies, orientation, supported media, color and duplex.

Before enabling managed duplex, run migration `0011_manual_duplex` with the new server and retire old server processes. The existing Windows station receives two ordinary simplex PDFs with different execution generations. A driver can advertise duplex and still require interaction. For unattended use choose **Two-sided** with X Printer managing the reload. Keep **Automatic · Printer driver** for verified automatic units.

Calibrate each tray using a marked three-page sample. Check the orientation of the blank face, which sheet enters first, and the top edge. Use **Feed order** to match the actual path. Disable driver blank-page skipping and reverse output order. Wait for all fronts before reloading because a Windows receipt can arrive ahead of the paper. Keep other print sources off the queue during reloading.

## 6. Queue recovery

Open **Print queue** for pending, downloading, printing, paper reload and review jobs in submission order. Match the job number to **Job history** on the station. For jobs awaiting review, open the **…** menu on the row to choose **Mark printed**, **Requeue** or **Cancel job**. Check the physical printer before confirming any manual action.

The sender can make the same decision from **Track job**. For an integration, use the submitting key with current printer access. Read the job's `attempt` from progress, then use REST `POST /api/v1/jobs/{id}/resolve` or MCP `resolve_print_job` with `mark_printed`, `requeue` or `cancel` as the action. See the [request examples](../README.md). Cancelling closes the server job. Check Windows separately for any pending output.

**Print history** lists all submissions in reverse order, 25 per page. Each record keeps the public printer name at submission. Use **Job details** for the status, timestamps and source information, or **Document preview** to inspect the submitted PDF. Rows with three or more actions group them under **…**. The finish time records the server's first terminal transition, including failure or cancellation. Timestamps use the administrator's local time. A submission's time zone is shown separately.

Open **Job activity** in the details or tracking view to see transitions by time, attempt, source and reason. Migration `0009` backfills the submission and the last known state of existing jobs. **Earlier record** identifies a snapshot. Its timestamp uses the recorded finish time when available and the migration time otherwise. Intermediate transitions are available from the upgrade onward.

PostgreSQL assigns work in FIFO order per printer. A blocked job holds only its destination. Waiting jobs show earlier reviews or paper reloads together with the current printer problem. The administrator sees the blocking job number. Other printers on the same station can run in parallel. A job keeps its chosen destination. Renaming the public label does not reroute it. Renaming a Windows queue creates a new directory entry. Changing the local device name requires a new key. Drain or cancel old work before changing either identifier.

WebSockets wake workers and carry event notifications. A five-second polling fallback remains active. A claimed job has a 60-second lease, renewed every 15 seconds with a ten-minute maximum. The station downloads a PDF through a 120-second signed URL and checks its SHA-256 digest. It records the lease in SQLite before printing. The server rechecks the target before granting print approval.

| State | Action |
| --- | --- |
| `queued` | Check that the exact target remains enabled, online and compatible. Restore that printer or cancel the waiting job. |
| `leased` | Allow time for the download. An interrupted lease before approval can return to the queue. After three failed attempts it fails. |
| `printing` | Inspect the Windows queue. The station monitors the same spooler job for up to 60 seconds after the first recoverable fault, within the overall print deadline. Recovery requires an unambiguous `PRINTED` status. Persistent errors, deletion, changed identity or disappearance after a fault require review. |
| `awaiting_reload` | The fronts are done. After reloading the full stack, the sender or administrator chooses **Paper loaded · Print backs**. This holds the printer without a lease until confirmation or cancellation. If the original link has expired, ask an administrator to continue or cancel. |
| `review` | The affected printer queue is held. Inspect the output tray and Windows spooler. Mark the current pass printed only if all its sheets printed. Marking the fronts leads to reload. Retry repeats the current pass only. First exclude pending or partial output. |
| `completed` | Windows reported completion or the sender, integration or administrator marked the job printed. Check **Job activity** for the source. Some port monitors can report completion before sheets emerge. |
| `cancelled` | The sender or integration cancelled the job. Check the Windows queue for outstanding pages if the job had reached review. |
| `failed` | Check the reason in the dashboard. A damaged PDF or a driver that rejects the requested settings before spooling ends the job immediately. Correct the problem before submitting another job. |

Before Windows submission, paper, jam and offline faults pause the printer without spending the three ordinary retries. A successful heartbeat after recovery makes the printer eligible again. If Windows already accepted the job, clear the fault at that printer. Never resubmit based on the warning alone. Reset the device key after an authorization failure. If the execution log cannot be written, restore disk space and permissions and restart the client.

SQLite stores the job and lease, PDF digest, spooler ID when available and the last execution state. It records when the station received the job, submitted it to Windows, completed it and received acknowledgement from the server. Keep the SQLite file and its WAL together. After an interruption the station replays saved results. It checks the printer queue for the exact document title and lease-specific suffix, plus the spooler ID when available. A missing, reused or ambiguous record goes to review. Requeue authorizes a new execution. Replaying an old server snapshot against the same station journal cannot authorize that copy again. A fresh client, new origin or lost journal has no such protection.

After review, the station tracks any known Windows spooler job in SQLite across restarts. If the original job is still active or Windows cannot read the queue, the station holds that printer and reports that it needs attention. Check the original job in Windows before clearing it. The station resumes polling for new work when it can confirm the original job has left the queue or reached a clear terminal status.

### Remove a stalled Windows job remotely

Upgrade the Web service with migration `0010_windows_queue` first, then update the Windows app and its background service. Older clients continue to report basic faults. The new **Connected · Printer fault** heading means the server received a heartbeat and at least one selected printer has a fault.

1. In **Printer setup**, open **Windows queue** on the affected printer. Check the last heartbeat, printer status, Windows job ID, X Printer number and reported pages printed. Search **Device logs** for `printer_status` to see changes. The station omits document titles and owners from the queue report.
2. Check for partial output and other waiting work. **Remove job** requires an enabled station, a report less than 30 seconds old and a stalled Windows job that the station is tracking after review. Select **Confirm removal** to request deletion of that one job. Other waiting jobs may start once the blockage clears. The administrator action leaves the Web job and any pending review intact.
3. The server checks the job and its print attempt before sending the request once on a heartbeat. The station verifies the queue, lease-specific title, Windows ID, submission time, error flags and page counts again before requesting deletion. It has up to 15 seconds to start deletion within the 45-second request lifetime. At expiry an undelivered request is marked expired and a missing result is marked unknown. Check the latest queue state before retrying. Search **Device logs** for `queue_removal` to see the request and result.
4. Windows can accept deletion while the job is still leaving the queue. Wait for **Online** and check for any remaining **Awaiting review** job. Resolve it separately after verifying the physical output. A paper jam, unavailable spooler, permission error or unrelated job may require help at the station.

**Device logs** shows the latest 100 matches by device label, IP address, MAC address, job number, code, HTTP status or error message. The client queues up to 256 diagnostic events locally, separately from print receipts. An unclean session can indicate a crash, forced termination or power loss. Server diagnostics expire after 30 days.

Search by job number for the initial `printing` diagnostic and any subsequent `reconciliation` diagnostic. Updated stations include the Windows job ID, raw status and flags, page counts, printer status, first fault time, elapsed time and available driver text. After an interruption the station includes any matching job's status and driver text. Public job activity uses reason codes.

For a failed print, search by job number and read the message under **Status**. The Windows client includes the failing operation and Win32 error number when available. It filters common paths, credentials and URLs before saving a single line of up to 512 bytes. Driver messages can contain printer names and other local information. Only administrators can read these details. Check the protected service log for the complete error.

Network details describe the Windows station at upload time. Queued events may have occurred on a different network. The client matches the last heartbeat's local IP to its adapter and reports the MAC when available. For a loopback connection or an unavailable adapter, it looks for an active adapter with a MAC, preferring IPv4. The server records the connection's source IP independently and shows it when it differs from the device IP. Treat client-reported addresses as diagnostic hints only.

Update the server before distributing the new Windows client. Older clients can still upload events without error details. If an older server rejects the extra field, the client retries without it. Existing log entries keep their original data.

## 7. Backup, restore and rollback

The production project name is `x-printer`. Keep it stable across upgrades. The four named volumes are `database`, `objects`, `certificates` and `config`. `docker compose down -v` can destroy the entire deployment. Store backups away from the checkout. Protect `.env`, TLS keys and documents as sensitive data.

The database commands below assume bundled PostgreSQL. For external PostgreSQL, substitute your provider's backup and restore commands and keep the database snapshot consistent with the object backup. Restore the installation record along with the accounts.

### Backup during maintenance

Disable print links, drain the queues and pause all stations. Stop ingress and Web before taking the logical database dump so that the object store and the job records stay in sync. Copy any optional `fonts/` files separately.

```sh
set -eu
umask 077
backup="$HOME/x-printer-backups/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$backup"
cp .env docker-compose.yaml deploy/Caddyfile deploy/init.sql "$backup/"
docker compose images > "$backup/images.txt"
docker compose stop caddy x-printer
docker compose exec -T postgres pg_dump -U xprinter -d xprinter -Fc > "$backup/database.dump"
docker compose stop
docker compose run --rm -T --no-deps --entrypoint tar rustfs -C /data -cf - . > "$backup/objects.tar"
docker compose run --rm -T --no-deps --entrypoint tar caddy -C /data -cf - . > "$backup/certificates.tar"
docker compose run --rm -T --no-deps --entrypoint tar caddy -C /config -cf - . > "$backup/config.tar"
(cd "$backup" && sha256sum database.dump *.tar > SHA256SUMS)
docker compose up -d --wait
bash deploy/verify.sh
```

Record the release commit and image digests alongside the backup. Encrypt the entire backup before copying it off-host. If a backup command fails, keep the original volumes and restart the existing deployment with `docker compose up -d --wait`. Resume the stations and re-enable links only after a successful check.

### Restore into empty volumes

Use a clean recovery host or an unused project with empty volumes. Keep all stations disconnected. Restore the matching release checkout and `.env` with mode `600`. PostgreSQL initializes the application role first. Restore the database and objects before starting Web, which would otherwise initialize a fresh application. Adjust `backup` to the archive directory. The checks below reject existing application tables and nonempty storage.

```sh
set -eu
backup="$HOME/x-printer-backups/REPLACE_WITH_TIMESTAMP"
(cd "$backup" && sha256sum -c SHA256SUMS)
docker compose up -d --wait postgres
tables=$(docker compose exec -T postgres psql -XAtw -U xprinter -d xprinter \
  -c "SELECT count(*) FROM pg_tables WHERE schemaname IN ('public','drizzle')")
test "$tables" = 0
docker compose exec -T postgres pg_restore -U xprinter -d xprinter --single-transaction \
  --no-owner --no-acl < "$backup/database.dump"
docker compose run --rm -T --no-deps --entrypoint sh rustfs \
  -ec 'test -z "$(find /data ! -type d -print)" && tar -C /data -xf -' < "$backup/objects.tar"
docker compose run --rm -T --no-deps --entrypoint sh caddy \
  -ec 'test -z "$(find /data ! -type d -print)" && tar -C /data -xf -' < "$backup/certificates.tar"
docker compose run --rm -T --no-deps --entrypoint sh caddy \
  -ec 'test -z "$(find /config ! -type d -print)" && tar -C /config -xf -' < "$backup/config.tar"
docker compose up -d --wait
bash deploy/verify.sh
```

Verify the administrator login, printer names, QR validity and job history before reconnecting stations. A restored database includes the device authorizations present at backup time. Revoke or reset affected tokens before exposing the service. Check any outstanding jobs against the Windows queues and physical output before resuming printing.

### Upgrade or roll back

Use the same revision for Web, API and Windows clients. The API initializes PostgreSQL at startup and each station creates its SQLite tables on first launch. During development, use fresh databases after incompatible schema changes. For rollback, use a matching checkout and backup. Never run two active servers with the same public identity.

## 8. Operations and troubleshooting

| Symptom | Check |
| --- | --- |
| Web restarts or fails to start | Run `docker compose ps` and `docker compose logs --tail=100 x-printer rustfs`. Check disk space, database credentials and S3 access. For bundled PostgreSQL, check `docker compose logs postgres` and `deploy/init.sql`. |
| HTTPS unavailable | Inspect `docker compose logs --tail=100 caddy`, DNS, both firewalls, port conflicts and system time. Check that IPv6 reaches the same host. |
| Admin login fails after editing `.env` | Use the account created during setup. Check the configured HTTPS origin and database selection. Preserve the existing volume. |
| No printer in the dashboard | Check the station's origin, authorization, local selection and Windows spooler. Check that a compatible driver is installed for that account. |
| Device authorization failed | Check the original local name and key. If needed, regenerate the key in **Printer setup**, update the Windows client and click **Save and enable**. |
| Printer appears only in admin | Choose **Enable** on its row, check the print link permissions and verify the last heartbeat. Inspect offline, paused, out-of-paper or user-intervention flags. |
| Jobs reach the wrong site | Pause the stations, verify that each uses its own key and check local queue selection against the public labels. |
| Download fails with 403 or hash mismatch | Run `bash deploy/verify.sh`. Check time synchronization, bucket, public hostname and whether a proxy rewrites signed query strings or the Host header. |
| Background printing is offline | Inspect `%LOCALAPPDATA%\x-printer\setup.log` and `%ProgramData%\XPrinter\logs`. Check **X Printer** and **Print Spooler** in Windows Services and confirm the service can access the printer. The Startup apps entry controls the tray only. |
| Printing stops when locked | Check sleep, power, sign-out and driver prompts. Read `%LOCALAPPDATA%\x-printer\logs`. The local log writer keeps roughly seven days. |
| A driver changes paper, duplex or color | Verify that the driver accepts the explicit job settings. Resolve the affected job only after checking Windows and the output tray. |
| Cap expired or HTTP 429 | Wait for the next rate-limit window, refresh the page and complete a new challenge. Server restarts clear outstanding challenges and counters. |

The browser uploads the finished PDF and job settings. The server limits the PDF to 30 MiB, 200 pages and 500 pages including copies. The object bucket is private. Caddy passes signed GET requests under `/<bucket>/jobs/*.pdf` to RustFS and blocks other bucket routes. Treat signed URLs as temporary credentials. Cap raises the cost of automated submissions and cannot guarantee that the visitor is human. Protect QR images and job references accordingly.

Accepted jobs record the submitting IP, browser user agent, inferred platform and browser, preferred language and time zone. The Worker can provide an approximate IP-based region and a fallback time zone. Direct mode leaves the region empty. Browsers cannot supply a network adapter's MAC address. The sample Worker removes any submitted MAC. Only a trusted, managed ingress with independently verified inventory data can set `X-Printer-Edge-MAC` in colon-separated hexadecimal form. Browser fields can be altered, and multiple people may share a public IP. Restrict admin access and inform users of the collection and retention policy. Job lookup by number excludes this metadata and never authorizes a preview.

**Content storage.** PostgreSQL maps each SHA-256 digest to a private RustFS object with an opaque name under `jobs/`. API uploads and print jobs can share an object. Always back up and restore both stores together. Use the admin Storage page for deletion. Direct bucket deletes can break multiple records. On upgrade, existing print PDFs with known digests become available for reuse. The migration preserves existing copies and keeps older temporary uploads under `uploads/` until deletion or expiry.

**Retention.** Upload keys expire after 24 hours. At startup and hourly, Web removes expired upload records and reclaims objects without any remaining references, including interrupted writes. Print PDFs, job history and local SQLite receipts have no scheduled expiry. Establish a retention policy, monitor storage and include backups in deletion procedures. Never purge documents that may still be needed for queued work, a retry or review. Keep Windows and printer drivers patched. Restrict host, Docker and backup access to authorized operators.
