// The one-time retry of decision 085: one automatic run of every live, active service without a listing whose latest automatic attempt ended
// with a reason the decision removed; nothing else is retried, a second run makes nothing, and the run publishes those services under the
// new rules (a flagged title, a title over 200 characters, a name with no Latin word). A service an automatic run the old code prepared
// still holds (queued or running) is never put in a second live run: that run, applied by the new code, publishes it. Real Postgres and
// Redis.
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { asc, eq, inArray } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Database, schema as s } from '@src/infra/db';
import { OutboxRouteRegistry } from '@src/modules/platform';
import {
  PUBLISH_HOLDS_RETRY_EVENT,
  PUBLISH_HOLDS_RETRY_JOB,
  PublishHoldsRetry,
  PublishHoldsRetryModule,
} from '@src/modules/storefront';
import type { NewListingPublishItem } from '@src/modules/storefront/db/schema';
import { PUBLISH_PREPARE_EVENT } from '@src/modules/storefront/publish/application/publish-outbox';
import { PublishPreparer } from '@src/modules/storefront/publish/application/publish-preparer';
import { PublishRunner } from '@src/modules/storefront/publish/application/publish-runner';
import { REMOVED_HOLD_REASONS } from '@src/modules/storefront/publish/domain/publish-item';
import { PublishHoldsRetryProcessor } from '@src/modules/storefront/publish/jobs/publish-holds-retry.processor';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory } from '../../support/catalog';
import { TestClock } from '../../support/clock';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { insertUsd } from '../../support/fixtures';
import { insertDemoGroups } from '../../support/pricing';
import { publishItemsOf, seedRun } from '../../support/publish';
import { insertListingRow } from '../../support/storefront';

setDefaultTimeout(60_000);

const START = '2026-12-02T09:00:00.000Z';
const clock = new TestClock(START);
let t: TestApp;
let db: Database;
let retry: PublishHoldsRetry;

