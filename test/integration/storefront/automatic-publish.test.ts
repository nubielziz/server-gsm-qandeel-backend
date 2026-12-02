// The automatic hand-over to the shop (decision 083, points 4 and 5): a service switched on (`PATCH /admin/services/:id`) puts its
// listing back on the shop, or goes into one automatic publish run when it has none; an import that created active services
// (`POST /admin/suppliers/:id/import`) hands them to one automatic run per call. Both are written in the writer's transaction (the
// catalog's `ShopHandOver`, filled by the storefront's `AutomaticPublish`); the preparation and the apply run through the outbox.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { and, asc, eq } from 'drizzle-orm';
import { type Database, schema as s } from '@src/infra/db';
import { LISTING_CHANGED_EVENT } from '@src/modules/storefront';
import { PublishDraftFacts } from '@src/modules/storefront/publish/application/publish-draft-facts';
import { PUBLISH_PREPARE_EVENT } from '@src/modules/storefront/publish/application/publish-outbox';
import { PublishPreparer, scopeTruncatedError } from '@src/modules/storefront/publish/application/publish-preparer';
import { PublishRunner } from '@src/modules/storefront/publish/application/publish-runner';
import { RUN_STOPPED_DETAIL, overLimitDetail } from '@src/modules/storefront/publish/domain/publish-item';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory, insertService, insertSupplierLink } from '../../support/catalog';
import { TestClock } from '../../support/clock';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { publishItemsOf, seedRun } from '../../support/publish';
import { expectRejection } from '../../support/rejection';
import { insertListingRow, listingWorld } from '../../support/storefront';

const clock = new TestClock('2026-12-02T09:00:00.000Z');
let t: TestApp;
let db: Database;
let staff: AdminApi;

