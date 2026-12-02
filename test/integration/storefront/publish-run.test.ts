// A publish run's worker (feature 31, plan 31 sections 6.2, 6.5, 6.6 and 8.3; decision 083: automatic runs only, no staff route). The runs
// are seeded straight into their two tables. The chunks and the close, the rows left out with their reasons, idempotency, the guards of a
// worker's number, the failed rows.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setDefaultTimeout,
  spyOn,
} from 'bun:test';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { type Database, DbService, schema as s } from '@src/infra/db';
import { CatalogPriceVersion, RetailPrices } from '@src/modules/catalog';
import { OutboxRouteRegistry } from '@src/modules/platform';
import { jobDataOf } from '@src/modules/platform/outbox/outbox-payload';
import { ListingPublisher } from '@src/modules/storefront/application/listing-publisher';
import type { ListingPublishItem } from '@src/modules/storefront/db/schema';
import {
  PUBLISH_APPLY_EVENT,
  PUBLISH_JOBS,
  PublishOutbox,
} from '@src/modules/storefront/publish/application/publish-outbox';
import { type PublishRunOutcome, PublishRunner } from '@src/modules/storefront/publish/application/publish-runner';
import {
  MAX_ITEM_FAILURES,
  RUN_STOPPED_DETAIL,
  TOO_MANY_FAILURES_ERROR,
} from '@src/modules/storefront/publish/domain/publish-item';
import {
  beatApply,
  claimApply,
  closeApply,
  countItemResults,
  holdApply,
  lockApply,
  lockPendingItem,
  writeItemResult,
} from '@src/modules/storefront/publish/infra/publish.repository';
import { PublishApplyProcessor } from '@src/modules/storefront/publish/jobs/publish.processors';
import { LISTING_CHANGED_EVENT } from '@src/modules/storefront/search/application/search-signals';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory } from '../../support/catalog';
import { MINUTE, TestClock } from '../../support/clock';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { insertUsd } from '../../support/fixtures';
import { insertDemoGroups } from '../../support/pricing';
import { publishItemsOf, seedRun } from '../../support/publish';
import { expectRejection } from '../../support/rejection';
import { insertListingRow } from '../../support/storefront';

setDefaultTimeout(60_000);

const START = '2026-11-18T09:00:00.000Z';
const clock = new TestClock(START);
let t: TestApp;
let db: Database;
let admin: AdminApi;
let runner: PublishRunner;

