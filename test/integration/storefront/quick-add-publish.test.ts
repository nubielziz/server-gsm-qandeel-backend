// Quick add puts what it creates on the shop (feature 31, plan 31 sections 3.5, 4.3, 6.3 and 8.3; decision 083: a run that creates active
// services always hands them over, and the body's `publish` is accepted and ignored): the stored publish mode, the run that each service
// of a Quick add belongs to (`import_run_id`), the hand-over event written by the transaction that closes a run, the job that makes and
// prepares the one publish run of it, the story from the Quick add to the shop, and the clean names of the categories an import makes.
// Real Postgres and Redis; time moves with a TestClock.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, setDefaultTimeout } from 'bun:test';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { DbService, schema as s } from '@src/infra/db';
import { ServiceImporter } from '@src/modules/catalog';
import { OutboxRouteRegistry } from '@src/modules/platform';
import { jobDataOf } from '@src/modules/platform/outbox/outbox-payload';
import { QuickAddRunner } from '@src/modules/suppliers';
import { QUICK_ADD_DONE_EVENT } from '@src/modules/suppliers/application/quick-add-outbox';
import { mainInputField } from '@src/modules/suppliers/domain/import-plan';
import { findRun } from '@src/modules/suppliers/infra/quick-add.repository';
import { PublishFromQuickAdd } from '@src/modules/storefront/publish/application/publish-from-quick-add';
import {
  PUBLISH_JOBS,
  QUICK_ADD_DONE_EVENT as STOREFRONT_DONE_EVENT,
} from '@src/modules/storefront/publish/application/publish-outbox';
import { PublishRunner } from '@src/modules/storefront/publish/application/publish-runner';
import { PublishFromQuickAddProcessor } from '@src/modules/storefront/publish/jobs/publish.processors';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory, insertService } from '../../support/catalog';
import { MINUTE, TestClock } from '../../support/clock';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { insertUsd } from '../../support/fixtures';
import { freshClientIp } from '../../support/pipeline-routes';
import { insertDemoGroups } from '../../support/pricing';
import { insertListingRow } from '../../support/storefront';

setDefaultTimeout(120_000);

const START = '2026-11-18T09:00:00.000Z';
const clock = new TestClock(START);
let t: TestApp;
let db: Awaited<ReturnType<typeof testDb>>['db'];
let staff: AdminApi;
let writerOnly: AdminApi;
let runner: QuickAddRunner;
let handOver: PublishFromQuickAdd;

beforeAll(async () => {
  t = await createTestApp({ clock });
  ({ db } = await testDb());
  runner = t.app.get(QuickAddRunner, { strict: false });
  handOver = t.app.get(PublishFromQuickAdd, { strict: false });
});
beforeEach(async () => {
  clock.set(START);
  await resetDb();
  await clearIdentityCaches(t);
  staff = await adminWith(t, ['suppliers:*', 'catalog:*', 'storefront:*', 'pricing:*'], { name: 'Lina S.' });
  // The route's own permission, without the right to publish.
  writerOnly = await adminWith(t, ['catalog:create', 'suppliers:read'], { name: 'Writer Only' });
});
afterEach(() => mock.restore());
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

let sequence = 0;

/** USD and the demo groups (the last is the retail group); no shop price rule (decision 083): the shop sells at the cost. */
async function shop(): Promise<void> {
  await insertUsd(db);
  await insertDemoGroups(db);
}

/** Inserts a supplier straight into the database (the quick add never calls the supplier). */
async function newSupplier(): Promise<number> {
  sequence += 1;
  const [row] = await db
    .insert(s.suppliers)
    .values({
      name: `Quick Source ${sequence}`,
      driver: 'dhru',
      baseUrl: 'https://supplier.example',
      paramFormat: 'dhru_xml',
    })
    .returning({ id: s.suppliers.id });
  return row!.id;
}

/** Inserts a synced supplier service: an available IMEI service of the group `Apple` at 10.0000 credits unless changed. */
async function remote(
  supplierId: number,
  overrides: Partial<typeof s.supplierServices.$inferInsert> = {},
): Promise<number> {
  sequence += 1;
  const [row] = await db
    .insert(s.supplierServices)
    .values({
      supplierId,
      remoteId: `r${sequence}`,
      remoteGroup: 'Apple',
      type: 'IMEI',
      name: `Apple iPhone ${sequence} Activation Lock Remove`,
      credit: '10.0000',
      time: '1-2 hours',
      ...overrides,
    })
    .returning({ id: s.supplierServices.id });
  return row!.id;
}

const startUrl = (supplierId: number) => `/admin/suppliers/${supplierId}/quick-add`;
const startAll = (supplierId: number, extra: object = {}, by: AdminApi = staff) =>
  by.post(startUrl(supplierId), { scope: 'all', ...extra });
