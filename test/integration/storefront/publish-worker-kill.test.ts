// A worker killed in the middle of a publish run (feature 31, plan 31 section 6.5, "a worker that dies"; decision 083): the real worker
// process, killed with SIGKILL while it publishes an automatic run, leaves every row whole (a result and its listing, or neither), and the
// take-up of the lost-work reconcile (`requeueStalledApply`, then the next claim) finishes the run with one listing per service. Real
// Postgres and Redis, a real `bun src/worker.ts`; the waits are polls for the effect.
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { DbService, schema as s } from '@src/infra/db';
import { RedisService } from '@src/infra/redis';
import { ShopHandOver } from '@src/modules/catalog';
import { PublishPreparer } from '@src/modules/storefront/publish/application/publish-preparer';
import { PublishRunner } from '@src/modules/storefront/publish/application/publish-runner';
import { PUBLISH_STALE_MS } from '@src/modules/storefront/publish/domain/publish-item';
import { requeueStalledApply } from '@src/modules/storefront/publish/infra/publish.repository';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory, insertService, insertSupplierLink } from '../../support/catalog';
import { MINUTE, TestClock } from '../../support/clock';
import { TEST_DATABASE_URL, closeTestDb, resetDb, testDb } from '../../support/db';
import { testInstanceEnv } from '../../support/env';
import { insertUsd } from '../../support/fixtures';
import { eventually, freePort } from '../../support/infra';
import { insertDemoGroups } from '../../support/pricing';
import { deleteBullKeys, testBullPrefix } from '../../support/queues';

setDefaultTimeout(120_000);

/** Enough rows that the worker is still publishing when it is killed. */
const SERVICES = 150;
/** The results to wait for before the kill: some rows done, most of them still to do. */
const DONE_BEFORE_THE_KILL = 5;

const ROOT = join(import.meta.dir, '../../..');
const prefix = testBullPrefix();
const clock = new TestClock(new Date().toISOString());
let t: TestApp;
let db: Awaited<ReturnType<typeof testDb>>['db'];
let admin: AdminApi;
let worker: ReturnType<typeof Bun.spawn> | undefined;

beforeAll(async () => {
  t = await createTestApp({ clock });
  ({ db } = await testDb());
  await resetDb();
  await clearIdentityCaches(t);
  admin = await adminWith(t, ['pricing:*', 'storefront:*', 'catalog:*'], { name: 'Rami K.' });
});
afterAll(async () => {
  worker?.kill('SIGKILL');
  await resetDb();
  await clearIdentityCaches(t);
  await deleteBullKeys(t.app.get(RedisService, { strict: false }).queue, prefix);
  await t.close();
  await closeTestDb();
});

/** The worker of the production entry point, on the test instances, with its own queues. */
async function startWorker() {
  worker = Bun.spawn([process.execPath, '--no-env-file', 'src/worker.ts'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? tmpdir(),
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      ...testInstanceEnv(),
      WORKER_METRICS_PORT: String(await freePort()),
      DATABASE_URL_TEST: TEST_DATABASE_URL,
      BULL_PREFIX: prefix,
      LOG_LEVEL: 'warn',
    },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  return worker;
}

const itemsOf = (runId: number) =>
  db.select().from(s.listingPublishItems).where(eq(s.listingPublishItems.runId, runId));
const listingCount = async () => (await db.select({ n: sql<number>`count(*)::int` }).from(s.serviceListings))[0]!.n;
const runRow = async (runId: number) =>
  (await db.select().from(s.listingPublishRuns).where(eq(s.listingPublishRuns.id, runId)))[0]!;

describe('a worker killed while it publishes a run', () => {
  it('leaves whole rows behind, and the take-up of the reconcile publishes the rest once', async () => {
    // Every clock of this test is the real one until the kill; the staff clock then moves past the five minutes of a stall.
    clock.set(new Date().toISOString());
    await insertUsd(db);
    await insertDemoGroups(db);
    // No shop price rule (decision 083): the services go on the shop at their cost.
    const categoryId = await insertCategory(db, { name: 'Carrier unlock' });
    const serviceIds: number[] = [];
    for (let i = 1; i <= SERVICES; i += 1) {
      const id = await insertService(db, categoryId, {
        name: `Apple iPhone ${i} Activation Lock Remove`,
        basePrice: '10.0000',
        cost: '10.0000',
        effectiveCost: '10.0000',
      });
      await insertSupplierLink(db, id);
      serviceIds.push(id);
    }
    // The hand-over of an import (decision 083): one automatic run and its prepare event, then the preparation queues the apply.
    await t.app
      .get(DbService)
      .runInTransaction(({ tx }) =>
        t.app.get(ShopHandOver, { strict: false }).servicesAdded(tx, { serviceIds, staffId: admin.staffId }),
      );
    const [made] = await db.select({ id: s.listingPublishRuns.id }).from(s.listingPublishRuns);
    const runId = made!.id;
    expect(await t.app.get(PublishPreparer, { strict: false }).run(runId)).toBe('queued');

    const child = await startWorker();
    const done = await eventually(async () => {
      const [row] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(s.listingPublishItems)
        .where(and(eq(s.listingPublishItems.runId, runId), isNotNull(s.listingPublishItems.result)));
      return row!.n >= DONE_BEFORE_THE_KILL ? row!.n : undefined;
    }, 60_000);
    child.kill('SIGKILL');
    await child.exited;
    expect(done).toBeLessThan(SERVICES);

    // No row half done: each result has its listing and each listing its result; the row in flight rolled back whole.
    const afterKill = await itemsOf(runId);
    const published = afterKill.filter((item) => item.result === 'published');
    expect(afterKill.some((item) => item.result === null)).toBe(true);
    expect(await listingCount()).toBe(published.length);
    expect(published.every((item) => item.listingId !== null)).toBe(true);
    expect(await runRow(runId)).toMatchObject({ status: 'running', attempt: 1 });

    // Five minutes without a heartbeat: the reconcile's take-up queues the run again, and the next claim finishes it.
    clock.set(new Date(Date.now() + 6 * MINUTE).toISOString());
    const staleBefore = new Date(clock.nowMs() - PUBLISH_STALE_MS);
    expect(await t.app.get(DbService).runInTransaction(({ tx }) => requeueStalledApply(tx, runId, staleBefore))).toBe(
      true,
    );
    expect(await t.app.get(PublishRunner, { strict: false }).run(runId)).toBe('succeeded');

    const final = await itemsOf(runId);
    expect(final).toHaveLength(SERVICES);
    expect(final.every((item) => item.result === 'published')).toBe(true);
    expect(await listingCount()).toBe(SERVICES);
    expect(await runRow(runId)).toMatchObject({ status: 'succeeded', attempt: 2, publishedCount: SERVICES });
    const audits = await db.select().from(s.auditLogs).where(eq(s.auditLogs.action, 'published to the storefront'));
    expect(audits).toHaveLength(SERVICES);
  });
});