beforeAll(async () => {
  t = await createTestApp({ clock });
  ({ db } = await testDb());
  runner = t.app.get(PublishRunner, { strict: false });
});
beforeEach(async () => {
  clock.set(START);
  await resetDb();
  await clearIdentityCaches(t);
  admin = await adminWith(t, ['pricing:*', 'storefront:*', 'catalog:*'], { name: 'Rami K.' });
});
afterEach(() => {
  mock.restore();
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

/** What a published service of cost 10.0000 sells at with no typed price: its cost (decision 083: nothing is written). */
const COST_PRICE = '10.0000';

interface World {
  readonly groups: Awaited<ReturnType<typeof insertDemoGroups>>;
  readonly categoryId: number;
}

/** USD, the demo groups (the last is the retail group) and a category open to every group (no shop price rule: decision 083). */
async function world(): Promise<World> {
  await insertUsd(db);
  const groups = await insertDemoGroups(db);
  const categoryId = await insertCategory(db, { name: 'Carrier unlock' });
  return { groups, categoryId };
}

let sequence = 0;

/**
 * Quick add services at cost 10.0000 (base price cost + 6 %, storefront floor 10.00, the cost), fulfilled automatically
 * through active links to one active supplier.
 */
async function services(w: World, count: number, categoryId = w.categoryId): Promise<number[]> {
  const rows = Array.from({ length: count }, () => {
    sequence += 1;
    return {
      categoryId,
      type: 'imei' as const,
      name: `Unlock ${sequence}`,
      code: `PUB-${sequence}-${crypto.randomUUID().slice(0, 6)}`,
      fulfillment: 'auto' as const,
      basePrice: '10.6000',
      cost: '10.0000',
      effectiveCost: '10.0000',
      minProfit: null,
      slaMinutes: 60,
    };
  });
  const ids = (await db.insert(s.services).values(rows).returning({ id: s.services.id })).map((row) => row.id);
  const [supplier] = await db
    .insert(s.suppliers)
    .values({
      name: `Publish source ${crypto.randomUUID().slice(0, 6)}`,
      driver: 'dhru',
      baseUrl: 'https://supplier.example.com',
      paramFormat: 'dhru_xml',
      creditRate: '1',
    })
    .returning({ id: s.suppliers.id });
  const remotes = await db
    .insert(s.supplierServices)
    .values(
      ids.map((id) => ({ supplierId: supplier!.id, remoteId: `r${id}`, type: 'IMEI', name: 'Remote', credit: '10' })),
    )
    .returning({ id: s.supplierServices.id });
  await db
    .insert(s.serviceSupplierLinks)
    .values(ids.map((serviceId, i) => ({ serviceId, supplierServiceId: remotes[i]!.id, priority: 1, isActive: true })));
  return ids;
}

const runOf = async (runId: number) =>
  (await db.select().from(s.listingPublishRuns).where(eq(s.listingPublishRuns.id, runId)))[0]!;

const listingsOf = (serviceIds: readonly number[]) =>
  db
    .select()
    .from(s.serviceListings)
    .where(inArray(s.serviceListings.serviceId, [...serviceIds]))
    .orderBy(asc(s.serviceListings.serviceId));

const retailRowsOf = (w: World, serviceIds: readonly number[]) =>
  db
    .select()
    .from(s.serviceGroupPrices)
    .where(
      and(inArray(s.serviceGroupPrices.serviceId, [...serviceIds]), eq(s.serviceGroupPrices.groupId, w.groups.retail)),
    )
    .orderBy(asc(s.serviceGroupPrices.serviceId));

const auditsOf = (action: string) =>
  db.select().from(s.auditLogs).where(eq(s.auditLogs.action, action)).orderBy(asc(s.auditLogs.id));

const CLOSE_AUDIT = 'published services to the storefront';
const ROW_AUDIT = 'published to the storefront';

const listingEvents = () => db.$count(s.outboxEvents, eq(s.outboxEvents.type, LISTING_CHANGED_EVENT));

const resultsOf = (rows: readonly ListingPublishItem[]) => rows.map((row) => row.result);
const count = <T>(rows: readonly T[], test: (row: T) => boolean) => rows.filter(test).length;

/** A row the runner cannot publish: this check makes a listing's insert fail, whatever else is right about it. */
const BOOM_CHECK = 'publish_run_test_boom';
const addBoomCheck = async () => {
  await db.execute(
    sql.raw(`alter table service_listings add constraint ${BOOM_CHECK} check (slug not like 'boom-%') not valid`),
  );
};
const dropBoomCheck = async () => {
  await db.execute(sql.raw(`alter table service_listings drop constraint if exists ${BOOM_CHECK}`));
};

const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });

