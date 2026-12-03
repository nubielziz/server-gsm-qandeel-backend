// End-to-end walk of the owner's story for feature 31 (plan 31 section 8.3), as decision 083 tells it: a supplier with real service names (the
// fixture of `test/fixtures/publish`), Quick add with no shop price rule and no publish click, the shop list and the search rule holding what
// was published at its cost, nothing held back by a naming rule (decision 085), a sync that raises a cost and the shop price that moves
// with it (nothing is written), and the one Active switch that takes a service off the shop and puts it back. The steps share one story, so
// the tests of this file run in order and keep their state in the variables below.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { Money } from '@src/common/money';
import { EncryptionService } from '@src/infra/crypto';
import { type Database, schema as s } from '@src/infra/db';
import { RedisService } from '@src/infra/redis';
import { RETAIL_GROUP_KIND } from '@src/modules/catalog';
import { retailNet } from '@src/modules/storefront/domain/retail-quote';
import { SearchableIds } from '@src/modules/storefront/search/application/searchable-ids';
import { PublishFromQuickAddProcessor } from '@src/modules/storefront/publish/jobs/publish.processors';
import { PublishFromQuickAdd } from '@src/modules/storefront/publish/application/publish-from-quick-add';
import { PublishRunner } from '@src/modules/storefront/publish/application/publish-runner';
import { REVIEW_FLAGS } from '@src/modules/storefront/publish/domain/publish-item';
import { jobDataOf } from '@src/modules/platform/outbox/outbox-payload';
import { QuickAddRunner, SupplierSync } from '@src/modules/suppliers';
import { type AdminApi, adminWith } from '../support/admin-api';
import { type TestApp, createTestApp } from '../support/app';
import { clearIdentityCaches } from '../support/auth';
import { MINUTE, TestClock } from '../support/clock';
import { closeTestDb, resetDb, testDb } from '../support/db';
import { insertUsd } from '../support/fixtures';
import { freshClientIp } from '../support/pipeline-routes';
import { insertDemoGroups } from '../support/pricing';
import { deleteBullKeys, testBullPrefix } from '../support/queues';
import { insertService } from '../support/catalog';
import { FakeDhruSupplier, SupplierTestModule, insertFakeSupplier } from '../support/suppliers';

interface FixtureRow {
  readonly n: number;
  readonly type: 'IMEI' | 'SERVER';
  readonly group: string;
  readonly cost: string;
  readonly name: string;
}

const names = JSON.parse(
  readFileSync(join(import.meta.dir, '..', 'fixtures', 'publish', 'supplier-names.json'), 'utf8'),
) as FixtureRow[];

/** Arabic script, written with escapes: the fixture holds six such names, and one of them has nothing else. */
const ARABIC = /[\u{0600}-\u{06FF}\u{0750}-\u{077F}\u{08A0}-\u{08FF}\u{FB50}-\u{FDFF}\u{FE70}-\u{FEFF}]/u;

/** A spread of the real names: every twentieth with a cost and without Arabic script, 58 of them, IMEI and SERVER, many groups. */
const STORY: readonly FixtureRow[] = names
  .filter((row) => Number(row.cost) > 0 && !ARABIC.test(row.name))
  .filter((_, index) => index % 20 === 0);

const fake = new FakeDhruSupplier();
const clock = new TestClock('2026-11-18T09:00:00.000Z');
const prefix = testBullPrefix();
let t: TestApp;
let db: Database;
let staff: AdminApi;
let supplierId = 0;
let quickRunId = 0;
let publishRunId = 0;
let published: Array<{ serviceId: number; slug: string }> = [];
let movedServiceId = 0;

const remoteIdOf = (row: FixtureRow) => String(5000 + row.n);

