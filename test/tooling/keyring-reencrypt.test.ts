// The keyring pass (decision 096): `scripts/keyring-reencrypt.ts` against a real database. A temporary table stands for the
// encrypted columns, so the pass is tried with values of two keys, a value that does not open and a row that changes meanwhile.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { Pool } from 'pg';
import { parseEnv } from '@src/config';
import { CAPABILITY_TOKEN_COLUMNS, EncryptionService } from '@src/infra/crypto';
import { createPool } from '@src/infra/db';
import { INVENTORY_CODE_AAD } from '@src/modules/catalog/domain/inventory-codes';
import { CHECKOUT_IMEI_AAD } from '@src/modules/customers/domain/checkout';
import { CLIENT_TOTP_AAD, STAFF_TOTP_AAD } from '@src/modules/identity/application/totp.service';
import { GATEWAY_CONFIG_AAD, GATEWAY_WEBHOOK_SECRET_AAD } from '@src/modules/money/application/gateway-credentials';
import { SUPPLIER_KEY_AAD } from '@src/modules/suppliers/application/supplier-client';
import {
  ReencryptError,
  describeReencryptReport,
  encryptedColumns,
  reencryptStoredValues,
} from '../../scripts/keyring-reencrypt';
import { TEST_DATABASE_URL, migrateTestDb } from '../support/db';
import { expectRejection } from '../support/rejection';

const KEY_1 = Buffer.alloc(32, 1).toString('base64');
const KEY_2 = Buffer.alloc(32, 2).toString('base64');
const TABLE = 'zz_keyring_pass';
const COLUMNS = [
  { table: TABLE, column: 'secret_enc' },
  { table: TABLE, column: 'other_enc' },
] as const;
const AAD = `${TABLE}.secret_enc`;
const OTHER_AAD = `${TABLE}.other_enc`;

/** A service whose keyring holds the given key ids; `active` seals new values. */
function serviceWith(kids: readonly ('k1' | 'k2')[], active: 'k1' | 'k2'): EncryptionService {
  const keys = { k1: KEY_1, k2: KEY_2 };
  return new EncryptionService(
    parseEnv({
      NODE_ENV: 'test',
      ENCRYPTION_KEYS: kids.map((kid) => `${kid}:${keys[kid]}`).join(','),
      ENCRYPTION_ACTIVE_KID: active,
    }),
  );
}

const old = serviceWith(['k1'], 'k1');
const both = serviceWith(['k1', 'k2'], 'k2');
const onlyNew = serviceWith(['k2'], 'k2');
let pool: Pool;

/** The stored values of the scratch table, by id. */
async function stored(): Promise<Record<number, { secret: string | null; other: string | null; note: string }>> {
  const rows = await pool.query<{ id: number; secret_enc: string | null; other_enc: string | null; note: string }>(
    `select id, secret_enc, other_enc, note from ${TABLE} order by id`,
  );
  return Object.fromEntries(
    rows.rows.map((row) => [row.id, { secret: row.secret_enc, other: row.other_enc, note: row.note }]),
  );
}

beforeAll(async () => {
  await migrateTestDb();
  // One connection, so the temporary table below is the same for every query; no other test file ever sees it.
  pool = createPool(TEST_DATABASE_URL, 1);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await pool.query(
    `create temp table if not exists ${TABLE} (id integer primary key, secret_enc text, other_enc text, note text not null)`,
  );
  await pool.query(`delete from ${TABLE}`);
  await pool.query(
    `insert into ${TABLE} (id, secret_enc, other_enc, note) values ($1, $2, $3, 'a'), ($4, $5, null, 'b'), ($6, null, null, 'c')`,
    [
      1,
      old.encrypt('first secret', AAD),
      old.encrypt('other value', OTHER_AAD),
      2,
      both.encrypt('second secret', AAD),
      3,
    ],
  );
});