const runRow = async (runId: number) => (await findRun(db, runId))!;
const linksOf = (supplierId: number) =>
  db
    .select({ link: s.serviceSupplierLinks, remote: s.supplierServices })
    .from(s.serviceSupplierLinks)
    .innerJoin(s.supplierServices, eq(s.supplierServices.id, s.serviceSupplierLinks.supplierServiceId))
    .where(eq(s.supplierServices.supplierId, supplierId))
    .orderBy(asc(s.serviceSupplierLinks.id));
const doneEvents = () => db.select().from(s.outboxEvents).where(eq(s.outboxEvents.type, QUICK_ADD_DONE_EVENT));
const publishRuns = () => db.select().from(s.listingPublishRuns).orderBy(asc(s.listingPublishRuns.id));
const auditsOf = (action: string) => db.select().from(s.auditLogs).where(eq(s.auditLogs.action, action));

/** The job the relay would make of the hand-over event of a Quick add run. */
async function handOverJob(quickAddRunId: number) {
  const events = (await doneEvents()).filter((event) => event.aggregateId === quickAddRunId);
  expect(events).toHaveLength(1);
  return { name: PUBLISH_JOBS.fromQuickAdd, data: jobDataOf(events[0]!) };
}

const processor = () => new PublishFromQuickAddProcessor(handOver);

/** The slugs the shop lists. */
const shopSlugs = async () =>
  (await t.app.inject({ method: 'GET', url: '/store/v1/services?_start=0&_end=100', remoteAddress: freshClientIp() }))
    .json<Array<{ slug: string }>>()
    .map((row) => row.slug)
    .sort();

describe('POST /admin/suppliers/:id/quick-add and the shop (decision 083: active services always go on the shop)', () => {
  it('stores what will happen: listed for active services, none for disabled ones; a publish key changes nothing, and no run view says it', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);

    const plain = await startAll(supplierId);
    expect(plain.status).toBe(202);
    expect((await runRow(plain.body.id)).publishMode).toBe('listed');
    await runner.run(plain.body.id);

    await remote(supplierId);
    const unlisted = await startAll(supplierId, { publish: { listed: false } });
    expect(unlisted.status).toBe(202);
    expect((await runRow(unlisted.body.id)).publishMode).toBe('listed');
    await runner.run(unlisted.body.id);

    await remote(supplierId);
    const off = await startAll(supplierId, { serviceStatus: 'disabled', publish: { listed: true } });
    expect((await runRow(off.body.id)).publishMode).toBe('none');

    // The console stopped reading the mode: the run views carry no publish key (decision 083).
    expect(off.body).not.toHaveProperty('publish');
    const shown = await staff.get(`${startUrl(supplierId)}/${off.body.id}`);
    expect(shown.body).not.toHaveProperty('publish');
    const groups = await staff.get(`/admin/suppliers/${supplierId}/service-groups`);
    expect(groups.body.latestRun).toMatchObject({ id: off.body.id });
    expect(groups.body.latestRun).not.toHaveProperty('publish');
  });

  it('names no publish choice in the audit row of the start; the close names the hand-over of active services', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    const first = await startAll(supplierId, { publish: { listed: true } });
    await runner.run(first.body.id);

    const starts = await auditsOf('started quick add from');
    expect(starts).toHaveLength(1);
    expect(starts[0]!.after).not.toHaveProperty('publish');
    const ends = await auditsOf('quick added services from');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.after).toMatchObject({ runId: first.body.id, publish: 'listed' });
  });

  it('accepts services that start switched off with any publish key: no needs_active refusal', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);

    const res = await startAll(supplierId, { serviceStatus: 'disabled', publish: { listed: true } });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ serviceStatus: 'disabled' });
    expect((await runRow(res.body.id)).publishMode).toBe('none');
  });

  it('needs no storefront:publish: a staff member with only catalog:create starts a run whose services go on the shop', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);

    const started = await startAll(supplierId, { publish: { listed: true } }, writerOnly);
    expect(started.status).toBe(202);
    await runner.run(started.body.id);
    expect(await doneEvents()).toHaveLength(1);
  });

  it('refuses a publish that is not an object with a boolean listed, and a key it does not know', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    for (const publish of [{}, { listed: 'yes' }, { listed: true, extra: 1 }, true, null, 'listed']) {
      const res = await startAll(supplierId, { publish });
      expect(res.status, JSON.stringify(publish)).toBe(422);
    }
    expect(await db.select().from(s.supplierImportRuns)).toHaveLength(0);
  });

  it('reads the groups scope the same way', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    const groups = [{ type: 'IMEI', remoteGroup: 'Apple' }];
    const res = await staff.post(startUrl(supplierId), { scope: 'groups', groups });
    expect(res.status).toBe(202);
    expect((await runRow(res.body.id)).publishMode).toBe('listed');
  });
});

