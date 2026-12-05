# Operations: deploying and running GSM in production

For the person who runs the server. Decision 036 explains why it is built this way. **Read this first:** the compose file, the Caddyfile
and the backup scripts were checked by `docker compose config`, by parsing and by dry runs, and were never started end to end. Your
first deploy is the real test: follow section 2 in order and tick every check.

Every command below runs from the repository root, with these two shortcuts:

```bash
alias gsmc='docker compose -f deploy/compose.prod.yaml --env-file deploy/.env'
```

## 1. Hosts, DNS and what runs where

Three DNS names (A, and AAAA if you have IPv6) point at the server. Ports 80 and 443 (TCP and UDP) must be open: Caddy gets and renews the
certificates itself, and needs port 80 for that. Nothing else is published to the internet. The admin console has no public name: it is
reached over a private network of the operator's devices (decision 092, "The console on a private network" below). Behind a CDN's tunnel
the names point at the tunnel and no web port is open at all (decision 093, "Behind the CDN's tunnel" below).

| Host (`deploy/.env`) | Serves | Sent to the API |
| --- | --- | --- |
| `SHOP_HOST` (`shop.example.com`) | the storefront and the merchant portal (container `site`) | `/client/*`, `/store/v1/*` |
| `API_HOST` (`api.example.com`) | machine clients only | `/api/index.php` (Dhru), `/webhooks/*`, `/docs*`; everything else is 404 |
| `FILES_HOST` (`files.example.com`) | signed file downloads only (decision 055) | nothing: reads of one object of the files bucket that carry a signature go to MinIO; the bucket itself, a listing and every other path or method are 404 |
| none: the console's name in the private network (`console.example.ts.net`, port 8443: the host and port of `CONSOLE_BASE_URL`) | the admin console (container `console`, nginx), through Caddy's listener `:8080` on the server's loopback address | `/admin/*`, `/health`, `/reference*`, `/store/v1/media/*` (the pictures the console shows) |

Why this shape: the sessions' cookies belong to one host, so the browser must reach the API on the page's own host. `/metrics` is routed
on no host, and `/admin/*`, `/reference*` and `/health` on no public one.

**Which pages the API trusts** (decision 045). Pages of the console's address (`CONSOLE_BASE_URL`) may call `/admin/*` and `/reference*`, pages of `SHOP_HOST` may call
`/client/*` and `/store/v1/*`, and no browser page may read the machine routes (`/v1/*`, `/api/index.php`, `/webhooks/*`, `/docs*`) or
`/health`. The two lists of origins come from `CONSOLE_BASE_URL` and from `STORE_BASE_URL` and `PORTAL_BASE_URL`. A list given in
`.env.production` is used as it is: it replaces the derived one, it does not add to it. So `CONSOLE_ORIGINS` must include the origin of
`CONSOLE_BASE_URL`, and `SHOP_ORIGINS` the origins of `STORE_BASE_URL` and `PORTAL_BASE_URL`; leave both unset unless another https
origin must be trusted. At boot the API and the worker log a configuration warning when a given list leaves out the origin of its own
page (sign-in from that page is refused) and when the two lists share an origin (a page of that origin is trusted on both the staff and
the shop surfaces; keep one origin per audience). Neither warning stops the start. `CORS_ORIGINS` is refused in production. The
session cookies are `SameSite=Lax`, which separates registrable domains, not hosts: a console host on another registrable domain than
the shop's is the strongest separation, and the console's name in the private network is one. **Page headers:** Caddy adds to the console's and the shop's
pages (not to the API's answers, which carry their own) `Content-Security-Policy` with `frame-ancestors 'none'`, `X-Frame-Options: DENY`,
`X-Content-Type-Options: nosniff` and a `Referrer-Policy`; HSTS is on every host, once per answer, for a year and with the names
under the host (`includeSubDomains`): a name of the shop's domain that is served over plain HTTP stops opening in a browser that has seen the shop. The script policies belong to the console and the
storefront.

| Service | What it is |
| --- | --- |
| `caddy` | the only published service: TLS, routing, the real client address in `X-Forwarded-For` |
| `api`, `worker` | the same image; the API serves HTTP, the worker runs the queues and the schedules |
| `migrate` | one-off: applies the pending migrations and sets the application role's privileges; `setup` runs here too (profile `tools`); the only service that holds the owner role of the database |
| `postgres` | the database (volume `pgdata`) |
| `redis-queue` | BullMQ only: append-only file, nothing evicted, 512 MB by default (`REDIS_QUEUE_MAXMEMORY`: beyond it new jobs are refused and the outbox keeps the work), password (volume `redis-queue-data`) |
| `redis-cache` | cache, rate limits and locks: 256 MB, least recently used evicted, nothing saved, password |
| `minio`, `minio-init` | the files bucket `gsm-files` (volume `minio-data`); to use an external S3 delete both (and `minio-admin`) and change the `S3_*` lines of `.env.production` |
| `minio-admin` | one-off MinIO administration (profile `tools`): creates the application's and the backups' users once per MinIO volume (section 2, step 3) |
| `prometheus` | metrics history for the System health pages (15 days) |
| `console` | the admin console bundle |
| `site` | the storefront (profile `site`: it is left out until the storefront ships its image; start with `gsmc --profile site up -d site`) |
| `backup` | backup tools, started by the host's timer (profile `tools`); it receives its own variables only, never `.env.production` |

**Networks and addresses** (decision 055). `edge` holds Caddy, the API, the console and the site: the services that serve browsers or are reached
by Caddy. `data` is internal (no way out, no way in): the API, the worker, `migrate`, `backup`, Postgres, both Redis, MinIO and Typesense.
`files` is internal and joins Caddy to MinIO for the signed file links. `monitoring` is internal and joins Prometheus to the API and the worker.
`egress` carries the worker and the backups to the internet (suppliers, payment gateways, the mail provider, the exchange-rate provider, the
offsite bucket). Caddy is `172.30.1.2` and the site `172.30.1.3`: the only addresses `TRUST_PROXY` names, so no other container can choose the
client address the API sees. Never add a service to `edge` that does not serve browsers, and keep `TRUST_PROXY` to those two addresses: it warns at every boot when it holds a range or a hop count (a CDN in front of Caddy does not change it: "With a CDN in front", below). Caddy has no
per-address connection cap; a host firewall can add one on ports 80 and 443 (a limit on the number of connections per source address, for
example with nftables), tested from a second address before it is relied on. The API's own per-address limits stay in force either way, and
Caddy cuts a client that is slow to send its headers (10 s) or that stalls an upload (30 s).

### Visitor country (`GEOIP_COUNTRY_HEADER`)

The visitor's country is read when a checkout is opened and kept on it (`checkout_sessions.ip_country`). The risk rules (the IP country
against the card country), the check of the declared tax country, the country blocklist use it (decision 050).
A visitor can send any header, so only a CDN in front of Caddy that writes this header on every request may supply it. **The bundled
stack has none: leave the setting unset.** The API's boot log then names the IP-country rule as a rule without an input source, and the
rule never applies. The setting lives in `deploy/.env`: compose passes it to the API (a value in `.env.production` is not used) and to
Caddy, which removes that header from every request on all three hosts (the line `request_header -{$GEOIP_COUNTRY_HEADER:X-Visitor-Country}`
at the top of each host block), so no value a visitor sends ever reaches the API. With the setting on but the Caddyfile left as it is,
`ip_country` stays empty and the boot log names no gap: the query of step 5 is the check.

With a CDN in front (decision 058):
1. Set `GEOIP_COUNTRY_HEADER` in `deploy/.env` to the header the CDN writes (Cloudflare: `CF-IPCountry`).
2. Write the server's own Caddyfile with `deploy/cd/edge-cdn.py` and mount it in place of the repository's (from the repository root; the
   folder `../server` belongs to this server and to no repository):

   ```bash
   mkdir -p ../server
   python3 deploy/cd/edge-cdn.py --ranges deploy/cd/cloudflare-ips.txt --header CF-Connecting-IP > ../server/Caddyfile
   printf 'services:\n  caddy:\n    volumes:\n      - %s/Caddyfile:/etc/caddy/Caddyfile:ro\n' "$(cd ../server && pwd)" > ../server/compose.edge.yaml
   ```

   and give the `gsmc` shortcut a second file: `-f deploy/compose.prod.yaml -f ../server/compose.edge.yaml`. The copy trusts the CDN's
   published ranges and reads the visitor's address from the one header the CDN writes itself (`--header`; the two values above are
   Cloudflare's, another CDN has its own header and list). It writes the forwarded headers of the API and the site itself: exactly
   that address, and the host and the scheme of the request as Caddy received it. So **`TRUST_PROXY` stays the two container
   addresses: never add the CDN's ranges to it.** A forwarded-address list is not read at all: a visitor can send one, and a CDN only
   adds to it. On the shop host the copy keeps the visitor-country header only on requests from the CDN's addresses; the
   other hosts remove it as before. The repository's `deploy/Caddyfile` stays the form with no CDN. Write the copy again after every
   change of that file or of the list, then `gsmc exec caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile` (the
   automatic deploys of section 8 do both).
3. Let only the CDN reach ports 80 and 443. Docker publishes Caddy's ports with rules of its own, which a host firewall such as `ufw`
   does not see, so the limit goes into Docker's `DOCKER-USER` chain. `deploy/cd/origin-firewall.sh <ranges file>` writes it, and its
   unit runs the script before Docker starts, so the ports are never published without the limit:

   ```bash
   install -m 0750 deploy/cd/origin-firewall.sh /usr/local/sbin/gsm-origin-firewall
   cp deploy/cd/gsm-origin-firewall.service /etc/systemd/system/      # then set the path of the ranges file in its ExecStart line
   systemctl daemon-reload && systemctl enable --now gsm-origin-firewall.service
   ```

   The origin is reached over IPv4 only: the script closes the web ports over IPv6, so publish no AAAA record for the server (the CDN
   serves IPv6 visitors itself), and give the web ports no rule of their own in the host firewall. Check from a network that is not
   the CDN's: a request to the server's own address must time out, and the site must still answer on its names.
4. Certificates: Caddy still gets and renews them by itself, because the CDN passes the HTTP challenge on. That works while the CDN
   does not turn plain HTTP into HTTPS on its side, so switch such a redirect on only after the first certificates exist, and set the
   CDN to check the origin's certificate from then on.
5. `gsmc up -d caddy api`. Check that Caddy reads the visitor and not the CDN: open the shop from your own network, then
   `gsmc logs --tail 20 caddy`: in the line of your request `client_ip` is your address and `remote_ip` is one of the CDN's. (The
   console does not show this: it is reached over the private network and shows the device's address there.)
6. Open a checkout from the shop, then:
   `gsmc exec postgres psql -U gsm -d gsm -c "select id, ip_country, created_at from checkout_sessions order by id desc limit 3;"`
   shows your country.

### The closed edge (`gsm-edge-gate`)

A release that changes the database is tried on the real hosts by one person before anybody else can reach them. For that the edge can be
closed: while it is, every public host (`SHOP_HOST`, `API_HOST`, `FILES_HOST`) answers 503 with a short problem+json body
(`code` `EDGE_CLOSED`) to every client address but one, the operator's, before any route and any proxy. Nothing else changes: the
operator's address reaches the hosts exactly as when the edge is open. The console's listener has no gate (decision 092): the
operator tries the release in the console over the private network as on any day.

How it works. Every host of `deploy/Caddyfile` starts with `import edge_gate`. The snippet reads one optional file, `closed.caddy` in
the server's folder `edge` (`<ROOT>/edge`, beside the checkouts; `deploy/compose.prod.yaml` mounts the folder read-only at
`/etc/caddy/edge`). With no file the snippet does nothing, and Caddy logs a warning at every load that the glob matched no file (that
is expected). With the file, it names one address, and any other client address is refused. The address is the client address Caddy
works out: with a CDN in front (section 1 above), the one the CDN's header names, taken only from requests that come from the CDN's
published ranges (`deploy/cd/edge-cdn.py` keeps the import in the server's own Caddyfile and stops when a host lost it), so a visitor
cannot choose it; without a CDN, the address of the connection. Caddy renews certificates before any route, so renewals go on while
the edge is closed.

```bash
gsm-edge-gate close <address>   # the operator's own public address, IPv4 or IPv6: one address, no range
gsm-edge-gate open
gsm-edge-gate status            # what the folder says, and on how many hosts Caddy runs the closed answer
```

`close` refuses a missing or malformed address (a range, a name, an unspecified, multicast, zone or IPv4-mapped address) with exit status
2, and refuses to go on when the folder holds another file whose name starts with `closed.caddy` (Caddy would read it too) or when the
Caddyfile that Caddy runs does not import the gate on every host (deploy the backend first). Then it writes the file, asks the running
Caddy to check its Caddyfile with the file in place (`caddy validate`), tells Caddy to load it (`caddy reload`), and reads Caddy's running
configuration to see that every host holds the gate. A check or a load that fails puts the file back as it was and exits with status 1:
the folder always says what Caddy runs. `open` removes the file and does the same the other way round; it tells Caddy even when the file
was already gone. Closing again with another address replaces the first.

While the edge is closed, the payment gateways' webhooks and any outside monitor get 503 as well; gateways retry, so keep the edge
closed for minutes, not hours. Give your own address as the hosts see it, not the server's: from the operator's network read it from
the sessions list of the console, or from a page that shows your address; an IPv6 visitor reaches a CDN with an IPv6 address.

Install and settings. The deployer installs the script as `/usr/local/sbin/gsm-edge-gate` at the end of every backend deploy (section 8).
Before the first such deploy, from the repository root: `install -m 0750 deploy/cd/edge-gate.sh /usr/local/sbin/gsm-edge-gate`. It reads
`/etc/gsm-deploy.conf` like the deployer (`ROOT`, and `COMPOSE_OVERRIDE` when the server has one); `EDGE_DIR` there names the folder when
it is not `<ROOT>/edge`, and then the mount of the folder in the compose file must change with it. Try it once before a release depends
on it: close with your own address, check that your address reaches the hosts and that another network (a phone off Wi-Fi) gets 503
on each, open, and check again.

### The console on a private network (decision 092)

The console is reached over a private network of the operator's devices, not over the internet. Caddy has a second listener for it,
`:8080`, plain HTTP, with the console's routes; `deploy/compose.prod.yaml` publishes it on the server's loopback address only
(`127.0.0.1:8080`). The private network's agent on the server ends TLS with a certificate of its own name and passes each request on.
This installation uses Tailscale; the steps name its commands.

1. **The private network.** In its admin pages: MagicDNS and HTTPS certificates on, device approval on, two-factor sign-in at the
   identity provider. Install the client on every device that opens the console.
2. **The server joins** as a machine with a neutral name (the name is written in public certificate logs) and without the network's
   DNS settings, routes, SSH server or public sharing:

   ```bash
   tailscale up --hostname=console --accept-dns=false --accept-routes=false     # prints a link: open it and sign in
   tailscale set --auto-update
   ```

   In the admin pages give the machine a tag, which also stops its key from expiring, and write the policy so that only the people
   who use the console reach it, on TCP 8443, and only the operator on TCP 22; no other rule may name the machine.
3. **The agent serves the listener:**

   ```bash
   tailscale serve --bg --https=8443 8080     # prints https://<machine>.<network>.ts.net:8443; it proxies to http://127.0.0.1:8080
   tailscale serve status
   ```

   **Never on port 443, the agent's own default.** The agent listens on the server's address in the private network at the port it
   serves. Caddy publishes 443 on every address of the server, and Docker cannot take a port on every address while another process
   holds it on one. So on 443 the agent takes the port the moment Caddy's container is replaced (a deploy, a restart of Docker, a
   reboot), Caddy does not start, and every public host is down; the deployer puts the API's image back and does not see it. The
   way out: `tailscale serve reset`, `gsmc up -d caddy`, then the command above. `ss -ltnp | grep -E ':(443|8443) '` must show
   Docker's proxy on 443 and the agent on 8443, and nothing else.

4. **The API learns the console's address.** In `.env.production`: `CONSOLE_BASE_URL=https://<machine>.<network>.ts.net:8443`, and no
   `CONSOLE_ORIGINS` line. Then `gsmc up -d api worker`.
5. **Check, from a device of the private network:** the console opens at that address with a valid certificate, sign-in and 2FA work,
   the live updates arrive, a file uploads and downloads. The sessions list shows the device's address in the private network
   (`100.x.y.z`), not `172.30.1.128` and not `172.30.1.2`. From a device outside the network the address does not answer.
6. **The second lock.** In the console (System, Admins & access): add allow rules that cover the devices' addresses in the private
   network, then turn the restriction on. A rule is one address or a range no wider than /16 (IPv4) or /48 (IPv6), and a device has
   an address of each kind (`tailscale ip` on the device prints both); a browser may use either, so cover both. With Tailscale: one
   rule `fd7a:115c:a1e0::/48` covers the IPv6 address of every device, and the IPv4 addresses (`100.x.y.z`, spread over a /10) get
   one rule per device. The console refuses to turn the restriction on unless a rule covers the address the API sees for you, so
   this also proves step 5. From then on the API answers `403 IP_NOT_ALLOWED` on `/admin/*` to any other address, whatever the edge
   routes. A new device: add its IPv4 address from a device that is already let in.

7. **Only root opens the listener.** The listener trusts the server itself, so without this step any account of the server could
   reach it (on `127.0.0.1:8080`, or at Caddy's own address `172.30.1.2:8080`) and write the device address it likes. The two
   programs that are meant to open it run as root (the private network's agent, and Docker's proxy), so the server refuses every
   other account, from boot on:

   ```bash
   cat > /usr/local/sbin/gsm-console-listener-guard <<'EOF'
   #!/bin/sh
   # Only root opens the console's private listener (decision 092). Safe to run again: a rule that is there stays.
   set -eu
   for dst in 127.0.0.1 172.30.1.2; do
     iptables -C OUTPUT -p tcp -d "$dst" --dport 8080 -m owner ! --uid-owner 0 -j REJECT --reject-with tcp-reset 2>/dev/null ||
       iptables -I OUTPUT 1 -p tcp -d "$dst" --dport 8080 -m owner ! --uid-owner 0 -j REJECT --reject-with tcp-reset
   done
   EOF
   chmod 750 /usr/local/sbin/gsm-console-listener-guard
   cat > /etc/systemd/system/gsm-console-listener-guard.service <<'EOF'
   [Unit]
   Description=GSM: only root opens the console listener (decision 092)
   After=network-online.target
   Wants=network-online.target
   [Service]
   Type=oneshot
   RemainAfterExit=yes
   ExecStart=/usr/local/sbin/gsm-console-listener-guard
   [Install]
   WantedBy=multi-user.target
   EOF
   systemctl daemon-reload && systemctl enable --now gsm-console-listener-guard
   ```

   Check: `runuser -u nobody -- curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/health` prints `000`, and the same
   command as root prints `200`. Keep SSH forwarding off (`AllowTcpForwarding no`): a forwarded port is opened by the SSH server,
   which is root.

How the address travels. A connection through the loopback port reaches Caddy from the server's own address on the `edge` network,
`172.30.1.128` (`docker network inspect gsm_edge` names it as the gateway; no container can have it). The listener answers 404 to
every other peer, and only for that peer it passes on the `X-Forwarded-For` the agent wrote, which is the device's address; the agent
drops such a header when a device sent one. `TRUST_PROXY` does not change. In Caddy's access log a console request has the client
address `172.30.1.128`; the device's address and the person of the private network are in its request headers.

When the private network is down the console cannot be reached; the shop, the merchant API and the webhooks are not touched. The way
back in is the server's shell (the provider's console when SSH is on the private network too): `tailscale status`, `systemctl restart
tailscaled`, `tailscale serve status`. A console locked by its own allow-list is opened from the shell:
`gsmc exec postgres psql -U gsm -d gsm -c "update settings set value = 'false' where key = 'adminAllowlistOnly'"`; the API follows
within a minute (the rules are cached for that long).