describe('reencryptStoredValues (decision 096)', () => {
  it('only looks without apply: the counts by key id, and nothing is written', async () => {
    const before = await stored();
    const report = await reencryptStoredValues(pool, both, { apply: false, columns: COLUMNS });

    expect(report).toEqual({
      activeKid: 'k2',
      applied: false,
      columns: [
        { aad: AAD, stored: 2, byKeyId: { k1: 1, k2: 1 }, stale: 1 },
        { aad: OTHER_AAD, stored: 1, byKeyId: { k1: 1 }, stale: 1 },
      ],
    });
    expect(await stored()).toEqual(before);
    expect(describeReencryptReport(report)).toEqual([
      `${AAD}: 2 stored (k1=1 k2=1), to re-encrypt under k2: 1`,
      `${OTHER_AAD}: 1 stored (k1=1), to re-encrypt under k2: 1`,
      'total: 2 columns, 3 values, to re-encrypt under k2: 2 (nothing written; run again with --apply)',
    ]);
  });

  it('moves every value of an older key under the active key, and leaves the rest of the row and the other rows alone', async () => {
    const before = await stored();
    const report = await reencryptStoredValues(pool, both, { apply: true, columns: COLUMNS });

    expect(report.applied).toBe(true);
    expect(report.columns.map((column) => column.stale)).toEqual([1, 1]);
    const after = await stored();
    // The old key is no longer needed: a keyring with the new key alone opens everything.
    expect(onlyNew.decrypt(after[1]!.secret!, AAD)).toBe('first secret');
    expect(onlyNew.decrypt(after[1]!.other!, OTHER_AAD)).toBe('other value');
    expect(onlyNew.decrypt(after[2]!.secret!, AAD)).toBe('second secret');
    // A value that was under the active key already is not rewritten.
    expect(after[2]!.secret).toBe(before[2]!.secret);
    expect(after[3]).toEqual(before[3]);
    expect([after[1]!.note, after[2]!.note]).toEqual(['a', 'b']);
    expect(describeReencryptReport(report).at(-1)).toBe('total: 2 columns, 3 values, re-encrypted under k2: 2');
  });

  it('finds nothing to do on a second run', async () => {
    await reencryptStoredValues(pool, both, { apply: true, columns: COLUMNS });
    const between = await stored();
    const again = await reencryptStoredValues(pool, both, { apply: true, columns: COLUMNS });

    expect(again.columns.map((column) => [column.byKeyId, column.stale])).toEqual([
      [{ k2: 2 }, 0],
      [{ k2: 1 }, 0],
    ]);
    expect(await stored()).toEqual(between);
  });

  it('changes nothing when one value does not open, and says which column and how many', async () => {
    // A value of the other column pasted here: its AAD is another, so it cannot be opened as this column's value.
    await pool.query(`update ${TABLE} set secret_enc = other_enc where id = 1`);
    const before = await stored();

    const error = (await expectRejection(
      reencryptStoredValues(pool, both, { apply: true, columns: COLUMNS }),
      ReencryptError,
    )) as ReencryptError;
    expect(error.problems).toEqual([`${AAD}: 1 of 2 stored value(s) do not open`]);
    expect(error.message).not.toContain('first secret');
    expect(await stored()).toEqual(before);
  });

  it('changes nothing when the keyring lacks the key of a stored value', async () => {
    const before = await stored();
    await expectRejection(reencryptStoredValues(pool, onlyNew, { apply: true, columns: COLUMNS }), 'do not open');
    expect(await stored()).toEqual(before);
  });

  it('refuses a table or column name that is not snake case', async () => {
    await expectRejection(
      reencryptStoredValues(pool, both, {
        apply: false,
        columns: [{ table: `${TABLE}"; drop table x; --`, column: 'secret_enc' }],
      }),
      ReencryptError,
    );
  });
});

describe('encryptedColumns', () => {
  it('finds every encrypted column of the schema from the catalog, among them each column the code names an AAD for', async () => {
    const found = (await encryptedColumns(pool)).map(({ table, column }) => `${table}.${column}`);

    expect(found).toEqual(
      expect.arrayContaining([
        INVENTORY_CODE_AAD,
        CHECKOUT_IMEI_AAD,
        CLIENT_TOTP_AAD,
        STAFF_TOTP_AAD,
        GATEWAY_CONFIG_AAD,
        GATEWAY_WEBHOOK_SECRET_AAD,
        SUPPLIER_KEY_AAD,
        ...Object.values(CAPABILITY_TOKEN_COLUMNS),
      ]),
    );
    expect(found.every((name) => name.endsWith('_enc'))).toBe(true);
    expect(found).toEqual([...found].sort());
  });

  it('is what the pass visits by default: on a database whose values all open, the whole schema is walked without a write', async () => {
    await pool.query(`delete from ${TABLE}`);
    const report = await reencryptStoredValues(pool, both, { apply: false });
    expect(report.columns.length).toBeGreaterThanOrEqual(11);
    expect(report.columns.map((column) => column.aad)).toContain(SUPPLIER_KEY_AAD);
  });
});
