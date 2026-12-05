# 096: A pass moves the stored values under the active key

Status: accepted, 2026-12-05 (the owner's order with decision 095: use the new key custody for the data that is encrypted today).
Amends decisions 019 and 054, which said that no job re-encrypts the `*_enc` columns and named `needsRotation` and `rotate` as the
building blocks of a later pass. This is that pass.

**Context.** Adding a key to `ENCRYPTION_KEYS` and making it active changes new values only. Everything stored before it stays under
the old key for ever, so the old key can never leave the keyring, and whoever holds an old copy of it (a configuration copy from
before decision 095, a disk image) still opens those values in any later dump.

**Decision.**

- **`bun scripts/keyring-reencrypt.ts`** (in the image, run by the operator in the migration container) opens every stored value of
  every encrypted column and prints the counts by key id. With `--apply` it re-encrypts each value that another key than the active
  one sealed. It prints counts, never a value.
- **The catalog is the registry.** An encrypted column is named `<something>_enc` and its AAD is `<table>.<column>` (decision 019),
  so the pass asks the database for the `*_enc` columns of its tables. A column added by a later migration needs no list here.
- **All or nothing.** The pass runs in one transaction as the owner of the tables. It first opens every value of every column; one
  value that does not open stops it before any write, with the column and the count. Then it locks the rows, writes each new value
  guarded by the old ciphertext, opens everything again under the active key, and only then commits.
- **Nothing else moves.** Only the encrypted column of a stale row is written: no `updated_at`, no event, no audit row (it is the
  operator's act on the server, like a migration; the command's output is its record).
- **It is not a scheduled job.** Decision 054's reason stands: a job that rewrites secrets on its own schedule is one more thing
  that can damage them unobserved. The operator runs the pass after a new key is active, with a backup made just before.

**Consequences.**

- After an applied pass no stored value needs the old key. It stays in the keyring for as long as a backup made before the pass may
  have to be restored: a restored dump holds the old ciphertexts.
- The API and the worker need no restart: they open each value by the key id it carries, and the keyring already holds both keys.
- A second run finds nothing to do.
- While it runs with `--apply`, every row that holds an encrypted value is locked. That is a moment on a small database; on a large
  one the pass belongs in a quiet hour.

**Rejected.**

- A list of the encrypted columns in the script: one more place to forget when a column is added, where the naming rule already
  says which columns they are.
- Re-encrypting through each module's own service: twelve code paths for one mechanical operation on text that carries its own key
  id, in exchange for nothing the AAD check does not already give.
