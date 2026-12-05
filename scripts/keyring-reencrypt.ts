// `bun scripts/keyring-reencrypt.ts [--apply]`: re-encrypts the stored values of the `*_enc` columns under the active key of the
// keyring (decision 096). Without `--apply` it only opens every value and prints the counts by key id; nothing is written.
// It runs as the owner of the tables (DATABASE_OWNER_URL, the migrate service), in one transaction: either every value that
// needed it is re-encrypted and opens again, or nothing changed. It prints counts, never a value.
import type { Pool } from 'pg';
import { loadConfigOrExit, unsealProcessEnvOrExit } from '../src/config';
import { EncryptionService } from '../src/infra/crypto';
import { createPool, databaseTlsFor, ownerUrlFor } from '../src/infra/db';

/** A column whose values the encryption service wrote; its AAD is `<table>.<column>` (decision 019). */
export interface EncryptedColumn {
  readonly table: string;
  readonly column: string;
}

/** What the pass found, and did, in one column. */
export interface ColumnReport {
  /** `<table>.<column>`, which is also the AAD of its values. */
  readonly aad: string;
  /** Values stored (rows where the column is not null). */
  readonly stored: number;
  /** How many values each key id sealed, before the pass. */
  readonly byKeyId: Readonly<Record<string, number>>;
  /** Values sealed by another key than the active one: re-encrypted with `apply`, only counted without it. */
  readonly stale: number;
}

/** The outcome of one pass over every column. */
export interface ReencryptReport {
  /** The key id every value is under after an applied pass. */
  readonly activeKid: string;
  /** Whether the pass wrote (`--apply`) or only looked. */
  readonly applied: boolean;
  readonly columns: readonly ColumnReport[];
}

/**
 * A pass that stopped before it changed anything.
 *
 * Why: decision 096: a value that does not open is a sign of a wrong key, a wrong column or a damaged row; rewriting the rest
 * around it would hide that. Each problem names a column and a count, never a value.
 */
