// The publish runs staff made by hand on the old screens (backend decision 083), migration `_shop_cost_prices.sql`, on a database held
// right before it: every unfinished run with `auto = false` (preparing, draft, queued, running) is cancelled with a finished time, so no
// worker and no lost-work reconcile can resume it; a finished one keeps its status and time, and automatic runs are not touched.
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { Pool } from 'pg';
import { migrateDatabase } from '@src/infra/db/migrate';
import { SHOP_COST_PRICES_SUFFIX, ScratchDatabases, migrateUntil, poolOn } from '../../support/migration-files';

setDefaultTimeout(240_000);

const scratch = new ScratchDatabases('staffruns');
let pool: Pool;
const FINISHED_AT = '2026-11-20T10:00:00.000Z';
const ids: Record<string, number> = {};

/** Inserts a run of the old shape and returns its id. */
async function run(status: string, auto: boolean, finishedAt: string | null = null): Promise<number> {
  const { rows } = await pool.query<{ id: string }>(
    `insert into listing_publish_runs (status, source, auto, scope, total, rules_version, heartbeat_at, finished_at)
     values ($1, 'console', $2, '{"kind":"all"}', 0, 1, now(), $3) returning id`,
    [status, auto, finishedAt],
  );
  return Number(rows[0]!.id);
}

const rowOf = async (id: number) =>
  (
    await pool.query<{ status: string; finished_at: Date | null }>(
      'select status, finished_at from listing_publish_runs where id = $1',
      [id],
    )
  ).rows[0]!;

beforeAll(async () => {
  const db = await scratch.create();
  await migrateUntil(db.url, SHOP_COST_PRICES_SUFFIX);
  pool = poolOn(db.url);
  for (const status of ['preparing', 'draft', 'queued', 'running']) {
    ids[`staff ${status}`] = await run(status, false);
    ids[`auto ${status}`] = await run(status, true);
  }
  ids['staff succeeded'] = await run('succeeded', false, FINISHED_AT);
  ids['staff failed'] = await run('failed', false, FINISHED_AT);
  ids['staff cancelled'] = await run('cancelled', false, FINISHED_AT);
  expect(await migrateDatabase(db.url)).toBeGreaterThan(0);
});

afterAll(async () => {
  await pool?.end().catch(() => undefined);
  await scratch.dropAll();
});

describe('the runs staff made by hand', () => {
  it('cancels every unfinished one, with a finished time', async () => {
    for (const status of ['preparing', 'draft', 'queued', 'running']) {
      const row = await rowOf(ids[`staff ${status}`]!);
      expect(row.status, status).toBe('cancelled');
      expect(row.finished_at, status).not.toBeNull();
    }
  });

  it('keeps a finished one as it was', async () => {
    for (const status of ['succeeded', 'failed', 'cancelled']) {
      const row = await rowOf(ids[`staff ${status}`]!);
      expect(row.status, status).toBe(status);
      expect(row.finished_at?.toISOString(), status).toBe(FINISHED_AT);
    }
  });

  it('leaves the automatic runs alone', async () => {
    for (const status of ['preparing', 'draft', 'queued', 'running']) {
      const row = await rowOf(ids[`auto ${status}`]!);
      expect(row.status, status).toBe(status);
      expect(row.finished_at, status).toBeNull();
    }
  });
});
