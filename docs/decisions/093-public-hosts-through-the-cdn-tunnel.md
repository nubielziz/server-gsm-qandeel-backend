# 093: The public hosts arrive through the CDN's tunnel

Status: accepted, 2026-12-05 (the owner's order: close ports 80 and 443 of the server). Builds on decisions 055 (the networks of the
stack), 058 (the visitor's address behind a CDN) and 092 (the console on a private network). Nothing in the repository's deploy files
changes: the tunnel lives in the server's own compose file, ranges file and Caddyfile.

**Context.** Behind the CDN the web ports answered the CDN's address ranges only (decision 058, `origin-firewall.sh`). Those ranges are
not this installation's: every customer of the CDN sends from them. Someone who knows the server's address can reach its web ports
through an account of their own at the same CDN, and so pass by everything this installation sets at the CDN (its rate limit, its
redirect, whatever comes later). The web ports were also the last thing on the server that listened for the internet, apart from the
private network's own port, and the owner asked for them to be closed.

**Decision.**

- A connector (`cloudflared`) on the server dials out to the CDN. The DNS records of the three public hosts point at the tunnel, and
  Caddy publishes no web port: only the console's listener and port 443 on the loopback address, the second for checks on the server.
- The connector is a compose service of the server's own file, on two networks of its own: an internal one that holds Caddy and the
  connector and nothing else, and one that is the connector's way out. The tunnel's routes are set at the CDN, so the CDN's account
  decides what the connector opens; on these networks it can open Caddy and nothing else. Decision 092 therefore holds against the
  CDN's account too: a route to the console's listener is answered 404, and the API cannot be reached from the connector at all.
- Caddy trusts one more peer for the visitor's address, the connector's fixed address, through the ranges file and the generated
  Caddyfile of decision 058 (`CDN_RANGES` names a file of the server). `TRUST_PROXY` is unchanged.
- The hop from the connector to Caddy is HTTPS with the host's name (so Caddy picks the host's certificate) and without a check of
  the certificate. Both ends are containers of one internal network on one machine, so the check protects nothing there, and with it
  on a certificate that failed to renew would take every public host down on the day it ends.
- The CDN redirects plain HTTP to HTTPS. Caddy's own redirect lives on port 80, which the tunnel does not use.
- The origin firewall of decision 058 stays installed and enabled. It matches nothing while Caddy publishes no web port, and it is
  what limits the ports to the CDN again if the server's compose file ever loses its `ports` lines.

**Consequences.**

- Nothing on the server listens for the internet except the private network's own UDP port. A scan of the server's address finds
  no open TCP port, and knowing the address no longer gives a way to the web server.
- One more part must run. When the connector, or the CDN's tunnel service, is down, the public hosts are down while the server is
  healthy; the console and SSH, on the private network, are not touched. The connector restarts by itself, has a health check, and
  holds four connections to two of the CDN's sites.
- The routes of the tunnel are configuration at the CDN, outside the repository. The CDN's account was already part of the
  installation's security (it ends the visitors' TLS); it now also names the service the connector opens, within the limit above.
- Certificates still come from Caddy: the authority's HTTP challenge follows the CDN's redirect and arrives through the tunnel, and
  Caddy answers a challenge on every listener. A renewal that fails no longer takes the hosts down; it shows in Caddy's log.
- The way back is short and written in the runbook: the hosts' address records, the CDN's ranges in the server's ranges file, the
  `ports` lines out of the server's compose file.

**Rejected.** Keeping the ports and letting the CDN prove itself to the origin with a client certificate of this account: it closes
the gap of the shared ranges but leaves the ports listening, and the order was to close them. A tunnel whose routes are a file on the
server: stricter against the CDN's account, but the owner created the tunnel at the CDN and manages it there, and the connector's
networks already keep it to Caddy. A connector on the `edge` network: one network less, but it could then be pointed at the API or at
the console's listener, past every rule Caddy holds.

Runbook: `docs/OPERATIONS.md`, section 1, "Behind the CDN's tunnel".