describe('import_run_id on the links of the services a quick add makes', () => {
  it('records the run on each service it creates, and nothing on a service the picker imports', async () => {
    await shop();
    const supplierId = await newSupplier();
    const [a, b] = [await remote(supplierId), await remote(supplierId)];
    const run = await startAll(supplierId, { scope: 'groups', groups: [{ type: 'IMEI', remoteGroup: 'Apple' }] });
    expect(run.status).toBe(202);
    expect(await runner.run(run.body.id)).toBe('succeeded');
    const picked = await remote(supplierId, { remoteGroup: 'Samsung' });
    expect((await staff.post(`/admin/suppliers/${supplierId}/import`, { supplierServiceIds: [picked] })).status).toBe(
      200,
    );

    const links = await linksOf(supplierId);
    expect(links.map((row) => [row.remote.id, row.link.importRunId])).toEqual([
      [a, run.body.id],
      [b, run.body.id],
      [picked, null],
    ]);
  });

  it('gives each run its own services', async () => {
    await shop();
    const supplierId = await newSupplier();
    const first = await remote(supplierId);
    const one = await startAll(supplierId);
    await runner.run(one.body.id);
    const second = await remote(supplierId);
    const two = await startAll(supplierId);
    await runner.run(two.body.id);
    expect((await linksOf(supplierId)).map((row) => [row.remote.id, row.link.importRunId])).toEqual([
      [first, one.body.id],
      [second, two.body.id],
    ]);
  });

  it('is cleared, not refused, when the run row goes away', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    const run = await startAll(supplierId);
    await runner.run(run.body.id);

    await db.delete(s.supplierImportRuns).where(eq(s.supplierImportRuns.id, run.body.id));

    expect((await linksOf(supplierId))[0]!.link.importRunId).toBeNull();
  });

  it('is kept when staff save the chain of a service, and a new link starts with none', async () => {
    await shop();
    const supplierId = await newSupplier();
    const first = await remote(supplierId);
    const extra = await remote(supplierId, { remoteGroup: 'Other' });
    const run = await startAll(supplierId, { scope: 'groups', groups: [{ type: 'IMEI', remoteGroup: 'Apple' }] });
    await runner.run(run.body.id);
    const serviceId = (await linksOf(supplierId))[0]!.link.serviceId;

    const saved = await staff.put(`/admin/services/${serviceId}/supplier-links`, {
      links: [
        { supplierServiceId: first, priority: 1 },
        { supplierServiceId: extra, priority: 2 },
      ],
    });
    expect(saved.status).toBe(200);
    const chain = await db
      .select()
      .from(s.serviceSupplierLinks)
      .where(eq(s.serviceSupplierLinks.serviceId, serviceId))
      .orderBy(asc(s.serviceSupplierLinks.priority));
    expect(chain.map((row) => [row.supplierServiceId, row.importRunId])).toEqual([
      [first, run.body.id],
      [extra, null],
    ]);

    // Reordered: the link that made the service is second now, and still names its run.
    const reordered = await staff.put(`/admin/services/${serviceId}/supplier-links`, {
      links: [
        { supplierServiceId: extra, priority: 1 },
        { supplierServiceId: first, priority: 2 },
      ],
    });
    expect(reordered.status).toBe(200);
    const after = await db
      .select()
      .from(s.serviceSupplierLinks)
      .where(eq(s.serviceSupplierLinks.serviceId, serviceId))
      .orderBy(asc(s.serviceSupplierLinks.priority));
    expect(after.map((row) => [row.supplierServiceId, row.importRunId])).toEqual([
      [extra, null],
      [first, run.body.id],
    ]);

    // The link that made the service is removed: the service has left its run.
    expect(
      (
        await staff.put(`/admin/services/${serviceId}/supplier-links`, {
          links: [{ supplierServiceId: extra, priority: 1 }],
        })
      ).status,
    ).toBe(200);
    expect(
      (await db.select().from(s.serviceSupplierLinks).where(eq(s.serviceSupplierLinks.serviceId, serviceId))).map(
        (row) => row.importRunId,
      ),
    ).toEqual([null]);
  });
});

