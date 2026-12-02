// Integration tests of the lost-work pass of publish runs (decisions 055 and 083, plan 31 section 6) on the real application, Postgres and
// the queue Redis (a private BullMQ prefix): a queued apply and an unclaimed preparation whose job was lost are asked for again with the
// same event (`reconcile: true`), a claimed preparation whose worker is alive is not, a preparation or an apply of an automatic run whose
// worker stopped is taken up (decision 083: no route resumes a run) while one staff made by hand never is, a preparing worker that only
// slept writes nothing after the take-up, and after three re-requests the run is given up: it fails and every service of it ends
// `skipped: failed`. "Lost" stands for what a queue Redis that lost its data leaves: the event is handed over (processed, at the clock's
// time) and no job of its id exists. The clock moves; nothing is backdated.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { and, desc, eq } from 'drizzle-orm';
import { DbService, type Database, schema as s } from '@src/infra/db';
import { QueuesService, queueJobId } from '@src/infra/queues';
import { RedisService } from '@src/infra/redis';
import {
  LOST_WORK_RECONCILE_JOB,
  LostWorkModule,
  LostWorkReconcile,
  LostWorkReconcileProcessor,
} from '@src/modules/platform';
import { PublishWorkerModule } from '@src/modules/storefront';
import {
  PUBLISH_APPLY_EVENT,
  PUBLISH_PREPARE_EVENT,
  PublishOutbox,
} from '@src/modules/storefront/publish/application/publish-outbox';
import { RUN_GIVEN_UP_ERROR, RUN_STOPPED_DETAIL } from '@src/modules/storefront/publish/domain/publish-item';
import {
  beatPrepare,
  claimPrepare,
  closePrepare,
  failPrepare,
} from '@src/modules/storefront/publish/infra/publish.repository';
import { type TestApp, createTestApp } from '../../support/app';
import { insertCategory, insertService } from '../../support/catalog';
import { MINUTE, TestClock } from '../../support/clock';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { insertUsd } from '../../support/fixtures';
import { insertDemoGroups } from '../../support/pricing';
import { publishItemsOf, seedRun } from '../../support/publish';
import { deleteBullKeys, testBullPrefix } from '../../support/queues';

const prefix = testBullPrefix();
const clock = new TestClock('2026-11-22T09:00:00.000Z');
let t: TestApp;
let db: Database;

beforeAll(async () => {
  ({ db } = await testDb());
  t = await createTestApp({ clock, env: { BULL_PREFIX: prefix }, imports: [LostWorkModule, PublishWorkerModule] });
});
beforeEach(async () => {
  clock.set('2026-11-22T09:00:00.000Z');
  await resetDb();
  await deleteBullKeys(t.app.get(RedisService).queue, prefix);
});
afterAll(async () => {
  await resetDb();
  await deleteBullKeys(t.app.get(RedisService).queue, prefix);
  await t.close();
  await closeTestDb();
});

const outbox = () => t.app.get(PublishOutbox, { strict: false });
const reconcile = () => t.app.get(LostWorkReconcile, { strict: false }).run();
const eventsOf = (type: string, runId: number) =>
  db
    .select()
    .from(s.outboxEvents)
    .where(and(eq(s.outboxEvents.type, type), eq(s.outboxEvents.aggregateId, runId)))
    .orderBy(desc(s.outboxEvents.id));

/** A transaction of the app's database, as the routes and the workers open them. */
type Tx = Parameters<Parameters<DbService['runInTransaction']>[0]>[0]['tx'];

/** Runs some work in its own transaction, as the routes and the workers do, and returns what it returned. */
const write = <T>(work: (tx: Tx) => Promise<T>) => t.app.get(DbService).runInTransaction(({ tx }) => work(tx));

const runRow = async (id: number) =>
  (await db.select().from(s.listingPublishRuns).where(eq(s.listingPublishRuns.id, id)))[0]!;

/** The relay handed the newest request of the type over and the queue then lost its job. */
async function loseNewest(type: string, runId: number): Promise<void> {
  const [newest] = await eventsOf(type, runId);
  await db.update(s.outboxEvents).set({ processedAt: clock.now() }).where(eq(s.outboxEvents.id, newest!.id));
  await t.app.get(QueuesService).queue('imports').remove(queueJobId('outbox', newest!.id));
}