describe('PublishRunner: a run to its end', () => {
  it('publishes 250 rows in 5 chunks; the rows left out are skipped with their reason; the close counts the rows, audits once and bumps once', async () => {
    const w = await world();
    const ids = await services(w, 253);
    const bump = spyOn(t.app.get(CatalogPriceVersion, { strict: false }), 'bump');
    const run = await seedRun(
      t,
      [
        ...ids.slice(0, 250),
        { serviceId: ids[250]!, row: { state: 'review', included: false, flags: ['title_long'] } },
        { serviceId: ids[251]!, row: { state: 'ready', included: false } },
        { serviceId: ids[252]!, row: { state: 'blocked', blockedReason: 'price_missing', included: false } },
      ],
      { requestedBy: admin.staffId },
    );
    const chunks: number[] = [];

    const outcome = await runner.run(run.id, {
      afterChunk: async ({ rows }) => {
        chunks.push(rows);
        // The heartbeat of the chunk is written before the hook runs.
        expect((await runOf(run.id)).heartbeatAt).toEqual(clock.now());
        clock.advance(1_000);
      },
    });

    expect(outcome).toBe('succeeded');
    expect(chunks).toEqual([50, 50, 50, 50, 50]);
    const rows = await publishItemsOf(db, run.id);
    expect(count(rows, (row) => row.result === 'published')).toBe(250);
    for (const row of rows.slice(0, 250)) {
      expect(row).toMatchObject({
        result: 'published',
        resultReason: null,
        resultDetail: null,
        publishedPrice: COST_PRICE,
      });
      expect(row.listingId).not.toBeNull();
      expect(row.finishedAt).toEqual(expect.any(Date));
    }
    // Decision 083: a row in review ends with the first flag that needs a person, a blocked row with its reason; an unticked ready row
    // (only an older run of the console screens holds one) with left_out.
    expect(rows.slice(250).map((row) => [row.result, row.resultReason, row.listingId])).toEqual([
      ['skipped', 'title_long', null],
      ['skipped', 'left_out', null],
      ['skipped', 'price_missing', null],
    ]);

    const closed = await runOf(run.id);
    expect(closed).toMatchObject({
      status: 'succeeded',
      attempt: 1,
      error: null,
      publishedCount: 250,
      skippedCount: 3,
      refusedCount: 0,
    });
    expect(closed.startedAt).toEqual(new Date(START));
    expect(closed.finishedAt).toEqual(clock.now());
    expect(closed.heartbeatAt).toEqual(clock.now());

    const audits = await auditsOf(CLOSE_AUDIT);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'system',
      entityType: 'publish_run',
      entityId: run.id,
      entityLabel: `Publish run #${run.id}`,
      after: {
        status: 'succeeded',
        total: 253,
        published: 250,
        skipped: 3,
        refused: 0,
        listed: true,
        requestedBy: admin.staffId,
      },
    });
    expect(audits[0]!.after).not.toHaveProperty('error');
    expect(await auditsOf(ROW_AUDIT)).toHaveLength(250);
    expect(await listingEvents()).toBe(250);
    expect(bump).toHaveBeenCalledTimes(1);

    const listings = await listingsOf(ids);
    expect(listings).toHaveLength(250);
    expect(listings.every((listing) => listing.isListed)).toBe(true);
    // No price is written (decision 083): the shop sells them at their cost.
    expect(await retailRowsOf(w, ids)).toEqual([]);
  });

  it('writes on each row what the publisher answered, and writes nothing else for a refused row', async () => {
    const w = await world();
    const [plain, disabled, listed, moved, taken, holder] = await services(w, 6);
    const run = await seedRun(t, [plain!, disabled!, listed!, moved!, taken!]);
    const [, , , , takenRow] = run.items;

    await db.update(s.services).set({ status: 'disabled' }).where(eq(s.services.id, disabled!));
    await insertListingRow(db, listed!, { slug: 'made-by-staff' });
    await db.update(s.services).set({ effectiveCost: '100.0000' }).where(eq(s.services.id, moved!));
    await insertListingRow(db, holder!, { slug: takenRow!.slug });

    expect(await runner.run(run.id)).toBe('succeeded');

    const rows = await publishItemsOf(db, run.id);
    expect(rows.map((row) => [row.result, row.resultReason])).toEqual([
      ['published', null],
      ['refused', 'service_disabled'],
      ['skipped', 'already_listed'],
      // Decision 083: no publish limit; a cost that moved since the preview is published at the new cost, and says so.
      ['published', null],
      ['published', null],
    ]);
    expect(rows[3]!.resultDetail).toBe('The price is $100.00, not the $10.00 of the preview.');
    expect(rows[3]).toMatchObject({ publishedPrice: '100.0000' });
    expect(rows[4]!.resultDetail).toBe(`The address ${takenRow!.slug} was taken: the listing got ${takenRow!.slug}-2.`);
    expect(rows[1]).toMatchObject({ listingId: null, publishedPrice: null });

    expect((await listingsOf([disabled!])).length).toBe(0);
    expect(await retailRowsOf(w, [disabled!, listed!, moved!])).toEqual([]);
    expect(await runOf(run.id)).toMatchObject({ publishedCount: 3, skippedCount: 1, refusedCount: 1 });
    expect(await auditsOf(ROW_AUDIT)).toHaveLength(3);
  });

  it('a run with `listed: false` leaves its listings priced and off, and says so in the close', async () => {
    const w = await world();
    const ids = await services(w, 2);
    const run = await seedRun(t, ids, { listed: false });

    expect(await runner.run(run.id)).toBe('succeeded');

    const listings = await listingsOf(ids);
    expect(listings.map((listing) => [listing.isListed, listing.listedAt])).toEqual([
      [false, null],
      [false, null],
    ]);
    expect(await retailRowsOf(w, ids)).toEqual([]);
    expect((await auditsOf(CLOSE_AUDIT))[0]!.after).toMatchObject({ listed: false, published: 2 });
  });

  it('closes a run with nothing to publish, and moves no price version', async () => {
    const w = await world();
    const ids = await services(w, 2);
    const bump = spyOn(t.app.get(CatalogPriceVersion, { strict: false }), 'bump');
    const run = await seedRun(
      t,
      ids.map((serviceId) => ({ serviceId, row: { included: false } })),
    );

    expect(await runner.run(run.id)).toBe('succeeded');

    expect(resultsOf(await publishItemsOf(db, run.id))).toEqual(['skipped', 'skipped']);
    expect(await runOf(run.id)).toMatchObject({ status: 'succeeded', publishedCount: 0, skippedCount: 2 });
    expect(bump).not.toHaveBeenCalled();
  });

  it('claims only a queued run', async () => {
    const w = await world();
    const ids = await services(w, 1);
    for (const status of ['draft', 'preparing', 'running', 'succeeded', 'failed', 'cancelled'] as const) {
      const run = await seedRun(t, ids, { status });
      expect(await runner.run(run.id)).toBe('not_queued');
      expect(await runOf(run.id)).toMatchObject({ status, attempt: 0 });
      expect(resultsOf(await publishItemsOf(db, run.id))).toEqual([null]);
    }
    expect(await runner.run(999_999)).toBe('not_queued');
    expect(await listingsOf(ids)).toEqual([]);
  });
});