describe('the hand-over event at the close of a run (plan 31 section 6.3)', () => {
  it('is written by the run that created active services, with ids and the target only', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    await remote(supplierId);
    const run = await startAll(supplierId);
    expect(await doneEvents()).toHaveLength(0);

    expect(await runner.run(run.body.id)).toBe('succeeded');

    const [event] = await doneEvents();
    expect(event).toMatchObject({ aggregateType: 'supplier_import_runs', aggregateId: run.body.id });
    expect(jobDataOf(event!).payload).toEqual({
      runId: run.body.id,
      supplierId,
      requestedBy: staff.staffId,
      listed: true,
    });
    // One transaction with the close: the closing audit row is there, and the run is closed.
    expect(await auditsOf('quick added services from')).toHaveLength(1);
    expect(await doneEvents()).toHaveLength(1);
  });

  it('carries listed true even for a run whose request asked for an unlisted publish (the key is ignored)', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    const run = await startAll(supplierId, { publish: { listed: false } });
    await runner.run(run.body.id);
    expect(jobDataOf((await doneEvents())[0]!).payload).toMatchObject({ runId: run.body.id, listed: true });
  });

  it('is not written when the services start switched off, whatever the request said of publish', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    const run = await startAll(supplierId, { serviceStatus: 'disabled', publish: { listed: true } });
    expect(await runner.run(run.body.id)).toBe('succeeded');
    expect(await runRow(run.body.id)).toMatchObject({ createdCount: 1 });
    expect(await doneEvents()).toHaveLength(0);
  });

  it('is not written when the run created nothing', async () => {
    await shop();
    const supplierId = await newSupplier();
    const only = await remote(supplierId);
    const run = await startAll(supplierId, { publish: { listed: true } });
    // The service was imported by hand between the start and the worker's claim: the run counts it again and creates nothing.
    const serviceId = await insertService(db, await insertCategory(db, { name: 'By hand' }));
    await db.insert(s.serviceSupplierLinks).values({ serviceId, supplierServiceId: only, priority: 1 });

    expect(await runner.run(run.body.id)).toBe('succeeded');

    expect(await runRow(run.body.id)).toMatchObject({ createdCount: 0, total: 0 });
    expect(await doneEvents()).toHaveLength(0);
  });

  it('is written by a run that failed after it created some services', async () => {
    await shop();
    const supplierId = await newSupplier();
    for (let i = 0; i < 10; i += 1) await remote(supplierId);
    for (let i = 0; i < 20; i += 1) await remote(supplierId, { credit: '-1.0000' });
    const run = await startAll(supplierId, { publish: { listed: true } });

    expect(await runner.run(run.body.id)).toBe('failed');

    expect(await runRow(run.body.id)).toMatchObject({ status: 'failed', createdCount: 10, failedCount: 20 });
    const events = await doneEvents();
    expect(events).toHaveLength(1);
    expect(jobDataOf(events[0]!).payload).toMatchObject({ runId: run.body.id, listed: true });
  });

  it('is not written by a run that failed before it created anything', async () => {
    await shop();
    const supplierId = await newSupplier();
    for (let i = 0; i < 20; i += 1) await remote(supplierId, { credit: '-1.0000' });
    const run = await startAll(supplierId, { publish: { listed: true } });
    expect(await runner.run(run.body.id)).toBe('failed');
    expect(await doneEvents()).toHaveLength(0);
  });

  it('is written once by the start that closes a stalled run that created services', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    const stalled = await startAll(supplierId, { publish: { listed: true } });
    // The worker created its chunk and died before the close: the run says so, and the next start closes it.
    await t.app.get(DbService).runInTransaction(async ({ tx }) => {
      await tx
        .update(s.supplierImportRuns)
        .set({ status: 'running', createdCount: 3, startedAt: clock.now() })
        .where(eq(s.supplierImportRuns.id, stalled.body.id));
    });
    clock.advance(6 * MINUTE);
    await remote(supplierId);

    const next = await startAll(supplierId);

    expect(next.status).toBe(202);
    expect(await runRow(stalled.body.id)).toMatchObject({ status: 'failed' });
    const events = await doneEvents();
    expect(events).toHaveLength(1);
    expect(jobDataOf(events[0]!).payload).toEqual({
      runId: stalled.body.id,
      supplierId,
      requestedBy: staff.staffId,
      listed: true,
    });
  });

  it('is not written by the start that closes a stalled run that created nothing, or one whose services start switched off', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    const silent = await startAll(supplierId);
    clock.advance(6 * MINUTE);
    const second = await startAll(supplierId, { serviceStatus: 'disabled' });
    expect(second.status).toBe(202);
    expect(await runRow(silent.body.id)).toMatchObject({ status: 'failed', createdCount: 0 });

    await db
      .update(s.supplierImportRuns)
      .set({ status: 'running', createdCount: 2 })
      .where(eq(s.supplierImportRuns.id, second.body.id));
    clock.advance(6 * MINUTE);
    expect((await startAll(supplierId)).status).toBe(202);
    expect(await runRow(second.body.id)).toMatchObject({ status: 'failed', createdCount: 2, publishMode: 'none' });
    expect(await doneEvents()).toHaveLength(0);
  });

  it('is not written twice when the old runner reaches its close after a newer start closed the run', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    const first = await startAll(supplierId, { publish: { listed: true } });
    await db
      .update(s.supplierImportRuns)
      .set({ status: 'running', createdCount: 1, startedAt: clock.now() })
      .where(eq(s.supplierImportRuns.id, first.body.id));
    const claimed = await runRow(first.body.id);
    clock.advance(6 * MINUTE);
    expect((await startAll(supplierId)).status).toBe(202);
    expect(await doneEvents()).toHaveLength(1);

    const close = (runner as unknown as { close: (...args: unknown[]) => Promise<string> }).close.bind(runner);
    expect(await close(claimed, 'succeeded', null)).toBe('stopped');

    expect(await doneEvents()).toHaveLength(1);
  });
});

