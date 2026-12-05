# 092: The console is reached over a private network

Status: accepted, 2026-12-05 (the owner's order: no connection to the admin console except over the private network, neither by its host
name nor by the server's address). Amends decision 036 (the console was one of the four public hosts); builds on decisions 045 (origins per
surface), 055 (the networks of the stack) and 058 (the visitor's address behind a CDN). Done in two releases: the first adds the private
listener beside the public console host, the second removes that host.

**Context.** The console was a public host (`ADMIN_HOST`): anyone could open its sign-in page, and what kept a stranger out was the sign-in
itself (password and 2FA), the console's allow-list of addresses when staff switched it on, and whatever the CDN put in front. The owner
wants the console off the internet: reachable only from the devices of a private network (a WireGuard mesh; this installation uses
Tailscale), so a stranger cannot even reach the sign-in.

**Decision.**

- **A second listener in Caddy, `:8080`, plain HTTP**, with the routes of the console host: `/admin/*`, `/health`, `/reference*` and
  `/store/v1/media/*` go to the API, everything else to the console's bundle with the page headers of decision 045. It imports the shared
  options and the shared access log.
- **Published on the server's loopback address only** (`127.0.0.1:8080:8080` in `deploy/compose.prod.yaml`). A port published without
  an address is open on every address of the server, past the host firewall: the test of the compose file allows that for the web
  ports alone.
- **The private network's agent on the server ends TLS and passes the request on** (`tailscale serve --https=8443`, which proxies to
  `http://127.0.0.1:8080` only). It holds a certificate for the server's name in the private network, writes `X-Forwarded-For` with the
  address of the device that sent the request, and drops such a header when a device sent one.
- **The agent's port is 8443, never 443** (amended 2026-12-05). The agent listens on the server's address in the private network at
  the port it serves. Caddy publishes 443 on every address of the server, and Docker cannot take a port on every address while another
  process holds it on one. With the agent on 443, as first set up, it took the port the moment Caddy's container was replaced by the
  second release, Caddy did not start, and every public host was down for six minutes on production. No port is shared now.
- **The listener has one peer: the server itself.** A connection through the loopback port reaches Caddy from the server's own address
  on the `edge` network, `172.30.1.128`: the first address of the range the containers get theirs from, which Docker gives the server,
  so no container has it. Any other peer (a container of the `edge` or `files` network) is answered 404 before any route.
  On the server itself only root may open the listener (a rule of the host firewall, by the owner of the connection): the agent and
  Docker's proxy run as root, and no other account of the server can reach the listener and write a device address of its choice.
- **The device's address reaches the API as the agent wrote it.** Only on this listener, and only from that one peer, the
  `X-Forwarded-For` of the request is passed on; the scheme is written as `https`, because the browser's side of the agent is.
  `TRUST_PROXY` stays the two container addresses. So the sessions list, the audit log, the per-address limits and the console's
  allow-list judge the address a device has in the private network.
- **The console's allow-list is the second lock** (the IP rules, scenario ip-rules): allow rules for the devices' addresses in the
  private network, with the restriction on. A rule is no wider than /16 (IPv4) or /48 (IPv6): Tailscale's IPv6 range is one rule, its
  IPv4 addresses one rule per device. The API itself then refuses `/admin/*` from any other address, whatever the edge routes. The
  owner switches it on from the console, signed in over the private network, so the existing guard proves that the API sees the
  device's address.
- **`CONSOLE_BASE_URL` is the name in the private network**, https, with the agent's port. The origins of decision 045 follow from it, and so do the links of
  staff invitations and password resets. While both ways are open, `CONSOLE_ORIGINS` lists both origins.
- **No edge gate on the listener.** The closed edge names the operator's public address, which a device of the private network does
  not have, and the private network admits the operator's devices only.
- **The second release** removes the public console host: its block of `deploy/Caddyfile`, `ADMIN_HOST`, and its DNS name. From then on
  no public host routes `/admin/*` or serves the console's bundle.

**Consequences.** The console opens only on a device that runs the private network's client and that the network's own rules admit: a
phone needs the client too. When the private network is down the console cannot be reached, while the shop, the merchant API and the
webhooks go on; the way back in is the server's own shell. `/health` is no longer on a public name: an outside monitor watches the shop
host. The access log of the listener shows the server's address as the client and the device's address in the request's
`X-Forwarded-For`; the agent also adds the signed-in person of the private network as request headers (`Tailscale-User-Login`), which
the log keeps: who sent a console request is on record twice, by staff session and by device. The server's copy for a CDN
(`deploy/cd/edge-cdn.py`) carries the listener over unchanged.

**Rejected.** An address allow-list on the public host: the name stays public and people's addresses change. The public name pointed at
a private address: the certificate then needs a credential on the server that can edit the zone's DNS. The agent as a container of the
stack: one more image and a credential in the stack's files, for no gain on one server. Trusting the agent through Caddy's per-listener
proxy options: the rule that the repository's file trusts no proxy would stop being one line to check, and the CDN copy's own check
with it.
