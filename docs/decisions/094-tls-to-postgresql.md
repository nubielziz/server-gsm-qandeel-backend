# 094: TLS between the application and PostgreSQL

Status: accepted, 2026-12-05 (the owner's order: secure the connection to the database). Builds on decisions 005 (one pool per process)
and 055 (the production stack: its networks, the application's own role, the backup container). It is released in three steps, so no
client is locked out between them (runbook, section 3).

**Context.** Every connection to PostgreSQL was plain: `ssl` was off on the server, and the `pg_hba.conf` that initdb wrote took a
password from any address of the data network without TLS. Every client runs on the same machine, on an internal Docker network, so
nothing crossed a real network. But the password exchange and every row were readable to whatever could listen on that network, the
setup would have carried over unchanged on the day the database, a replica or a worker runs on another machine, and "plain text to the
database" is a standing finding in any review.

**Decision.**

- **The server presents a certificate of an authority made for this installation.** `deploy/postgres/make-tls.sh` makes the authority,
  signs one server certificate for the name `postgres` (the compose service, which is the name every client connects to), and destroys
  the authority's private key. No key remains that could sign another certificate, so there is nothing to keep offline; a renewal makes
  a new authority and a new certificate together. Both are valid for ten years: the server's key lies beside the data it protects, so a
  short life would add the risk of an expiry and no protection.
- **The three files** are `deploy/secrets/pg-tls/{ca.crt,server.crt,server.key}`, outside git. The certificate and the key reach
  PostgreSQL as compose secrets. The key is owned by the image's `postgres` user (uid 999) with mode 600, because PostgreSQL refuses
  anything looser, and no other container holds it.
- **The server refuses a connection without TLS.** `deploy/postgres/pg_hba.conf` is read through `hba_file` in place of the file in
  the data folder. A connection from another container matches one rule: `hostssl`, with a SCRAM password. Without TLS it matches no
  rule and is refused, whatever the client is set to. Inside the database's own container the socket and the loopback address stay as
  the image has them (no password): only root of the host reaches them, with `docker compose exec postgres psql -U gsm`.
- **Every client checks the server** (what libpq calls `verify-full`): it trusts the installation's authority and no other, and the
  name in the certificate must be the name it connected to. The API, the worker and the migration job read the authority's certificate
  from `DATABASE_CA_FILE` (the compose secret `pg_ca`); the backup container, whose clients are libpq's, carries
  `sslmode=verify-full&sslrootcert=` in its `DATABASE_URL`.
- **`DATABASE_CA_FILE` and TLS words in a connection string are refused together.** node-postgres replaces its `ssl` options by what
  the string says (`sslmode`, `sslrootcert`, `sslcert`, `sslkey`), which would drop the authority without a word. The configuration
  names both and refuses to start.
- **Redis, MinIO and Typesense stay plain** inside their internal networks of the same machine, with their passwords and keys. Queue
  jobs carry ids only, and the cache holds derived data. If one of them ever moves to another machine, it gets TLS first.

**Checked** in a rehearsal on 2026-12-05, with PostgreSQL 18.6 and the backend's driver (`pg`) under Bun 1.4.4:

| Connection | Result |
| --- | --- |
| TLS, the installation's authority | connected, TLS 1.3 |
| TLS, another authority; TLS, the system's authorities | refused by the client |
| TLS, the right authority, a host name the certificate lacks | refused by the client |
| No TLS, while the server still offers both (the first release) | connected, not encrypted |
| No TLS, once the server requires it (the third release) | refused by the server: "no pg_hba.conf entry ... no encryption" |
| `psql` and `pg_dump` with `sslmode=verify-full&sslrootcert=` | connected, TLS 1.3; another authority or another name is refused |
| `psql` on the socket inside the database's container | connected |

**Consequences.**

- The certificate must exist before the release that turns TLS on is deployed: compose refuses to start a service whose secret file
  is missing. The first deploy makes it with the other secrets (runbook, section 2, step 1).
- A certificate that has ended refuses every connection, so the whole application stops on that day. The owner checklist carries the
  yearly look at its end date, and the API and the worker warn in their log from 60 days before it.
- After a renewal the containers that hold one of the files must be made again (`up -d --force-recreate postgres api worker`): a
  compose secret is a mounted file, and a running container keeps the file it started with.
- Development and the test suites connect to a local database without TLS; `DATABASE_CA_FILE` is ignored under `NODE_ENV=test`.

**Rejected.**

- A self-signed server certificate that the clients trust directly: it works, but a certificate that is its own authority has to be
  allowed to sign, and then the server's key could sign a certificate for any other name.
- An authority whose key is kept offline: one more secret to guard for ten years, to save one command at a renewal.
- `sslmode=require` in the application's `DATABASE_URL`: it encrypts without checking who answers, and node-postgres will read it
  that way from its next major version.