describe('the hand-over job (publish_from_quick_add)', () => {
  it('makes the one automatic run of the Quick add run and prepares it; the second delivery finds it and does nothing', async () => {
    await shop();
    const supplierId = await newSupplier();
    for (let i = 0; i < 3; i += 1) await remote(supplierId);
    const quick = await startAll(supplierId, { publish: { listed: false } });
    await runner.run(quick.body.id);
    const job = await handOverJob(quick.body.id);

    expect(await processor().process(job as never)).toBe('queued');
    expect(await processor().process(job as never)).toBe('exists');
    // Decision 083: the publish key of the request is ignored; the services go on the shop switched on.

    const runs = await publishRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      source: 'quick_add',
      sourceRunId: quick.body.id,
      scope: { kind: 'quickAddRun', runId: quick.body.id },
      auto: true,
      listed: true,
      requestedBy: staff.staffId,
      status: 'queued',
      total: 3,
    });
    expect(runs[0]!.preparedAt).not.toBeNull();
    // The preview closed with rows ticked: the apply event and the start audit row by the system.
    const events = await db.select().from(s.outboxEvents).where(eq(s.outboxEvents.type, 'storefront.publish_apply'));
    expect(events).toHaveLength(1);
    const [start] = await auditsOf('started publishing to the storefront');
    expect(start).toMatchObject({ actorType: 'system', entityType: 'publish_run', entityId: runs[0]!.id });
    expect(start!.after).toMatchObject({ source: 'quick_add', included: 3, listed: true, requestedBy: staff.staffId });
  });

  it('two deliveries at the same moment make one run (the conflict target repeats the index predicate)', async () => {
    await shop();
    const supplierId = await newSupplier();
    for (let i = 0; i < 3; i += 1) await remote(supplierId);
    const quick = await startAll(supplierId, { publish: { listed: true } });
    await runner.run(quick.body.id);
    const job = await handOverJob(quick.body.id);

    const outcomes = await Promise.all([processor().process(job as never), processor().process(job as never)]);

    expect(outcomes.slice().sort()).toEqual(['exists', 'queued']);
    expect(await publishRuns()).toHaveLength(1);
    expect(
      await db.select().from(s.outboxEvents).where(eq(s.outboxEvents.type, 'storefront.publish_apply')),
    ).toHaveLength(1);
  });

  it('queues the run when no row is ticked too, and its apply gives every row its reason (decision 083: nothing is fixed)', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    await remote(supplierId);
    const quick = await startAll(supplierId);
    await runner.run(quick.body.id);
    // The costs went to 0 between the Quick add and the job (decision 083: no cost and no typed price is no shop price).
    await db.update(s.services).set({ cost: '0', effectiveCost: '0' });

    expect(await processor().process((await handOverJob(quick.body.id)) as never)).toBe('queued');

    const [run] = await publishRuns();
    expect(run).toMatchObject({ status: 'queued', auto: true, total: 2 });
    const rows = await db.select().from(s.listingPublishItems).where(eq(s.listingPublishItems.runId, run!.id));
    expect(rows.map((row) => [row.state, row.blockedReason, row.included])).toEqual([
      ['blocked', 'price_missing', false],
      ['blocked', 'price_missing', false],
    ]);
    expect((await auditsOf('started publishing to the storefront'))[0]!.after).toMatchObject({ included: 0 });

    expect(await t.app.get(PublishRunner, { strict: false }).run(run!.id)).toBe('succeeded');
    const ended = await db.select().from(s.listingPublishItems).where(eq(s.listingPublishItems.runId, run!.id));
    expect(ended.map((row) => [row.result, row.resultReason])).toEqual([
      ['skipped', 'price_missing'],
      ['skipped', 'price_missing'],
    ]);
    expect(await db.select().from(s.serviceListings)).toHaveLength(0);
  });

  it('prepares the services this Quick add created and no others', async () => {
    await shop();
    const supplierId = await newSupplier();
    const earlier = await remote(supplierId, { remoteGroup: 'Samsung' });
    expect((await staff.post(`/admin/suppliers/${supplierId}/import`, { supplierServiceIds: [earlier] })).status).toBe(
      200,
    );
    await remote(supplierId);
    await remote(supplierId);
    const quick = await startAll(supplierId);
    await runner.run(quick.body.id);

    await processor().process((await handOverJob(quick.body.id)) as never);

    // The import made its own automatic run (decision 083); the Quick add's is the one of the source `quick_add`.
    const run = (await publishRuns()).find((one) => one.source === 'quick_add');
    const rows = await db.select().from(s.listingPublishItems).where(eq(s.listingPublishItems.runId, run!.id));
    const made = (await linksOf(supplierId)).filter((row) => row.link.importRunId === quick.body.id);
    expect(rows.map((row) => row.serviceId).sort()).toEqual(made.map((row) => row.link.serviceId).sort());
    expect(rows).toHaveLength(2);
  });

  it('is routed by the storefront, under the event name the suppliers module writes', () => {
    expect(STOREFRONT_DONE_EVENT).toBe(QUICK_ADD_DONE_EVENT);
    expect(t.app.get(OutboxRouteRegistry, { strict: false }).get(QUICK_ADD_DONE_EVENT)).toEqual({
      type: 'supplier.quick_add_done',
      queue: 'imports',
      jobName: 'publish_from_quick_add',
    });
  });

  it('refuses a job without a Quick add run, a target or a valid requester', () => {
    const data = (patch: Record<string, unknown>, aggregateId = 7) => ({
      name: PUBLISH_JOBS.fromQuickAdd,
      data: { aggregateId, payload: { listed: true, requestedBy: 3, ...patch } },
    });
    expect(() => processor().process(data({}, 0) as never)).toThrow('no run id');
    expect(() => processor().process(data({ listed: undefined }) as never)).toThrow('no target');
    expect(() => processor().process(data({ listed: 'yes' }) as never)).toThrow('no target');
    expect(() => processor().process(data({ requestedBy: 'x' }) as never)).toThrow('bad requestedBy');
    expect(() => processor().process(data({ requestedBy: 0 }) as never)).toThrow('bad requestedBy');
  });

  it('queues a run with no rows when every service of the Quick add run was archived before the job ran', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    await remote(supplierId);
    const quick = await startAll(supplierId);
    await runner.run(quick.body.id);
    await db.update(s.services).set({ status: 'disabled', archivedAt: clock.now() });

    expect(await processor().process((await handOverJob(quick.body.id)) as never)).toBe('queued');

    const [run] = await publishRuns();
    expect(run).toMatchObject({ status: 'queued', total: 0 });
    expect(await db.select().from(s.listingPublishItems)).toHaveLength(0);
    expect(await t.app.get(PublishRunner, { strict: false }).run(run!.id)).toBe('succeeded');
  });

  it('takes a null requester: the run records none', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId);
    const quick = await startAll(supplierId, { publish: { listed: true } });
    await runner.run(quick.body.id);
    const job = await handOverJob(quick.body.id);
    const data = { ...job.data, payload: { ...job.data.payload, requestedBy: null } };

    expect(await processor().process({ name: job.name, data } as never)).toBe('queued');
    expect((await publishRuns())[0]!.requestedBy).toBeNull();
  });
});

