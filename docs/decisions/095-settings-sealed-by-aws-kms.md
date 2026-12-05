# 095: Settings sealed by AWS KMS

Status: accepted, 2026-12-05 (the owner's order: move the reliance for the keys to AWS KMS, and use it for the data that is encrypted
today). Builds on decisions 013 (one configuration, checked at boot), 019 (the keyring of the encrypted columns) and 055 (the
production stack).

**Context.** The four secrets everything else rests on lie in `.env.production` as plain text: `ENCRYPTION_KEYS` (the keyring of
every `*_enc` column), `TOKEN_PEPPER`, `LOOKUP_HASH_KEY` and `CSRF_SECRET`. The file is readable by root only, and its backup is
encrypted, but a copy of the file is a copy of the keys: whoever holds one, from a disk image, a snapshot at the provider or a
mistake with a backup, opens every encrypted column of every database dump, for ever, and nobody can tell that it happened.

**Decision.**

- **A setting may be sealed.** Its value in the environment is `kms:v1:<base64>`: a ciphertext made by the installation's key in
  AWS KMS (one symmetric key; it never leaves KMS). Any variable the application reads can be sealed, except the three that the
  opening itself needs.
- **Every entry point opens the sealed settings before it reads the configuration** (`unsealProcessEnvOrExit`: the API, the worker,
  `db:migrate`, `setup`): one `Decrypt` call per sealed value, in parallel, then the plaintext replaces the ciphertext in the
  process's own environment. The plaintext exists in the memory of the processes and nowhere else on the server. Without a sealed
  value nothing loads the AWS SDK or touches the network, so development and the tests are as before.
- **A value is bound to its variable.** The encryption context is `{ service: "gsm-backend", variable: "<NAME>" }`; KMS refuses to
  open a ciphertext under any other context, so a sealed value cannot be moved to another variable, and the key policy can require
  the `service` entry of every call. The key's ARN is sent with every call, so a ciphertext of another key is refused.
- **The configuration refuses a value that is still sealed** (`SEALED_REFUSED`), in every mode. An entry point that forgot to open
  the settings stops with the variable's name; it can never run with a ciphertext as its pepper or key.
- **The server may only decrypt.** Its identity (`KMS_ACCESS_KEY_ID`, `KMS_SECRET_ACCESS_KEY`, plain in `.env.production`) has one
  permission: `kms:Decrypt` with the one key, from the server's public address (`aws:SourceIp`), and only with the `service` entry
  in the context (`kms:EncryptionContext:service`). Sealing needs `kms:Encrypt`, which only the operator's identity has: a break-in
  on the server cannot plant a sealed value of its choosing. After the opening the process removes the access key from its own
  environment.
- **The key** is one symmetric key of AWS KMS in the region nearest the server, with the default key policy (the account decides
  through IAM who may use it). Its yearly rotation is off: a rotation does not re-encrypt what is already sealed, the sealed values
  are a few short lines that can be sealed again at any time, and each rotation adds to the key's monthly price.
- **`bun scripts/kms-seal.ts`** is the operator's tool, carried in the image: `seal <VARIABLE>` reads the secret on standard input
  and prints the sealed form; `check` opens every sealed value of the environment and prints names only. The sealed form is the
  prefix and the base64 text of what KMS's `Encrypt` returns, so any tool that calls `Encrypt` with the same context makes a valid
  value (the runbook gives the AWS CLI line).
- **The migration job gets the `egress` network**, because it reads the same `.env.production` and must open it. It is a one-off
  container that runs for seconds at a deploy.

**Checked** on 2026-12-05. The unit tests use a fake KMS. A rehearsal ran the real AWS client against a local stand-in of the KMS API.
Then, against the installation's key:

| Call | Result |
| --- | --- |
| The application's code seals and opens a value with the operator's identity | opened, the value is the same |
| The same value under another variable's name | refused by KMS (`InvalidCiphertextException`) |
| The server's identity, from the server, opens the value with its own context | opened |
| The server's identity, from another address | refused (`AccessDeniedException`) |
| The server's identity opens a value sealed with another `service` entry, or sends no context | refused (`AccessDeniedException`) |
| The server's identity calls `Encrypt`, `GenerateDataKey` or `DescribeKey` | refused (`AccessDeniedException`) |

**What it protects, and what it does not.**

- A copy of `.env.production`, of the server's disk or of the configuration backup no longer holds the keys. To open them one needs
  the server's access key *and* a call from the server's address, each call is in the account's audit log (CloudTrail), and the key
  or the identity can be switched off from outside the server.
- It does not protect against root on the running server: root can read the memory of a process, or call KMS as the server does.
  The gain there is the audit log and the switch.
- The access key of the server's identity is the one secret that stays plain on the server. It opens nothing from another address.

**Consequences.**

- **A process cannot start while KMS cannot be reached** (an outage at AWS, a broken route, a deleted key). A running process is
  not affected: it asks KMS only at its start. The deploy runs the migration job first, which must open the settings too, so a
  deploy stops before it replaces a container. A reboot of the server during an outage leaves the site down until KMS answers.
- **Losing the key loses the settings sealed by it.** KMS deletes a key only after a waiting period of 7 to 30 days. The plaintext
  of the sealed secrets is kept offline, encrypted for the `age` key of the backups and away from the offsite bucket (a copy
  beside the backups would give the holder of that one key everything again). With it the installation can go back to plain
  values at any time: replace the sealed line by the plain one and restart.
- **The server's address is part of the permission.** A server at a new address cannot open its settings until the address in the
  identity's policy is changed, with the operator's identity. A restore to a new machine therefore needs either that change or the
  offline copy.
- The two one-off scripts that import nothing of `src/` (`accounts-merge-check`, `english-only-export`) read `DATABASE_URL`
  themselves and do not open sealed values: `DATABASE_URL` stays plain while they are in use, or they are run with the plain value.
- Whatever reads a line of `.env.production` without the application's configuration sees the ciphertext once that line is sealed.
  Today these stay plain for that reason: `MAIL_SMTP_URL` and `MAIL_FROM` (the backup job's alert mail reads them), and the tokens
  that runbook one-liners read from `process.env`.
- The runbook's configuration check before an upgrade opens the sealed settings first (section 3).

**Not decided here.** Which variables beyond the four are sealed; a pass that re-encrypts the stored values under a new key of the
keyring (decision 054 stands: no job does that; a new key is added the way the runbook's section 5 says); the secrets of
`deploy/.env`.

**Rejected.**

- Decrypting on the host at deploy time into a file on a memory disk: the plaintext would still be a file, and `docker inspect`
  would show it in every container's environment.
- One KMS call per encrypted column value at run time: every order and sign-in would wait for AWS, and an outage would stop the
  shop, to protect against the same reader that the sealed keyring already stops.
- An instance role in place of an access key: the server is not at AWS.