beforeAll(async () => {
  t = await createTestApp({ clock });
  ({ db } = await testDb());
});
beforeEach(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  staff = await adminWith(t, ['catalog:*', 'suppliers:*', 'storefront:*', 'pricing:*'], { name: 'Lina S.' });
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

const runs = () => db.select().from(s.listingPublishRuns).orderBy(asc(s.listingPublishRuns.id));
const listingOf = async (serviceId: number) =>
  (await db.select().from(s.serviceListings).where(eq(s.serviceListings.serviceId, serviceId)))[0];
const eventsOf = (type: string) => db.select().from(s.outboxEvents).where(eq(s.outboxEvents.type, type));
const audits = (action: string) => db.select().from(s.auditLogs).where(eq(s.auditLogs.action, action));
const setStatus = (serviceId: number, status: 'active' | 'disabled') =>
  staff.patch(`/admin/services/${serviceId}`, { status });

describe('a service switched on (PATCH /admin/services/:id status disabled to active)', () => {
  it('switches its listing back on, audited by the staff member, with the search signal; no run is made', async () => {
    const world = await listingWorld(db);
    await insertSupplierLink(db, world.att);
    const listingId = await insertListingRow(db, world.att, { isListed: false });
    await db.update(s.services).set({ status: 'disabled' }).where(eq(s.services.id, world.att));

    expect((await setStatus(world.att, 'active')).status).toBe(200);

    expect(await listingOf(world.att)).toMatchObject({ id: listingId, isListed: true, listedAt: clock.now() });
    const [audit] = await audits('listed on storefront');
    expect(audit).toMatchObject({
      actorType: 'staff',
      actorId: staff.staffId,
      entityType: 'listing',
      entityId: listingId,
      entityLabel: 'AT&T USA Premier Unlock',
    });
    expect(audit!.after).toEqual({ isListed: true, serviceSwitchedOn: true });
    const signals = await eventsOf(LISTING_CHANGED_EVENT);
    expect(signals.map((event) => event.payload)).toContainEqual(expect.objectContaining({ serviceIds: [world.att] }));
    expect(await runs()).toEqual([]);
  });

  it('leaves a listing the shop may not sell (B2B only) off, and makes no run', async () => {
    const world = await listingWorld(db);
    const b2b = await insertCategory(db, { name: 'Dealers', allowedGroupIds: [world.groups.standard] });
    const dealer = await insertService(db, b2b, { name: 'Dealer unlock', status: 'disabled' });
    await insertListingRow(db, dealer, { isListed: false });

    expect((await setStatus(dealer, 'active')).status).toBe(200);

    expect(await listingOf(dealer)).toMatchObject({ isListed: false });
    expect(await audits('listed on storefront')).toEqual([]);
    expect(await runs()).toEqual([]);
  });

  it('puts a service without a listing into one automatic run, which the worker publishes at its cost', async () => {
    const world = await listingWorld(db);
    await insertSupplierLink(db, world.att);
    await db.update(s.services).set({ status: 'disabled' }).where(eq(s.services.id, world.att));

    expect((await setStatus(world.att, 'active')).status).toBe(200);

    const [run] = await runs();
    expect(run).toMatchObject({
      status: 'preparing',
      source: 'console',
      auto: true,
      listed: true,
      scope: { kind: 'services', serviceIds: [world.att] },
      requestedBy: staff.staffId,
    });
    const [prepare] = await eventsOf(PUBLISH_PREPARE_EVENT);
    expect(prepare).toMatchObject({ aggregateType: 'listing_publish_runs', aggregateId: run!.id });

    expect(await t.app.get(PublishPreparer, { strict: false }).run(run!.id)).toBe('queued');
    expect(await t.app.get(PublishRunner, { strict: false }).run(run!.id)).toBe('succeeded');
    expect(await listingOf(world.att)).toMatchObject({ isListed: true });
    expect(await db.select().from(s.serviceGroupPrices).where(eq(s.serviceGroupPrices.serviceId, world.att))).toEqual(
      [],
    );
  });

  it('a service that cannot be published yet ends with its reason, which the catalog shows (publish_failed)', async () => {
    const world = await listingWorld(db);
    // No supplier link: an automatic service with no supplier is blocked supplier_unavailable.
    await db.update(s.services).set({ status: 'disabled' }).where(eq(s.services.id, world.att));
    await setStatus(world.att, 'active');
    const [run] = await runs();
    await t.app.get(PublishPreparer, { strict: false }).run(run!.id);
    await t.app.get(PublishRunner, { strict: false }).run(run!.id);

    const detail = await staff.get(`/admin/services/${world.att}`);
    expect(detail.body.attention).toContain('publish_failed');
    expect(detail.body.publishFailure).toMatchObject({ runId: run!.id, reason: 'supplier_unavailable' });
    expect(await listingOf(world.att)).toBeUndefined();
  });

  it('does nothing for any other change: an edit of an active service, switching off, or a disabled service edited', async () => {
    const world = await listingWorld(db);
    await insertListingRow(db, world.check, { isListed: false });

    expect((await staff.patch(`/admin/services/${world.att}`, { name: 'Renamed' })).status).toBe(200);
    expect((await staff.patch(`/admin/services/${world.att}`, { status: 'active' })).status).toBe(200);
    expect((await setStatus(world.check, 'disabled')).status).toBe(200);
    expect((await staff.patch(`/admin/services/${world.check}`, { name: 'Still off' })).status).toBe(200);

    expect(await runs()).toEqual([]);
    expect(await listingOf(world.check)).toMatchObject({ isListed: false });
    expect(await audits('listed on storefront')).toEqual([]);
  });
});

describe('an import that created active services (POST /admin/suppliers/:id/import)', () => {
  let sequence = 0;
  async function supplier(): Promise<number> {
    sequence += 1;
    const [row] = await db
      .insert(s.suppliers)
      .values({
        name: `Import source ${sequence}`,
        driver: 'dhru',
        baseUrl: 'https://supplier.example',
        paramFormat: 'dhru_xml',
      })
      .returning({ id: s.suppliers.id });
    return row!.id;
  }
  async function remote(supplierId: number): Promise<number> {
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
      })
      .returning({ id: s.supplierServices.id });
    return row!.id;
  }
  const importOf = (supplierId: number, body: object) => staff.post(`/admin/suppliers/${supplierId}/import`, body);

  it('makes one automatic run of the services each call created, written in the same transaction', async () => {
    await listingWorld(db);
    const supplierId = await supplier();
    const first = [await remote(supplierId), await remote(supplierId)];

    const res = await importOf(supplierId, { supplierServiceIds: first });

    expect(res.status).toBe(200);
    expect(res.body.created).toBe(2);
    const [run] = await runs();
    expect(run).toMatchObject({
      status: 'preparing',
      source: 'console',
      auto: true,
      listed: true,
      scope: { kind: 'services', serviceIds: [...res.body.createdServiceIds].sort((a: number, b: number) => a - b) },
      requestedBy: staff.staffId,
    });
    expect(
      await db
        .select()
        .from(s.outboxEvents)
        .where(and(eq(s.outboxEvents.type, PUBLISH_PREPARE_EVENT), eq(s.outboxEvents.aggregateId, run!.id))),
    ).toHaveLength(1);

    // A second call is a second run; an import of the same services again creates nothing and makes none.
    const second = await importOf(supplierId, { supplierServiceIds: [await remote(supplierId)] });
    expect(second.body.created).toBe(1);
    expect(await runs()).toHaveLength(2);
    expect((await importOf(supplierId, { supplierServiceIds: first })).body.created).toBe(0);
    expect(await runs()).toHaveLength(2);

    // The worker publishes them: they start active, with a supplier, at the cost.
    await t.app.get(PublishPreparer, { strict: false }).run(run!.id);
    expect(await t.app.get(PublishRunner, { strict: false }).run(run!.id)).toBe('succeeded');
    for (const serviceId of res.body.createdServiceIds as number[]) {
      expect(await listingOf(serviceId)).toMatchObject({ isListed: true });
    }
  });

  it('makes no run for services added switched off: they go on the shop when they are switched on', async () => {
    await listingWorld(db);
    const supplierId = await supplier();
    const res = await importOf(supplierId, { supplierServiceIds: [await remote(supplierId)], status: 'disabled' });
    expect(res.status).toBe(200);
    expect(res.body.created).toBe(1);
    expect(await runs()).toEqual([]);

    const [serviceId] = res.body.createdServiceIds as number[];
    expect((await setStatus(serviceId!, 'active')).status).toBe(200);
    expect((await runs()).map((run) => run.scope)).toEqual([{ kind: 'services', serviceIds: [serviceId] }]);
  });
});