describe('from the Quick add to the shop (plan 31 section 6.3, decision 083)', () => {
  /** 30 services in the group `Apple`: 28 with names of their own and two that share one name (flagged `duplicate_name`, information only since decision 085). */
  async function thirty(supplierId: number): Promise<{ plain: number[]; twins: number[] }> {
    const plain: number[] = [];
    for (let i = 1; i <= 28; i += 1) {
      plain.push(await remote(supplierId, { name: `Apple iPhone ${i} Activation Lock Remove` }));
    }
    const twins = [
      await remote(supplierId, { name: 'Samsung Galaxy KG Lock Remove' }),
      await remote(supplierId, { name: 'Samsung Galaxy KG Lock Remove' }),
    ];
    return { plain, twins };
  }

  it('publishes every service at its cost, the two that share a name too: duplicate_name holds nothing (decision 085)', async () => {
    await shop();
    const supplierId = await newSupplier();
    const { twins } = await thirty(supplierId);
    const quick = await startAll(supplierId);
    expect(await runner.run(quick.body.id)).toBe('succeeded');
    expect(await runRow(quick.body.id)).toMatchObject({ createdCount: 30, total: 30 });

    expect(await processor().process((await handOverJob(quick.body.id)) as never)).toBe('queued');
    const [run] = await publishRuns();
    expect(run).toMatchObject({ status: 'queued', total: 30, source: 'quick_add' });
    const items = await db
      .select()
      .from(s.listingPublishItems)
      .where(eq(s.listingPublishItems.runId, run!.id))
      .orderBy(asc(s.listingPublishItems.id));
    expect(items.filter((row) => row.included)).toHaveLength(30);
    expect(items.every((row) => row.state === 'ready')).toBe(true);

    // The worker applies the queued run.
    expect(await t.app.get(PublishRunner, { strict: false }).run(run!.id)).toBe('succeeded');

    const [finished] = await publishRuns();
    expect(finished).toMatchObject({
      status: 'succeeded',
      source: 'quick_add',
      auto: true,
      sourceRunId: quick.body.id,
      publishedCount: 30,
      skippedCount: 0,
      refusedCount: 0,
    });
    const twinIds = await twinServiceIds(twins);
    const left = items.filter((row) => twinIds.includes(row.serviceId));
    expect(left).toHaveLength(2);
    const after = await db
      .select()
      .from(s.listingPublishItems)
      .where(
        inArray(
          s.listingPublishItems.id,
          left.map((row) => row.id),
        ),
      );
    // Decision 085: the flag stays as information and both are published, the second under the next free address.
    expect(after.map((row) => [row.result, row.resultReason, row.flags.includes('duplicate_name')])).toEqual([
      ['published', null, true],
      ['published', null, true],
    ]);
    expect(new Set(after.map((row) => row.slug)).size).toBe(2);

    // On the shop at their cost, with no price written (decision 083).
    const listings = await db.select().from(s.serviceListings);
    expect(listings).toHaveLength(30);
    expect(listings.every((listing) => listing.isListed)).toBe(true);
    expect((await shopSlugs()).length).toBe(30);
    expect(await db.select().from(s.serviceGroupPrices)).toHaveLength(0);
    const published = await db
      .select({ price: s.listingPublishItems.publishedPrice })
      .from(s.listingPublishItems)
      .where(and(eq(s.listingPublishItems.runId, run!.id), eq(s.listingPublishItems.result, 'published')));
    expect(new Set(published.map((row) => row.price))).toEqual(new Set(['10.0000']));
    expect(await auditsOf('published to the storefront')).toHaveLength(30);

    // Nothing to say about the twins: they are on the shop.
    const [twin] = await twinServiceIds(twins);
    const detail = await staff.get(`/admin/services/${twin}`);
    expect(detail.body.attention).not.toContain('publish_failed');
    expect(detail.body.publishFailure ?? null).toBeNull();
  });

  it('puts the ready services on the shop switched on even when the Quick add asked for listed false', async () => {
    await shop();
    const supplierId = await newSupplier();
    await thirty(supplierId);
    const quick = await startAll(supplierId, { publish: { listed: false } });
    await runner.run(quick.body.id);
    await processor().process((await handOverJob(quick.body.id)) as never);
    const [run] = await publishRuns();
    await t.app.get(PublishRunner, { strict: false }).run(run!.id);

    const listings = await db.select().from(s.serviceListings);
    expect(listings).toHaveLength(30);
    expect(listings.every((listing) => listing.isListed)).toBe(true);
    expect(await shopSlugs()).toHaveLength(30);
  });

  it('does not touch a service that was already on the shop, and never lists a Quick add service twice', async () => {
    await shop();
    const supplierId = await newSupplier();
    await remote(supplierId, { name: 'Apple iPhone 1 Activation Lock Remove' });
    await remote(supplierId, { name: 'Apple iPhone 2 Activation Lock Remove' });
    const quick = await startAll(supplierId);
    await runner.run(quick.body.id);
    const made = (await linksOf(supplierId)).map((row) => row.link.serviceId);
    // Staff listed the first service by hand before the preview ran.
    await insertListingRow(db, made[0]!, { slug: 'by-hand', publicTitle: 'By hand' });

    await processor().process((await handOverJob(quick.body.id)) as never);
    const [run] = await publishRuns();
    expect(run).toMatchObject({ total: 1 });
    await t.app.get(PublishRunner, { strict: false }).run(run!.id);

    const listings = await db.select().from(s.serviceListings).orderBy(asc(s.serviceListings.id));
    expect(listings.map((row) => row.slug)).toEqual(['by-hand', 'apple-iphone-2-activation-lock-remove']);
  });
});