beforeAll(async () => {
  t = await createTestApp({ clock, imports: [PublishHoldsRetryModule] });
  ({ db } = await testDb());
  retry = t.app.get(PublishHoldsRetry, { strict: false });
});
beforeEach(async () => {
  clock.set(START);
  await resetDb();
  await clearIdentityCaches(t);
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

/** U+0627 U+0644 U+062E U+062F U+0645 U+0629: a name written in Arabic script, with escapes (decision 039). */
const ARABIC_NAME = '\u0627\u0644\u062e\u062f\u0645\u0629';

let sequence = 0;

/** USD, the demo groups (the retail group among them) and a category open to every group. */
async function world(): Promise<number> {
  await insertUsd(db);
  await insertDemoGroups(db);
  return insertCategory(db, { name: 'Carrier unlock' });
}

/**
 * One automatic service at cost 10.0000 with an active link to an available supplier service of an active supplier, so it could go on
 * the shop.
 */
async function service(categoryId: number, name: string, remoteName = 'Remote service'): Promise<number> {
  sequence += 1;
  const [row] = await db
    .insert(s.services)
    .values({
      categoryId,
      type: 'imei',
      name,
      code: `RETRY-${sequence}-${crypto.randomUUID().slice(0, 6)}`,
      fulfillment: 'auto',
      basePrice: '10.0000',
      cost: '10.0000',
      effectiveCost: '10.0000',
      slaMinutes: 60,
    })
    .returning({ id: s.services.id });
  const [supplier] = await db
    .insert(s.suppliers)
    .values({
      name: `Retry source ${sequence}`,
      driver: 'dhru',
      baseUrl: 'https://supplier.example.com',
      paramFormat: 'dhru_xml',
      creditRate: '1',
    })
    .returning({ id: s.suppliers.id });
  const [remote] = await db
    .insert(s.supplierServices)
    .values({ supplierId: supplier!.id, remoteId: `r${sequence}`, type: 'IMEI', name: remoteName, credit: '10' })
    .returning({ id: s.supplierServices.id });
  await db
    .insert(s.serviceSupplierLinks)
    .values({ serviceId: row!.id, supplierServiceId: remote!.id, priority: 1, isActive: true });
  return row!.id;
}

/** A finished attempt of a service: a closed run (automatic unless told) whose row ended with a result and a reason. */
async function attempt(
  serviceId: number,
  reason: string,
  options: { auto?: boolean; result?: 'skipped' | 'refused'; at?: string } = {},
): Promise<void> {
  const at = new Date(options.at ?? '2026-12-01T10:00:00.000Z');
  const row: Partial<NewListingPublishItem> = {
    state: (REMOVED_HOLD_REASONS as readonly string[]).slice(0, 5).includes(reason) ? 'review' : 'blocked',
    included: false,
    result: options.result ?? 'skipped',
    resultReason: reason,
    finishedAt: at,
  };
  await seedRun(t, [{ serviceId, row }], { status: 'succeeded', auto: options.auto ?? true, finishedAt: at });
}

const runsOf = () => db.select().from(s.listingPublishRuns).orderBy(asc(s.listingPublishRuns.id));

describe('PublishHoldsRetry.run', () => {
  it('makes one automatic run of the services whose latest automatic attempt ended with a removed reason, and nothing else', async () => {
    const categoryId = await world();
    const retried: number[] = [];
    for (const reason of REMOVED_HOLD_REASONS) {
      const id = await service(categoryId, `Retried ${reason}`);
      await attempt(id, reason, { result: reason === 'title_missing' ? 'refused' : 'skipped' });
      retried.push(id);
    }
    // The latest attempt decides: a removed reason after another one is retried, another reason after a removed one is not.
    const laterHeld = await service(categoryId, 'Later held');
    await attempt(laterHeld, 'supplier_unavailable', { at: '2026-11-30T10:00:00.000Z' });
    await attempt(laterHeld, 'quantity_text', { at: '2026-12-01T11:00:00.000Z' });
    retried.push(laterHeld);
    const laterOther = await service(categoryId, 'Later other');
    await attempt(laterOther, 'title_long', { at: '2026-11-30T10:00:00.000Z' });
    await attempt(laterOther, 'supplier_unavailable', { at: '2026-12-01T11:00:00.000Z' });

    // Not retried: another reason, a listing since, a disabled or archived service, a run staff made by hand, a run in flight.
    const otherReason = await service(categoryId, 'Other reason');
    await attempt(otherReason, 'supplier_unavailable');
    const listed = await service(categoryId, 'Listed since');
    await attempt(listed, 'title_long');
    await insertListingRow(db, listed, { slug: 'listed-since' });
    const disabled = await service(categoryId, 'Disabled');
    await attempt(disabled, 'duplicate_name');
    await db.update(s.services).set({ status: 'disabled' }).where(eq(s.services.id, disabled));
    const archived = await service(categoryId, 'Archived');
    await attempt(archived, 'title_taken');
    await db
      .update(s.services)
      .set({ status: 'disabled', archivedAt: new Date(START) })
      .where(eq(s.services.id, archived));
    const staffRun = await service(categoryId, 'Staff run');
    await attempt(staffRun, 'left_out', { auto: false });
    await attempt(staffRun, 'title_long', { auto: false, at: '2026-12-01T12:00:00.000Z' });
    const inFlight = await service(categoryId, 'In flight');
    await attempt(inFlight, 'multi_country');
    await db.insert(s.listingPublishRuns).values({
      status: 'preparing',
      source: 'console',
      auto: true,
      scope: { kind: 'services', serviceIds: [inFlight] },
      rulesVersion: 1,
      heartbeatAt: new Date(START),
    });
    const runsBefore = (await runsOf()).length;

    const outcome = await retry.run();

    expect(outcome.services).toBe(retried.length);
    const runs = await runsOf();
    expect(runs).toHaveLength(runsBefore + 1);
    const run = runs.at(-1)!;
    expect(outcome.runId).toBe(run.id);
    expect(run).toMatchObject({
      status: 'preparing',
      auto: true,
      listed: true,
      source: 'console',
      requestedBy: null,
      scope: { kind: 'services', serviceIds: [...retried].sort((a, b) => a - b) },
    });
    const [prepare] = await db
      .select()
      .from(s.outboxEvents)
      .where(eq(s.outboxEvents.type, PUBLISH_PREPARE_EVENT))
      .orderBy(asc(s.outboxEvents.id));
    expect(prepare).toMatchObject({ aggregateType: 'listing_publish_runs', aggregateId: run.id });
  });

  it('is idempotent: a second run, before or after the first run is prepared, makes no second run', async () => {
    const categoryId = await world();
    const id = await service(categoryId, 'Twice');
    await attempt(id, 'title_long');
    const first = await retry.run();
    expect(first.services).toBe(1);

    expect(await retry.run()).toEqual({ services: 0, runId: null });
    await t.app.get(PublishPreparer, { strict: false }).run(first.runId!);
    expect(await retry.run()).toEqual({ services: 0, runId: null });
    await t.app.get(PublishRunner, { strict: false }).run(first.runId!);
    expect(await retry.run()).toEqual({ services: 0, runId: null });
    expect((await runsOf()).filter((run) => run.requestedBy === null && run.status !== 'succeeded')).toHaveLength(0);
  });

  it('leaves a service a queued run the old code prepared holds to that run, whose apply now publishes it', async () => {
    const categoryId = await world();
    const held = await service(categoryId, 'Held by a flag');
    // An earlier attempt ended with a removed reason, so the retry would take it, were it not in a live run.
    await attempt(held, 'title_long', { at: '2026-11-30T10:00:00.000Z' });
    const blockedLong = await service(categoryId, 'Blocked by its length');
    const blockedEmpty = await service(categoryId, ARABIC_NAME);
    const unticked = await service(categoryId, 'Unticked by staff');
    const priceless = await service(categoryId, 'Blocked by the price');
    // An automatic run the old code prepared, still queued at the deploy: the removed reasons left its rows unticked.
    const old = await seedRun(t, [
      { serviceId: held, row: { state: 'review', included: false, flags: ['title_long', 'duplicate_name'] } },
      { serviceId: blockedLong, row: { state: 'blocked', included: false, blockedReason: 'title_too_long' } },
      {
        serviceId: blockedEmpty,
        input: { title: '', slug: '' },
        row: { state: 'blocked', included: false, blockedReason: 'title_missing' },
      },
      { serviceId: unticked, row: { state: 'ready', included: false } },
      { serviceId: priceless, row: { state: 'blocked', included: false, blockedReason: 'price_missing' } },
    ]);
    const runsBefore = (await runsOf()).length;

    // No second live run for a service the queued run holds.
    expect(await retry.run()).toEqual({ services: 0, runId: null });
    expect(await runsOf()).toHaveLength(runsBefore);

    expect(await t.app.get(PublishRunner, { strict: false }).run(old.id)).toBe('succeeded');
    const rows = await publishItemsOf(db, old.id);
    expect(rows.map((row) => [row.serviceId, row.result, row.resultReason])).toEqual([
      [held, 'published', null],
      [blockedLong, 'published', null],
      [blockedEmpty, 'published', null],
      // What a person decided, and a block that stays, end as before.
      [unticked, 'skipped', 'left_out'],
      [priceless, 'skipped', 'price_missing'],
    ]);
    const [emptyListing] = await db
      .select()
      .from(s.serviceListings)
      .where(eq(s.serviceListings.serviceId, blockedEmpty));
    // The empty title falls back to the service's name, and a name with no Latin word gives the address service-<id>.
    expect(emptyListing).toMatchObject({ publicTitle: ARABIC_NAME, slug: `service-${blockedEmpty}` });
    // Nothing is left for the retry.
    expect(await retry.run()).toEqual({ services: 0, runId: null });
  });

  it('makes nothing when no attempt ended with a removed reason', async () => {
    const categoryId = await world();
    await attempt(await service(categoryId, 'Unavailable'), 'supplier_unavailable');
    const before = (await runsOf()).length;
    expect(await retry.run()).toEqual({ services: 0, runId: null });
    expect(await runsOf()).toHaveLength(before);
  });

  it('publishes the retried services under the new rules: a flagged title, one over 200 characters, a name with no Latin word', async () => {
    const categoryId = await world();
    const twinA = await service(categoryId, 'Samsung Galaxy KG Lock Remove');
    const twinB = await service(categoryId, 'Samsung Galaxy KG Lock Remove');
    const longName = `Unlock ${'Samsung Galaxy S24 Ultra '.repeat(12)}Premium`.trim();
    const long = await service(categoryId, longName);
    const arabic = await service(categoryId, ARABIC_NAME, 'Remote Network Unlock');
    await attempt(twinA, 'duplicate_name');
    await attempt(twinB, 'duplicate_name');
    await attempt(long, 'title_too_long');
    await attempt(arabic, 'title_missing', { result: 'refused' });

    const { runId } = await retry.run();
    expect(await t.app.get(PublishPreparer, { strict: false }).run(runId!)).toBe('queued');
    expect(await t.app.get(PublishRunner, { strict: false }).run(runId!)).toBe('succeeded');

    const rows = await publishItemsOf(db, runId!);
    expect(rows.map((row) => [row.serviceId, row.state, row.result])).toEqual(
      [twinA, twinB, long, arabic].map((id) => [id, 'ready', 'published']),
    );
    const byService = new Map(rows.map((row) => [row.serviceId, row]));
    expect(byService.get(twinA)!.flags).toContain('duplicate_name');
    expect(byService.get(long)!.title.length).toBeGreaterThan(200);
    expect(byService.get(long)!.flags).toContain('title_long');
    const listings = await db
      .select()
      .from(s.serviceListings)
      .where(inArray(s.serviceListings.serviceId, [twinA, twinB, long, arabic]));
    const listingOf = new Map(listings.map((row) => [row.serviceId, row]));
    expect(listings).toHaveLength(4);
    expect(listingOf.get(long)!.publicTitle).toBe(byService.get(long)!.title);
    // The name with no Latin word is the title as it is; the address comes from the supplier service's name.
    expect(listingOf.get(arabic)).toMatchObject({ publicTitle: ARABIC_NAME, slug: 'remote-network-unlock' });
    expect(new Set([listingOf.get(twinA)!.slug, listingOf.get(twinB)!.slug]).size).toBe(2);
  });

  it('records its run in job_runs (trigger event) through its processor', async () => {
    const categoryId = await world();
    await attempt(await service(categoryId, 'Recorded'), 'title_long');

    await t.app.get(PublishHoldsRetryProcessor, { strict: false }).process();

    const [run] = await db.select().from(s.jobRuns).where(eq(s.jobRuns.job, PUBLISH_HOLDS_RETRY_JOB));
    expect(run).toMatchObject({ trigger: 'event', status: 'succeeded', processed: 1 });
    expect(run!.result).toMatchObject({ services: 1, runId: expect.any(Number) });
  });

  it('is routed to its job, under the event migration 0079 writes once', () => {
    expect(t.app.get(OutboxRouteRegistry, { strict: false }).get(PUBLISH_HOLDS_RETRY_EVENT)).toEqual({
      type: PUBLISH_HOLDS_RETRY_EVENT,
      queue: 'maintenance',
      jobName: PUBLISH_HOLDS_RETRY_JOB,
    });
    const migration = readFileSync(
      join(import.meta.dir, '../../../drizzle/0079_supplier_kind_and_publish_retry.sql'),
      'utf8',
    );
    expect(migration).toContain(`'${PUBLISH_HOLDS_RETRY_EVENT}'`);
  });
});