export class ReencryptError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`The keyring pass changed nothing:\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
    this.name = 'ReencryptError';
  }
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/**
 * Lists the encrypted columns of the database: every `*_enc` column of a table of the public schema.
 *
 * Why: decision 019 names an encrypted column `<something>_enc` and derives its AAD from the table and the column, so the catalog
 * is the registry: a column added by a later migration is found without a list to maintain here.
 *
 * @param pool a pool of the owner role
 * @returns the columns, ordered by table and column
 */
export async function encryptedColumns(pool: Pool): Promise<EncryptedColumn[]> {
  const found = await pool.query<{ table_name: string; column_name: string }>(
    `select c.table_name, c.column_name
       from information_schema.columns c
       join information_schema.tables t using (table_schema, table_name)
      where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.column_name like '%\\_enc' escape '\\'
      order by c.table_name, c.column_name`,
  );
  return found.rows.map((row) => ({ table: row.table_name, column: row.column_name }));
}

/**
 * Opens every stored value of the encrypted columns and, with `apply`, re-encrypts those that another key than the active one
 * sealed.
 *
 * Why: decision 096: after a new key is made active, values written before it stay under the old key for ever (decision 054),
 * so the old key can never be retired and a copy of it still opens them. One pass moves them.
 *
 * Side effects (only with `apply`): `UPDATE` of the encrypted column of each stale row, all in one transaction. The rows are
 * locked while it runs (`FOR UPDATE`), each update is guarded by the old ciphertext, and every value is opened again under the
 * active key before the commit. No other column changes, so no `updated_at` moves and no event is written.
 *
 * @param pool a pool of the owner role
 * @param encryption the encryption service with the keyring to use
 * @param options `apply`: write, or only look; `columns`: the columns to visit, by default every one {@link encryptedColumns} finds
 * @returns the counts per column
 * @throws {ReencryptError} when a value does not open, or a re-encrypted value fails its check; nothing is changed then
 */
export async function reencryptStoredValues(
  pool: Pool,
  encryption: EncryptionService,
  options: { readonly apply: boolean; readonly columns?: readonly EncryptedColumn[] },
): Promise<ReencryptReport> {
  const columns = options.columns ?? (await encryptedColumns(pool));
  for (const { table, column } of columns) {
    if (!IDENTIFIER.test(table) || !IDENTIFIER.test(column)) {
      throw new ReencryptError([`"${table}"."${column}" is not a snake case table and column`]);
    }
  }
  const client = await pool.connect();
  try {
    await client.query('begin');
    const reports: ColumnReport[] = [];
    const problems: string[] = [];
    // First every column is read and opened; a write happens only when the whole database opened.
    const work: {
      readonly sql: string;
      readonly aad: string;
      readonly stale: readonly [old: string, plain: string][];
    }[] = [];
    for (const { table, column } of columns) {
      const aad = `${table}.${column}`;
      const lock = options.apply ? ' for update' : '';
      const stored = await client.query<{ value: string }>(
        `select "${column}"::text as value from "${table}" where "${column}" is not null${lock}`,
      );
      const byKeyId: Record<string, number> = {};
      const stale: [string, string][] = [];
      let unopened = 0;
      for (const { value } of stored.rows) {
        const kid = encryption.keyIdOf(value) ?? 'not in the format';
        byKeyId[kid] = (byKeyId[kid] ?? 0) + 1;
        try {
          const plain = encryption.decrypt(value, aad);
          if (encryption.needsRotation(value)) stale.push([value, plain]);
        } catch {
          unopened += 1;
        }
      }
      if (unopened > 0) problems.push(`${aad}: ${unopened} of ${stored.rows.length} stored value(s) do not open`);
      reports.push({ aad, stored: stored.rows.length, byKeyId, stale: stale.length });
      work.push({ sql: `update "${table}" set "${column}" = $1 where "${column}"::text = $2`, aad, stale });
    }
    if (problems.length > 0) throw new ReencryptError(problems);

    if (options.apply) {
      for (const { sql, aad, stale } of work) {
        for (const [old, plain] of stale) {
          const next = encryption.encrypt(plain, aad);
          // Guarded by the old ciphertext: a row that changed since it was read is left as it is.
          const changed = await client.query(sql, [next, old]);
          if (changed.rowCount !== 1)
            problems.push(`${aad}: an update changed ${changed.rowCount ?? 0} rows, expected 1`);
        }
      }
      // Before the commit: every value of every column opens, and none is left under another key.
      for (const { table, column } of columns) {
        const aad = `${table}.${column}`;
        const after = await client.query<{ value: string }>(
          `select "${column}"::text as value from "${table}" where "${column}" is not null`,
        );
        let wrong = 0;
        for (const { value } of after.rows) {
          try {
            encryption.decrypt(value, aad);
            if (encryption.needsRotation(value)) wrong += 1;
          } catch {
            wrong += 1;
          }
        }
        if (wrong > 0) problems.push(`${aad}: ${wrong} value(s) fail the check after the pass`);
      }
      if (problems.length > 0) throw new ReencryptError(problems);
      await client.query('commit');
    } else {
      await client.query('rollback');
    }
    return { activeKid: encryption.activeKid, applied: options.apply, columns: reports };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Renders a report as the lines the command prints.
 *
 * @param report the outcome of {@link reencryptStoredValues}
 * @returns one line per column and a total; counts only
 */
export function describeReencryptReport(report: ReencryptReport): string[] {
  const verb = report.applied ? `re-encrypted under ${report.activeKid}` : `to re-encrypt under ${report.activeKid}`;
  const lines = report.columns.map((column) => {
    const kids = Object.entries(column.byKeyId)
      .map(([kid, count]) => `${kid}=${count}`)
      .join(' ');
    return `${column.aad}: ${column.stored} stored${kids ? ` (${kids})` : ''}, ${verb}: ${column.stale}`;
  });
  const stored = report.columns.reduce((sum, column) => sum + column.stored, 0);
  const stale = report.columns.reduce((sum, column) => sum + column.stale, 0);
  lines.push(
    `total: ${report.columns.length} columns, ${stored} values, ${verb}: ${stale}${report.applied ? '' : ' (nothing written; run again with --apply)'}`,
  );
  return lines;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--apply')) {
    console.error('usage: bun scripts/keyring-reencrypt.ts [--apply]');
    process.exit(64);
  }
  // Decision 095: the keyring may be sealed; it is opened before the configuration is read.
  await unsealProcessEnvOrExit();
  const config = loadConfigOrExit();
  const pool = createPool(ownerUrlFor(config), 2, undefined, databaseTlsFor(config));
  try {
    const report = await reencryptStoredValues(pool, new EncryptionService(config), {
      apply: args.includes('--apply'),
    });
    for (const line of describeReencryptReport(report)) console.log(line);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
