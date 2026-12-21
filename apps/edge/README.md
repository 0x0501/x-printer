# X Printer Edge

This Cloudflare Worker forwards the public hostname to one private HTTP [VPC Service](https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/) through Cloudflare Tunnel. Wrangler deploys the Worker independently of the four services in [`docker-compose.yaml`](../../docker-compose.yaml). The Worker requires no environment file or shared origin credential.

## Configure Wrangler

1. Run `cloudflared` on the VPS and connect it to your tunnel using QUIC. Allow outbound UDP 7844. Follow the [private origin instructions](../../deploy/README.md#optional-cloudflare-worker-and-tunnel) to restrict the gateway to loopback.
2. In Connectivity Directory, create an HTTP VPC Service through that tunnel. Use the local gateway's address and HTTP port, for example `127.0.0.1:8080`. Copy the **service UUID**. The tunnel has its own separate UUID.
3. Choose a hostname in an active Cloudflare zone, remove any conflicting CNAME and enable HTTPS redirection. Use the same hostname as the server's `DOMAIN`. Keep the origin private and do not publish a second route to it.

Edit only these two fields in [`wrangler.jsonc`](wrangler.jsonc).

| Field | Value |
| --- | --- |
| `routes[0].pattern` | Public hostname, for example `print.example.org` |
| `vpc_services[0].service_id` | HTTP VPC Service UUID |

Keep `custom_domain` enabled and the binding named `VPC_SERVICE`. The [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) receives all paths. The [VPC binding](https://developers.cloudflare.com/workers-vpc/api/) selects the private destination. The Worker uses HTTP on the loopback hop and preserves the public host, request body, signed query string and upgrade headers.

## Deploy

On a workstation with Bun and Node.js, sign in to the Cloudflare account that owns the zone and VPC Service. The account needs permission to deploy Workers, attach the domain and bind the service. From the repository root, run

```sh
bun install --frozen-lockfile
bun run --cwd apps/edge wrangler login
bun run edge:dry-run
bun run edge:deploy
```

Skip login if already authenticated. From `apps/edge`, `bun run deploy` runs `wrangler deploy` directly. A dry run validates bundling locally. It cannot check account permissions, DNS, the service UUID or tunnel connectivity.

## Verify

On the VPS, run `docker compose up -d --wait` and `docker compose ps`. For a local tunnel connector, check that only `caddy` publishes ports and both bindings use loopback. Run `bash deploy/verify.sh` after the public hostname is ready. It checks HTTPS, health, Cap, access controls and signed downloads.

Keep Cloudflare visitor IP headers enabled. Exclude API and signed download paths from caching, URL rewriting and interactive challenges. Submit a document through a dedicated [simulator](../../README.md#simulate-a-printer) link. Check the visitor IP in **Print history**, the PDF in the simulator output directory and the WebSocket status in the client log.

For HTTP 502, check tunnel health, service ID and HTTP port. For HTTP 400 on API requests, check that the Worker receives the original visitor IP. An anonymous `/api/admin` request through the Worker should return HTTP 401.

Run `bun run --cwd apps/edge check` for offline tests. On a Windows development machine with the local services running and Web built, `bun run e2e --edge` sends a DOCX through the Worker and a local VPC substitute to the print server, RustFS and a virtual printer.
