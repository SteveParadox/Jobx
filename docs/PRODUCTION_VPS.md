# Low-cost production deployment

Run the Next.js web app, persistent BullMQ worker, PostgreSQL and Redis on one Linux VPS behind Caddy. Only Caddy publishes ports. It obtains and renews HTTPS certificates and overwrites the client IP header before forwarding requests. Database and Redis data and certificates use persistent Docker volumes. Redis uses authentication, AOF and no eviction. Logs rotate to avoid filling the disk. This is a single-server deployment: an outage affects every service, so keep an off-server backup.

## Hosting choice

Start with an x86-64 Ubuntu 24.04 LTS server with 4 vCPU, 8 GB RAM and at least 75 GB disk. The recommended budget option is OVHcloud VPS-2 in a standard European datacentre: its Worldwide page advertises 4 vCores, 8 GB RAM, 75 GB NVMe, IPv4 and daily backup from $8.50/month. Confirm the billing term, tax, renewal price and checkout total before purchasing; an advertised starting price is not a month-to-month quote. Choose a standard datacentre, not a Local Zone: OVH's current Local Zone FAQ says Docker is unsupported there.

Hetzner CX33 is an alternative when available. Its June 2026 price adjustment lists €8.49/month before tax and IPv4, but the cost-optimized range currently has limited availability. This setup also works on netcup or another Docker-capable VPS. A 4 GB server can run a small catalog with light ingestion but leaves less headroom for builds and imports. Native browser crawling is disabled in this setup.

Sources: https://www.ovhcloud.com/en/vps/ and https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/

You do not need separate paid web, database and Redis subscriptions. Budget separately for a domain, outgoing email, off-server backups and private object storage if enabling candidate uploads. All provider imports with usage charges are off by default. Free email/storage allowances depend on the provider and actual usage.

## First release

1. Provision the server, configure SSH keys and install Docker Engine with the Compose plugin using https://docs.docker.com/engine/install/ubuntu/. Configure the provider firewall to allow TCP 80/443, optional UDP 443 and SSH only from your administrative IP. Do not publish ports 3000, 5432 or 6379. Docker-published ports can bypass UFW, so use the provider firewall too.
2. Point the chosen hostname's DNS A record to the VPS. Add an AAAA record only when IPv6 is correctly routed to that same server. Keep the hostname direct to Caddy for this configuration; do not place a CDN proxy ahead of it without adapting the trusted-proxy setup.
3. Clone the repository and check out the reviewed release commit. Generate environment configuration once, replacing the sample arguments with your real hostname and operator email:

   ```sh
   docker run --rm -v "$PWD:/app" -w /app node:22-bookworm-slim \
     node scripts/setup-production.mjs jobs.your-domain.com owner@your-domain.com
   ```

   This creates a mode-0600 `.env.production` with independent random passwords and an auth secret. It refuses to overwrite an existing file. If run with Docker as root, edit the file with the appropriate local permissions. Never regenerate or rotate database/Redis passwords casually after creating their volumes.

4. Edit `.env.production`: add `RESEND_API_KEY` and a verified `EMAIL_FROM`, confirm `SITE_NAME` and `SUPPORT_EMAIL` and optionally supply private S3 credentials and OAuth settings. The generated example sender is a placeholder. PostgreSQL, Redis and the canonical HTTPS origin are set by Compose. `DATABASE_SSL=false` is intentional for this private, same-host network; use verified TLS when moving the database off-host.
5. Run the following from the repository directory. Define the shell helper again in each new shell:

   ```sh
   dc() { docker compose --env-file .env.production -f compose.production.yaml "$@"; }
   dc config --quiet
   dc build
   dc up -d postgres redis
   dc run --rm worker npm run validate:env
   dc run --rm worker npm run db:migrate
   dc run --rm worker npm run validate:env -- --connect
   dc up -d worker web proxy
   dc ps
   curl --fail --silent --show-error https://jobs.your-domain.com/api/health
   curl --fail --silent --show-error https://jobs.your-domain.com/api/ready
   ```

   Do not run a seed command in production. The worker must record a heartbeat before `/api/ready` succeeds. Container health checks report failures; Docker's restart policy restarts exited processes, not every unhealthy container. Monitor readiness externally and investigate failures through `dc logs --tail=100 web worker`.

6. Register and verify your real account through the site, then grant admin access:

   ```sh
   dc run --rm worker npm run admin:grant -- owner@your-domain.com
   ```

7. Complete the operating entity, retention, provider and refund details in the privacy/terms pages before public launch. Test verification/reset emails, application links, candidate and employer permissions, job expiry and mobile search. If uploads are enabled, configure a private bucket, CORS where needed and the document security-review process. Quarantined documents cannot be used for applications. Never claim the upload flow is ready until that process has been tested.
8. Publish genuine reviewed jobs and verify `/robots.txt`, `/sitemap.xml`, canonical links and a real job's Google Rich Results output. Production indexing is based on `APP_ENV=production`; the supplied Compose file sets it explicitly. Do not reuse this file for a staging hostname. Configure Search Console on the final domain and submit `/sitemap.xml`. The optional Google Indexing API remains off until ownership and service-account access are configured.

## Backups and updates

Before every migration and at least daily:

```sh
sh scripts/backup-production.sh
```

The script creates a private PostgreSQL custom-format dump and checks its archive listing. It does not perform a restore drill or copy it off-server. Schedule it using your server's cron, copy the dump to encrypted off-server storage and define retention there. Preserve `.env.production` separately in a secure password manager: losing the auth secret can make encrypted OAuth tokens unreadable. Object-storage contents require their own backup/versioning policy. Redis AOF stays in its volume; monitor its memory and queue failures because no-eviction rejects writes when the configured 256 MB limit is reached.

For an update, back up, fetch and check out the reviewed commit, then `dc build`, `dc run --rm worker npm run validate:env`, `dc run --rm worker npm run db:migrate`, `dc run --rm worker npm run validate:env -- --connect` and `dc up -d --remove-orphans`. Check readiness and the real application before declaring the release successful. Retain the previous commit and images. This does not provide zero-downtime migrations: stop writes/workers for incompatible schema changes. Roll back code only when compatible with the migrated schema. Never use `docker compose down -v` on this deployment; it deletes production volumes.

Test restoring a dump into a separate database regularly. Do not restore over a live database. See [OPERATIONS](OPERATIONS.md) and [DEPLOYMENT](DEPLOYMENT.md) for incident response and other hosting arrangements.