describe('PublishRunner: idempotency', () => {
  it('does nothing the second time', async () => {
    const w = await world();
    const ids = await services(w, 3);
    const bump = spyOn(t.app.get(CatalogPriceVersion, { strict: false }), 'bump');
    const run = await seedRun(t, ids);

    expect(await runner.run(run.id)).toBe('succeeded');
    const rows = await publishItemsOf(db, run.id);
    const closed = await runOf(run.id);
    clock.advance(MINUTE);

    expect(await runner.run(run.id)).toBe('not_queued');
    expect(await publishItemsOf(db, run.id)).toEqual(rows);
    expect(await runOf(run.id)).toEqual(closed);
    expect(await auditsOf(CLOSE_AUDIT)).toHaveLength(1);
    expect(bump).toHaveBeenCalledTimes(1);
  });

  it('two workers started together: one claim wins and each service is published once', async () => {
    const w = await world();
    const ids = await services(w, 60);
    const run = await seedRun(t, ids);

    const outcomes = await Promise.all([runner.run(run.id), runner.run(run.id)]);

    expect(outcomes.sort()).toEqual(['not_queued', 'succeeded']);
    expect(await listingsOf(ids)).toHaveLength(60);
    expect(await retailRowsOf(w, ids)).toEqual([]);
    expect(await auditsOf(ROW_AUDIT)).toHaveLength(60);
    expect(await auditsOf(CLOSE_AUDIT)).toHaveLength(1);
    expect(await runOf(run.id)).toMatchObject({ status: 'succeeded', attempt: 1, publishedCount: 60 });
  });

  it('two runs over the same services: the first transaction of each service wins, the other row is skipped', async () => {
    const w = await world();
    const ids = await services(w, 30);
    const first = await seedRun(t, ids);
    const second = await seedRun(t, ids);

    expect(await Promise.all([runner.run(first.id), runner.run(second.id)])).toEqual(['succeeded', 'succeeded']);

    const rows = [...(await publishItemsOf(db, first.id)), ...(await publishItemsOf(db, second.id))];
    expect(count(rows, (row) => row.result === 'published')).toBe(30);
    expect(count(rows, (row) => row.result === 'skipped' && row.resultReason === 'already_listed')).toBe(30);
    expect(await listingsOf(ids)).toHaveLength(30);
    expect(await auditsOf(ROW_AUDIT)).toHaveLength(30);
  });

  it('the job, delivered twice through its processor, publishes once', async () => {
    const w = await world();
    const ids = await services(w, 2);
    const run = await seedRun(t, ids);
    // The close of the run's preparation writes the event (`PublishPreparer`); here it is written by hand.
    await t.app
      .get(DbService)
      .runInTransaction(({ tx }) => t.app.get(PublishOutbox, { strict: false }).applyRequested(tx, run.id));
    const [event] = await db.select().from(s.outboxEvents).where(eq(s.outboxEvents.type, PUBLISH_APPLY_EVENT));
    expect(event).toMatchObject({ aggregateType: 'listing_publish_runs', aggregateId: run.id });
    const job = { name: PUBLISH_JOBS.apply, data: jobDataOf(event!) };
    expect(job.data.payload).toEqual({ runId: run.id });
    const processor = new PublishApplyProcessor(runner);

    expect(await processor.process(job as never)).toBe('succeeded');
    expect(await processor.process(job as never)).toBe('not_queued');

    expect(await listingsOf(ids)).toHaveLength(2);
    expect(await auditsOf(CLOSE_AUDIT)).toHaveLength(1);
    expect(() => processor.process({ name: PUBLISH_JOBS.apply, data: { aggregateId: 0 } } as never)).toThrow(
      'no run id',
    );
  });

  it('both processes route the events of a run to the imports queue', () => {
    const registry = t.app.get(OutboxRouteRegistry, { strict: false });
    expect(registry.routesOf(PUBLISH_APPLY_EVENT)).toEqual([
      { type: PUBLISH_APPLY_EVENT, queue: 'imports', jobName: 'publish_apply' },
    ]);
    // Decision 083: the run switch went with the staff routes.
    expect(registry.routesOf('storefront.publish_set_listed')).toEqual([]);
  });
});