/** The services of ours whose supplier services are these. */
async function twinServiceIds(remoteIds: readonly number[]): Promise<number[]> {
  const links = await db
    .select({ serviceId: s.serviceSupplierLinks.serviceId })
    .from(s.serviceSupplierLinks)
    .where(inArray(s.serviceSupplierLinks.supplierServiceId, [...remoteIds]));
  return links.map((link) => link.serviceId);
}

describe('the category an import makes (plan 31 section 3.5)', () => {
  const categoriesOf = async (type: 'imei' | 'server' = 'imei') =>
    (
      await db
        .select()
        .from(s.serviceCategories)
        .where(eq(s.serviceCategories.type, type))
        .orderBy(asc(s.serviceCategories.id))
    ).map((row) => row.name);
  const categoryOfSupplierService = async (remoteId: number) => {
    const [row] = await db
      .select({ name: s.serviceCategories.name, id: s.serviceCategories.id })
      .from(s.serviceSupplierLinks)
      .innerJoin(s.services, eq(s.services.id, s.serviceSupplierLinks.serviceId))
      .innerJoin(s.serviceCategories, eq(s.serviceCategories.id, s.services.categoryId))
      .where(eq(s.serviceSupplierLinks.supplierServiceId, remoteId));
    return row!;
  };

  /** A group with an entity, an emoji, a direction mark and a run of Arabic letters (U+0622 U+0628 U+0644). */
  const MESSY = '\u{200F}\u{1F34E} Apple &amp; Samsung \u{0622}\u{0628}\u{0644}\u{200E}';

  it('names a new category with the cleaned group text, and the next import finds it again', async () => {
    const supplierId = await newSupplier();
    const first = await remote(supplierId, { remoteGroup: MESSY });
    const run = await startAll(supplierId);
    expect(await runner.run(run.body.id)).toBe('succeeded');
    expect(await categoriesOf()).toEqual(['Apple & Samsung']);
    expect(await runRow(run.body.id)).toMatchObject({ categoriesCreated: 1 });

    // Another spelling of the same group, later: it goes to the same category.
    const second = await remote(supplierId, { remoteGroup: '  Apple &amp;   Samsung ' });
    const again = await startAll(supplierId);
    await runner.run(again.body.id);
    expect(await categoriesOf()).toEqual(['Apple & Samsung']);
    expect(await runRow(again.body.id)).toMatchObject({ categoriesCreated: 0, createdCount: 1 });
    expect((await categoryOfSupplierService(first)).id).toBe((await categoryOfSupplierService(second)).id);
  });

  it('keeps sending a group to the category an earlier import made under the raw text', async () => {
    const supplierId = await newSupplier();
    const rawName = 'Apple &amp; Samsung';
    const legacy = await insertCategory(db, { name: rawName });
    const remoteId = await remote(supplierId, { remoteGroup: rawName });
    const run = await startAll(supplierId);

    expect(await runner.run(run.body.id)).toBe('succeeded');

    expect(await categoriesOf()).toEqual([rawName]);
    expect((await categoryOfSupplierService(remoteId)).id).toBe(legacy);
    expect(await runRow(run.body.id)).toMatchObject({ categoriesCreated: 0 });
  });

  it('does not split a group between two categories when the raw one exists next to the cleaned one', async () => {
    const supplierId = await newSupplier();
    const rawName = 'Apple &amp; Samsung';
    const legacy = await insertCategory(db, { name: rawName });
    const clean = await insertCategory(db, { name: 'Apple & Samsung' });
    const remoteId = await remote(supplierId, { remoteGroup: rawName });
    const run = await startAll(supplierId);
    await runner.run(run.body.id);
    // The raw text comes first: the lookup it always made.
    expect((await categoryOfSupplierService(remoteId)).id).toBe(legacy);
    expect(legacy).not.toBe(clean);
  });

  it('gives Imported to an empty group and to one that is only decoration', async () => {
    const supplierId = await newSupplier();
    await remote(supplierId, { remoteGroup: '' });
    await remote(supplierId, { remoteGroup: '\u{1F525}\u{1F525}' });
    const run = await startAll(supplierId);
    await runner.run(run.body.id);
    expect(await categoriesOf()).toEqual(['Imported']);
    expect(await runRow(run.body.id)).toMatchObject({ categoriesCreated: 1, createdCount: 2 });
  });

  it("the picker's import goes through the same lookup", async () => {
    const supplierId = await newSupplier();
    const first = await remote(supplierId, { remoteGroup: MESSY });
    const run = await startAll(supplierId);
    await runner.run(run.body.id);
    const picked = await remote(supplierId, { remoteGroup: 'Apple &amp; Samsung' });

    const res = await staff.post(`/admin/suppliers/${supplierId}/import`, { supplierServiceIds: [picked] });

    expect(res.status).toBe(200);
    expect(await categoriesOf()).toEqual(['Apple & Samsung']);
    expect((await categoryOfSupplierService(picked)).id).toBe((await categoryOfSupplierService(first)).id);

    // A group no category has yet is made under its cleaned name by the picker too.
    const fresh = await remote(supplierId, { remoteGroup: '\u{1F4F1} Nokia &amp; HMD' });
    expect((await staff.post(`/admin/suppliers/${supplierId}/import`, { supplierServiceIds: [fresh] })).status).toBe(
      200,
    );
    expect(await categoriesOf()).toEqual(['Apple & Samsung', 'Nokia & HMD']);
  });

  it('keeps the service of an adopted main box in its own group: no server category is made (decision 085)', async () => {
    const rawName = 'Legacy &amp; Reports';
    const oldCategory = await insertCategory(db, { name: rawName });
    const serviceId = await insertService(db, oldCategory, { name: 'Old report' });
    const field = mainInputField(
      { label: 'Serial Number', minLength: 1, maxLength: null },
      { keys: new Set(), names: new Set() },
    );

    const adopted = await t.app
      .get(DbService)
      .runInTransaction(({ tx }) =>
        t.app.get(ServiceImporter, { strict: false }).adoptMainInput(tx, { serviceId, field }),
      );

    expect(adopted).toMatchObject({ serviceId, replaced: null });
    expect(await categoriesOf('server')).toEqual([]);
    expect((await db.select().from(s.services).where(eq(s.services.id, serviceId)))[0]).toMatchObject({
      type: 'imei',
      categoryId: oldCategory,
    });
  });
});