SSH can be on the private network only as well: `ufw allow in on tailscale0 to any port 22 proto tcp`, then delete the public rule
for port 22, after a second session over the private network's address has proved the way in. From then on the provider's console is
the only other door, so check that it opens before the public rule goes. A server whose provider's console is hard to reach can keep
a watchdog instead: a root timer that, once a minute, asks `tailscale status --json` for `BackendState`; when the agent has not been
`Running` for ten checks in a row it adds a rate-limited public rule for port 22 (`ufw limit 22/tcp`, keys only), and it removes
exactly that rule again as soon as the agent runs.

### Behind the CDN's tunnel (decision 093)

With a CDN in front (above) the web ports still answer the CDN's address ranges, and those ranges belong to every customer of the
CDN, not to this installation. A tunnel takes the ports away: a connector on the server dials out to the CDN, the CDN sends the
requests of the public hosts down that connection, and nothing on the server listens for the internet. The steps below are for
Cloudflare Tunnel (connector `cloudflared`), and come after "With a CDN in front": they change the server's own compose file, ranges
file and Caddyfile (the folder `../server`), and nothing in the repository.

1. **The tunnel.** Create it at the CDN, managed there (the connector then needs its token and nothing else), and save the token on
   the server, readable by root only: `../server/tunnel.env`, one line, `TUNNEL_TOKEN=...`. The token lets its holder receive the
   public hosts' traffic: never paste it into a chat or a ticket, and rotate it at the CDN when it was shown anywhere (a running
   connector keeps its connections until it restarts; write the new token, then `gsmc up -d --force-recreate tunnel`).
2. **The connector**, in the server's compose file (`../server/compose.edge.yaml`, the file `COMPOSE_OVERRIDE` names), beside the
   `caddy` lines that are there already:

   ```yaml
   networks:
     tunnel: # Caddy and the connector, nothing else, no way out
       internal: true
       ipam:
         config:
           - subnet: 172.30.6.0/24
     tunnel-egress: # the connector's own way out to the CDN (port 7844)
       ipam:
         config:
           - subnet: 172.30.7.0/24

   services:
     caddy:
       networks:
         tunnel:
           ipv4_address: 172.30.6.2
     tunnel:
       image: cloudflare/cloudflared@sha256:<digest> # pinned: pull the new image and change the digest to update
       command: tunnel --no-autoupdate --metrics 127.0.0.1:20241 run
       env_file:
         - /opt/gsm/server/tunnel.env
       healthcheck:
         test: ['CMD', 'cloudflared', 'tunnel', '--metrics', '127.0.0.1:20241', 'ready']
         interval: 30s
         timeout: 5s
         retries: 3
         start_period: 20s
       restart: unless-stopped
       read_only: true
       cap_drop:
         - ALL
       security_opt:
         - no-new-privileges:true
       networks:
         tunnel:
           ipv4_address: 172.30.6.5
         tunnel-egress: {}
   ```

   `gsmc up -d caddy tunnel` (Caddy's container is replaced: about a second without an answer); `gsmc logs tunnel` shows four
   "Registered tunnel connection" lines. The connector is on no network of the stack: whatever the CDN's account tells it to open,
   it reaches Caddy and nothing else. It cannot reach the API, and the console's listener answers it 404, so decision 092 holds
   against the CDN's account too.
3. **Who may name the visitor.** The connector is now the peer Caddy sees, so its address joins the list Caddy trusts. Give the
   server a ranges file of its own, `../server/cdn-ranges.txt`: the line `172.30.6.5/32`, and below it the CDN's ranges for as long
   as a host still arrives at the web ports. Name that file in `CDN_RANGES` of `/etc/gsm-deploy.conf`, write the server's Caddyfile
   again with it (step 2 of "With a CDN in front") and reload Caddy. The origin firewall keeps reading the repository's list (its unit
   names it). `TRUST_PROXY` does not change.
4. **The routes**, at the CDN, one per public host: service `https://caddy:443`, "Origin Server Name" the host itself, and "No TLS
   Verify" on. The hop is inside one Docker network of two containers, so the check adds nothing there, and with it on a certificate
   that failed to renew would take every public host down. Then switch on the CDN's redirect of plain HTTP to HTTPS: Caddy's own
   redirect lives on port 80, which the tunnel never uses, so without it a plain HTTP request would be answered with the page.
5. **DNS**, one host at a time, the least used first: replace the host's address records by one proxied CNAME to
   `<tunnel id>.cfargotunnel.com`. One batch call of the CDN's DNS API deletes and creates in one step, so the name is never without
   a record. The CDN starts to use the tunnel within about two minutes. Check in `gsmc logs caddy`: the `remote_ip` of your request
   is the connector's address and `client_ip` is yours. The way back for a host is its address record.