describe('PublishRunner: the guards of a worker', () => {
  it('every write of a worker requires its own number', async () => {
    const w = await world();
    const ids = await services(w, 2);
    const run = await seedRun(t, ids, { status: 'running', attempt: 3 });
    const stale = { runId: run.id, attempt: 2 };
    const mine = { runId: run.id, attempt: 3 };
    const now = clock.now();
    const closing = { status: 'succeeded', error: null, counts: await countItemResults(db, run.id), now } as const;
    const before = await runOf(run.id);
    clock.advance(MINUTE);
    const later = clock.now();

    const database = t.app.get(DbService);
    expect(await beatApply(db, stale, later)).toBe(false);
    await database.runInTransaction(async ({ tx }) => {
      expect(await holdApply(tx, stale)).toBeUndefined();
      expect(await lockApply(tx, stale)).toBe(false);
      expect(await closeApply(tx, stale, closing)).toBeUndefined();
    });
    expect(await runOf(run.id)).toEqual(before);

    expect(await beatApply(db, mine, later)).toBe(true);
    expect((await runOf(run.id)).heartbeatAt).toEqual(later);
    await database.runInTransaction(async ({ tx }) => {
      expect(await holdApply(tx, mine)).toEqual({ listed: true, requestedBy: null });
      expect(await lockApply(tx, mine)).toBe(true);
      expect(await closeApply(tx, mine, closing)).toMatchObject({ status: 'succeeded' });
    });
  });

  it('a result is written once: the first stands', async () => {
    const w = await world();
    const run = await seedRun(t, await services(w, 1));
    const [item] = run.items;
    const first = {
      result: 'refused',
      reason: 'failed',
      detail: 'first',
      listingId: null,
      publishedPrice: null,
    } as const;

    await t.app.get(DbService).runInTransaction(async ({ tx }) => {
      expect(await lockPendingItem(tx, run.id, item!.id)).toMatchObject({ id: item!.id, result: null });
      // Of another run it is not found, whatever its id.
      expect(await lockPendingItem(tx, run.id + 1, item!.id)).toBeUndefined();
    });

    expect(await writeItemResult(db, item!.id, first, clock.now())).toBe(true);
    expect(await writeItemResult(db, item!.id, { ...first, result: 'skipped', detail: 'second' }, clock.now())).toBe(
      false,
    );

    expect((await publishItemsOf(db, run.id))[0]).toMatchObject({ result: 'refused', resultDetail: 'first' });
    await t.app.get(DbService).runInTransaction(async ({ tx }) => {
      expect(await lockPendingItem(tx, run.id, item!.id)).toBeUndefined();
    });
  });
});