beforeAll(async () => {
  t = await createTestApp({
    clock,
    imports: [SupplierTestModule],
    env: { BULL_PREFIX: prefix },
  });
  ({ db } = await testDb());
  await resetDb();
  await clearIdentityCaches(t);
  staff = await adminWith(t, ['suppliers:*', 'catalog:*', 'storefront:*', 'pricing:*'], {
    name: 'Lina S.',
  });
  await insertUsd(db);
  await insertDemoGroups(db);
});
afterAll(async () => {
  await fake.stop();
  await deleteBullKeys(t.app.get(RedisService).queue, prefix);
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

/** What the shop charges for one unit of a service sold at its cost: the cost, rounded up to the cent (`retailNet`). */
const atCost = (cost: string) => retailNet(Money.of(cost), Money.of(cost)).toWire();

/** The effective cost of a service. */
const costOf = async (serviceId: number) =>
  (await db.select({ cost: s.services.effectiveCost }).from(s.services).where(eq(s.services.id, serviceId)))[0]!.cost;

/** The shop's list of services (one page of up to 100). */
const shop = async () =>
  (
    await t.app.inject({ method: 'GET', url: '/store/v1/services?_start=0&_end=100', remoteAddress: freshClientIp() })
  ).json<Array<{ slug: string; price: { net: string } }>>();

const retailOf = async (serviceId: number) =>
  (
    await db
      .select({ price: s.serviceGroupPrices.price })
      .from(s.serviceGroupPrices)
      .innerJoin(s.clientGroups, eq(s.clientGroups.id, s.serviceGroupPrices.groupId))
      .where(and(eq(s.serviceGroupPrices.serviceId, serviceId), eq(s.clientGroups.kind, RETAIL_GROUP_KIND)))
  )[0]?.price ?? null;

describe('the owner story of the automatic publish: from a supplier list to the shop at the cost, and a price that moves with it', () => {
  it('step 1: a supplier lists real services and the sync brings them in', async () => {
    expect(STORY.length).toBeGreaterThanOrEqual(50);
    fake.services = STORY.map((row) => ({
      id: remoteIdOf(row),
      group: row.group,
      type: row.type,
      name: row.name,
      credit: row.cost,
      time: '1-2 hours',
    }));
    supplierId = await insertFakeSupplier(db, t.app.get(EncryptionService), fake);

    const synced = await t.app.get(SupplierSync, { strict: false }).run(supplierId, { audit: false });

    expect(synced.ok).toBe(true);
    const rows = await db.select().from(s.supplierServices).where(eq(s.supplierServices.supplierId, supplierId));
    expect(rows).toHaveLength(STORY.length);
  });

  it('step 2: Quick add adds every service and, since they start active, hands them over to the shop when it ends', async () => {
    const started = await staff.post(`/admin/suppliers/${supplierId}/quick-add`, { scope: 'all' });
    expect(started.status).toBe(202);
    quickRunId = started.body.id;

    expect(await t.app.get(QuickAddRunner, { strict: false }).run(quickRunId)).toBe('succeeded');

    const run = (await staff.get(`/admin/suppliers/${supplierId}/quick-add/${quickRunId}`)).body;
    expect(run).toMatchObject({ status: 'succeeded', created: STORY.length, failed: 0 });
    // Every service this run made is recorded on its link, and nothing is on the shop yet.
    const links = await db
      .select()
      .from(s.serviceSupplierLinks)
      .where(eq(s.serviceSupplierLinks.importRunId, quickRunId));
    expect(links).toHaveLength(STORY.length);
    expect(await db.select().from(s.serviceListings)).toHaveLength(0);
    // The category menu holds cleaned names: no entity, emoji, direction mark or Arabic script.
    const categories = (await db.select().from(s.serviceCategories)).map((row) => row.name);
    for (const name of categories) {
      expect(name).not.toMatch(/&(amp|quot|#\d+);|\p{Extended_Pictographic}|[\u{200B}-\u{200F}\u{202A}-\u{202E}]/u);
      expect(ARABIC.test(name)).toBe(false);
      expect(name).toBe(name.trim());
    }
  });

  it('step 3: the worker makes the one automatic run of the Quick add run, prepares it and queues the apply', async () => {
    const [event] = await db
      .select()
      .from(s.outboxEvents)
      .where(and(eq(s.outboxEvents.type, 'supplier.quick_add_done'), eq(s.outboxEvents.aggregateId, quickRunId)));
    expect(event).toBeDefined();
    const processor = new PublishFromQuickAddProcessor(t.app.get(PublishFromQuickAdd, { strict: false }));

    const outcome = await processor.process({ name: 'publish_from_quick_add', data: jobDataOf(event!) } as never);

    expect(outcome).toBe('queued');
    const runs = await db.select().from(s.listingPublishRuns);
    expect(runs).toHaveLength(1);
    publishRunId = runs[0]!.id;
    expect(runs[0]).toMatchObject({
      source: 'quick_add',
      sourceRunId: quickRunId,
      auto: true,
      listed: true,
      status: 'queued',
      total: STORY.length,
      requestedBy: staff.staffId,
    });
  });

  it('step 4: the ready services are on the shop at their cost; only a blocking reason leaves one out (decision 085)', async () => {
    expect(await t.app.get(PublishRunner, { strict: false }).run(publishRunId)).toBe('succeeded');

    const [run] = await db.select().from(s.listingPublishRuns).where(eq(s.listingPublishRuns.id, publishRunId));
    expect(run!.status).toBe('succeeded');
    expect(run!.publishedCount + run!.skippedCount + run!.refusedCount).toBe(STORY.length);
    expect(run!.refusedCount).toBe(0);
    expect(run!.publishedCount).toBeGreaterThanOrEqual(35);

    const listings = await db.select().from(s.serviceListings).orderBy(asc(s.serviceListings.id));
    expect(listings).toHaveLength(run!.publishedCount);
    expect(listings.every((listing) => listing.isListed)).toBe(true);
    published = listings.map((listing) => ({ serviceId: listing.serviceId, slug: listing.slug }));

    // The rows left out say why (decision 083: the blocking reason), and none is on the shop. Decision 085: no naming flag holds a row,
    // so no row waits in review.
    const items = await db.select().from(s.listingPublishItems).where(eq(s.listingPublishItems.runId, publishRunId));
    expect(items.some((item) => item.state === 'review')).toBe(false);
    const leftOut = items.filter((item) => item.result === 'skipped');
    expect(leftOut.length).toBe(run!.skippedCount);
    expect(leftOut.every((item) => item.state === 'blocked')).toBe(true);
    for (const item of leftOut) {
      expect(item.resultReason).toBe(item.blockedReason);
      expect(REVIEW_FLAGS as readonly (string | null)[]).not.toContain(item.resultReason);
    }
    expect(leftOut.some((item) => published.some((row) => row.serviceId === item.serviceId))).toBe(false);

    // No shop price is written (decision 083): each published service sells at its cost.
    const prices = await db
      .select()
      .from(s.serviceGroupPrices)
      .where(
        inArray(
          s.serviceGroupPrices.serviceId,
          published.map((row) => row.serviceId),
        ),
      );
    expect(prices).toHaveLength(0);
    const cards = await shop();
    for (const row of published) {
      const card = cards.find((one) => one.slug === row.slug);
      expect(card?.price.net, row.slug).toBe(atCost(await costOf(row.serviceId)));
    }
    const audits = await db.select().from(s.auditLogs).where(eq(s.auditLogs.action, 'published to the storefront'));
    expect(audits).toHaveLength(published.length);
  });

  it('step 5: the shop list and the search rule hold exactly what was published', async () => {
    const onShop = (await shop()).map((card) => card.slug).sort();
    expect(onShop).toEqual(published.map((row) => row.slug).sort());

    const ids = (await db.select({ id: s.services.id }).from(s.services)).map((row) => row.id);
    const searchable = await t.app.get(SearchableIds, { strict: false }).of(db, ids);
    expect([...searchable.services.keys()].sort((a, b) => a - b)).toEqual(
      published.map((row) => row.serviceId).sort((a, b) => a - b),
    );
  });

  it('step 6: a sync raises one cost by 10 %, and the shop price moves with it, with nothing written', async () => {
    const costs = await db
      .select({ id: s.services.id, cost: s.services.effectiveCost })
      .from(s.services)
      .where(
        inArray(
          s.services.id,
          published.map((row) => row.serviceId),
        ),
      );
    const dearest = costs.sort((a, b) => Money.of(b.cost).cmp(Money.of(a.cost)))[0]!;
    movedServiceId = dearest.id;
    const slug = published.find((p) => p.serviceId === movedServiceId)!.slug;
    const [link] = await db
      .select({ remoteId: s.supplierServices.remoteId })
      .from(s.serviceSupplierLinks)
      .innerJoin(s.supplierServices, eq(s.supplierServices.id, s.serviceSupplierLinks.supplierServiceId))
      .where(eq(s.serviceSupplierLinks.serviceId, movedServiceId));
    const entry = fake.services.find((service) => service.id === link!.remoteId)!;
    const raised = Money.of(entry.credit).mul('1.10').toWire();
    entry.credit = raised;
    clock.advance(15 * MINUTE);

    expect((await t.app.get(SupplierSync, { strict: false }).run(supplierId, { audit: false })).ok).toBe(true);

    expect(await costOf(movedServiceId)).toBe(raised);
    expect(await retailOf(movedServiceId)).toBeNull();
    const card = (await shop()).find((row) => row.slug === slug);
    expect(card?.price.net).toBe(atCost(raised));
    expect(Money.of(card!.price.net).cmp(Money.of(dearest.cost))).toBeGreaterThan(0);
    // No price moved by a rule: no audit row of a changed retail price.
    const changed = await db.select().from(s.auditLogs).where(eq(s.auditLogs.action, 'changed retail price of'));
    expect(changed).toHaveLength(0);
  });

  it('step 7: the one Active switch takes a service off the merchants and the shop, and puts it back on both', async () => {
    const { serviceId, slug } = published[0]!;
    expect((await staff.patch(`/admin/services/${serviceId}`, { status: 'disabled' })).status).toBe(200);
    expect((await shop()).map((card) => card.slug)).not.toContain(slug);

    expect((await staff.patch(`/admin/services/${serviceId}`, { status: 'active' })).status).toBe(200);
    expect((await shop()).map((card) => card.slug)).toContain(slug);
    expect(await db.select().from(s.serviceListings)).toHaveLength(published.length);
    expect(await db.select().from(s.serviceGroupPrices)).toHaveLength(0);
  });

  it('step 8: a service with no shop page goes into an automatic run of its own when it is switched on again', async () => {
    // Decision 085: no row of the story is left out any more, so the service without a page is one staff made by hand in a story group.
    const [story] = await db
      .select({ categoryId: s.services.categoryId, type: s.services.type })
      .from(s.services)
      .where(eq(s.services.id, published[0]!.serviceId));
    const left = {
      serviceId: await insertService(db, story!.categoryId!, { name: 'Made by hand', type: story!.type }),
    };
    expect((await staff.patch(`/admin/services/${left.serviceId}`, { status: 'disabled' })).status).toBe(200);
    expect((await staff.patch(`/admin/services/${left.serviceId}`, { status: 'active' })).status).toBe(200);

    const runs = await db.select().from(s.listingPublishRuns).orderBy(asc(s.listingPublishRuns.id));
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({
      status: 'preparing',
      source: 'console',
      auto: true,
      listed: true,
      scope: { kind: 'services', serviceIds: [left.serviceId] },
      requestedBy: staff.staffId,
    });
  });
});