describe('what an automatic run cannot publish still ends with a reason (decision 083)', () => {
  it('a run takes at most the most a run takes: the services past it end skipped over_limit, and the owner sees why', async () => {
    const world = await listingWorld(db);
    const third = await insertService(db, world.categoryId, {
      name: 'Samsung Galaxy Network Unlock',
      cost: '2.0000',
      effectiveCost: '2.0000',
      basePrice: '3.0000',
    });
    const serviceIds = [world.att, world.check, third];
    for (const id of serviceIds) await insertSupplierLink(db, id);
    const run = await seedRun(t, [], {
      status: 'preparing',
      preparedAt: null,
      scope: { kind: 'services', serviceIds },
    });

    // A ceiling of two stands for MAX_PUBLISH_ITEMS: the first two services by id are taken, the third is past it.
    expect(await t.app.get(PublishPreparer, { strict: false }).run(run.id, { maxItems: 2 })).toBe('queued');
    const prepared = (await runs())[0]!;
    expect(prepared).toMatchObject({ status: 'queued', total: 3, error: scopeTruncatedError(2) });
    const past = (await publishItemsOf(db, run.id)).find((row) => row.serviceId === third)!;
    expect(past).toMatchObject({ result: 'skipped', resultReason: 'over_limit', resultDetail: overLimitDetail(2) });

    expect(await t.app.get(PublishRunner, { strict: false }).run(run.id)).toBe('succeeded');
    const rows = await publishItemsOf(db, run.id);
    expect(rows.filter((row) => row.resultReason === 'over_limit').map((row) => row.serviceId)).toEqual([third]);
    expect(rows.find((row) => row.serviceId === world.att)).toMatchObject({ result: 'published' });
    expect(await listingOf(third)).toBeUndefined();
    const detail = await staff.get(`/admin/services/${third}`);
    expect(detail.body.attention).toContain('publish_failed');
    expect(detail.body.publishFailure).toMatchObject({
      runId: run.id,
      reason: 'over_limit',
      detail: overLimitDetail(2),
    });
  });

  it('a preparation that fails closes the run failed and gives every service of its scope skipped failed', async () => {
    const world = await listingWorld(db);
    await insertSupplierLink(db, world.att);
    await db.update(s.services).set({ status: 'disabled' }).where(eq(s.services.id, world.att));
    await setStatus(world.att, 'active');
    const [run] = await runs();
    spyOn(t.app.get(PublishDraftFacts, { strict: false }), 'read').mockImplementationOnce(() =>
      Promise.reject(new Error('The facts went wrong.')),
    );

    await expectRejection(t.app.get(PublishPreparer, { strict: false }).run(run!.id), 'The facts went wrong.');

    expect((await runs())[0]).toMatchObject({
      status: 'failed',
      error: 'The facts went wrong.',
      total: 1,
      skippedCount: 1,
      preparedAt: null,
    });
    expect(await publishItemsOf(db, run!.id)).toMatchObject([
      { serviceId: world.att, result: 'skipped', resultReason: 'failed', resultDetail: RUN_STOPPED_DETAIL },
    ]);
    const detail = await staff.get(`/admin/services/${world.att}`);
    expect(detail.body.attention).toContain('publish_failed');
    expect(detail.body.publishFailure).toMatchObject({ runId: run!.id, reason: 'failed' });
    expect(await listingOf(world.att)).toBeUndefined();
  });
});