describe('PublishRunner: what changed under a worker', () => {
  it('leaves alone a row that got a result since its chunk was read', async () => {
    const w = await world();
    const ids = await services(w, 2);
    const run = await seedRun(t, ids);
    const [taken] = run.items;
    const retail = t.app.get(RetailPrices, { strict: false });
    const publisher = t.app.get(ListingPublisher, { strict: false });
    const publishLocked = spyOn(publisher, 'publishLocked');
    spyOn(publisher, 'lock').mockImplementationOnce(async (tx, serviceId) => {
      await db
        .update(s.listingPublishItems)
        .set({ result: 'skipped', resultReason: 'left_out', finishedAt: clock.now() })
        .where(eq(s.listingPublishItems.id, taken!.id));
      return retail.lockLiveService(tx, serviceId);
    });

    expect(await runner.run(run.id)).toBe('succeeded');

    expect(publishLocked).toHaveBeenCalledTimes(1);
    expect((await publishItemsOf(db, run.id)).map((row) => [row.result, row.resultReason])).toEqual([
      ['skipped', 'left_out'],
      ['published', null],
    ]);
    expect(await listingsOf([taken!.serviceId])).toEqual([]);
    expect(await runOf(run.id)).toMatchObject({ publishedCount: 1, skippedCount: 1 });
  });
});

