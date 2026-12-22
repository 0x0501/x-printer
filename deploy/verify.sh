#!/usr/bin/env bash
set -euo pipefail

origin=$(docker compose exec -T x-printer printenv APP_URL | tr -d '\r')
curl_options=(-sS --max-time 15)
discard=/dev/null
if command -v cygpath >/dev/null; then discard=NUL; fi
if [[ $origin == https://localhost ]]; then
    certificate=$(mktemp)
    trap 'rm -f "$certificate"' EXIT
    docker compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > "$certificate"
    ca_path=$certificate
    if command -v cygpath >/dev/null; then ca_path=$(cygpath -m "$certificate"); fi
    port=$(docker compose port caddy 443 | tr -d '\r')
    curl_options+=(--cacert "$ca_path" --connect-to "localhost:443:127.0.0.1:${port##*:}" --noproxy localhost)
    if curl -V | grep -i schannel >/dev/null; then curl_options+=(--ssl-revoke-best-effort); fi
fi

for route in / /setup /admin /jobs; do
    curl "${curl_options[@]}" -f "$origin$route" | grep -F '<title>X Printer</title>' >/dev/null
done
for icon in app-icon.png favicon.png; do
    [[ $(curl "${curl_options[@]}" -f -o "$discard" -w '%{content_type}' "$origin/$icon") == image/png ]]
done
curl "${curl_options[@]}" -f "$origin/api/health" | grep -F '"ok":true' >/dev/null
curl "${curl_options[@]}" -f "$origin/api/setup" | grep -E '^\{"initialized":(true|false)\}$' >/dev/null
curl "${curl_options[@]}" -f "$origin/api/cap/widget.js" -o "$discard"
[[ $(curl "${curl_options[@]}" -f -o "$discard" -w '%{content_type}' "$origin/api/cap/cap_wasm_bg.wasm") == application/wasm ]]
curl "${curl_options[@]}" -f -X POST "$origin/api/cap/challenge" | grep -F '"challenge"' >/dev/null
[[ $(curl "${curl_options[@]}" -o "$discard" -w '%{http_code}' "$origin/api/admin") == 401 ]]
[[ $(curl "${curl_options[@]}" -o "$discard" -w '%{http_code}' "$origin/api/jobs/0000000000000000") == 403 ]]
[[ $(curl "${curl_options[@]}" -o "$discard" -w '%{http_code}' "$origin/api/device/ws") == 401 ]]
echo 'PASS HTTPS, pages, Cap, database and access checks'

probe=$(openssl rand -hex 16)
object() {
    docker compose exec -T -e PROBE="$probe" -e ACTION="$1" x-printer bun - <<'JS'
import { S3Client } from "bun"
const settings = {
  bucket: process.env.S3_BUCKET, region: process.env.S3_REGION,
  accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY
}
const key = `jobs/${process.env.PROBE}.pdf`
const file = new S3Client({ ...settings, endpoint: process.env.S3_ENDPOINT }).file(key)
if (process.env.ACTION === "remove") {
  await file.delete()
} else {
  await file.write(`%PDF-1.4\n%${process.env.PROBE}\n%%EOF\n`, { type: "application/pdf" })
  const signer = new S3Client({ ...settings, endpoint: process.env.S3_PUBLIC_ENDPOINT })
  console.log(signer.file(key).presign({ expiresIn: 120 }))
}
JS
}

cleanup() {
    if [[ -n ${certificate:-} ]]; then rm -f "$certificate"; fi
    object remove
}
trap cleanup EXIT
signed=$(object create | tr -d '\r')
[[ $signed == "$origin/"* ]]
unsigned=${signed%%\?*}
[[ $(curl "${curl_options[@]}" -o "$discard" -w '%{http_code}' "$unsigned") == 404 ]]
printf 'url = "%s"\n' "$signed" | curl "${curl_options[@]}" -f --config - | grep -aF "%$probe" >/dev/null
echo 'PASS private object and presigned download through Caddy'