describe('the publish run pass of the lost-work reconcile (decision 055)', () => {
  it('asks again for the apply of a queued run whose job was lost', async () => {
    const run = await seedRun(t, [], { status: 'queued' });
    await write((tx) => outbox().applyRequested(tx, run.id));
    await loseNewest(PUBLISH_APPLY_EVENT, run.id);
    clock.advance(11 * MINUTE);

    expect((await reconcile()).passes.publish_runs).toMatchObject({ checked: 1, requested: 1 });
    const [again] = await eventsOf(PUBLISH_APPLY_EVENT, run.id);
    expect(again?.payload).toMatchObject({ runId: run.id, reconcile: true });
    expect(again?.processedAt).toBeNull();
  });

  it('asks again for the preparation of a run nobody claimed, never for one whose worker is alive', async () => {
    const unclaimed = await seedRun(t, [], { status: 'preparing', preparedAt: null });
    const claimed = await seedRun(t, [], { status: 'preparing', preparedAt: null, prepareClaimedAt: clock.now() });
    for (const run of [unclaimed, claimed]) {
      await write((tx) => outbox().prepareRequested(tx, run.id));
      await loseNewest(PUBLISH_PREPARE_EVENT, run.id);
    }
    clock.advance(11 * MINUTE);
    // The claimed run's worker is alive: its heartbeat moves.
    await db
      .update(s.listingPublishRuns)
      .set({ heartbeatAt: clock.now() })
      .where(eq(s.listingPublishRuns.id, claimed.id));

    expect((await reconcile()).passes.publish_runs).toMatchObject({ checked: 1, requested: 1 });
    expect((await eventsOf(PUBLISH_PREPARE_EVENT, unclaimed.id))[0]?.payload).toMatchObject({ reconcile: true });
    expect(await eventsOf(PUBLISH_PREPARE_EVENT, claimed.id)).toHaveLength(1);
  });

  it('takes up a preparation whose worker stopped: the claim is cleared, its rows go, and the preparation is asked for again', async () => {
    await insertUsd(db);
    await insertDemoGroups(db);
    const serviceId = await insertService(db, await insertCategory(db, { name: 'Carrier unlock' }));
    // The dead worker wrote a row before it stopped.
    const run = await seedRun(t, [serviceId], { status: 'preparing', preparedAt: null, prepareClaimedAt: clock.now() });
    expect(await publishItemsOf(db, run.id)).toHaveLength(1);
    await write((tx) => outbox().prepareRequested(tx, run.id));
    await loseNewest(PUBLISH_PREPARE_EVENT, run.id);
    clock.advance(4 * MINUTE);
    // Within five minutes of its heartbeat the worker may be alive: nothing is taken up.
    expect((await reconcile()).passes.publish_runs).toMatchObject({ requested: 0 });
    clock.advance(7 * MINUTE);

    expect((await reconcile()).passes.publish_runs).toMatchObject({ checked: 1, requested: 1 });
    const [locked] = await db.select().from(s.listingPublishRuns).where(eq(s.listingPublishRuns.id, run.id));
    expect(locked).toMatchObject({ status: 'preparing', prepareClaimedAt: null });
    expect(await publishItemsOf(db, run.id)).toEqual([]);
    expect((await eventsOf(PUBLISH_PREPARE_EVENT, run.id))[0]?.payload).toMatchObject({ reconcile: true });
  });

  it('takes up an apply whose worker stopped: the run is queued again with its results kept, and the apply is asked for again', async () => {
    const run = await seedRun(t, [], { status: 'running', attempt: 1 });
    await write((tx) => outbox().applyRequested(tx, run.id));
    await loseNewest(PUBLISH_APPLY_EVENT, run.id);
    clock.advance(11 * MINUTE);

    expect((await reconcile()).passes.publish_runs).toMatchObject({ checked: 1, requested: 1 });
    const [queued] = await db.select().from(s.listingPublishRuns).where(eq(s.listingPublishRuns.id, run.id));
    // The next claim raises the attempt, so a worker that only slept writes nothing more.
    expect(queued).toMatchObject({ status: 'queued', attempt: 1 });
    expect((await eventsOf(PUBLISH_APPLY_EVENT, run.id))[0]?.payload).toMatchObject({ runId: run.id, reconcile: true });
  });

  it('leaves alone an apply whose worker is alive, however old its request', async () => {
    const run = await seedRun(t, [], { status: 'running', attempt: 1 });
    await write((tx) => outbox().applyRequested(tx, run.id));
    await loseNewest(PUBLISH_APPLY_EVENT, run.id);
    clock.advance(11 * MINUTE);
    await db.update(s.listingPublishRuns).set({ heartbeatAt: clock.now() }).where(eq(s.listingPublishRuns.id, run.id));

    expect((await reconcile()).passes.publish_runs).toMatchObject({ checked: 0, requested: 0 });
    expect(await eventsOf(PUBLISH_APPLY_EVENT, run.id)).toHaveLength(1);
  });

  it('gives up an apply after three re-requests: the run fails and every row it did not try ends skipped: failed', async () => {
    await insertUsd(db);
    await insertDemoGroups(db);
    const categoryId = await insertCategory(db, { name: 'Carrier unlock' });
    const tried = await insertService(db, categoryId);
    const untried = await insertService(db, categoryId);
    const run = await seedRun(
      t,
      [{ serviceId: tried, row: { result: 'refused', resultReason: 'b2b_only' } }, untried],
      {
        status: 'queued',
      },
    );
    await write((tx) => outbox().applyRequested(tx, run.id));
    await loseNewest(PUBLISH_APPLY_EVENT, run.id);
    for (let round = 1; round <= 3; round++) {
      clock.advance(11 * MINUTE);
      expect((await reconcile()).passes.publish_runs, `round ${round}`).toMatchObject({ requested: 1 });
      await loseNewest(PUBLISH_APPLY_EVENT, run.id);
    }
    clock.advance(11 * MINUTE);
    const plans = await t.app.get(LostWorkReconcile, { strict: false }).plan();
    expect(plans.plans.get('publish_runs')).toMatchObject({
      checked: 1,
      exhausted: 0,
      items: [{ action: 'give_up', id: run.id, data: { step: 'apply' } }],
    });
    const runsBefore = await db.select().from(s.jobRuns).where(eq(s.jobRuns.job, LOST_WORK_RECONCILE_JOB));

    const result = await t.app.get(LostWorkReconcileProcessor, { strict: false }).process({ data: {} });

    expect(result.passes.publish_runs).toMatchObject({ requested: 0, gaveUp: 1 });
    expect(await eventsOf(PUBLISH_APPLY_EVENT, run.id)).toHaveLength(4);
    const failed = await runRow(run.id);
    expect(failed).toMatchObject({ status: 'failed', error: RUN_GIVEN_UP_ERROR, skippedCount: 1, refusedCount: 1 });
    expect(failed.finishedAt).toEqual(clock.now());
    const rows = await publishItemsOf(db, run.id);
    expect(rows.map((row) => [row.serviceId, row.result, row.resultReason])).toEqual([
      [tried, 'refused', 'b2b_only'],
      [untried, 'skipped', 'failed'],
    ]);
    expect(rows[1]!.resultDetail).toBe(RUN_STOPPED_DETAIL);
    // The run is recorded, and the next reconcile finds nothing more to do.
    expect(await db.select().from(s.jobRuns).where(eq(s.jobRuns.job, LOST_WORK_RECONCILE_JOB))).toHaveLength(
      runsBefore.length + 1,
    );
    clock.advance(11 * MINUTE);
    expect((await reconcile()).passes.publish_runs).toMatchObject({ checked: 0, gaveUp: 0 });
  });

  it('gives up a preparation that never wrote its rows: each service of its scope gets a row skipped: failed', async () => {
    await insertUsd(db);
    await insertDemoGroups(db);
    const categoryId = await insertCategory(db, { name: 'Carrier unlock' });
    const serviceIds = [await insertService(db, categoryId), await insertService(db, categoryId)];
    const run = await seedRun(t, [], {
      status: 'preparing',
      preparedAt: null,
      scope: { kind: 'services', serviceIds },
    });
    await write((tx) => outbox().prepareRequested(tx, run.id));
    await loseNewest(PUBLISH_PREPARE_EVENT, run.id);
    for (let round = 1; round <= 3; round++) {
      clock.advance(11 * MINUTE);
      expect((await reconcile()).passes.publish_runs, `round ${round}`).toMatchObject({ requested: 1 });
      await loseNewest(PUBLISH_PREPARE_EVENT, run.id);
    }
    clock.advance(11 * MINUTE);

    expect((await reconcile()).passes.publish_runs).toMatchObject({ gaveUp: 1 });

    expect(await runRow(run.id)).toMatchObject({
      status: 'failed',
      error: RUN_GIVEN_UP_ERROR,
      total: 2,
      skippedCount: 2,
    });
    const rows = await publishItemsOf(db, run.id);
    expect(rows.map((row) => [row.serviceId, row.result, row.resultReason])).toEqual(
      serviceIds.map((id) => [id, 'skipped', 'failed']),
    );
  });

  it('never takes up a stalled run staff made by hand on the old screens (decision 083)', async () => {
    const running = await seedRun(t, [], { status: 'running', attempt: 1, auto: false });
    const claimedAt = clock.now();
    const preparing = await seedRun(t, [], {
      status: 'preparing',
      preparedAt: null,
      prepareClaimedAt: claimedAt,
      auto: false,
    });
    await write((tx) => outbox().applyRequested(tx, running.id));
    await loseNewest(PUBLISH_APPLY_EVENT, running.id);
    await write((tx) => outbox().prepareRequested(tx, preparing.id));
    await loseNewest(PUBLISH_PREPARE_EVENT, preparing.id);
    clock.advance(11 * MINUTE);

    expect((await reconcile()).passes.publish_runs).toMatchObject({ checked: 0, requested: 0 });
    expect(await runRow(running.id)).toMatchObject({ status: 'running', attempt: 1 });
    expect(await runRow(preparing.id)).toMatchObject({ status: 'preparing', prepareClaimedAt: claimedAt });
    expect(await eventsOf(PUBLISH_APPLY_EVENT, running.id)).toHaveLength(1);
    expect(await eventsOf(PUBLISH_PREPARE_EVENT, preparing.id)).toHaveLength(1);
  });

  it('a preparing worker that only slept writes nothing once its run was taken up and claimed again', async () => {
    const run = await seedRun(t, [], { status: 'preparing', preparedAt: null });
    const first = await claimPrepare(db, run.id, clock.now());
    const sleeper = { runId: run.id, claimedAt: first!.prepareClaimedAt! };
    await write((tx) => outbox().prepareRequested(tx, run.id));
    await loseNewest(PUBLISH_PREPARE_EVENT, run.id);
    clock.advance(11 * MINUTE);
    // The reconcile takes the run up; the next job claims it with a later time.
    expect((await reconcile()).passes.publish_runs).toMatchObject({ requested: 1 });
    clock.advance(MINUTE);
    const second = await claimPrepare(db, run.id, clock.now());
    const live = { runId: run.id, claimedAt: second!.prepareClaimedAt! };

    // The worker that slept wakes up: its heartbeat, its close and its failure all find the run no longer its own.
    expect(await beatPrepare(db, sleeper, clock.now())).toBe(false);
    const closing = { status: 'queued' as const, total: 0, error: null, now: clock.now() };
    expect(await write((tx) => closePrepare(tx, sleeper, closing))).toBeUndefined();
    expect(await failPrepare(db, sleeper, 'Woke up late.', clock.now())).toBe(false);
    expect(await runRow(run.id)).toMatchObject({ status: 'preparing', error: null, prepareClaimedAt: live.claimedAt });

    // The live worker still writes.
    expect(await beatPrepare(db, live, clock.now())).toBe(true);
    expect(await write((tx) => closePrepare(tx, live, closing))).toMatchObject({ status: 'queued' });
  });
});