describe('PublishRunner: rows that fail', () => {
  // Also before: a run that died in one of these tests must not leave the check behind for the next.
  beforeEach(dropBoomCheck);
  afterEach(dropBoomCheck);

  it('20 unexpected failures end the run failed, the rest untried and skipped with the reason failed (decision 083)', async () => {
    const w = await world();
    const ids = await services(w, MAX_ITEM_FAILURES + 5);
    const run = await seedRun(
      t,
      ids.map((serviceId) => ({ serviceId, input: { slug: `boom-${serviceId}` } })),
      { requestedBy: admin.staffId },
    );
    const bump = spyOn(t.app.get(CatalogPriceVersion, { strict: false }), 'bump');
    await addBoomCheck();

    expect(await runner.run(run.id)).toBe('failed');

    const rows = await publishItemsOf(db, run.id);
    for (const row of rows.slice(0, MAX_ITEM_FAILURES)) {
      expect(row).toMatchObject({
        result: 'refused',
        resultReason: 'failed',
        resultDetail: BOOM_CHECK,
        listingId: null,
      });
    }
    // Decision 083: the rows the run never tried still end with a reason, which their service's publishFailure shows.
    for (const row of rows.slice(MAX_ITEM_FAILURES)) {
      expect(row).toMatchObject({ result: 'skipped', resultReason: 'failed', resultDetail: RUN_STOPPED_DETAIL });
      expect(row.finishedAt).toEqual(clock.now());
    }
    expect(await listingsOf(ids)).toEqual([]);
    expect(await retailRowsOf(w, ids)).toEqual([]);
    expect(await auditsOf(ROW_AUDIT)).toEqual([]);
    const failed = await runOf(run.id);
    expect(failed).toMatchObject({
      status: 'failed',
      error: TOO_MANY_FAILURES_ERROR,
      publishedCount: 0,
      skippedCount: 5,
      refusedCount: MAX_ITEM_FAILURES,
    });
    expect(failed.finishedAt).toEqual(clock.now());
    expect((await auditsOf(CLOSE_AUDIT))[0]!.after).toEqual({
      status: 'failed',
      total: ids.length,
      published: 0,
      skipped: 5,
      refused: MAX_ITEM_FAILURES,
      listed: true,
      requestedBy: admin.staffId,
      error: TOO_MANY_FAILURES_ERROR,
    });
    expect(bump).not.toHaveBeenCalled();
  });

  it('a run closed failed by 20 failures moves the price version once when some rows were published', async () => {
    const w = await world();
    const ids = await services(w, MAX_ITEM_FAILURES + 3);
    const run = await seedRun(
      t,
      ids.map((serviceId, at) => (at < 3 ? serviceId : { serviceId, input: { slug: `boom-${serviceId}` } })),
    );
    const bump = spyOn(t.app.get(CatalogPriceVersion, { strict: false }), 'bump');
    await addBoomCheck();

    expect(await runner.run(run.id)).toBe('failed');

    expect(await runOf(run.id)).toMatchObject({
      status: 'failed',
      error: TOO_MANY_FAILURES_ERROR,
      publishedCount: 3,
      refusedCount: MAX_ITEM_FAILURES,
    });
    expect(bump).toHaveBeenCalledTimes(1);
  });

  it('a run closed failed by an error outside the rows moves the price version once when some rows were published', async () => {
    const w = await world();
    const ids = await services(w, 60);
    const run = await seedRun(t, ids);
    const bump = spyOn(t.app.get(CatalogPriceVersion, { strict: false }), 'bump');

    await expectRejection(
      runner.run(run.id, {
        afterChunk: () => {
          throw new Error('The chunk went wrong.');
        },
      }),
      'The chunk went wrong.',
    );

    expect(await runOf(run.id)).toMatchObject({ status: 'failed', publishedCount: 50 });
    expect(bump).toHaveBeenCalledTimes(1);
  });

  it('one failed row is rolled back whole and the run goes on', async () => {
    const w = await world();
    const [good, bad, last] = await services(w, 3);
    const run = await seedRun(t, [good!, { serviceId: bad!, input: { slug: `boom-${bad}` } }, last!]);
    await addBoomCheck();

    expect(await runner.run(run.id)).toBe('succeeded');

    const rows = await publishItemsOf(db, run.id);
    expect(rows.map((row) => [row.result, row.resultReason, row.resultDetail])).toEqual([
      ['published', null, null],
      ['refused', 'failed', BOOM_CHECK],
      ['published', null, null],
    ]);
    expect(await listingsOf([bad!])).toEqual([]);
    expect(await retailRowsOf(w, [bad!])).toEqual([]);
    expect(await runOf(run.id)).toMatchObject({ status: 'succeeded', publishedCount: 2, refusedCount: 1 });
  });

  it('a deadlock is tried once more', async () => {
    const w = await world();
    const ids = await services(w, 2);
    const run = await seedRun(t, ids);
    const publishLocked = spyOn(t.app.get(ListingPublisher, { strict: false }), 'publishLocked');
    publishLocked.mockImplementationOnce(() => Promise.reject(deadlock()));

    expect(await runner.run(run.id)).toBe('succeeded');

    expect(publishLocked).toHaveBeenCalledTimes(3);
    expect(resultsOf(await publishItemsOf(db, run.id))).toEqual(['published', 'published']);
  });

  it('a row that deadlocks twice is refused, with no statement in its detail', async () => {
    const w = await world();
    const ids = await services(w, 2);
    const run = await seedRun(t, ids);
    const publishLocked = spyOn(t.app.get(ListingPublisher, { strict: false }), 'publishLocked');
    publishLocked
      .mockImplementationOnce(() => Promise.reject(deadlock()))
      .mockImplementationOnce(() => Promise.reject(deadlock()));

    expect(await runner.run(run.id)).toBe('succeeded');

    const rows = await publishItemsOf(db, run.id);
    expect(rows[0]).toMatchObject({ result: 'refused', resultReason: 'failed', resultDetail: 'unexpected error' });
    expect(rows[1]).toMatchObject({ result: 'published' });
  });

  it('a worker that lost the run records no failure', async () => {
    const w = await world();
    const ids = await services(w, 120);
    const run = await seedRun(t, ids);
    const lock = spyOn(t.app.get(ListingPublisher, { strict: false }), 'lock');
    let letSecondGoOn!: () => void;
    const secondMayGoOn = new Promise<void>((resolve) => (letSecondGoOn = resolve));
    let secondIsInside!: () => void;
    const secondInside = new Promise<void>((resolve) => (secondIsInside = resolve));
    let second: Promise<PublishRunOutcome> | undefined;

    const first = await runner.run(run.id, {
      afterChunk: async () => {
        if (second !== undefined) return;
        // A second claim of the run (no route resumes a run since decision 083; the guard still stands).
        await db.update(s.listingPublishRuns).set({ status: 'queued' }).where(eq(s.listingPublishRuns.id, run.id));
        second = runner.run(run.id, {
          afterChunk: async () => {
            secondIsInside();
            await secondMayGoOn;
          },
        });
        await secondInside;
        // The first worker's next row fails before it reaches the run row.
        lock.mockImplementationOnce(() => Promise.reject(new Error('The lock failed.')));
      },
    });

    expect(first).toBe('stopped');
    expect(count(await publishItemsOf(db, run.id), (row) => row.resultReason === 'failed')).toBe(0);
    letSecondGoOn();
    expect(await second!).toBe('succeeded');
    expect(count(await publishItemsOf(db, run.id), (row) => row.result === 'published')).toBe(120);
  });

  it('an unexpected error outside the rows closes the run failed and is rethrown', async () => {
    const w = await world();
    const ids = await services(w, 60);
    const run = await seedRun(t, ids);

    await expectRejection(
      runner.run(run.id, {
        afterChunk: () => {
          throw new Error('The chunk went wrong.');
        },
      }),
      'The chunk went wrong.',
    );

    const failed = await runOf(run.id);
    expect(failed).toMatchObject({
      status: 'failed',
      error: 'The chunk went wrong.',
      publishedCount: 50,
      skippedCount: 10,
    });
    expect((await auditsOf(CLOSE_AUDIT))[0]!.after).toMatchObject({ status: 'failed', published: 50, skipped: 10 });
    expect(await listingsOf(ids)).toHaveLength(50);
    // The ten rows the run never tried end skipped with the reason failed (decision 083).
    const untried = (await publishItemsOf(db, run.id)).filter((row) => row.result !== 'published');
    expect(untried.map((row) => [row.result, row.resultReason])).toEqual(Array(10).fill(['skipped', 'failed']));
  });
});

describe('the claims', () => {
  it('one claim of two gets the run', async () => {
    const w = await world();
    const ids = await services(w, 1);
    const run = await seedRun(t, ids);

    const claims = await Promise.all([claimApply(db, run.id, clock.now()), claimApply(db, run.id, clock.now())]);

    expect(claims.flatMap((claim) => (claim === undefined ? [] : [claim.attempt]))).toEqual([1]);
    expect(await runOf(run.id)).toMatchObject({ status: 'running', attempt: 1 });
  });
});