6. **Close the web ports**, once no request has arrived at them for ten minutes (`remote_ip` is the connector's on every line). In
   the server's compose file, under `caddy`:

   ```yaml
   ports: !override
     - '127.0.0.1:8080:8080' # the console's listener (decision 092)
     - '127.0.0.1:443:443' # for checks on the server itself
   ```

   `gsmc up -d caddy`, then delete the CDN's ranges from `cdn-ranges.txt`, write the Caddyfile again and reload. `ss -ltn` on the
   server shows 80 and 443 on no public address, and
   `curl --resolve shop.example.com:443:127.0.0.1 https://shop.example.com/` still answers there. Keep
   `gsm-origin-firewall.service` enabled: should the `ports` lines ever be lost, the ports come back limited to the CDN, not open
   to everyone.

Certificates keep renewing. The authority's HTTP challenge follows the CDN's redirect to HTTPS and arrives through the tunnel, and
Caddy answers a challenge on every listener, not only on port 80. The first renewal is due about 30 days before the certificates
end: look for it in `gsmc logs caddy`. Should it fail, the public hosts keep working (step 4), and the log says why.

When the connector is down the public hosts answer with the CDN's error page (502 or 530) while the server is healthy: `gsmc ps
tunnel`, `gsmc logs --tail 50 tunnel`, `gsmc up -d tunnel`. The console and SSH on the private network do not pass through the
tunnel. The way back to open web ports: the hosts' address records again at the CDN, the CDN's ranges back into `cdn-ranges.txt`
(and the Caddyfile written again), the `ports` lines out of the server's compose file, `gsmc up -d caddy`.

## 2. First deploy

1. **Make the secrets** (keep them out of git and out of chat; two offline copies, section 5):

   ```bash
   cp deploy/.env.example deploy/.env
   cp .env.production.example .env.production
   mkdir -p deploy/secrets
   openssl rand -hex 32          # run once for each of CSRF_SECRET, TOKEN_PEPPER, LOOKUP_HASH_KEY, METRICS_TOKEN and, in deploy/.env, TYPESENSE_BOOTSTRAP_KEY, TYPESENSE_INDEXER_KEY, TYPESENSE_SEARCH_KEY
   openssl rand -hex 24          # run once for each of POSTGRES_PASSWORD, REDIS_QUEUE_PASSWORD and REDIS_CACHE_PASSWORD of deploy/.env and for the password in DATABASE_URL of .env.production (the application's role)
   openssl rand -hex 20          # run once for each of MINIO_ROOT_PASSWORD, MINIO_APP_PASSWORD and MINIO_BACKUP_PASSWORD: MinIO refuses a user's password longer than 40 characters
   echo "k1:$(openssl rand -base64 32)"   # the whole line is the value of ENCRYPTION_KEYS
   ```

   Fill `deploy/.env` (the three hosts, `ACME_EMAIL`, the passwords: letters and digits only, and the MinIO user names) and `.env.production`
   (every `CHANGE_ME`, every `example.com`). Some values appear in both files: the Redis passwords in `REDIS_QUEUE_URL` and `REDIS_CACHE_URL`
   (`redis://:<password>@redis-queue:6379/0`), `MINIO_APP_USER` and `MINIO_APP_PASSWORD` in `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`, and
   `S3_PUBLIC_ENDPOINT=https://<FILES_HOST>`. `POSTGRES_PASSWORD` is the owner role's password: it stays in `deploy/.env` (the `migrate` and
   `backup` services build the owner's address from it), and `DATABASE_URL` names the application's own role `gsm_app` with a password of its
   own (`db:migrate` creates the role with it). The root account of MinIO (`MINIO_ROOT_*`) never goes into `.env.production`. Write the metrics
   token for Prometheus with no newline, readable by the Prometheus user only:

   ```bash
   printf '%s' "<the METRICS_TOKEN value>" > deploy/secrets/metrics_token && sudo chown 65534:65534 deploy/secrets/metrics_token && sudo chmod 0400 deploy/secrets/metrics_token
   ```

   Make the database server's certificate (decision 094; section 6, "TLS to PostgreSQL"). Without its three files compose does not
   start PostgreSQL:

   ```bash
   sudo deploy/postgres/make-tls.sh        # writes deploy/secrets/pg-tls/{ca.crt,server.crt,server.key}
   ```

   The app refuses to start in production with a missing required value, a development secret, `COOKIE_SECURE=false`, an `http:` base URL or
   origin, a `CORS_ORIGINS` line, a `CHANGE_ME` placeholder in any variable, a short secret (`METRICS_TOKEN` and the two search keys under 32
   characters, the S3 secret under 16), a database or Redis password under 16 characters for a service on another machine, no `TRUST_PROXY`,
   argon2 below the OWASP minimum (the setting must reach one of the published pairs of memory and passes: 46 MiB with 1 pass, 19 MiB with 2, 12 MiB with 3, 9 MiB with 4, 7 MiB with 5) or a database
   role that is a superuser, an owner of the tables or of the database, a role that reads or writes files or runs programs on the database server
   (`pg_read_server_files`, `pg_write_server_files`, `pg_execute_server_program`), or a member of any of these (a member that inherits nothing
   counts), and prints the full list. Three secrets never
   reach those checks, because only compose reads them: `MINIO_ROOT_PASSWORD`, `MINIO_BACKUP_PASSWORD` and `TYPESENSE_BOOTSTRAP_KEY`. Make them
   with the commands above, and check that no placeholder is left in either file: `grep -n CHANGE_ME deploy/.env .env.production` must print nothing.

2. **Build the images** (the console from the console repository, with the API on the same origin):

   ```bash
   sed -i "s/^GIT_SHA=.*/GIT_SHA=$(git rev-parse --short HEAD)/; s/^APP_VERSION=.*/APP_VERSION=$(date +%Y.%m.%d)/" deploy/.env
   gsmc build api                                  # builds BACKEND_IMAGE (api, worker and migrate use it)
   docker build -t gsm-console:local --build-arg VITE_API_BASE_URL="" ../frontend-admin   # CONSOLE_IMAGE
   ```

3. **Start the data services, create the MinIO users, then run the first-run command** (it applies the migrations, creates the
   application's database role, the base currency, the system ledger accounts and the Owner role, and asks for the first admin):

   ```bash
   gsmc up -d postgres redis-queue redis-cache minio minio-init typesense
   # once per MinIO volume (decision 055): the application's user (its bucket only) and the backups' user (read only); --no-deps because
   # the data services are already up and these one-off commands must not touch them
   set -a; . deploy/.env; set +a
   gsmc run --rm --no-deps minio-admin admin policy create local gsm-app /etc/gsm/minio/gsm-app-policy.json
   gsmc run --rm --no-deps minio-admin admin policy create local gsm-backup-read /etc/gsm/minio/gsm-backup-read-policy.json
   gsmc run --rm --no-deps minio-admin admin user add local "$MINIO_APP_USER" "$MINIO_APP_PASSWORD"
   gsmc run --rm --no-deps minio-admin admin user add local "$MINIO_BACKUP_USER" "$MINIO_BACKUP_PASSWORD"
   gsmc run --rm --no-deps minio-admin admin policy attach local gsm-app --user "$MINIO_APP_USER"
   gsmc run --rm --no-deps minio-admin admin policy attach local gsm-backup-read --user "$MINIO_BACKUP_USER"
   gsmc run --rm --no-deps minio-admin admin user info local "$MINIO_APP_USER"     # shows PolicyName: gsm-app
   gsmc run --rm --no-deps migrate bun run setup
   # the search engine's two keys (section 6, "Search engine"): the engine knows only its bootstrap key until this ran
   gsmc run --rm -e TYPESENSE_BOOTSTRAP_KEY -e TYPESENSE_INDEXER_KEY -e TYPESENSE_SEARCH_KEY -e TYPESENSE_PREFIX=gsm_production_ api bun scripts/search-keys.ts
   ```

   A second `attach` answers that the policy is already attached: that is fine, as is a second `policy create` or `user add`. A user that was not
   created shows later as "storage unavailable" in System health, not as a refusal at boot. `setup` needs the owner role, which only the
   `migrate` service holds; it prints `✓ Application role gsm_app: created` the first time.

   A temporary password printed by `setup` works for 72 hours (decision 052). If it ran out before the first sign-in, remove the
   never-used first owner and run `setup` again (root `README.md`, "First run on a server").

4. **Start everything**: `gsmc up -d` (add `--profile site` once the storefront image exists).

5. **Checks, all of them:**
   - On the server, `curl -s 'http://127.0.0.1:8080/health?strict=1'` answers 200 with `"status":"ok"` (`degraded` names the part that is
     down). `/health` is on no public host.
   - Set up the private network (section 1, "The console on a private network"), then sign in at `<CONSOLE_BASE_URL>`, set up 2FA and
     open System health: the API and the worker are up and the queues move.
   - **Client address:** open the sessions list or the audit log in the console: the address shown is your device's address in the
     private network, not `172.30.1.x`. Repeat after loading a storefront page that is rendered on the server. If you see `172.30.1.x`, `TRUST_PROXY`
     is wrong and every per-IP limit and IP rule is working on the proxy's address. `gsmc logs api | grep -i 'Configuration warning'` shows
     no `TRUST_PROXY` line.
   - **The application's database role:** `gsmc exec postgres psql -U gsm -d gsm -c '\du gsm_app'` shows the role without `Superuser`.
   - **Files:** open an invoice PDF or a payment receipt from the console: the browser goes to `https://<FILES_HOST>/gsm-files/…` and downloads
     it. `curl -s -o /dev/null -w '%{http_code}' https://<FILES_HOST>/gsm-files/x` answers 404 (no signature).
   - `https://<API_HOST>/metrics` and `https://<SHOP_HOST>/metrics` are not served by the API (404 or the site's own 404).
   - `gsmc ps` shows `api`, `worker`, `postgres`, both Redis roles and `prometheus` healthy; `gsmc logs worker` shows the queue workers.
   - Prometheus has both targets up: `gsmc exec prometheus wget -qO- 'http://localhost:9090/api/v1/targets'` lists `gsm-api` and
     `gsm-worker` as `up`.
   - **Origins per surface** (on the server, before the console's allow-list is on: with it on, the API answers these calls 403):
     `curl -s -o /dev/null -D - -H 'Origin: https://<SHOP_HOST>' http://127.0.0.1:8080/admin/auth/me | grep -i '^access-control-allow'`
     prints nothing; with `-H 'Origin: <CONSOLE_BASE_URL>'` it prints `access-control-allow-origin: <CONSOLE_BASE_URL>` and
     `access-control-allow-credentials: true`.
   - **No public console:** `curl -s -o /dev/null -w '%{http_code}' https://<API_HOST>/admin/auth/me` answers 404, and
     `https://<SHOP_HOST>/admin/auth/me` is not served by the API (the site's own 404).
   - **Page headers:** on the server, `curl -sI http://127.0.0.1:8080/ | grep -i -e content-security-policy -e x-frame-options -e referrer-policy`
     shows `frame-ancestors 'none'`, `DENY` and `same-origin`; `https://<SHOP_HOST>/` shows `frame-ancestors 'none'` and `DENY`.
   - A mail is delivered to an outside address (section 7), then run a backup and a restore drill (section 4) before real money flows.

Never run the development seed (`bun run db:seed`, `db:reset`) against the production database: the seed refuses production, and the
data in it is fake.

## 3. Upgrades and rollback

Migrations are additive by rule (a new release's schema works with the previous release's code), so the order below is safe. The
automatic deploys of section 8 run exactly these steps by themselves for such a release; before a release that is not additive, put
them on hold (`gsm-auto-deploy hold`).
**One release is not: release 30 (English only, decision 039)** drops columns the previous code reads and deletes content in
other languages after an export. It has its own order (below, "Release 30"); never run the old API on its migrated database.
**Another is not: the release of decision 064 (one account type)** rewrites rows the previous code reads (types, owners, statuses, sessions)
and is deployed by hand in the order of "Release with decision 064" below, with the automatic deploys on hold.

```bash
git pull
# 1. backup first (section 4), then wait for it to finish
gsmc run --rm -T backup pg-backup.sh
# 2. build the new image under a new tag: edit BACKEND_IMAGE in deploy/.env, e.g. gsm-backend:2026.11.20
gsmc build api
# 3. apply the new migrations with the new image and set the application role's privileges for the new tables (one-off; the API never
#    migrates on boot; run it after every release, before step 4)
gsmc run --rm migrate
# 4. replace the API and the worker (the worker drains running jobs for up to 25 s; its container may take 30 s to stop)
gsmc up -d api worker
# 5. check /health?strict=1 and System health
```

**Rollback** is the previous image tag: set `BACKEND_IMAGE` back and `gsmc up -d api worker`. There is no down-migration. If a migration
itself went wrong, restore the backup taken in step 1 (section 4) into a new database and ask for help before switching to it.

Other images (`console`, `site`) change the same way: build, set the tag, `gsmc up -d console`.

### Release 30: English only (not additive)

Release 30 removes Arabic as a language of the system (decision 039). Its migrations `0035`-`0039` delete the stored content in
other languages (templates, service listings, pages, help articles, reply templates, legal versions nobody accepted), retire the
legal versions people accepted, rewrite the campaigns that targeted other languages, and drop the language columns. **The old
API fails on the new schema** (Drizzle names every column it reads), so the API and the worker stop for the migration, and the
backend, console and site images change together. The database must be at the previous release (migration `0033`) before it
starts: the export refuses an older one.

The deleted content is kept in one file per database, written by `scripts/english-only-export.ts` (in the image). Migration
`0035` refuses to delete anything without a fresh export of that database: it compares the counts the export wrote into
`job_runs` (job `english_only_export`) with the live data, and refuses when such a row was added or removed, or content was
edited, since the export ("out of date", "content changed after the export": run the export again). It also refuses while a legal document type has a version in
force in another language and none in English ("publish an English version of these documents first").

1. Backup: `gsmc run --rm -T backup pg-backup.sh`, and wait for it to finish (section 4).
2. Build the three new images (backend, `console`, `site`). **While everything still runs**, prove that the export can run where
   the migration runs. Make a host folder the image's user can write (the image runs as `bun`, uid 1000 in `oven/bun`;
   `gsmc run --rm migrate id -u` says so):
   ```bash
   install -d -m 700 -o 1000 -g 1000 <host folder>
   gsmc run --rm -v <host folder>:/out migrate bun scripts/english-only-export.ts --check --out /out
   ```
   Read the report: services switched on only in another language, or with no English listing (a listed one loses its page; a
   checkout session already open for one can still be paid), templates, pages and help articles with no English twin, legal types with no English version in force,
   the campaigns by fate (the finished ones too), search settings in Arabic script (left as they are). `--check` writes nothing.
   It fails here, with the shop up, when the script is not in the image, the folder cannot be written or the database is at
   the wrong level (exit 3).
3. `gsmc stop api worker` (no campaign is then mid-send, nothing is written).
4. Export: `gsmc run --rm -v <host folder>:/out migrate bun scripts/english-only-export.ts --out /out`. It writes
   `english-only-<database>-<UTC time>.json` (mode 0600; content and ids, no secret), reads it back, and only then writes its
   marker. Copy the file to the backup storage: it is the only copy of the deleted content besides the dumps.
5. `gsmc run --rm migrate` (it refuses without step 4).
6. `gsmc up -d api worker console site`.
7. Check `/health?strict=1`, open one `/ar/…` address (it answers 308 to the same path under `/en`), and reload open console
   and site tabs.

**If step 4 or 5 fails,** the database is unchanged (all pending migrations run in one transaction): set the previous image tags,
`gsmc up -d api worker`, and find the cause with the shop up. **Rollback after step 5:** restore the dump of step 1 into a new
database (section 4) and start the previous images; there is no down-migration. The export file tells how a deleted row is put
back (`howToRestore`). Exit codes of the export: 0 written and verified, or nothing to export (no file, no marker needed); 3 the
database is not at `0033` or `0034`, or already migrated; 1 any other error (a missing or unwritable `--out` folder, no
`DATABASE_URL`; nothing half-written is left).

### Release with decision 048 (payments integrity)

The migration of this release (`payments_integrity`) first checks that no two orders share a checkout session; when some do, it stops,
changes nothing and names them (see "One order per checkout session" in section 6). Before step 3, and once more after step 4:

- The card API key can read PaymentIntents and Checkout Sessions: a storefront order is created only after the webhook has read the
  payment's record. The gateway account's API version must support `expand[]=latest_charge` (the driver sends no version header).
- `gateway_card_details_unavailable_total` is 0 on the metrics page before the release: from now on a record that cannot be read answers
  502 (the gateway delivers the event again) and, after 24 hours, holds the payment for staff.
- `STORE_BASE_URL` and `PORTAL_BASE_URL` are the real addresses of the shop and of its account area (`https://<shop host>/account`, decision 064):
  `/pay` refuses a return address on any other origin.
- Storefront payments that were already held for staff before this release appear as findings of the money integrity check on its first run.
- `supportsRefunds` is off by default for a payment method: until it is switched on, money of a held or late payment is paid back by hand.

### Release with decision 050 (risk inputs)

Additive (two nullable or defaulted columns); the usual order applies. What to do around it:
- **Tax windows.** Before the first tax window is created, create one for every country the shop sells to (0 % with the type "no tax"
  where no tax is due, in Settings → Tax): from then on a checkout for a country without a window in force is refused (`422` on
  `country`), and a payment whose card or visitor country differs from the declared one is held for review (this hold has no rule
  switch: it applies as long as a tax window is in force). While no window is in force
  the shop sells everywhere without tax and neither rule applies. To see the windows in force:
  `gsmc exec postgres psql -U gsm -d gsm -c "select country, region, rate_percent, tax_type from tax_rates where valid_from <= now() and (valid_to is null or valid_to > now()) order by country, region;"`
- If `.env.production` sets `GEOIP_COUNTRY_HEADER`, delete it there and follow "Visitor country" (section 1): the compose file passes it from `deploy/.env`.
- After step 4: `gsmc up -d caddy` (its environment changed), then read the API's boot log for `Risk rule without an input source` lines: they
  name the rules that have no input here (the IP-country rule until a CDN supplies the header).
- A guest checkout is judged as a first order; an email blocked from a guest order may be limited to guest checkouts (the blocklist page
  shows the scope in the reason of the entry).

### Release with decision 055 (the production stack)

The one release that changes the stack itself: new networks, passwords, users and a fourth host. Do it in one sitting, in this order (the
DNS record of `FILES_HOST` can be made the day before).

**The outage of this release begins at step 6 and ends at step 9.** Step 6 stops the API and the worker and moves Postgres, both Redis,
MinIO and the search engine onto the new networks; the old API and worker run on the old network and could not reach them any more. The
shop and the console answer with errors from step 6 until `api` is healthy again at step 9. Nothing before step 6 touches a running
service.

Two rules keep the order safe on a live host:

- The compose file refuses to run a command (the nightly backup included) while a variable it needs is missing, so `deploy/.env` changes
  before the new compose file reaches the host (step 2 before step 4). The old stack's backup service reads `DATABASE_URL` and the `S3_*`
  keys from `.env.production`, and neither the role `gsm_app` nor the MinIO users exist before steps 7 and 8, so those three lines keep
  their old values until step 8.
- `gsmc run --rm migrate ...` and `gsmc run --rm minio-admin ...` are written with `--no-deps`. Without it compose also starts the services
  they depend on and recreates the ones whose definition changed, which would move Postgres and MinIO onto the new networks while the old API
  and worker still run on the old one: the outage would begin inside a "check" or a "create a user". With it these commands touch nothing but
  their own container, so the data services must already be up: step 6 does that, on purpose. For the same reason the nightly backup must not
  fire between step 4 and step 9 (it depends on Postgres and would recreate it): comment its cron line out for the sitting, and put it back
  after step 10.

1. **Back up with the old stack, before any file changes** (section 4): `gsmc run --rm -T backup pg-backup.sh`, then wait for it to finish.
   Take it while `.env.production` still has its old values: the old backup service connects with the `DATABASE_URL` in that file.
2. **Add to `deploy/.env`:** `FILES_HOST`, `REDIS_QUEUE_PASSWORD`, `REDIS_CACHE_PASSWORD`, `MINIO_APP_USER`, `MINIO_APP_PASSWORD`,
   `MINIO_BACKUP_USER`, `MINIO_BACKUP_PASSWORD` (section 2, step 1; the old compose file ignores them), and create the DNS record of
   `FILES_HOST` if it does not exist (Caddy asks for its certificate at step 9). Make `MINIO_ROOT_PASSWORD`, `MINIO_BACKUP_PASSWORD` and `TYPESENSE_BOOTSTRAP_KEY` with `openssl rand -hex 24` (or `-hex 32`):
   only compose reads them, so the application's checks never see them.
3. **Prepare `.env.production` except three lines:** both Redis URLs with their passwords, `S3_PUBLIC_ENDPOINT=https://<FILES_HOST>` and
   `TRUST_PROXY=172.30.1.2,172.30.1.3`, and every other value the new rules ask for. **Leave `DATABASE_URL`, `S3_ACCESS_KEY_ID` and
   `S3_SECRET_ACCESS_KEY` as they are** until step 8 (the reason is above); write the new ones (`DATABASE_URL` as the user `gsm_app` with a new
   password, the `MINIO_APP_*` values) in a note for step 8. `grep -n CHANGE_ME deploy/.env .env.production` must print nothing.
4. **`git pull`** (from here every `gsmc` command uses the new compose file), set `BACKEND_IMAGE` to a new tag in `deploy/.env` and build
   (`gsmc build api`; section 2, step 2).
5. **Check the existing values against the new rules in the new image before anything is replaced.** The check reads no database, so it runs
   with `--no-deps`:
   `gsmc run --rm --no-deps migrate bun -e "const c = await import('./src/config/index.ts'); await c.unsealProcessEnvOrExit(); c.loadConfigOrExit(); console.log('configuration ok')"`
   (it opens sealed settings first, decision 095; an image older than that decision has no such function: use `loadConfigOrExit()` alone there).
   It prints every refusal at once (a `METRICS_TOKEN` or search key under 32 characters, an S3 secret under 16, a `TRUST_PROXY` that is missing
   or wrong, the argon2 floor, an `http:` object store that is not inside the stack). Fix them and run it again. A `DATABASE_OWNER_URL` refusal
   means `POSTGRES_PASSWORD` is under 16 characters: set a longer one inside Postgres first (section 5). A `TRUST_PROXY` that holds a CDN's ranges
   is accepted, with a warning at every boot.
6. **The outage begins.** Stop the API and the worker (the worker drains its running jobs for up to 25 s), then start the data services,
   which recreates them on the new networks:
   `gsmc stop api worker`, then `gsmc up -d postgres redis-queue redis-cache minio minio-init typesense`. Wait until `gsmc ps` shows `postgres`
   and both Redis healthy.
7. **Create the MinIO users** (section 2, step 3: the `minio-admin` block, once, with `--no-deps`).
8. **Switch the three lines** of `.env.production` to their new values, run the check of step 5 again, then
   `gsmc run --rm --no-deps migrate`: it applies the migrations and creates the role `gsm_app` with the password of `DATABASE_URL`
   (`Application role gsm_app: created`).
9. **`gsmc up -d`** creates the API, the worker, the console and Caddy on the new networks (Caddy gets its new Caddyfile and a certificate for
   `FILES_HOST` on its own; add `--profile site` if the storefront runs). **The outage ends** when `gsmc ps` shows `api` healthy and
   `curl -s https://<ADMIN_HOST>/health?strict=1` answers `ok` (at that release the console still had a public host; since decision 092:
   `curl -s 'http://127.0.0.1:8080/health?strict=1'` on the server).
10. Remove the old network once nothing uses it: `docker network rm gsm_gsm`. Put the cron line of the nightly backup back.
11. Check: section 2.5 (the client address, the role, the files host), and that the worker still reaches the outside from its new networks:
    `gsmc exec worker bun -e "console.log((await fetch('https://example.com')).status)"` prints 200.
12. Set the rules of the offsite bucket and give the nightly key write-only rights (section 4); if the old plaintext `files/` prefix exists
    offsite, delete it with the purge key (`rclone purge`, section 4) once the encrypted copy under `files-age/` is complete.

### Release with decision 045 (origins per surface)

Every command of the image (the API, the worker, `migrate`, `setup`) refuses `CORS_ORIGINS` in production from this release on. Before
step 3: delete the `CORS_ORIGINS` line from `.env.production` (the origins now come from the base URLs) and check that `CONSOLE_BASE_URL`,
`STORE_BASE_URL`, `PORTAL_BASE_URL` and `ERRORS_BASE_URL` start with `https://`. After step 4, load the new page headers with `gsmc
exec caddy caddy reload --config /etc/caddy/Caddyfile`, then run the two checks of section 2.5 named above.

### Release 41: supplier connections and field patterns (decision 051)

Additive; the usual order applies. What staff and the owner notice:
- The hint of a supplier's API key shows `••••` after the migration; saving the key again shows its last 2 characters (for a key of 16
  or more characters).
- Moving a supplier to another address (scheme, host or port), account (username) or API type needs its API key in the same save.
- After the migration the worker reviews the stored field patterns once. A pattern outside the supported form is cleared and recorded in
  the audit log ("cleared an unsupported field pattern of <service>", with the old pattern); enter a simpler pattern where it still matters.
- Only an Owner can change `suppliers.allowPlainHttp`.

### Release with decision 054 (logs and secrets)

1. Before `gsmc run --rm migrate`: add `LOOKUP_HASH_KEY` to `.env.production`. On an installation that has data, give it **exactly the value
   of the current `TOKEN_PEPPER`** (the blocklist, duplicate checks and unsubscribe links were made
   with it). A new installation uses `openssl rand -hex 32`. Without it, production refuses to start (`migrate` too). The first start of
   the API or the worker stores a marker of the key; from then on a start with another key is refused (this key is never changed). A
   start that cannot read the marker because Postgres does not answer stops too; compose starts it again once Postgres is healthy.
2. Upgrade as usual (backup, build, migrate, `gsmc up -d api worker`). The worker then converts the stored link tokens once.
3. Reload Caddy for the new access log: `gsmc exec caddy caddy reload --config /etc/caddy/Caddyfile`.
4. Check: `gsmc exec postgres psql -U gsm -d gsm -c "select job, status, processed from job_runs where job like '%_tokens_seal'"` shows
   three succeeded runs, and `select count(*) from checkout_sessions where token is not null` (likewise `orders.public_token`,
   `support_tickets.token`) answers 0.

### Release with decision 049 (manual money and exchange rates)

Every command of the image refuses to start in production when `FX_PROVIDER` is `openexchangerates` (its default) and `FX_API_KEY` is not
set. Before step 3, put the provider key in `.env.production`, or set `FX_PROVIDER=manual` to keep the rates by hand. The migration stops
when a receipt file backs more than one pending or approved payment (see "One receipt, one payment" in section 6). Before migrating a
database that holds real receipts, run this statement read-only (`gsmc exec postgres psql -U gsm -d gsm`, then paste it) and resolve
what it lists; no rows means the migration does not stop on this rule:

```sql
SELECT receipt_file_id FROM payments
WHERE receipt_file_id IS NOT NULL AND status IN ('pending', 'approved')
GROUP BY receipt_file_id HAVING count(*) > 1
ORDER BY receipt_file_id LIMIT 20;
```

After step 4, open the Currencies page: a rate older than 48 hours is not offered in the shop until you confirm it (enter
the rate; the same number restarts its age), or set `fx.max_rate_age_hours` (`PATCH /admin/settings`, 1 to 720 hours; only an Owner changes it).

### Release with decision 047 (staff data access)

The migration (`0054`) adds one template row (the customer's security notice) and changes no table. After the upgrade: security emails whose template was
switched off or deleted are sent again with the shipped text; a link-email template that holds another web address, an image or another tag outside the
short list is not used, and neither is the template of a security email (a notice included) that carries a `style` or `hidden` attribute or keeps its
`{{link}}` or `{{change}}` only inside a tag or a comment (the shipped text goes out: check the Customer emails tab and the log warnings that say "the shipped text is used");
roles that held `files:read` without the permission of a file's kind, or `orders:read` without `reports:read`, lose those downloads; roles that held `customers:create`
without `customers:password` can no longer create an account with a temporary password; and staff without `customers:read` see masked
customer addresses outside the Customers pages. Give the roles the second permissions they need (section 7, "Staff roles").

### Release with decision 062 (retired features of the merchant side)

The migration (`0065`) is data only and safe to run twice, so the order of this section works. The merchant sign-up, the REST API v1, the
outgoing webhooks to merchants, the commissions and the merchant Telegram link stop at the release (decision 062). Steps 1 and 2 come before
the deploy, so put the automatic deploy on hold first (`gsm-auto-deploy hold`) and let it go after step 2, while no later backend commit is on
main (the deployer deploys the newest commit; the release of decision 064 comes after this one, by hand).

1. **Before the backup, read-only** (`gsmc exec postgres psql -U gsm -d gsm`, then paste it): commissions that were approved and paid into a
   wallet. After the release a refund or a reopen of their orders no longer takes the commission back.

   ```sql
   SELECT count(*) FROM commission_accruals WHERE status = 'approved' AND reversed_at IS NULL;
   ```

   0: nothing to do. More than 0: decide before the release whether those commissions stay with the merchants (nothing changes) or are
   taken back by hand through a wallet adjustment of each merchant.
2. **Before step 3 (the migration), if the Telegram bot was registered with a webhook:** remove the registration, so Telegram stops posting
   merchants' messages to a route that no longer exists. It prints the status and Telegram's answer; when the request fails it prints only
   the error's code, because the error itself names the whole address, token included:

   ```bash
   gsmc run --rm api bun -e "try { const r = await fetch('https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN + '/deleteWebhook?drop_pending_updates=true'); console.log(r.status, (await r.json()).description) } catch (e) { console.log('the request failed:', e?.code ?? e?.name); process.exit(1) }"
   ```

   It ends with `200 Webhook was deleted` (or `Webhook is already deleted`). `the request failed: <code>` (for example `ENOTFOUND`): the
   server did not reach Telegram; fix that and run it again. The bot keeps sending the alerts; skip the step when `TELEGRAM_BOT_TOKEN` is not set.
3. Upgrade as usual (backup, build, migrate, `gsmc up -d api worker`). Then reload Caddy for its new access log, which no longer has the rule
   for the Telegram path: `gsmc exec caddy caddy reload --config /etc/caddy/Caddyfile`.
4. Delete `TELEGRAM_BOT_USERNAME` and `TELEGRAM_WEBHOOK_SECRET` from `.env.production`: nothing reads them any more. The queue Redis may keep
   jobs of the removed `merchant-webhooks` queue; they can stay or be deleted by hand.
5. Nothing to do for the cached views of API keys: their cache key has a new version, so the new code never reads a view cached before the
   release, and the migration's revoked keys are refused at once.

### Release with decision 064 (one account type; not additive)

Merchants and customers become one account type in the table `clients` (decision 064). The expand release is two migrations
(`0066_accounts_expand` and `0067_account_permissions`), run in one transaction by `gsmc run --rm migrate`. The new API cannot run on the old
schema and the old API cannot run on the new one, and the console and the shop of the release change their sign-in and their routes, so **the three
parts (backend, console, shop) are deployed by hand, in this order, with the automatic deploys on hold from step 1 to step 16** (step 1 says
what the hold does not stop). A contract release follows days later (end of this section). Step 13 closes the edge with `gsm-edge-gate`,
which this release does not bring: it ships first, as a small release of its own from the backend main branch, deployed by the deployer (P9).

Names. `<B>`, `<C>` and `<S>` are the commits of the release on the main branches of the backend, the console and the shop, as steps 2 to 4
push them; there is no pull request, so the checks (P3), the check image (P6) and the rehearsal (P7) are those of the pushed commits. `<B0>`,
`<C0>` and `<S0>` are the commits that run before (the files `/var/lib/gsm-deploy/{backend,console,shop}.deployed`, or `gsm-auto-deploy status`). `<ROOT>` is the
folder that holds the three checkouts (section 8). The **operator address** is the public address of the person who tries the release, the one
that the console's admin allowlist already holds.

**Preconditions.** P1, P2, P4, P5 and P8 to P10 hold before step 1, so before any main branch is pushed. P3, P6 and P7 need the pushed
commits: they hold after step 4, with the hold still on, and before step 5.

- **P1** The releases of decisions 061 to 063 are deployed and their own windows are closed.
- **P2** The release commits of the three local main branches come right after those deployed commits: every placeholder number is
  replaced; the expand migration is re-assembled (`bun run db:generate --name accounts_expand`, then `bun scripts/accounts-merge/assemble.ts expand`; the phase files do not change at a rebase);
  the permissions file is regenerated; the journal `when` of each new migration is later than every earlier entry; every other generated file is
  regenerated, never merged by hand.
- **P3** The checks of the three pushed commits are green (steps 2 to 4): `<C>` first; then `<B>`, whose `ci/console-ref` names `main`, so it is
  checked against `<C>`; then `<S>`, whose `ci/backend-ref` names `main`, so its types come from `<B>` (a push to a main branch whose ref file is
  not `main` fails on purpose).
- **P4** The development dry run passed. Against a copy of the development database: load the realistic data, migrate, run the verification
  queries (below), migrate again (nothing applies), then migrate an empty database, then load the variant of the same file without its approval
  lines (the migration must stop on the pair, code E5, with nothing changed). Keep the queries and their output.

  ```bash
  psql "$COPY_URL" -v ON_ERROR_STOP=1 -f scripts/accounts-merge/fixture.sql     # one session: the file uses temporary helpers
  DATABASE_URL="$COPY_URL" bun run db:migrate
  DATABASE_URL="$COPY_URL" bun run db:migrate                                   # applies nothing
  ```
- **P5** Backups: the backup timers of section 4 are installed, the newest nightly backup is under 26 hours old, and one restore drill is recorded.
- **P6** Check image. After step 4, on the server, build the image of the pushed backend commit `<B>` under a tag of its own, from a
  worktree of its own: the production checkout stays on `<B0>` (every `gsmc` command reads its compose file, the backup service mounts its `drizzle/`, and a restart of
  Caddy loads its Caddyfile), `BACKEND_IMAGE` is not touched, and nothing can start the new code early. Then run the read-only check against
  production from it:

  ```bash
  cd <ROOT>/backend && git fetch
  git worktree add --detach /var/tmp/accounts-check <B>
  docker build -t gsm-backend:accounts-check --build-arg GIT_SHA=<B> /var/tmp/accounts-check
  git worktree remove /var/tmp/accounts-check
  BACKEND_IMAGE=gsm-backend:accounts-check gsmc run --rm migrate bun scripts/accounts-merge-check.ts
  ```

  `git status` in the checkout still shows `<B0>` and no change. Build the image again whenever `<B>` changes (a fixed commit pushed through
  steps 2 to 4), so P7 runs the code that is pushed.

  The check runs the preflight block of the migration in a read-only transaction and prints what would stop it, and the approved pairs the
  settings row already holds (the migration merges them). Exit code 0: clean; 2: findings (nothing written); 1: an error (a bad file, no
  database); 3: the expand migration has already run. A finding is a code and ids, never an email:

  | Code | Stops when | Remedy |
  | --- | --- | --- |
  | E1 wallet | an approved pair's customer has a store balance that is not zero or a frozen wallet | settle the balance by a posting first |
  | E2 money in flight | an approved pair's customer has an open top-up invoice, a pending top-up payment, an open top-up dispute, an open balance refund, an order in progress or waiting for its verification, or a checkout it opened signed in that is still open | finish it |
  | E3 status | an approved pair's statuses differ, or the customer is blocked or anonymized | align them |
  | E4 privacy | an approved pair's customer has a data request open or in progress | finish it |
  | E5 login pair | a merchant and a customer with a login share an email and the pair is not approved | the owner approves "one account", or gives one side another email |
  | E6 stale approval | an approved pair no longer exists, its emails differ, or its customer has no login | regenerate the approvals |
  | E7 invoice key | the two rows of an approved pair used the same invoice idempotency key | void or re-key one invoice before approving |
  | G1 outbox | an unprocessed outbox row of the customers aggregate | let the worker drain |
  | G2 orphan | a (type, id) row points at a merchant or customer that does not exist (a file owner outside client, customer and staff counts here too) | look at the rows |
  | G3 door | an order whose door and client column disagree | look at the rows |
  | G4 owner | an invoice, payment or dispute whose owner cannot be found | look at the rows |
  | G5 rank kind | a rank kind outside `b2b` and `b2c_retail` | fix the kind |
  | G6 refund refs | a refund of a customer with no payment, or whose customer maps to another account than its payment's | look at the rows |
  | G7 campaign | a notification campaign is queued or sending | let it finish or cancel it |
  | G8 retail credit | the retail rank allows overdraft | switch it off |

  A migration that stops says `accounts merge stopped, nothing changed: <findings> (<n> finding(s))` with up to 50 findings listed; fix them and
  run again. **Approvals.** Read the E5 lines of the check: with none there is nothing to approve. For each pair it lists, the owner decides
  (the remedy of E5). When a pair is one person, write a file of JSON lines with ids only (`{"clientId": 12, "customerId": 40, "action": "one_account"}`),
  keep it outside the repositories, and approve it at step 11. Without an approval no pair is merged and every pair stops the migration. The
  containers that read the file run as the image's user `bun` (uid 1000), not as root, so a root-owned file of mode 0600 cannot be read
  through the mount: give it owner 1000 and mode 0600 (`chown 1000:1000 <file> && chmod 0600 <file>`), in a folder of root with mode 0700.
- **P7** Rehearsal on a production copy (it sizes the maintenance window): a fresh `pg_dump -Fc` of production restored into a scratch database
  `gsm_rehearsal` on the server; the approvals applied there when there are any; the migration of the check image against it; the verification
  queries; the duration written down; the scratch database dropped. A stop here changes nothing in production: keep the hold and go on as
  failure path A, step 3 says (a fixed commit, or the reverts).

  ```bash
  gsmc exec -T postgres sh -c 'pg_dump -U gsm -Fc gsm' > /var/backups/gsm/rehearsal.dump
  gsmc exec -T postgres createdb -U gsm gsm_rehearsal
  gsmc exec -T postgres pg_restore -U gsm -d gsm_rehearsal --no-owner --exit-on-error < /var/backups/gsm/rehearsal.dump
  # the "before" verification queries against the copy: gsmc exec -T postgres psql -U gsm -d gsm_rehearsal
  # the approvals (only when there are any) and the migration of the check image, against the copy alone:
  BACKEND_IMAGE=gsm-backend:accounts-check gsmc run --rm -v <file>:/tmp/approvals.jsonl:ro migrate \
    bun scripts/accounts-merge-check.ts --rehearse gsm_rehearsal --approve /tmp/approvals.jsonl
  # without approvals: BACKEND_IMAGE=gsm-backend:accounts-check gsmc run --rm migrate bun scripts/accounts-merge-check.ts --rehearse gsm_rehearsal
  # ...the verification queries against the copy, then:
  gsmc exec -T postgres dropdb -U gsm gsm_rehearsal
  ```

  This is the only form of the rehearsal's migration. The copy is named after `--rehearse`; the script refuses the live database `gsm`, the
  server's own databases and any name that is not lower-case letters, digits and `_`, writes the approvals into the copy only, and then runs
  the image's `scripts/db-migrate.ts` against the copy (its first line names the copy: `Migrating postgres:5432/gsm_rehearsal ...`). Without
  `--rehearse` the same command is the read-only check of P6, so no slip of it migrates production. Never point `gsmc run --rm migrate` itself
  at a copy.
- **P8** Browser pass on the development dry-run stack: the local main branches of the backend, console and shop with Turnstile test keys;
  the sign-in of a merchant and of a retail account, the code step, a guest checkout, a store-balance payment, a merchant top-up, the rank change both ways, the old
  `/merchants/<id>` and `/customers/<id>` console addresses and an old `/merchant/orders` shop address redirecting. Record what you saw.
- **P9** The edge gate shipped first, as a small release of its own from the backend main branch (`deploy/cd/edge-gate.sh`, the `import edge_gate`
  of every host in `deploy/Caddyfile` and the mount of `<ROOT>/edge`; section 1, "The closed edge"): the deployer deployed it like any additive
  release and loaded the new Caddyfile, and `/usr/local/sbin/gsm-edge-gate` is installed (by hand before that deploy, as section 1 says: the
  deployer that ran it was the older copy, which does not install the gate). It was then tried once on production: closed, the operator
  address reaches the three hosts, another address gets 503, opened. This is a hard gate: without it step 13 cannot close the edge, and this
  release does not start. Before step 15 this release installs no host script, and Caddy is not recreated from step 5 on, so nothing here can
  make up for it.
- **P10** The local static gates passed on the commits to push: typecheck, lint, format, the English-only check, the generated documents, the
  database check, and the import of both processes (`bun -e "await import('./src/app.module.ts'); await import('./src/worker.module.ts')"`).

**Expand.**

1. `gsm-auto-deploy hold "accounts expand"`; `gsm-auto-deploy status` shows all three parts on their main and the hold set. The hold stops only
   the timer's runs: `gsm-auto-deploy retry` and `force` ignore it and deploy at once, with the deployer's dump, migration and automatic
   put-back, so neither is run for any part until step 16.
2. With the hold on, the three main branches are pushed in the order console, backend, shop, and each one's checks must be green before the
   next is pushed (P3). Push the console main branch (`<C>`); its checks must be green. The backend's checks are now red for any other backend
   commit until step 3.
3. Push the backend main branch (`<B>`; `ci/console-ref` names `main`, generated documents built against the console main); its checks must be
   green. The shop's api-types job is red for any other shop commit until step 4.
4. Push the shop main branch (`<S>`; its generated types come from the backend main); its checks must be green. Nothing has deployed (hold).
   Now P6 and P7, from `<B>`: step 5 starts only when both passed. Until step 14 the main branches hold a release that is not deployed; the
   failure paths below say how they become deployable again.
5. Build every image while everything still runs.
   - Backend. Keep the running image as `previous`, name the new one in `deploy/.env` and build it. From here no `gsmc up` of `api`, `worker`,
     `migrate` or `caddy` except as written below: each would start the new code on the old schema. Work in a shell that exports none of the
     values of `deploy/.env` (`env | grep -E '^(BACKEND|CONSOLE|SITE)_IMAGE='` prints nothing, and no step here runs `set -a; . deploy/.env`):
     a variable of the shell wins over the `--env-file` of `gsmc`, so an edit of an image line in the file would not take effect.

     ```bash
     cd <ROOT>/backend && git fetch && git checkout --detach <B>
     # the image the API runs now, not what its tag names (a build that was cut short may have moved the tag)
     docker tag "$(docker inspect -f '{{.Image}}' "$(gsmc ps -q api)")" gsm-backend:previous
     # edit deploy/.env: BACKEND_IMAGE=gsm-backend:accounts-<B>
     GIT_SHA=<B> gsmc build api
     ```

     Settings: set `PORTAL_BASE_URL` in `.env.production` to the account area, `https://<shop host>/account` (it named `.../merchant` before), before the new API starts at step 13.
   - Shop. The build arguments of `deploy_shop` (`deploy/cd/auto-deploy.sh`), from the deployer's settings file of section 8, read in a
     subshell so nothing of it stays set:

     ```bash
     cd <ROOT>/storefront && git fetch && git checkout --detach <S>
     ( . /etc/gsm-deploy.conf && docker build -t gsm-site:accounts-<S> \
         --build-arg GSM_API_ORIGIN="$SHOP_BUILD_API_ORIGIN" \
         --build-arg GSM_API_REWRITE_ORIGIN=http://api:3000 \
         --build-arg NEXT_PUBLIC_SITE_URL="$SHOP_SITE_URL" \
         --build-arg NEXT_PUBLIC_TURNSTILE_SITE_KEY="$SHOP_TURNSTILE_SITE_KEY" \
         --build-arg NEXT_PUBLIC_TIME_ZONE="${SHOP_TIME_ZONE:-UTC}" \
         --build-arg NEXT_PUBLIC_API_PUBLIC_URL="${SHOP_API_PUBLIC_URL:-}" . )
     ```

     Its build reads the public configuration and the catalog from the live API through the public shop host, so store maintenance stays off
     until the build is done. `SITE_IMAGE` is not touched.
   - Console. `cd <ROOT>/frontend-admin && git fetch && git checkout --detach <C>`, then
     `docker build -t gsm-console:accounts-<C> --build-arg VITE_API_BASE_URL="" .` (no API read at build time). `CONSOLE_IMAGE` is not touched.
6. Store maintenance on (the console's switch; the old console and the old API still run).
7. `gsmc stop api`. No request and no webhook reaches the system now (the gateways retry).
8. Let the worker drain, then stop it and check that nothing is left (the console's queue board is a route of the API, which step 7 stopped, so
   the check reads the queue Redis itself):
   1. No unprocessed outbox row: `gsmc exec -T postgres psql -U gsm -d gsm -c "select count(*) from outbox_events where processed_at is null"`
      answers 0. Then `gsmc stop worker`.
   2. No job left in the queue Redis but the schedules' own next runs (their ids start with `repeat:`). The command prints one line per queue;
      every count must be 0:

      ```bash
      queue_password=$(. deploy/.env && printf '%s' "$REDIS_QUEUE_PASSWORD")   # read in a subshell, never exported (step 5)
      gsmc exec -T -e REDISCLI_AUTH="$queue_password" redis-queue sh -c '
        for meta in $(redis-cli --scan --pattern "*:meta"); do q=${meta%:meta}
          printf "%s wait=%s paused=%s active=%s prioritized=%s children=%s delayed=%s\n" "$q" \
            "$(redis-cli lrange "$q:wait" 0 -1 | grep -v "^repeat:" | grep -c .)" \
            "$(redis-cli lrange "$q:paused" 0 -1 | grep -v "^repeat:" | grep -c .)" \
            "$(redis-cli lrange "$q:active" 0 -1 | grep -v "^repeat:" | grep -c .)" \
            "$(redis-cli zrange "$q:prioritized" 0 -1 | grep -v "^repeat:" | grep -c .)" \
            "$(redis-cli zrange "$q:waiting-children" 0 -1 | grep -v "^repeat:" | grep -c .)" \
            "$(redis-cli zrange "$q:delayed" 0 -1 | grep -v "^repeat:" | grep -c .)"
        done'
      ```

      A delayed job here is a retry waiting for its backoff or a job asked for later (the price follow pass waits a minute); docs/queues.md
      gives each queue's backoff. When a count is not 0: `gsmc start worker`, wait until that job has run (its backoff at most), then 1 and 2
      again. Keep the output: failure path B compares with it.
9. A fresh dump and the offsite copy: `gsmc exec -T postgres pg_dump -U gsm -Fc gsm > /var/backups/gsm/pre-accounts-expand-<B>.dump`, then
   `gsmc run --rm -T backup pg-backup.sh`.
10. Restore test of that dump: with P7's commands, restore the step 9 dump into a scratch database `gsm_dryrun` (`createdb`, then `pg_restore`
    of `pre-accounts-expand-<B>.dump`), migrate it with the release image (`BACKEND_IMAGE` names it since step 5) and the approvals when there
    are any, run the verification queries against `gsm_dryrun`, compare the duration with P7's, drop the scratch database:

    ```bash
    gsmc run --rm -v <file>:/tmp/approvals.jsonl:ro migrate bun scripts/accounts-merge-check.ts --rehearse gsm_dryrun --approve /tmp/approvals.jsonl
    gsmc run --rm migrate bun scripts/accounts-merge-check.ts --rehearse gsm_dryrun          # the same without approvals
    ```

    The command migrates the named copy only and refuses `gsm`, so production is unchanged whatever happens here. A stop or a failed query:
    **failure path A**.
11. Only when the owner approved pairs at P6: `gsmc run --rm -v <file>:/tmp/approvals.jsonl:ro migrate bun scripts/accounts-merge-check.ts --approve /tmp/approvals.jsonl`
    on production. The command refuses (nothing written) a line that fails E1 to E4, E6 or E7; it prints E5 pairs left out and G1 to G8 and still
    writes the rest, and the migration keeps stopping on them until they are fixed.
12. `gsmc run --rm migrate`. It runs in two steps: the two migrations in one transaction, then the privileges of the application role, which are
    set after that transaction committed. Exit code 0 (`Applied 2 migration(s)`, then the `Application role` line): step 13. Any other ending
    (an error, a broken connection, a killed command) does not say by itself whether the schema changed, so ask the database before anything
    else starts:

    ```bash
    gsmc exec -T postgres psql -U gsm -d gsm -Atc "select count(*) from drizzle.__drizzle_migrations"   # migrations the database holds
    ls drizzle/*.sql | wc -l                                                                           # migrations of <B>
    ```

    - **The database holds 2 fewer** (the two of this release; typically after `Migration failed: ...`): the transaction rolled back and the
      database is the one of step 9, plus the approvals of step 11: **failure path A**.
    - **The two numbers are equal** (typically after `Grants failed: ...`, or the line about one role for both URLs): the migrations are
      committed and only the privileges are missing; `gsmc run --rm migrate bun scripts/accounts-merge-check.ts` says the same (exit code 3).
      The old API and worker cannot run on this schema any more (their sign-ins, orders and invoices are refused by the new checks): **never
      failure path A**. Fix the cause the message names (section 2: the roles of `DATABASE_URL` and `DATABASE_OWNER_URL`) and run
      `gsmc run --rm migrate` again: it applies nothing (`Already up to date`) and sets the privileges. Exit 0: step 13. When it cannot be
      fixed within the window: **failure path B**, from its step 1 (the new API never ran, so its queue step finds nothing).
    - **No answer** (the database is not reachable): fix that and ask again. Start nothing before you have the number.
13. **The closed-edge check. This is the last moment a restore is a rollback.**
    1. `gsm-edge-gate close <operator address>`: every public host answers 503 to any other address.
    2. `gsmc up -d --no-deps api` (the worker stays stopped); `/health?strict=1` answers.
    3. Shop: `docker tag "$(docker inspect -f '{{.Image}}' "$(gsmc ps -q site)")" gsm-site:previous` (the image the container runs, as in step 5),
       set `SITE_IMAGE=gsm-site:accounts-<S>` in `deploy/.env`, `gsmc up -d --no-deps site`. Console: the same with `gsmc ps -q console`,
       `gsm-console:previous`, `CONSOLE_IMAGE=gsm-console:accounts-<C>` and `gsmc up -d --no-deps console`.
    4. Store maintenance off (the edge is closed, so only the operator reaches the hosts).
    5. From the operator address, on the real hosts (Turnstile and the admin allowlist work as in production): the verification queries again, read
       only; a test merchant and a test retail account sign in on the shop (with the code step where it is on); the accounts list and one account
       page in the console; the old `/merchants/<id>` and `/customers/<id>` addresses of a merchant and a customer (ids from `account_legacy_ids`)
       redirect; an old `/merchant/orders` link redirects.

    Any failure: **failure path B**.
14. **Point of no return.** `gsmc up -d worker` then `gsm-edge-gate open`. From here on fix forward only: a later restore loses real writes and
    needs a reconciliation with the gateways and the suppliers.
15. Write the commits so the deployer sees each part as deployed:
    `echo <B> > /var/lib/gsm-deploy/backend.deployed`, `echo <C> > /var/lib/gsm-deploy/console.deployed`, `echo <S> > /var/lib/gsm-deploy/shop.deployed`.
    Then do by hand what the deployer does at the end of a backend deploy: install the deployer, the edge gate and the host scripts of `<B>`
    (`install_self`), and, with a CDN, write the server's Caddyfile from the `deploy/Caddyfile` of `<B>`, check it and load it into Caddy
    (`edge_prepare`, `edge_apply`). As root, from `<ROOT>/backend` (checked out at `<B>` since step 5):

    ```bash
    GSM_DEPLOY_SOURCED=1 bash -c '. deploy/cd/auto-deploy.sh && install_self && edge_prepare && edge_apply'
    ```

    Any exit status but 0: the server's Caddyfile was not replaced and Caddy keeps the one it runs; fix the cause the message names before
    step 16. Without a CDN, Caddy mounts the checkout's own file: when `git diff --name-only <B0> <B> -- deploy/Caddyfile` names it,
    `gsmc up -d --no-deps --force-recreate caddy`.
16. Smoke test from another network (a phone off Wi-Fi): the shop's home page and a product page, one sign-in. Then `gsm-auto-deploy resume`.

**Failure path A** (a stop at step 10 or 11, or at step 12 when the database holds 2 migrations fewer than `drizzle/`: the expand is not
applied and the schema is the old one). Never when step 12 committed the migrations.
1. Delete the approvals of this attempt, so a later attempt merges only what the owner approves for it (at its own step 11):
   `gsmc exec -T postgres psql -U gsm -d gsm -c "DELETE FROM settings WHERE key = 'accountsMerge.approvedPairs'"`. This row is the only thing
   steps 10 to 12 can have written to production.
2. Re-tag `gsm-backend:previous` as `BACKEND_IMAGE` (put the old tag back in `deploy/.env`); the backend checkout back to `<B0>`; `gsmc up -d api worker`;
   store maintenance off. The new shop and console images were never started: their checkouts go back to `<S0>` and `<C0>`.
3. Keep the hold. Make the main branches deployable again, one of: a fixed commit (P10 passed on it) pushed through steps 2 to 4 with its
   checks green (P3), then P6 and P7 again from the new `<B>`, and the runbook restarts at step 5; or revert the release commits of the three
   main branches in the push order (console, backend, shop), each one's checks green before the next (the revert commits carry the old
   trees, so the deployer may deploy them after `resume` with no migration).
4. Never `gsm-auto-deploy resume` while a main branch holds an expand that has not been deployed.

**Failure path B** (a check of step 13 failed, or step 12 committed the migrations and their privileges cannot be set). The database is
migrated and the new API may have run, reached by the operator alone; the way back is the step 9 dump. Run every command from
`<ROOT>/backend`, in this order, with the edge as step 13 left it (closed, when it got that far) and the worker still stopped (it has not run
since step 8):

1. `gsmc stop api`.
2. The queue Redis. Every job that the command of step 8 counts now was added by the new API (the worker has not run since that command
   counted 0 everywhere), for example the delayed price follow pass of a price change; the old worker would run such a job against a
   database where its rows do not exist. Run the step 8 command again. Every count 0: nothing to do. Otherwise empty the queue Redis:

   ```bash
   queue_password=$(. deploy/.env && printf '%s' "$REDIS_QUEUE_PASSWORD")   # as in step 8: read, never exported
   gsmc exec -T -e REDISCLI_AUTH="$queue_password" redis-queue redis-cli FLUSHALL
   ```

   The jobs of the new API go with it; the worker writes its schedules again when it starts (step 5 below). Step 8 found no other job, so
   the only loss is the list of failed jobs kept for staff and the job history (section 6, "If the queue Redis loses its data").
   The cache Redis keeps nothing on disk: `gsmc restart redis-cache` empties it, so the old API reads nothing the new one cached (the sign-in
   counters and rate limits start again).
3. Restore the step 9 dump into a new database, as the owner role (it is your own dump, made at step 9 and kept on this disk):

   ```bash
   gsmc exec -T postgres createdb -U gsm gsm_restored
   gsmc exec -T postgres pg_restore -U gsm -d gsm_restored --exit-on-error < /var/backups/gsm/pre-accounts-expand-<B>.dump
   ```

   An error stops the restore and `gsm` is untouched: `gsmc exec -T postgres dropdb -U gsm gsm_restored`, find the cause, restore again.
4. Swap the two databases. The session is on the database `postgres`, because a database cannot be renamed while anyone, you included, is
   connected to it. Connections to `gsm` are switched off first, so a backup timer or a forgotten `psql` cannot connect again between the
   two steps, and the two renames run in one transaction, so there is always exactly one database named `gsm`:

   ```bash
   gsmc exec -T postgres psql -U gsm -d postgres -v ON_ERROR_STOP=1 <<'SQL'
   ALTER DATABASE gsm WITH ALLOW_CONNECTIONS false;
   SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('gsm', 'gsm_restored') AND pid <> pg_backend_pid();
   BEGIN;
   ALTER DATABASE gsm RENAME TO gsm_failed_expand;
   ALTER DATABASE gsm_restored RENAME TO gsm;
   COMMIT;
   SQL
   ```

   An error leaves both names as they were: read it and run the block again. The migrated database is kept as `gsm_failed_expand` for the
   analysis, with its connections still off (`ALTER DATABASE gsm_failed_expand WITH ALLOW_CONNECTIONS true` to read it). A backup timer that
   ran in this minute failed: run `gsmc run --rm -T backup pg-backup.sh` once the old API is up.
5. The old code back, then the doors open:

   ```bash
   # deploy/.env: BACKEND_IMAGE, SITE_IMAGE and CONSOLE_IMAGE back to the tags they named before step 5; each read in a subshell (step 5)
   ( . deploy/.env && docker tag gsm-backend:previous "$BACKEND_IMAGE" )
   ( . deploy/.env && docker tag gsm-site:previous "$SITE_IMAGE" )         # these two only when step 13.3 switched the shop and the console
   ( . deploy/.env && docker tag gsm-console:previous "$CONSOLE_IMAGE" )
   git checkout --detach <B0>                                   # and <S0> in <ROOT>/storefront, <C0> in <ROOT>/frontend-admin
   gsmc run --rm migrate                                        # the old image: "Already up to date", and the privileges on the restored tables
   gsmc up -d --no-deps api worker site console
   ```

   `/health?strict=1` answers, store maintenance off, `gsm-edge-gate open`. The restored database is the one of step 9, from before the
   approvals of step 11.
6. Then the main branches as in failure path A, step 3.

**After step 14: fix forward.** A fixed commit goes through the same hold (steps 1 to 4 with its checks green), then only the changed part is
deployed by hand without a migration, or with an additive one through steps 6 to 14. Never a restore.

**Verification queries** (P4, P7, step 10, step 13). Record the first two before the migration (before step 12 on production, before
`--rehearse` on a copy). After it, every query answers as written:

```sql
-- before the migration (record the numbers)
SELECT (SELECT count(*) FROM clients) AS clients, (SELECT count(*) FROM customers) AS customers,
       (SELECT count(*) FROM customer_credentials) AS credentials;
SELECT kind, sum(balance) AS total FROM ledger_accounts GROUP BY kind ORDER BY kind;

-- after: clients = clients before + converted; customers and credentials unchanged; one map row per old merchant and per customer
SELECT (SELECT count(*) FROM clients) AS clients,
       (SELECT count(*) FROM account_legacy_ids WHERE legacy_type = 'customer' AND NOT merged) AS converted,
       (SELECT count(*) FROM account_legacy_ids WHERE legacy_type = 'client') AS mapped_merchants,
       (SELECT count(*) FROM account_legacy_ids WHERE legacy_type = 'customer') AS mapped_customers,
       (SELECT count(*) FROM customers) AS customers, (SELECT count(*) FROM customer_credentials) AS credentials;
-- 0: no pending status left
SELECT count(*) FROM clients WHERE status = 'pending';
-- 0 rows: every login email is unique among login rows, every guest email among guest rows
SELECT has_account, lower(email) FROM clients GROUP BY 1, 2 HAVING count(*) > 1;
-- 0: no old type word in a mutable column
SELECT (SELECT count(*) FROM sessions WHERE subject_type IN ('client', 'customer'))
     + (SELECT count(*) FROM auth_tokens WHERE subject_type IN ('client', 'customer'))
     + (SELECT count(*) FROM ledger_accounts WHERE owner_type IN ('client', 'customer'))
     + (SELECT count(*) FROM notifications WHERE recipient_type IN ('client', 'customer'))
     + (SELECT count(*) FROM notification_inbox WHERE recipient_type IN ('client', 'customer'))
     + (SELECT count(*) FROM support_tickets WHERE requester_type IN ('client', 'customer'))
     + (SELECT count(*) FROM ticket_messages WHERE author_type IN ('client', 'customer'))
     + (SELECT count(*) FROM consent_records WHERE subject_type IN ('client', 'customer'))
     + (SELECT count(*) FROM files WHERE owner_type IN ('client', 'customer'))
     + (SELECT count(*) FROM refunds WHERE requested_by_type = 'customer')
     + (SELECT count(*) FROM alert_events WHERE subject_type = 'client') AS old_words;
-- the same totals per ledger kind as before, and 0 rows: every balance equals its entries
SELECT kind, sum(balance) AS total FROM ledger_accounts GROUP BY kind ORDER BY kind;
SELECT la.id FROM ledger_accounts la LEFT JOIN ledger_entries e ON e.account_id = la.id GROUP BY la.id
HAVING la.balance <> CASE WHEN la.kind IN ('fee_income', 'vat_payable', 'customer_funds', 'revenue', 'owner_capital',
                                           'client_wallet', 'client_hold', 'customer_wallet')
                          THEN -coalesce(sum(e.amount), 0) ELSE coalesce(sum(e.amount), 0) END;
-- 0 for each: every buyer column is set
SELECT 'orders' AS t, count(*) FROM orders WHERE account_id IS NULL UNION ALL
SELECT 'invoices', count(*) FROM invoices WHERE account_id IS NULL UNION ALL
SELECT 'payments', count(*) FROM payments WHERE account_id IS NULL UNION ALL
SELECT 'disputes', count(*) FROM disputes WHERE account_id IS NULL UNION ALL
SELECT 'data_requests', count(*) FROM data_requests WHERE account_id IS NULL;
-- 0 rows: a refund with a payment names its payment's account
SELECT r.id FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE r.account_id IS DISTINCT FROM p.account_id;
-- 0: every account has a rank, every guest the retail rank; and the approvals row is gone
SELECT count(*) FROM clients c LEFT JOIN client_groups g ON g.id = c.group_id WHERE g.id IS NULL
   OR (NOT c.has_account AND g.kind <> 'b2c_retail');
SELECT count(*) FROM settings WHERE key = 'accountsMerge.approvedPairs';
-- the four current checks stay NOT VALID (convalidated = false on each)
SELECT conname, convalidated FROM pg_constraint WHERE conname LIKE '%\_current\_check' ORDER BY conname;
```

**The contract release** follows at least seven days after the expand release, once these hold: no call of a retired route in the API logs for 72
hours, no legacy-resolution error logged, one nightly backup and one restore drill after the expand release, and the contract dry run passed on a
copy of the expanded development database. It is deployed in the same order for the backend and the shop only (the console does not change):
1 hold; 2 push the backend main branch (its checks must be green; the shop's api-types job opens its window); 3 push the shop main branch
(types regenerated, its checks must be green; the window closes), then the contract rehearsal on a production copy (P6's image and P7's
method, from the pushed backend commit; a stop there changes nothing in production); 4 step 5 for the backend and the shop (images built while
everything runs, maintenance off); 5 store maintenance on; 6 steps 7 to 12 (the old image selects columns the contract drops, so the stop is
required; step 10 and the contract rehearsal use `--rehearse` the same way, and at step 12 the database holds as many fewer migrations as the
contract adds when it did not commit); 7 step 13 with the backend and the shop; 8 step 14; 9 write the backend and shop commits; 10 smoke test
and `resume`. Failure paths A and B apply with the contract's own dump.

### Release with decision 092 (the console on a private network; two releases)

The console leaves the internet in two releases, so nobody is locked out between them.

1. **The first release** adds Caddy's listener `:8080` on the server's loopback address; the public console host still answers. After
   it is deployed, do steps 1 to 3 of "The console on a private network" (section 1). In `.env.production` add
   `CONSOLE_ORIGINS=https://<ADMIN_HOST>,https://<machine>.<network>.ts.net:8443` (a given list replaces the derived one, so it names both),
   then `gsmc up -d api worker`. Both addresses now open the console; do step 5 there with every person who uses it.
2. **Move the console's address:** `CONSOLE_BASE_URL=https://<machine>.<network>.ts.net:8443`, remove the `CONSOLE_ORIGINS` line,
   `gsmc up -d api worker`. From now on the public address shows the sign-in page but the API refuses its sign-in, and the links of
   staff invitations and password resets name the private address. Then step 6 (the allow-list), signed in over the private network.
3. **The second release** removes the public console host from `deploy/Caddyfile` and `ADMIN_HOST` from the compose file.
   **Behind a CDN, write the server's own Caddyfile before this release is deployed** (section 1, "Visitor country", step 2: the
   same command, run in a checkout of the second release, its output put in place of the server's file, then the `caddy reload` of
   that section). The deployer replaces the containers before it replaces that file: without this step Caddy starts once without
   `ADMIN_HOST` on a file that still names the host, and does not start, so every host is down until the deployer has written the
   file a moment later. With the file already in place the deployer finds nothing to write. After the release is
   deployed: delete the console's DNS name and whatever the CDN holds for it (an access application, rules), and the `ADMIN_HOST`
   line of `deploy/.env` (compose no longer reads it). Check: the old name does not resolve, and
   `curl -s -o /dev/null -w '%{http_code}' https://<API_HOST>/admin/auth/me` answers 404.

Rollback of the second release is the previous image and Caddyfile (section 3); the DNS name must then exist again.

### Release with decision 094 (TLS to PostgreSQL; three releases)

The database moves to TLS in three releases, so no client is locked out between them. Each is deployed and checked before the next.

1. **Before the first release, on the server:** make the certificate, `sudo deploy/postgres/make-tls.sh` (copy the script from the
   release if the checkout does not have it yet; its only argument is the folder `deploy/secrets/pg-tls`). Without the files compose
   refuses to start PostgreSQL. **The first release** turns TLS on in PostgreSQL and moves its connection rules to
   `deploy/postgres/pg_hba.conf`; the rules still take a connection without TLS. Its deploy replaces the database's container: a few
   seconds without a database, and the API and the worker connect again by themselves. Check:
   `gsmc exec postgres psql -U gsm -d gsm -Atc "show ssl"` answers `on`.
2. **The second release** gives the API, the worker, the migration job and the backup job the authority's certificate
   (`DATABASE_CA_FILE`, and `sslmode=verify-full` for the backup's clients). Check that nothing connects without TLS any more:
   `gsmc exec postgres psql -U gsm -d gsm -Atc "select count(*) filter (where s.ssl), count(*) from pg_stat_ssl s join pg_stat_activity a using (pid) where a.client_addr is not null"`
   answers the same number twice. Then a backup by hand, which is the one client the deploy does not start: `gsm-backup run`.
3. **The third release** removes the rule that took a connection without TLS. The running server keeps its old rules until it reads
   the file again: `gsmc exec postgres psql -U gsm -d gsm -c "select pg_reload_conf()"`. Check: the count of step 2 again, and
   `gsmc exec postgres psql -U gsm -d gsm -Atc "select count(*) from pg_hba_file_rules where type = 'host' and address = 'all'"`
   answers `0`.

Rollback: the previous release, at any step. Going back from the second release to the first is safe at once; going back from the
first needs nothing either, because the data folder still holds the rules initdb wrote.

## 4. Backups and the restore drill

What is saved, every night: a full dump of the database (`pg_dump`, custom format, as the owner role), encrypted with `age` for the public key
`BACKUP_AGE_RECIPIENT`, uploaded to the bucket `BACKUP_S3_BUCKET` (use another provider or account than the server: a backup on the same disk
is not a backup). The dump is made into a file in the backup container first (it needs free disk space of about its own size), copied to
`db/incoming/`, checked there, and only then copied to `db/daily/` (and, on the first day of each month, to `db/monthly/`), so the daily folder holds
complete dumps only. The files bucket is copied encrypted with the same key, object by object, to `files-age/` (never synced: a file deleted by
mistake stays in the backup until the purge below). The server's own configuration files are packed,
encrypted on the host for the same key and stored in `config/` ("The configuration copy" below). **How long copies are kept is a rule of the bucket, not of the script** (below). **Not
saved:** the queue Redis (its append-only file survives restarts; a job lost with its data is not re-created from `outbox_events`: see "If the
queue Redis loses its data" in section 6), the cache Redis and the Prometheus history.

**Make the age key pair once, on your own computer, not on the server:**

```bash
age-keygen -o gsm-backup.agekey      # prints the public key "age1..."; put it in BACKUP_AGE_RECIPIENT of deploy/.env
```

The private key (`gsm-backup.agekey`) is kept offline by two people (section 5). Without it a backup cannot be read. It also opens
the configuration copy, which holds every secret of the server: keep it like `ENCRYPTION_KEYS`.

**The offsite bucket's rules** (set them at the provider; the nightly key cannot change them): versioning on; an object lock with a default
retention of 30 days where the provider offers it; lifecycle rules: `db/incoming/` expires after 2 days, `db/daily/` after
`BACKUP_RETENTION_DAYS` (30), `db/monthly/` after 400 days, noncurrent versions after 30 days, and incomplete multipart uploads are aborted after
2 days. **The nightly key** (`BACKUP_S3_ACCESS_KEY_ID`) may list, read and write objects, nothing else: no delete, no version delete, no lock or
lifecycle change, so a stolen server cannot destroy the past copies. **The purge key** may also delete; it never stays on the server. A provider
without lifecycle rules: set `BACKUP_PRUNE=1` (the script then deletes the daily dumps older than `BACKUP_RETENTION_DAYS` and the monthly copies
beyond `BACKUP_MONTHLY_KEEP`) and give the nightly key delete rights; that is weaker, because the key can then delete the backups. **On Cloudflare R2** neither versioning
nor a key that cannot delete exists: its lock rules take their place ("With Cloudflare R2" below).

The backup service reads the files bucket with the read-only user `MINIO_BACKUP_USER`. With an external S3 for the files (the `S3_*` lines of
`.env.production`), change the `S3_*` lines of the `backup` service in `deploy/compose.prod.yaml` to that store and a read-only key.

### With Cloudflare R2

R2 (decision 059) speaks S3, but it has no versioning, and its object key ("Object Read & Write") can also delete: R2 has no key that
may only write. Its **bucket lock rules** take their place: until its lock ends, an object can be neither deleted nor overwritten, by
any key, so a stolen server key cannot destroy the past copies.

1. Create the bucket in the Cloudflare dashboard (R2), private, without a public address or a custom domain.
2. Create an R2 API token with the permission "Object Read & Write" for **this bucket only**. Its access key id and secret go into
   `deploy/.env`, with the endpoint of your account:
   ```bash
   BACKUP_S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
   BACKUP_S3_BUCKET=<bucket>
   BACKUP_S3_PROVIDER=Cloudflare
   BACKUP_S3_REGION=auto
   BACKUP_S3_ACCESS_KEY_ID=<access key id of that token>
   BACKUP_S3_SECRET_ACCESS_KEY=<its secret access key>
   ```
   `BACKUP_S3_PROVIDER=Cloudflare` is more than a label: R2 answers an upload with a version id but refuses every request that names
   one, so with this value the scripts leave out rclone's read-back after an upload. The upload is still checked (R2 compares the body
   with the Content-MD5 rclone sends, and the scripts look at the stored object themselves). Without it every upload logs a
   `NotImplemented` error and passes only on rclone's retry.
3. Set the bucket's rules with `deploy/backup/r2-bucket-rules.sh` and a Cloudflare API token that may edit R2, made for the moment and
   deleted afterwards (it never stays on the server). It needs `curl` and `python3`:
   ```bash
   read -rs CLOUDFLARE_API_TOKEN; export CLOUDFLARE_API_TOKEN
   deploy/backup/r2-bucket-rules.sh <account id> <bucket> apply     # sets both rule sets and prints them
   deploy/backup/r2-bucket-rules.sh <account id> <bucket> show      # prints them again, any time
   ```

   A bucket created in a jurisdiction (for example the EU): `R2_JURISDICTION=eu` before the command, and the endpoint
   `https://<account id>.eu.r2.cloudflarestorage.com` in `deploy/.env`.

   | Prefix | Lifecycle: removed after | Lock: no delete, no overwrite for |
   | --- | --- | --- |
   | `db/incoming/` | 2 days | (none) |
   | `db/daily/` | 35 days | 30 days |
   | `db/monthly/` | 400 days | 395 days |
   | `config/` | 35 days | 30 days |
   | `files-age/` | never | for good |
   | unfinished multipart uploads | aborted after 2 days | |

   `DAILY_DAYS=<days>` before the command changes the 30 (keep `BACKUP_RETENTION_DAYS` of `deploy/.env` the same). Each lock ends five
   days before the lifecycle rule removes the object: a locked object is not removed by a lifecycle rule, so the two must never meet.
   `BACKUP_PRUNE` stays 0.
4. After the first night: `gsm-backup status` shows a daily dump, and deleting it with the server's key
   (`gsmc run --rm backup bash -c '. /opt/backup/lib.sh; setup_backup_remote; rclone deletefile "backup:$BACKUP_BUCKET/db/daily/<name>"'`)
   is refused.

**The purge on R2.** `files-age/` is locked for good, so the purge below is an act of the owner, in one sitting: switch the rule
`lock-files` off (dashboard: R2, the bucket, Settings, Bucket lock rules), run the purge with an R2 token "Object Read & Write" for this
bucket made for the purge (the purge key), then put every rule back with `r2-bucket-rules.sh <account id> <bucket> apply` and check
with `show` that `lock-files` is on. Delete the purge token afterwards.

**Schedule and alerts** (decision 059). `gsm-backup` runs the backups from the host: every night at 01:15 UTC (within 15 minutes) the
database dump, the encrypted files copy and the configuration copy; every morning at 07:30 UTC a check that reads the bucket. Install it
once, as root, from the backend checkout; it needs `docker`, `curl` and `age` on the host (`apt-get install age`):

```bash
install -m 0750 deploy/backup/gsm-backup.sh /usr/local/sbin/gsm-backup
install -m 0600 deploy/backup/gsm-backup.conf.example /etc/gsm-backup.conf      # then fill it: ROOT, ALERT_EMAIL, HEARTBEAT_URL
cp deploy/backup/gsm-backup.service deploy/backup/gsm-backup.timer deploy/backup/gsm-backup-check.service deploy/backup/gsm-backup-check.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now gsm-backup.timer gsm-backup-check.timer
systemctl start gsm-backup.service && gsm-backup status      # the first run now, instead of waiting for the night
```

The automatic deploys keep `/usr/local/sbin/gsm-backup` current (section 8); they do not touch the units. On a host without systemd,
two cron lines do the same: `15 1 * * * /usr/local/sbin/gsm-backup run` and `30 7 * * * /usr/local/sbin/gsm-backup check`.

```bash
gsm-backup status                  # last run, last success, last drill, what the bucket holds, the timers' next times
gsm-backup check                   # what the morning timer runs: reads the bucket now
gsm-backup drill <key file>        # the monthly restore drill (below)
journalctl -u gsm-backup -n 50     # what the nightly runs said
ls /var/lib/gsm-backup/log/        # one log per run (the 60 newest stay)
```

`run` builds the backup image of the checkout, then runs `pg-backup.sh`, `files-mirror.sh` and the configuration copy; a step that fails
does not stop the next ones, and a second run while one is going on stops at once (exit code 75; a lock that cannot be taken for any
other reason is an error). A run that is stopped (a shutdown, `systemctl stop gsm-backup`, Ctrl-C) sends one alert naming the step it
was in; from its start until its end, `/var/lib/gsm-backup/last-run` says `failed_steps=interrupted`, so even a run killed without a
chance to speak is reported by the next check. Each script prints one JSON line per step
and exits non-zero on any failure (an empty or missing upload fails the run, and so does a listing of the offsite copy that fails: the
files mirror never takes an unreadable target for an empty one and copies everything again; only a missing `files-age/` folder on the very
first run counts as empty). `check` fails when the bucket cannot be listed, holds no daily dump, or its newest dump is older than
`MAX_AGE_HOURS` (26, by the UTC stamp in the dump's name), dated more than an hour in the future (check the server's clock) or empty, or
when the last run failed or was interrupted (a run that is still going on is left alone): it reads the bucket, not a note of the server.
It also removes a copy of the private key left at `/var/lib/gsm-backup/age.key.restore` outside a drill, and reports it.

**Alerts.** Each failed night and each failed check sends one plain-text mail to `ALERT_EMAIL` (in `/etc/gsm-backup.conf`) through the
application's own SMTP account (`MAIL_SMTP_URL` and `MAIL_FROM` of `.env.production`), with the subject `[backup] <host name>: ...`,
and writes one line in the journal. The check also reminds, without failing, when no restore drill was recorded for `DRILL_EVERY_DAYS`
(35). A mail that cannot be sent is a line in the log. A server that is down sends no mail: set `HEARTBEAT_URL` to a monitor outside the
server (any service that expects a call every night and warns when one is missing); it is called after every night that succeeded.
Try a script without doing anything: `gsmc run --rm -e BACKUP_DRY_RUN=1 backup pg-backup.sh` prints the commands.

**The configuration copy.** Every night `run` packs `deploy/.env`, `.env.production`, `/etc/gsm-backup.conf`, `/etc/gsm-deploy.conf`
and the folder `server/` next to the checkouts (each when it exists, a symbolic link with its content; `CONFIG_PATHS` of the settings
file replaces the list), encrypts
the archive **on the host** with `age` for `BACKUP_AGE_RECIPIENT`, and stores it as `config/gsm-config-<UTC stamp>.tar.gz.age`. The
backup container receives only the encrypted file and refuses anything that is not an age file. A restored database needs the
`ENCRYPTION_KEYS`, `LOOKUP_HASH_KEY` and `TOKEN_PEPPER` of the same installation: this copy holds them. To open one, on your own
computer, into a new folder (any rclone remote with a key that may read the bucket):

```bash
rclone lsf <remote>:<bucket>/config/          # the copies; the newest is last
mkdir restored-config
rclone cat <remote>:<bucket>/config/gsm-config-<UTC stamp>.tar.gz.age | age -d -i gsm-backup.agekey | tar -xz -C restored-config
```

The files keep their paths under the new folder (for example `restored-config/opt/gsm/backend/.env.production`). Remove the folder when
you are done: it holds every secret of the server in plain text.

**Purge after an erasure or a retention run** (monthly, and within the deadline of an erasure request). The nightly copy never deletes, so the
encrypted copy of a file that no longer exists at the source stays until this runs. Run it by hand with the purge key, which never stays on the
server, exported from a prompt, dry run first:

```bash
read -rs BACKUP_PURGE_S3_SECRET_ACCESS_KEY; export BACKUP_PURGE_S3_SECRET_ACCESS_KEY
export BACKUP_PURGE_S3_ACCESS_KEY_ID=<the purge key id>
gsmc run --rm -e BACKUP_DRY_RUN=1 -e BACKUP_PURGE_S3_ACCESS_KEY_ID -e BACKUP_PURGE_S3_SECRET_ACCESS_KEY backup files-purge.sh   # lists what it would delete
gsmc run --rm -e BACKUP_PURGE_S3_ACCESS_KEY_ID -e BACKUP_PURGE_S3_SECRET_ACCESS_KEY backup files-purge.sh
```

It deletes only the copies whose object is gone from the application's bucket, and refuses to run when the listing of that bucket is empty. With
versioning on, the old versions of a deleted copy disappear when the noncurrent-version rule expires them (30 days): say this limit in the
privacy notice. On R2 there are no old versions, so a purged copy is gone at once; switch the lock rule `lock-files` off first and put it
back afterwards ("The purge on R2" above). If an older release left a plaintext `files/` prefix offsite, remove it once with the purge key (`rclone purge`).

**Restore a file** from the encrypted copy (the age key as in the restore below; the application's own MinIO user writes it back):

```bash
set -a; . deploy/.env; set +a
gsmc run --rm -e S3_ACCESS_KEY_ID="$MINIO_APP_USER" -e S3_SECRET_ACCESS_KEY="$MINIO_APP_PASSWORD" -v "$PWD/age.key.restore:/age.key:ro" backup bash -c \
  '. /opt/backup/lib.sh; setup_backup_remote; setup_files_remote; rclone cat "backup:$BACKUP_BUCKET/files-age/<key>.age" | age --decrypt -i /age.key | rclone rcat "files:$S3_BUCKET/<key>"'
```

**Restore into a new, empty database** (never over the live one; the script refuses a database that already has tables unless you
pass `--force`, it has no default target, and it refuses a target that connects as a superuser unless you pass `--as-superuser`). Restore as
the owner of a database made for the purpose: a dump's statements run with the rights of the restoring role, so a dump that was tampered
with can do no more than that role can. Use `--as-superuser` only for a dump you made yourself and checked by name and size against
`gsm-backup status` and the run logs in `/var/lib/gsm-backup/log/`.

The backup image runs as uid 10001, and `age-keygen` writes the key file readable by its owner only (mode 0600), so the container
cannot read your copy. Give it its own copy for the restore and remove it afterwards:

```bash
sudo install -m 0400 -o 10001 -g 10001 gsm-backup.agekey ./age.key.restore
gsmc exec postgres psql -U gsm -d gsm -c "create role gsm_restored login password '<a new password>' nosuperuser nocreatedb nocreaterole" -c 'create database gsm_restored owner gsm_restored'
gsmc run --rm -v "$PWD/age.key.restore:/age.key:ro" backup pg-restore.sh \
  db/daily/gsm-<UTC stamp>.dump.age "postgres://gsm_restored:<that password>@postgres:5432/gsm_restored" --identity /age.key
sudo shred -u ./age.key.restore
```

To go live on the restored copy: stop `api` and `worker`, rename the databases (`gsmc exec postgres psql -U gsm -d postgres -c 'alter database gsm
rename to gsm_old' -c 'alter database gsm_restored rename to gsm'`), hand the restored objects to the owner role (`gsmc exec postgres psql -U gsm -d gsm
-c 'reassign owned by gsm_restored to gsm'`, then drop the role), run `gsmc run --rm migrate` (it sets the application role's privileges on the
restored tables), start `api` and `worker`, and check. No file of configuration changes.

**Monthly restore drill** (do it on the first working day of the month, and once before go-live): it restores the newest daily dump, as a
temporary role that is not a superuser, into a scratch database that role owns next to the live one, checks that the ledger lines sum to
zero and that the migrations match the code, prints the row counts and drops the scratch database and the role. It needs the owner role (it
creates the role). The role's password is made for the run and never printed. A dump object that needs a superuser fails the drill with its name
(`pg_restore --exit-on-error`): the first real drill shows whether the dump has any.

```bash
sudo gsm-backup drill /path/to/gsm-backup.agekey      # the key from your offline copy, for example a USB stick
```

It copies the key to `/var/lib/gsm-backup/age.key.restore` (mode 0400, owned by uid 10001, the container's user, which cannot read your
own copy), runs `restore-drill.sh` with it and removes the copy afterwards (`shred -u`), on a pass, on a failure and on Ctrl-C. One drill
runs at a time, and the morning check leaves the copy alone while a drill runs (any other copy it finds, it removes). A pass is
written to `/var/lib/gsm-backup/last-drill`, which the morning check reads; the exit code is the drill's, and its output is kept in
`/var/lib/gsm-backup/log/`. Without the host script, the same by hand:

```bash
sudo install -m 0400 -o 10001 -g 10001 gsm-backup.agekey ./age.key.restore
gsmc run --rm -v "$PWD/age.key.restore:/age.key:ro" backup restore-drill.sh --identity /age.key
sudo shred -u ./age.key.restore
```

A pass ends with `restore drill passed with gsm-<stamp>.dump.age` and exit code 0, after `ledger_entries sum to zero`, `migrations match`
(or a warning that a migration was applied after the dump: fine) and the counts of `orders`, `clients` and `ledger_transactions`.
Anything else is a failed drill: find out why before the next night. Write the date, the dump name and the counts in your own log.
The private key only has to be on the machine for the minute the drill runs.

## 5. Key custody

| Secret | What a change or a loss breaks | Rule |
| --- | --- | --- |
| `ENCRYPTION_KEYS` | values sealed by a key that is gone cannot be read: TOTP secrets (staff and merchants enrol 2FA again), supplier and gateway credentials and webhook secrets (they stop until typed in again), stored IMEIs and inventory codes, and the copies of the shop's links (mails and account pages can no longer show those links; the links themselves keep working) | two offline copies, two people, with the backup key; never lose it, never change an existing key; add keys as below |
| `age` private key | no backup can be read | two offline copies, two people; never on the server except during a drill |
| the configuration copy (`config/` of the offsite bucket, decision 059) | it holds every secret of the server (`ENCRYPTION_KEYS`, `TOKEN_PEPPER`, `LOOKUP_HASH_KEY`, the passwords, the bucket key, the mail account), sealed for the backups' age key: whoever holds that private key and the bucket holds them all, and without the key the copy cannot be read | the age private key is kept like `ENCRYPTION_KEYS`; the offline copy of `ENCRYPTION_KEYS` stays too, so losing one key does not take the other with it. After a leak, the copies of the past 35 days still hold the old secrets: change the secrets themselves |
| the KMS key (decision 095) | no sealed line of `.env.production` can be opened: no process starts until those lines carry plain values again | never schedule its deletion while a sealed line exists; the plaintext of every sealed secret is kept offline, encrypted for the backups' age key, with the offline copies of that key and never in the offsite bucket |
| `KMS_ACCESS_KEY_ID`, `KMS_SECRET_ACCESS_KEY` | the same, until a new access key is set | make a new access key for the server's identity in IAM, set both lines, restart, delete the old access key |
| `TOKEN_PEPPER` | everybody is signed out; every API key and every open sign-in, reset and invitation link stops working; the cache is emptied too (every entry becomes a miss, decision 055) | change only as a planned operation; every API and worker process must have the same value |
| `LOOKUP_HASH_KEY` | every stored lookup stops matching: blocked e-mails, cards and IMEIs pass the blocklist again, the duplicate checks of inventory codes and open orders forget what they knew, unsubscribe links in sent mails stop working, Idempotency-Key replays of the last 7 days change, and every checkout, tracking and ticket link stops working | never change it (production refuses to start with a different key); on an installation that has data it equals the `TOKEN_PEPPER` the data was made with (section 3) |
| `CSRF_SECRET` | forms that are open fail once and are sent again | any time |
| `TELEGRAM_BOT_TOKEN` | the Telegram message of an alert fails until the new token is set (the email of the alert still goes) | change it at BotFather and in `.env.production` together, then restart api and worker |
| `TURNSTILE_SECRET_KEY` | the shop's protected forms refuse visitors until the site key and the secret belong to one widget | change both together |
| `MAIL_SMTP_URL` credentials | mails fail and are retried until the right ones are set | change at the provider and in `.env.production` together |
| `FX_API_KEY` | the hourly rate refresh fails; stored rates stay | any time |
| `SENTRY_DSN` | errors go to the new project (or nowhere) | any time |
| `METRICS_TOKEN` | Prometheus cannot scrape until `deploy/secrets/metrics_token` has the same value | change both together |
| `POSTGRES_PASSWORD` (the owner role `gsm`) | `migrate`, `setup` and the backups are locked out | change it inside Postgres first (`gsmc exec postgres psql -U gsm -d gsm`, then `\password gsm`), then in `deploy/.env`; the stored password of an existing database does not follow the variable |
| the application role's password (`DATABASE_URL` of `.env.production`) | the API and the worker cannot connect | change it in `DATABASE_URL`, run `gsmc run --rm migrate` (it sets the new password on the role), then restart `api` and `worker` |
| `REDIS_QUEUE_PASSWORD`, `REDIS_CACHE_PASSWORD` (`deploy/.env`) | the API and the worker cannot reach Redis until both files agree | change it in `deploy/.env` and in the matching URL of `.env.production` together, then recreate the Redis service, `api` and `worker` |
| `MINIO_ROOT_*` (`deploy/.env`) | the MinIO containers and `minio-admin` | change it in `deploy/.env`, recreate `minio`; the application's and the backups' users are separate and unaffected |
| `MINIO_APP_*`, `MINIO_BACKUP_*` | file uploads and downloads fail (the API shows storage down), or the file copy of the backups fails | change them with `minio-admin admin user add` (section 2, step 3) and in the files that hold them (`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` of `.env.production`; `deploy/.env`), then recreate `api` and `worker` |
| the backup purge key (offsite bucket) | the purge cannot delete | held offline by two people; it never stays on the server (section 4) |
| `TYPESENSE_BOOTSTRAP_KEY`, `TYPESENSE_INDEXER_KEY`, `TYPESENSE_SEARCH_KEY` (`deploy/.env`) | the shop search falls back to the database search (nothing is lost: the index is derived data) | the bootstrap key stays with the `typesense` container and with you; the worker holds only the indexer key and the API only the search key. After a change or a lost volume run `scripts/search-keys.ts` again (section 6) |

**Adding an encryption key without losing the old one:** `ENCRYPTION_KEYS` is a list, `k1:<key>,k2:<key>`. Make the new key
(`openssl rand -base64 32`), append it with a new id, set `ENCRYPTION_ACTIVE_KID=k2`, then `gsmc up -d api worker`: new values are written under
`k2`, old ones stay readable under their own id (decision 019). No job re-encrypts stored values on its own (decision 054); the
operator moves them with one pass (decision 096): `gsmc run --rm migrate bun scripts/keyring-reencrypt.ts` opens every stored value and
prints the counts by key id, and writes nothing. Make a backup (`sudo gsm-backup run`), then run it again with `--apply`: in one
transaction every value of an older key is re-encrypted under the active one and opened again, or nothing changes. No restart is
needed. Keep `k1` in the list afterwards for as long as a backup made before the pass may have to be restored.
After a suspected leak, change the secrets themselves (supplier and gateway keys, webhook secrets, 2FA
enrolment): entering them again seals them with the active key. The twelve encrypted columns are listed by `rg "_AAD = '" src` and
`CAPABILITY_TOKEN_COLUMNS` (`src/infra/crypto/capability-token-vault.ts`). The pass without `--apply` lists them from the database. Keep a copy of the new list offline before you restart.

## 6. Logs, health, metrics and Sentry

- **Logs** are JSON lines on stdout (decision 012): `gsmc logs -f api worker caddy`. Every line of a request has its request id, which is
  also the `X-Request-Id` the client got; give it to whoever reads the log. Secrets are redacted and e-mail, phone and IMEI masked at any
  depth of a log line; a database failure is logged as its SQLSTATE, table, constraint and a fixed sentence, never the statement or its
  values (decision 054). Caddy's access log replaces link tokens, searches and IMEIs, and the signature and
  file-name parameters of a signed file link, in the address and the Referer, and leaves out credential headers and the answer's
  Content-Disposition, which names a downloaded file. Docker keeps at most 5 × 20 MB of logs per container (the compose file sets the
  `local` log driver for every service, decision 055); a rotation in `/etc/docker/daemon.json` (`{"log-driver":"local","log-opts":{"max-size":"20m","max-file":"5"}}`)
  is still useful for any other container on the host.
- **Health:** `GET /health` always answers 200 with `ok`, `degraded` or `down` and the checks; `GET /health?strict=1` answers 503 when
  Postgres is down (this is what the container healthcheck calls). The answer comes from a check at most 3 seconds old, one check at a time
  per API process (decision 053), so a probe, however often it is called, costs the dependencies one check every 3 seconds; `?strict=1` reads the
  same check and only changes the status code. The System health pages of the console show the same and more.
- **Metrics:** `/metrics` of the API and the worker (port 9464) need `Authorization: Bearer <METRICS_TOKEN>` and are reachable only inside
  the compose network. Prometheus scrapes both every 15 s; nothing is published. To look at one by hand:
  `gsmc exec api bun -e "console.log(await (await fetch('http://127.0.0.1:3000/metrics', {headers: {authorization: 'Bearer ' + process.env.METRICS_TOKEN}})).text())"`.
- **Sentry** is off until you set `SENTRY_DSN` in `.env.production` (a project of your own Sentry account) and run `gsmc up -d api worker`.
  It then receives only unexpected server errors (an unhandled 5xx of the API) and jobs that failed for good, with the stack, the route, the
  request id and the queue and job name. It does not receive request bodies, headers, cookies, users, breadcrumbs, the host name, or
  e-mail addresses and long digit runs inside messages; database failures arrive as their SQLSTATE and table, never the statement. To turn
  it off, remove the line and restart: with no DSN the SDK is never started.
- **Telegram bot (optional, for alerts only):** set `TELEGRAM_BOT_TOKEN` and `ALERTS_TELEGRAM_CHAT_ID` in `.env.production` and restart api and
  worker. The bot only sends: the Telegram message of an alert and of the hourly shop-price message go to that chat. Merchants cannot link a chat
  and the bot has no webhook (retired with decision 062: there is nothing to register).

**If the queue Redis loses its data** (a lost volume, a `FLUSHALL`, a crash that loses the last second of the append-only file; decision 044):
restart the worker (`gsmc restart worker`): it writes its schedules only when it starts. Then these come back by themselves: outbox events
not yet handed over (still in Postgres); supplier sends (the dispatch sweep asks again, within about 6 minutes, for orders whose request was
lost, and moves orders whose send was in flight to Needs attention after the supplier's timeout plus 2 minutes; nothing is sent twice; an
order that waited more than 24 hours, or was asked for 3 times, goes to Needs attention); status polls of sent orders (the poll tick); queued
notifications (`notification_reconcile` adds their send again once they waited 30 minutes); scheduled campaigns; the search index (its
reconcile, within 15 minutes); storefront receipts (made at their first download); every scheduled job; and (decision 055) within about 15
minutes, through `lost_work_reconcile`: storefront refunds waiting for their gateway call, bulk publish runs (preparation, apply, switch) and Quick add runs. These do not come back by themselves: mails sent by a job of
their own that had not run yet (sign-in and password links, invitations, ticket mails: the person asks
again), event notifications whose planning job had not run yet (no notification row exists), a
waiting price change scan (the next price change asks for one), the one-time category name clean-up of migration 0046, the Quick add
hand-over to the bulk publish (the Quick add progress offers to prepare the preview by hand), and the failed jobs kept for staff (the
failed list is empty afterwards).
A refund asked for three times without an answer, or whose send started more than 20 hours ago, is failed with the note "...check the
payment at the gateway before you send it again": check the payment at the gateway before you press retry (the retry sends under the same
gateway key, so the gateway does not refund twice for one key). A publish or Quick add run asked for three times stays stalled: start it
again from the console. Note the affected orders, refunds and runs before you change anything.

**Database time limits** (decision 055). Every connection of the API and the worker carries three limits: a statement runs at most
`DATABASE_STATEMENT_TIMEOUT_MS` (default 15 s), waits for a lock at most `DATABASE_LOCK_TIMEOUT_MS` (5 s), and a transaction left idle is
ended after `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` (60 s); `0` means no limit. `deploy/compose.prod.yaml` gives the worker 300 s and 30 s
(its jobs read more per statement) and keeps its 60 s idle limit. The money reports, the client statement and the ledger reconcile raise
their own statement limit to 2 minutes (never lower). A request that hits a limit answers `503` with "The database took too long to answer.
Try again in a moment." and a warning line that names the SQLSTATE (`57014` statement, `55P03` lock, `25P03` idle transaction; `57P01` a
session ended by an administrator or a restart). When a report or a job keeps hitting a limit, raise the setting for that container (the
`environment` of the worker in the compose file, or `.env.production` for the API), not for every process, and say which query it was.

**Cache errors that mean something** (decision 055). `cache_errors_total{operation="mac"}` (an error line "Cache mac failed ... integrity
check") means an entry in the cache Redis was not written by this application with this `TOKEN_PEPPER`: tampering, or two processes with
different peppers. Check who can reach the cache Redis and that every API and worker has the same value. `operation="invalidate"` (an error
line "Cache invalidation failed for <family> after 3 attempts") means a delete that follows a security change (a revoke, a role change, a
suspension) did not reach Redis; the old entry lives until its TTL (60 s for sessions and keys, 300 s for roles) unless Redis comes back.
A short burst of `operation="decode"` right after this release is expected: entries of the previous release are read once as unreadable
and replaced.

**An order stays "being sent"** (decision 044). While the supplier is called, an order reads Pending in the console and staff actions on it
(reply, reject, send again, change supplier, refund approval) answer 409 with "This order is being sent to its supplier right now: wait for the
supplier's answer"; that is normal for as long as the supplier's timeout, plus about 2 minutes, and a merchant cannot cancel it. If it lasts
longer than that, the maintenance queue is not running the `dispatch_sweep` job (a worker that is down, or one that lost its schedules): look at
System health and at the worker's logs, then start or restart the worker (`gsmc restart worker`; it writes its schedules when it starts).
Within a minute the sweep moves the order to Needs attention with "A send was started but its answer was not recorded"; nothing is sent again by itself. Open the order,
check it with the supplier, then fetch its result or send it again (when the supplier accepted it under a reference, the order timeline has
a line that names it). A merchant cannot cancel an order that was sent once, even when it reads Pending again; staff cancel it by rejecting it.

**Retail prices that follow a rule** (feature 31, decision 040). The worker moves them when the cost, the floor or a rule changes, at most once a
minute and at least once an hour, and lists every move and every proposal under Catalog, Settings, Shop price rules. Once an hour at most it sends the counts to
the ops recipients: `ALERTS_EMAIL_TO` for the email and `ALERTS_TELEGRAM_CHAT_ID` for Telegram. Without them the message is recorded as failed in the
notification log with the reason, and the list in the console is the only notice.

**Exchange rates** (decision 049). The worker refreshes them every hour. A provider rate that moved more than
`fx.max_refresh_move_percent` (default 20) from the stored one is not used: the old rate stays, the currency shows as stale on the Currencies
page and in the dashboard, the shop stops offering it (buyers see USD), and the refresh logs an error (and reports it to Sentry when it is on),
once per hold. Check the rate; if the move is real, enter the new rate on the Currencies page: the currency is offered again at once. A rate
older than `fx.max_rate_age_hours` (default 48) is not offered either; a shop that keeps rates by hand (`FX_PROVIDER=manual`) confirms them
at least that often or raises the setting (`PATCH /admin/settings`, 1 to 720 hours). A checkout keeps the rate it locked. The held rate's
line in the refresh answer (`failed`) names the provider's rate, the stored rate, the move judged and the bound. `fx.max_refresh_move_percent`,
`fx.max_rate_age_hours`, `wallet.customer.adjust_approval_limit` and `wallet.receipt_approval_limit` are changed by an Owner only; another
staff member with `settings:update` gets 403.

**Manual money limits** (decision 049). A staff member's credits within 24 hours, per kind of wallet, and any single debit, are capped by
the approval limit (`wallet.adjust_approval_limit` for the merchant wallet, `wallet.customer.adjust_approval_limit` for the store balance); above it only an
Owner adjusts. The parts by which a staff member raises merchant credit limits (also at an invitation) count in the same merchant sum. A
credit limit above the merchant limit, and approving the payment of an invoice one issued oneself, also need an Owner. What one staff
member credits by approving transfer receipts on top-ups within 24 hours is capped by `wallet.receipt_approval_limit` (default $10,000);
above it an Owner approves.
A merchant holds at most five unpaid top-up invoices younger than 24 hours or with a receipt in review, and five receipts in review.

**One receipt, one payment** (decision 049). A receipt file, or a copy with the same content, backs one pending or approved top-up. If the
migration of decision 049 stops on this rule it names the files (the statement of the release note lists the same ones before you migrate):
for each, look at the payments in the console (Finance, Payments) and decide which of them the transfer backs.

- A pending payment that the transfer does not back is rejected in the console, with a reason. A rejected payment releases its receipt.
- If the transfer backs the pending payment and not an approved one, take back the approved credit with a debit adjustment, clear the
  approved payment's link as shown below, then approve the pending payment.
- If two payments are approved, check the bank statement and take back what was credited twice with a debit adjustment. Then, for the
  payment that loses the link, first write the file id into its review note, and only then clear its `receipt_file_id`:

  ```bash
  gsmc exec postgres psql -U gsm -d gsm -c "update payments set review_note = concat_ws(' ', nullif(review_note, ''), 'Receipt file <file id> was also attached to payment <other payment id>; the link was removed at the release of decision 049.') where id = <payment id>;"
  gsmc exec postgres psql -U gsm -d gsm -c "update payments set receipt_file_id = null where id = <payment id> and receipt_file_id = <file id> and review_note like '%Receipt file <file id> was%';"
  ```

  Each command must answer `UPDATE 1`. If the second answers `UPDATE 0`, the note is missing: do not clear the link. A proof is never
  removed from an approved payment without that note, because the note is what keeps the trail of what backed the credit.

Then migrate again.

**Storefront payments held for staff** (decision 048). A storefront confirmation that cannot pay its checkout is held: the gateway's record
does not say paid, says another amount, currency or checkout, the event does not state its amount or currency, the checkout cannot be found,
the gateway reference belongs to another payment, or the record could not be read for 24 hours. Nothing is booked for it. When money arrived
and the gateway can refund (a card method with refunds switched on), the whole amount is sent back at once by the refund job; that return is a
refund without an order, so the Refunds page does not list it and a failed one cannot be retried from the console. Every held payment whose
money is not back is listed under System health, Integrity, "Every confirmed payment has an entry" (with its gateway reference), and raises the
`ledger.mismatch_count` alert when such a rule exists: nightly at 02:30 UTC, or at once with "Run now". What to do: find the reference in the
gateway's dashboard and pay the money back there (or confirm that none arrived), then close the payment with
`POST /admin/held-payments/:id/close`, outcome `returned` or `not_received` and a note (the console gets a screen later). A payment whose
gateway record showed its money received (another amount or currency, no checkout, money refunded or disputed since) can only be closed
`returned`: `not_received` answers `409` ("The gateway's record shows this payment was received: send it back, then close it as
returned."). A payment held with "The gateway's record shows this payment was refunded in full after it was made." or "The gateway's record
shows this payment is disputed." had its money go back or contested at the gateway, and nothing is sent back from here: check the gateway's
dashboard, then close it `returned` with a note of what the gateway did (for a dispute, once it is decided). A payment held with "The
gateway's record shows part of this payment was refunded after it was made." still has the rest of its money at the gateway, and nothing is
sent back from here either: pay back what is left at the gateway's dashboard first, and only then close it `returned`, with a note of what
was paid back. A payment held before this rule accepts both outcomes. A payment held
with "The gateway's record of this payment belongs to another checkout." received nothing of its own: the money is that other checkout's,
which captures it with its own confirmation, so close it `not_received` and pay nothing back. An automatic return the gateway fails after it
had completed is failed again, and its payment is listed again: pay it back at the gateway's dashboard, then close it `returned`. The gateway's fee
of a returned payment is not booked. A gateway that cannot be reached makes storefront confirmations wait: its delivery log shows 502 answers,
and they are captured when the gateway delivers again; a confirmation that still cannot be checked after 24 hours is held. A payment made more
than 30 minutes after its checkout's price lock ended is refunded at once, or waits in the risk queue when its method cannot refund.

**Card top-ups checked against the gateway's record** (decision 048). Before a card top-up credits itself, the job reads the gateway's
record of the payment: it must say paid, show the invoice's amount and currency as received, show nothing refunded or disputed since and,
when it states the reference of its checkout, name this invoice. Otherwise the top-up waits on the Payments page for review with a note
that starts "The gateway's record ...": look the payment up in the gateway's dashboard, approve it only when the gateway holds the
invoice's amount for this invoice, else reject it and settle what really arrived by hand. A gateway that cannot be reached still only delays
the credit.

**Refunds of a charged-back payment** (decision 048). When a dispute is lost (the gateway's event, or staff accepting the loss), the
refunds of the payment that the gateway has not paid (a request, a refund waiting to be sent, one that failed) are closed (`rejected`,
"Not sent: the payment was charged back.") and their journals are reversed: the card network already gave the money back. A refund whose
last send got no answer (a timeout or an error at the gateway: it shows `failed`, and the gateway may still have made it) is closed and
reversed with the others. So when a chargeback is booked, check the gateway's dashboard for each such refund of the payment (the order's
timeline shows its failed send): if the gateway made it, the buyer got the money back twice while the books show it leaving once. A refund
the gateway completed before stays, and the books then show both, as the gateway paid both. A refund the gateway had taken and not answered
yet stays `processing` until it answers; if it then completes, look the payment up in the gateway's dashboard.

**A confirmation for a closed top-up invoice** (decision 048). A top-up confirmation for an invoice that is already paid or void is recorded on
the Payments page for review and is never credited: refund it at the gateway or adjust the wallet by hand, then reject it. The reason typed when
rejecting is mailed to the customer, and a void top-up then shows as rejected.

**One order per checkout session** (decision 048). The migration of feature 38 stops when two orders share a checkout session and names the
sessions. For each one: keep the order that `checkout_sessions.order_id` names, refund or reject the other order from the console, take a
backup, set that order's `checkout_session_id` to `NULL` (one `UPDATE orders set checkout_session_id = null where id = <id>` per order),
then run the migration again.

**Search engine** (feature 29, decision 038). The English search of the shop header and the results page runs on one Typesense node
(`typesense` in `deploy/compose.prod.yaml`, pinned by digest, on the internal `data` network only: no published port, no Caddy route, never
reachable from a browser). Postgres is the truth; the index holds only public, English, price-free documents and can be rebuilt at any
moment. A prices or stock change shows at once because the API reads them from Postgres on every request; an edit of a service,
listing, category or stock reaches the index within about 5 seconds (outbox, queue `search-index`), and anything missed within 15
minutes (the reconcile). When the engine is off, down or has no index yet, the shop answers from the database search, says so, and
nothing fails.

- **Secrets** (`deploy/.env`): `TYPESENSE_BOOTSTRAP_KEY` (the node's own key), `TYPESENSE_INDEXER_KEY` (worker only) and
  `TYPESENSE_SEARCH_KEY` (API only: `documents:search`, `aliases:get`, `collections:get`). Both app keys are limited to the names of
  this environment (`TYPESENSE_PREFIX`, `gsm_production_`). Typesense scopes **collections** by key but not the global synonym and
  curation sets: the indexer key could write any set on the node. Accepted: production runs one node per environment, only our code holds
  the keys, and sets are named by prefix.
- **After a volume wipe, an image upgrade or a changed key**, before `api` and `worker` start (or restart them afterwards): run
  `set -a; . deploy/.env; set +a; gsmc run --rm -e TYPESENSE_BOOTSTRAP_KEY -e TYPESENSE_INDEXER_KEY -e TYPESENSE_SEARCH_KEY -e TYPESENSE_PREFIX=gsm_production_ api bun scripts/search-keys.ts`.
  It is idempotent (lists the keys, keeps those that work, recreates those that differ or answer 401) and never prints a key. The worker's
  boot reconcile then finds no alias and rebuilds the index (a few minutes for 100 000 services); the shop uses the database search
  meanwhile. The data volume is not backed up: it is derived data.
- **Console:** Storefront, **Search**: the index status with **Rebuild index** (`storefront:publish`; a rebuild runs the nightly job now).
  Decision 068 retired the synonyms, pinned results, hidden terms, the report and the preview of the console: the five synonyms of
  migration 0033 stay, read only, and every rebuild pushes them whole. Staff never edit Typesense by hand. The first worker start of that
  release finds no alias of services schema version 2 and rebuilds by itself (the shop uses the database search meanwhile); the rebuild
  deletes the old curation set.
- **Kill switch:** `SEARCH_ENABLED=false` in `.env.production` and `gsmc up -d api worker`: every search is the database search and the
  sync jobs complete without calls. No deploy of code is needed to go back to today's behaviour. Removing Typesense is stopping the
  container and deleting `typesense-data`.
- **Memory and disk:** the container is limited by `mem_limit` (`TYPESENSE_MEM_LIMIT`, default 1.5 GB, about 100 000 services; a rebuild
  needs about twice the services part while two collections live). Writes stop when the disk Postgres shares reaches 85 %
  (`--disk-used-max-percentage 85`): `GET /health` of the engine then reports `OUT_OF_DISK` and System health shows `Search engine`
  degraded; searches still answer. `typesense_memory_allocated_bytes` (the worker's `/metrics`, read from the engine at every reconcile;
  the engine has no Prometheus endpoint) is the memory figure: the container's own system figures report the host, not the container.
- **Alerts to set** (rules for the Prometheus of your choice; the repository ships none): `typesense_memory_allocated_bytes` above 80 % of
  `TYPESENSE_MEM_LIMIT`; host disk use above 80 %; `rate(search_fallback_total[5m]) > 0` for 10 minutes (the shop is on the database
  search); `increase(search_auth_failures_total[15m]) > 0` (the keys are missing: run `scripts/search-keys.ts`);
  `search_stale_hits_total` growing fast (the index is behind: check the `search-index` queue); `search_sync_lag_seconds` p95 above 30 s.
- **Metrics:** API: `search_requests_total{route,engine}`, `search_engine_seconds{route}`, `search_fallback_total{reason}` (`timeout`,
  `error`, `not_ready`, `circuit_open`, `disabled`), `search_stale_hits_total`, `search_zero_results_total{route}`,
  `search_suggest_limited_total`, `search_terms_dropped_total`. Worker: `search_sync_documents_total{op}`, `search_sync_failures_total`,
  `search_sync_rejected_total`, `search_auth_failures_total`, `search_sync_lag_seconds`, `search_index_documents`,
  `search_index_last_rebuild_timestamp_seconds`, `search_index_last_reconcile_timestamp_seconds`.
- **Logs and privacy:** Caddy replaces the `q` parameter of the URI and the Referer with `q=[redacted]` in its access log (a typed
  query can be an IMEI, a phone number or an email address); the API logs the route template only; the search engine keeps no request log (its slow-request and slow-search logs are off
  because they record the typed query; engine latency is `search_engine_seconds`). The statistics keep per day and term
  the count of searches, of searches without results and an estimate of distinct visitors (a HyperLogLog over a hash that changes
  every day, never the address); a text with an `@`, a link, a `+` start or five digits in a row is never counted; rows older than 180
  days are deleted.
- **Rate limits:** the suggest route has its own budget (`search-suggest`, 1200 a minute per client address: a typing visitor sends a
  request every 150 ms); the results page and `GET /store/v1/services` keep `ip` (300). The shop's server must forward the visitor's
  address (`X-Forwarded-For`) on search reads, or every visitor shares the server's budget.

**Live connections** (decision 037). The signed-in storefront account, merchant portal and admin console each keep one server-sent
event stream open (`GET /store/v1/me/stream`, `/client/stream`, `/admin/stream`), so a notification appears at once instead of at
the next poll. The browser's tabs share one stream; the server allows 3 per session, 30 per client address and 5000 per API process,
refuses the newest one over a limit (`429`, or `503 UNAVAILABLE` for the process limit), re-checks every stream at least every
15 minutes and closes it when its session ends. A stream is one open descriptor in the API and two in Caddy, so `deploy/compose.prod.yaml`
raises `nofile` to 65536 for `caddy` and `api`; the Caddyfile leaves the stream paths out of compression and sets no
`flush_interval`. All keys are optional, in `.env.production`:

| Key | Default | What it does |
| --- | --- | --- |
| `REALTIME_ENABLED` | `true` | the kill switch (below) |
| `REALTIME_MAX_CONNECTIONS` | `5000` | open streams per API process (1 to 100000); the next one is `503 UNAVAILABLE` |
| `REALTIME_MAX_PER_SESSION` | `3` | open streams per session (1 to 50) |
| `REALTIME_MAX_PER_IP` | `30` | open streams per client address (1 to 100000); raise it for an office behind one address |
| `REALTIME_HEARTBEAT_SECONDS` | `15` | the `hb` event interval (5 to 25); keep it under 30, which is where a Next rewrite cuts a silent stream |
| `REALTIME_MAX_AGE_SECONDS` | `900` | a stream ends after this long plus 0 to 120 s, and its browser reconnects through the guard (60 to 3600) |

- **Kill switch:** set `REALTIME_ENABLED=false` in `.env.production` and run `gsmc up -d api`. Open streams end, every stream route
  answers `503 UNAVAILABLE` with `Retry-After: 30`, and the pages fall back to their 60-second poll. Nothing else changes (the
  polling routes never went away). Turn it back on the same way.
- **API restart or deploy:** every stream ends and every browser reconnects on its own after 2 to 5 seconds (its own back-off while
  Caddy answers 502), sends its last event id and gets what it missed (at most 50 items, otherwise it refetches its list).
  Nothing to do.
- **Metrics** (the API's `/metrics`; the worker only publishes): `realtime_connections{surface}` (open streams),
  `realtime_subscriber_up` (1 while this API process hears the doorbell channel; 0 means items reach open pages only at their
  next reconnect or 5-minute poll, and the hub sends a refetch to every stream when the subscriber returns),
  `realtime_connections_refused_total{surface,reason}` (`disabled`, `capacity`, `rate`, `session_cap`, `ip_cap`),
  `realtime_drops_total{reason}` (should stay at 0: `slow_consumer` and `write_error` are dropped streams), `realtime_delivery_seconds`
  (doorbell to write, under 1 s at p95) and, in both processes, `realtime_publish_failures_total{topic}` (the cache Redis refused a
  doorbell: nothing is lost, the pages catch up on their poll). Logs: one `stream closed` line per stream (viewer kind and id, session id,
  duration, number of frames, reason); the access log and the request histogram skip streams.
- **Check after a deploy:** open `/account` on the shop signed in, then
  `gsmc exec api bun -e "const t = await (await fetch('http://127.0.0.1:3000/metrics', {headers: {authorization: 'Bearer ' + process.env.METRICS_TOKEN}})).text(); console.log(t.split('\n').filter((l) => l.startsWith('realtime_connections') || l.startsWith('realtime_subscriber_up')).join('\n'))"`
  shows `realtime_connections{surface="store"} 1` and `realtime_subscriber_up 1`.
- **Load test:** `bash scripts/with-slot.sh bun run test:load:realtime` in a development checkout opens 2000 streams against a
  test app and prints the table that `src/infra/realtime/README.md` keeps. Never point it at the production stack.

### TLS to PostgreSQL (decision 094)

PostgreSQL takes connections from other containers over TLS only, and every client checks the server's certificate against the
installation's own authority and the name `postgres`.

- **The files** are `deploy/secrets/pg-tls/` on the server: `ca.crt` (what the clients trust), `server.crt` and `server.key` (the
  key belongs to uid 999 with mode 600). `deploy/postgres/make-tls.sh` makes them; the authority's own key is destroyed in the same
  run, so nothing has to be kept offline.
- **The rules** of who may connect are `deploy/postgres/pg_hba.conf`. After a change of that file:
  `gsmc exec postgres psql -U gsm -d gsm -c "select pg_reload_conf()"`.
- **Is every connection encrypted?**
  `gsmc exec postgres psql -U gsm -d gsm -Atc "select a.usename, a.application_name, s.ssl, s.version from pg_stat_ssl s join pg_stat_activity a using (pid) where a.client_addr is not null"`.
- **By hand on the server** nothing changes: `gsmc exec postgres psql -U gsm -d gsm` uses the socket inside the container.
- **When does the certificate end?** `openssl x509 -in deploy/secrets/pg-tls/server.crt -noout -enddate`. On that day every
  connection is refused. The API and the worker warn in their log from 60 days before it.
- **Renewal** (before the end date, or after a restore of the server on which the files are missing):
  `sudo deploy/postgres/make-tls.sh --renew`, then `gsmc up -d --force-recreate postgres api worker`. A few seconds without a
  database; the containers must be made again because each holds the file it started with.
- **"The server does not support SSL connections"** in the API's log: PostgreSQL runs without `ssl=on` (an old container): `gsmc up -d postgres`.
  **"unable to verify the first certificate"**: the client holds another authority than the one that signed the server's
  certificate, which is what a renewal without the `--force-recreate` leaves behind.

### Sealed settings (decision 095)

A line of `.env.production` may carry `kms:v1:<base64>` in place of a secret: a ciphertext that only the installation's key in AWS
KMS opens. The API, the worker, `db:migrate` and `setup` open such values at their start and keep the plaintext in memory only.
An installation without `KMS_KEY_ARN` and without a sealed line is unchanged.

- **What the server holds:** `KMS_KEY_ARN` (the key), `KMS_ACCESS_KEY_ID` and `KMS_SECRET_ACCESS_KEY` (an identity whose one
  permission is `kms:Decrypt` with that key, from the server's public address, with `service=gsm-backend` in the context). These
  three stay plain; they cannot be sealed. `MAIL_SMTP_URL` and `MAIL_FROM` stay plain too: the backup job reads them from the file.
- **Seal a secret.** It needs an identity that may encrypt with the key: the operator's, never the server's. Two ways, one result:
  - With the image's tool. Put the operator's access key in the shell without typing it into a command
    (`read -rs KMS_ACCESS_KEY_ID; read -rs KMS_SECRET_ACCESS_KEY; export KMS_ACCESS_KEY_ID KMS_SECRET_ACCESS_KEY`), then
    `read -rs v; printf '%s' "$v" | gsmc run --rm --no-deps -T -e KMS_ACCESS_KEY_ID -e KMS_SECRET_ACCESS_KEY migrate bun scripts/kms-seal.ts seal TOKEN_PEPPER; unset v`.
    Close that shell afterwards.
  - In the AWS console's CloudShell, with no access key anywhere: write the secret to a file without a line break at its end, then
    `aws kms encrypt --key-id <KMS_KEY_ARN> --plaintext fileb://secret.txt --encryption-context service=gsm-backend,variable=TOKEN_PEPPER --query CiphertextBlob --output text`.
    The sealed value is `kms:v1:` followed by that output. Delete the file.

  Put the value in `.env.production` as `TOKEN_PEPPER=kms:v1:...`. A value is sealed for one variable and opens as no other.
- **Check** that the server's own identity opens every sealed value, before any container is replaced:
  `gsmc run --rm --no-deps migrate bun scripts/kms-seal.ts check` prints the names it opened, never a value. Then run the
  configuration check of section 3 (step 5 of "Upgrades"), and only then `gsmc up -d api worker`.
- **A process that cannot reach KMS does not start**, and says which variable and why (`AccessDeniedException`: the identity's
  policy, or the server's address is no longer the one in it; `InvalidCiphertextException`: the value was sealed for another
  variable or is damaged; no answer within 10 s: the route to AWS). A process that is already running is not affected. A deploy
  stops at its first step, the migration job, and replaces nothing.
- **The way back** at any time: replace the sealed line by the plain value from the offline copy (section 5), then
  `gsmc up -d api worker`.
- **After a change of the server's public address:** change the address in the identity's policy (IAM, the inline policy of the
  server's identity, `aws:SourceIp`) before the next restart. `curl -4 https://checkip.amazonaws.com` on the server prints the
  address AWS sees.
- **"is still sealed"** in a configuration error: the entry point that printed it did not open the settings (a new script of the
  image must call `unsealProcessEnvOrExit` before `loadConfigOrExit`).
- **Who called the key, and from where:** the account's CloudTrail event history lists every `Decrypt` (one per sealed value at
  each start of a process) for 90 days.

### Sign-in protections (decision 052)

- **A locked email.** Ten failed passwords for one email (from any networks; a success in between does not cancel them) lock it for
  15 minutes on its side (the console, or the shop for every account): the sign-in answers `429` "Too many failed attempts.
  Try again later." with `Retry-After`. A network the account signed in from before (the same IPv4 /24 or IPv6 /64 as one of its stored
  sessions) can still sign in, with five attempts per 15 minutes shared by every address of that network while the lock runs (the
  sixth gets the same `429`). Otherwise the person waits for the lock to end, or gets a new password, which lifts the lock at once:
  an account of the retail rank can use the emailed sign-in link or a reset link; an account of a merchant rank a reset link (changing the password while signed in does not lift
  the shop lock: a password chosen without the emailed link proves no mailbox); staff ask an Owner (or a member allowed to act on them) for a password link
  or a temporary password. The API log has one `Sign-in refused (staff|shop): the email is locked` line per refusal, with the address and without the email.
- **Temporary passwords expire after 72 hours** (staff and accounts of every rank): after that the sign-in refuses them like a wrong
  password; set a new one from the console.
- **The cache Redis holds the counters.** While it is down, the authenticator code step (staff and accounts with 2FA) is refused
  (`429`, retry after 60 s), so nobody with 2FA can finish signing in until it is back; the other sign-in limits and the lock count in
  memory per API process, so do not run more than one API process without the cache Redis.
- **Mails a visitor asks for** (sign-in link, forgot password) are capped at five an hour per account and kind; a request beyond the cap
  answers as usual and sends nothing. Mails staff send have their own budget.
- **Two-step sign-in needs a confirmed email address.** Starting the setup or confirming it answers `409` ("Confirm your
  email address first; two-step sign-in can be switched on after that.") while the account's email is not confirmed: send the
  verification link first. An account without a password is told to choose one first (`409`, "Choose a password first."). Switching it off and signing in with a code are not affected.

### Public surface limits (decision 053)

- **Request time bounds.** Two settings in `.env.production`, both optional (the defaults are safe): `HTTP_HEADERS_TIMEOUT_MS` (default 20000, 100 to
  120000: the headers of a request must arrive within it, so a connection that sends half a request line and stops is closed) and
  `HTTP_REQUEST_TIMEOUT_MS` (default 600000, 1000 to 3600000: the whole request, body included; a 25 MiB upload finishes at about 0.35 Mbit/s, so a
  slower line is cut). The boot refuses a headers bound that is not shorter than the request bound. Neither bound cuts a live stream or a long
  download: they end with the request, and the response only writes. There is no setting for the silence of a connection, because Bun resets that timer
  only on bytes that come in, so it would cut every live stream at its bound. To allow slower uploads raise `HTTP_REQUEST_TIMEOUT_MS` and run
  `gsmc up -d api`; Caddy's own timeouts are separate. A request cut by a bound is closed or answered `408` without a handler running.
- **Kept for a limited time.** Supplier call logs are deleted after 90 days (the daily job `supplier_log_retention` at 04:50 UTC). Stored files that no record references are
  deleted 7 days after they were stored (daily job `upload_janitor` at 04:30 UTC), so an upload that nobody used is gone within a week. Every run is in the jobs
  list of the console (`GET /admin/system/jobs`) with its counts.
- **Upload quotas** (decision 064: they follow the rank kind of the account that uploads, not the route, and no status waits for approval any more). An account of a merchant rank uploads at most 500 files (5 GiB) in 24 hours; an account of any other rank
  30 files (100 MiB) in 24 hours, receipts and ticket files together; one ticket link 20 files (50 MiB) in 24 hours. Over a bound the upload is
  `422` on `file` with the code `quota`. Generated documents (invoices, receipts) and staff uploads never count. The numbers are constants in
  `src/modules/platform/files/upload-quota.ts`: a merchant who needs more is a code change today.
- **Incoming webhooks and failed sessions.** Every request under `/webhooks` is counted per client address (600 a minute, limiter `webhook-intake`) before the
  route reads anything; a refused sender retries. A session cookie that names no live session, and an API key that does not exist, cost one point of a budget of the
  client address (300 a minute, per audience); once it is used up the address is answered `429` until the minute ends, and a multipart body of an upload route is read only
  with a live session. A bulk placement (Dhru `placeimeiorderbulk`) costs one point of the key's per-minute limit per item, at most the
  whole limit.
- Nothing new has to be set before go-live: the defaults of this section are safe.

## 7. Owner checklists

**Mail domain** (without it customers and merchants never receive links)
- [ ] The domain of `MAIL_FROM` is verified at your SMTP provider.
- [ ] SPF, DKIM and DMARC records are published for it (the provider shows the exact records).
- [ ] `MAIL_SMTP_URL` and `MAIL_FROM` are set in `.env.production`. In production mail goes over TLS only: `smtps://`, or `smtp://` on a port that offers STARTTLS (a server that
      offers none cannot be used: every send fails and is retried).
- [ ] The server can reach the mail port. Many hosts close the outgoing ports 25, 465 and 587; use the other port your provider offers
      then (Resend: `smtps://` on 2465). Try the login from the worker before the first real mail:
      `gsmc exec worker bun -e "import n from 'nodemailer'; await n.createTransport(process.env.MAIL_SMTP_URL).verify(); console.log('ok')"`.
- [ ] A test mail reaches an address at another provider (use a password reset of a test account) and does not land in spam.

**DNS and TLS**
- [ ] The three names (`SHOP_HOST`, `API_HOST`, `FILES_HOST`) resolve to the server, and ports 80 and 443 are open. No DNS name points at the console.
- [ ] The console opens at `<CONSOLE_BASE_URL>` from a device of the private network and from no other device, and its allow-list is on (section 1, "The console on a private network").
- [ ] `https://<SHOP_HOST>` and `https://<API_HOST>` open with a valid certificate (Caddy needs a minute after the first start; `gsmc logs caddy` shows why when not), and `https://<FILES_HOST>/gsm-files/x` answers 404.

- [ ] Once a year: the database server's certificate is far from its end (section 6, "TLS to PostgreSQL").
- [ ] Once a year, and after any change of the server's address: `gsmc run --rm --no-deps migrate bun scripts/kms-seal.ts check` opens
      every sealed setting (section 6, "Sealed settings"), and the offline copy of the sealed secrets is where it should be.

**Provider accounts**
- [ ] Cloudflare Turnstile: a widget for `SHOP_HOST`; the secret in `TURNSTILE_SECRET_KEY`, the site key given to the storefront, which
      shows it on the shop forms and on the merchant sign-in and forgot-password forms (`TURNSTILE_MERCHANT_AUTH` is on by default in
      production, decision 052; `false` switches the merchant forms' check off).
- [ ] Exchange rates: an API key in `FX_API_KEY` (`FX_PROVIDER=openexchangerates`, required in production), or `FX_PROVIDER=manual` and the
  rates entered by hand at least every 48 hours (decision 049).
- [ ] Telegram bot for alerts (optional): `TELEGRAM_BOT_TOKEN` and `ALERTS_TELEGRAM_CHAT_ID` in `.env.production` (section 6).
- [ ] Object storage for backups on another provider, with versioning, an object lock and the lifecycle rules of section 4; two keys: the nightly one (list, read and
      write, never delete; in `deploy/.env`) and a purge key (may delete; kept offline); and the two key holders named. On Cloudflare R2: the rules of
      `r2-bucket-rules.sh` instead of versioning and a key that cannot delete (section 4, "With Cloudflare R2").
- [ ] A Sentry project (optional) and its DSN.
- [ ] The payment provider chosen by the owner (decision D-6) and its keys entered in the console, never in a file.
- [ ] The provider sends every checkout, refund and dispute event to `/webhooks/payments/<code>`, and refunds are switched on for the method
      (`supportsRefunds`) so a payment that cannot be used goes back by itself.
- [ ] The card API key can read PaymentIntents and Checkout Sessions, and the account's API version supports `expand[]=latest_charge`.
- [ ] An alert rule on `ledger.mismatch_count` above 0 exists (it also reports storefront payments held for staff; only the demo seed
      creates one).

**Before go-live**
- [ ] Every check of section 2.5 passed, including the client-address check.
- [ ] A backup ran and a restore drill passed (section 4), and the first-day-of-month copy is understood.
- [ ] The offsite bucket's rules are set and the nightly key cannot delete (try `rclone deletefile` with it: it must be refused).
- [ ] The application connects as `gsm_app` (not a superuser, not an owner: section 2.5), and `TRUST_PROXY` is the two fixed addresses.
- [ ] The files host answers a download from the console, and `grep -n CHANGE_ME deploy/.env .env.production` prints nothing.
- [ ] `ENCRYPTION_KEYS` and the backup private key exist offline in two places, with two people.
- [ ] `LOOKUP_HASH_KEY` is set (on an installation with data: the value of its `TOKEN_PEPPER`).
- [ ] `COOKIE_SECURE=true`, `REFERENCE_DOCS=staff`, the dev seed was never run on this database.
- [ ] `.env.production` has no `CORS_ORIGINS`, and the four base URLs are https (decision 045).
- [ ] Every country the shop sells to has a tax window in force (0 % "no tax" included): once any window exists, any other country is
      refused at checkout (decision 050).
- [ ] Every supplier address starts with https://, and suppliers.allowPlainHttp is not true (only an Owner can change it).
- [ ] `gsm-backup` and its two timers are installed (section 4); `gsm-backup check` sent its reminder to `ALERT_EMAIL` (no drill is recorded
      yet, so the mail arrives), passed the morning after the first night, and the monitor of `HEARTBEAT_URL` saw the nightly call.
- [ ] The host has disk space for the volumes (database, files, Prometheus) and for one dump at a time in the backup container (the compose file already limits the logs to 5 × 20 MB per container).

**Staff roles** (decision 046)
- [ ] Only people trusted like an Owner hold `*`; other admins hold what they need (they can give, and act on, only what they hold).
- [ ] The permissions in `src/modules/identity/README.md` ("Permissions that reach owner-level power") are given on purpose; an area
      wildcard such as `wallet:*` includes them.
- [ ] Second permissions of decision 047: `clients:security` or `customers:password` for email changes, `reports:read` for the order export, the read permission of each file kind (`clients:read`, `payments:read`, `disputes:read`, `orders:read`, `invoices:read`, `support:read`, `customers:privacy`);
      `customers:read` shows customers' full addresses.
- [ ] A second active Owner account on another role exists: it is what lets the last-Owner rule allow a change to the Owner role or to
      the other Owner's account, and it is the way back when one Owner is lost.
- [ ] The "owners keep access" rule looks at the addresses of an Owner's live sessions and last sign-in. Each Owner keeps a lasting allow
      rule (no expiry) for the address they sign in from, so a change by another admin that would refuse that address is turned away.

**Locked out of the console by an IP rule** (needs access to the server)
1. Turn the allow-list restriction off:
   `gsmc exec postgres psql -U gsm -d gsm -c "update settings set value = 'false'::jsonb where key = 'adminAllowlistOnly';"`
2. If a block covers your address, find it and remove it:
   `gsmc exec postgres psql -U gsm -d gsm -c "select id, cidr, scope, reason from ip_rules where kind = 'block' and scope in ('admin', 'all');"`
   then `gsmc exec postgres psql -U gsm -d gsm -c "delete from ip_rules where id = <id>;"`
3. Make it apply at once (otherwise within a few minutes):
   `set -a; . deploy/.env; set +a; gsmc exec -e REDISCLI_AUTH="$REDIS_CACHE_PASSWORD" redis-cache redis-cli DEL gsm:production:identity:ip-rules:active gsm:production:platform:settings:all`
4. Sign in, check the access settings, and note what you changed: these steps write no audit row.

## 8. Continuous integration and automatic deploys

**Checks on GitHub** (decision 057). `.github/workflows/ci.yml` runs on every push to `main` and on every pull request, and is
`bun run check` spread over several machines: one job for the types, the lint, the format, the English-only guard and the generated
documents; the tests in six shards, each with its own services from `compose.yaml` (`GSM_TEST_SHARD=k/6` of
`scripts/test-batches.sh`; a batch that fails runs once more on its own, `GSM_TEST_RERUN=1`, and counts as failed only when it fails
again); and a build of the production image with its import check. The jobs check the console out next to the backend, because the
contract check reads its TypeScript and `reference/` is a link into it. No job reads a secret, so a pull request from a fork runs the
same jobs. The console and the website have a workflow of their own in their repositories. To see a failure, open the commit on GitHub;
to run the same thing on one machine: `scripts/ci.sh`.

**Deploys by the server itself.** `deploy/cd/auto-deploy.sh` runs on the server from a systemd timer, every three minutes. For each of
the three checkouts (`backend`, `frontend-admin`, `storefront`, side by side under one folder) it fetches `main` and deploys the newest
commit when all of this holds:

- every workflow run of that commit on GitHub has finished and succeeded;
- the commit continues the history of the commit that runs now (a rewritten `main` is never deployed by itself);
- the checkout has no change of its own in a tracked file, and no hold is set.

Nothing reaches the server from outside for this: the server asks GitHub, GitHub never calls the server, and no key of the server is
stored at GitHub. A commit that changes nothing that runs (documents, tests, the workflows) is recorded without a build.

What a deploy does:

| Part | Steps |
| --- | --- |
| backend | checks the commit out; writes `GIT_SHA` and `APP_VERSION` into `deploy/.env`; keeps the image the API runs as `:previous`; builds; with a CDN, writes the server's new Caddyfile beside the old one and checks it (section 1); when the commit adds a migration file, dumps the database to `/var/backups/gsm/` first (the ten newest stay) and runs the offsite backup of section 4 when it is set up; runs `migrate`; `up -d`; puts the new Caddyfile in place and tells Caddy (with no CDN: starts Caddy again when `deploy/Caddyfile` changed); waits for the API and the worker to be healthy; installs its own newer copy (and the backup script's, when `/usr/local/sbin/gsm-backup` exists) and reads the origin firewall's list again |
| console | checks out, keeps `:previous`, builds, replaces the container, asks it for its page |
| shop | checks out, keeps `:previous`, builds with the values of the settings file (the build reads the public catalog, so the API must be up), replaces the container, waits for it to be healthy |

When the new containers do not become healthy, the checkout, the version line and the previous image are put back and the old
containers start again; the database stays migrated, which the additive rule of section 3 allows. The failed commit is not tried again
until a newer commit arrives or you run `retry`. A commit whose message stops the workflows (`[skip ci]`) has no run and waits until a
later commit has one.

```bash
gsm-auto-deploy status            # what runs, what is newest on main, what GitHub says about it
gsm-auto-deploy hold "why"        # stop the automatic deploys (before a release that is not additive, or work by hand)
gsm-auto-deploy resume
gsm-auto-deploy retry backend     # after a failed deploy and a look at its log
gsm-auto-deploy force backend     # deploy the newest fetched commit without asking GitHub for its checks (its API does not answer)
journalctl -u gsm-auto-deploy -n 50          # what the timer's runs said
ls /var/lib/gsm-deploy/log/                  # one log per deploy
```

**Install** (once, as root, from the backend checkout). The three checkouts are clones of their repositories with the remote `origin`,
side by side under one folder, for example `/opt/gsm/backend`, `/opt/gsm/frontend-admin` and `/opt/gsm/storefront`; the commands of the
other sections then run from `/opt/gsm/backend`; the backup timers of section 4 use the same folder (`ROOT` of `/etc/gsm-backup.conf`).

```bash
install -m 0750 deploy/cd/auto-deploy.sh /usr/local/sbin/gsm-auto-deploy
install -m 0600 deploy/cd/auto-deploy.conf.example /etc/gsm-deploy.conf      # then fill it: the folder, the repositories, the shop's build values
cp deploy/cd/gsm-auto-deploy.service deploy/cd/gsm-auto-deploy.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now gsm-auto-deploy.timer
gsm-auto-deploy status
```

It needs `git`, `docker`, `curl` and `python3` on the host. The server's own files (`deploy/.env`, `.env.production`,
`deploy/secrets/`) are not tracked, so they never count as a change of the checkout.

**What it does not do.** It never rolls a migration back. It does not replace the nightly backup: the dump before a migration is on the
same disk as the database. A release with an order of its own (section 3) is done by hand, with the deploys on hold. And it asks GitHub
without a key, which allows 60 questions an hour: while a commit waits for its checks it asks every five minutes per part, and every
ten minutes after they failed, so runs that were started again on GitHub are noticed (`gsm-auto-deploy retry <part>` asks at once).
