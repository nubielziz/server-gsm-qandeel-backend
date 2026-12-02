// Integration tests of the storefront listing routes (feature 15): list with the joined figures, filters and counts, show,
// create (slug, locks, duplicates, races), the isListed switch and the retail price (floor, locks, disabled service), audit,
// the price version and permissions. Rules: B53, b2c-7, catalog-3, catalog-12; one listing per service and a slug unique for the
// site (English only, decision 039, B224).
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { schema as s } from '@src/infra/db';
import { RetailPrices } from '@src/modules/catalog';
import { LISTING_CHANGED_EVENT } from '@src/modules/storefront';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory, insertService } from '../../support/catalog';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { TestClock } from '../../support/clock';
import { eventually } from '../../support/infra';
import { catalogVersionOf } from '../../support/pricing';
import {
  insertCustomerRow,
  insertListingRow,
  insertRetailPrice,
  insertStoreOrder,
  listingWorld,
} from '../../support/storefront';

const clock = new TestClock('2026-11-07T12:00:00.000Z');
let t: TestApp;
let admin: AdminApi;

beforeAll(async () => {
  t = await createTestApp({ clock });
});
beforeEach(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  admin = await adminWith(t, ['storefront:*', 'pricing:update'], { name: 'Rami K.' });
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

const auditRows = async () => (await testDb()).db.select().from(s.auditLogs).orderBy(s.auditLogs.id);
const retailRow = async (serviceId: number) =>
  (await testDb()).db.select().from(s.serviceGroupPrices).where(eq(s.serviceGroupPrices.serviceId, serviceId));

describe('GET /admin/service-listings', () => {
  it('joins the service, the retail price, the storefront floor, the margin and the 30-day storefront sales', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, {
      slug: 'atandt-usa-premier-unlock',
      publicTitle: 'AT&T USA Premier Unlock',
      isListed: true,
      isFeatured: true,
    });
    await insertRetailPrice(db, world.att, world.groups.retail, '25.9900');
    const customer = await insertCustomerRow(db);
    // Counted: two non-rejected storefront orders inside the window. Not counted: a rejected one, one older than 30 days,
    // and a merchant's order.
    await insertStoreOrder(db, world.att, customer, { totalPrice: '25.9900', unitPrice: '25.9900' });
    await insertStoreOrder(db, world.att, customer, {
      totalPrice: '25.9900',
      unitPrice: '25.9900',
      status: 'completed',
    });
    await insertStoreOrder(db, world.att, customer, { status: 'rejected' });
    await insertStoreOrder(db, world.att, customer, { placedAt: new Date(clock.nowMs() - 31 * 86_400_000) });

    const res = await admin.get('/admin/service-listings');
    expect(res.status).toBe(200);
    expect(res.total).toBe(1);
    expect(res.body).toEqual([
      {
        id,
        serviceId: world.att,
        slug: 'atandt-usa-premier-unlock',
        publicTitle: 'AT&T USA Premier Unlock',
        summary: '',
        etaText: '',
        brand: '',
        carrier: '',
        country: '',
        sort: 0,
        seoTitle: '',
        seoDescription: '',
        isListed: true,
        isFeatured: true,
        listedAt: null,
        updatedAt: expect.any(String),
        imageUrl: null,
        service: {
          id: world.att,
          name: 'AT&T USA Premier Unlock',
          code: 'IMEI-ATT-USA',
          basePrice: '17.2800',
          cost: '13.5000',
        },
        retailPrice: '25.9900',
        // Feature 31 (decision 040): a price with no follow row is a typed one.
        retailPriceSource: 'manual',
        // The effective cost: no 1.10 x base price, no minimum profit (decision 081).
        floorPrice: '13.5000',
        // (25.99 - 13.50) / 25.99 x 100
        marginPct: '48.0569',
        orders30d: 2,
        revenue30d: '51.9800',
        locked: false,
        lockedReason: null,
      },
    ]);
  });

  it('sends a null retail price and margin when none is set, and the cost itself as the floor of a cheap service', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    await insertListingRow(db, world.check, { publicTitle: 'iCloud check' });
    const [row] = (await admin.get('/admin/service-listings')).body;
    // Not round(0.13 x 1.10, 2) = 0.14, and not 0.08 + 0.02: the cost, 0.08.
    expect(row).toMatchObject({
      retailPrice: null,
      marginPct: null,
      floorPrice: '0.0800',
      orders30d: 0,
      revenue30d: '0.0000',
    });
  });

  it('uses the effective cost for the floor, so a supplier cost rise lifts floorPrice, cost and the margin together', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    await db.update(s.services).set({ effectiveCost: '19.0000' }).where(eq(s.services.id, world.att));
    await insertListingRow(db, world.att);
    await insertRetailPrice(db, world.att, world.groups.retail, '25.0000');
    const [row] = (await admin.get('/admin/service-listings')).body;
    // The floor is the effective cost, 19.00.
    expect(row.service.cost).toBe('19.0000');
    expect(row.floorPrice).toBe('19.0000');
    expect(row.marginPct).toBe('24.0000');
  });

  it('locks a service whose category excludes the retail group (B2B only) or that is disabled, and filters by locked', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const b2b = await insertCategory(db, { name: 'High risk', allowedGroupIds: [world.groups.standard] });
    const removal = await insertService(db, b2b, { name: 'MDM removal', code: 'IMEI-MDM-PRM' });
    const offToo = await insertCategory(db, {
      name: 'Retail too',
      allowedGroupIds: [world.groups.standard, world.groups.retail],
    });
    const open = await insertService(db, offToo, { name: 'Open service', code: 'IMEI-OPEN' });
    const disabled = await insertService(db, world.categoryId, {
      name: 'Dead service',
      code: 'IMEI-DEAD',
      status: 'disabled',
    });
    await insertListingRow(db, world.att, { publicTitle: 'A first' });
    const lockedId = await insertListingRow(db, removal, { publicTitle: 'B removal' });
    await insertListingRow(db, open, { publicTitle: 'C open' });
    const disabledId = await insertListingRow(db, disabled, { publicTitle: 'D dead' });

    const all = await admin.get('/admin/service-listings');
    expect(all.body.map((r: { publicTitle: string; locked: boolean }) => [r.publicTitle, r.locked])).toEqual([
      ['A first', false],
      ['B removal', true],
      ['C open', false],
      ['D dead', true],
    ]);
    expect(all.body[1].lockedReason).toBe('B2B only: the category High risk is not offered to storefront customers');
    expect(all.body[3].lockedReason).toBe('Service disabled');

    const locked = await admin.get('/admin/service-listings?locked=true');
    expect(locked.body.map((r: { id: number }) => r.id)).toEqual([lockedId, disabledId]);
    expect(locked.total).toBe(2);
    expect((await admin.get('/admin/service-listings?locked=false')).total).toBe(2);
    // The stats of the tab: not listed and not locked.
    expect((await admin.get('/admin/service-listings?isListed=false&locked=false&_start=0&_end=1')).total).toBe(2);
  });

  it('keeps the SQL filter and the row flag in step over every category and status combination', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const { standard, retail } = world.groups;
    const lists: Array<number[]> = [[], [retail], [standard], [standard, retail]];
    for (const [index, allowedGroupIds] of lists.entries()) {
      const category = await insertCategory(db, { name: `Category ${index}`, allowedGroupIds });
      for (const status of ['active', 'disabled'] as const) {
        const service = await insertService(db, category, {
          name: `S ${index} ${status}`,
          code: `S-${index}-${status}`,
          status,
        });
        await insertListingRow(db, service, { publicTitle: `L ${index} ${status}` });
      }
    }
    const all = (await admin.get('/admin/service-listings?_start=0&_end=100')).body as Array<{
      id: number;
      locked: boolean;
    }>;
    const lockedByFilter = (await admin.get('/admin/service-listings?locked=true&_start=0&_end=100')).body as Array<{
      id: number;
    }>;
    const unlockedByFilter = (await admin.get('/admin/service-listings?locked=false&_start=0&_end=100')).body as Array<{
      id: number;
    }>;
    expect(all).toHaveLength(8);
    expect(lockedByFilter.map((r) => r.id).sort()).toEqual(
      all
        .filter((r) => r.locked)
        .map((r) => r.id)
        .sort(),
    );
    expect(unlockedByFilter.map((r) => r.id).sort()).toEqual(
      all
        .filter((r) => !r.locked)
        .map((r) => r.id)
        .sort(),
    );
    // Open: the active service of a category with no group list, of one that names the retail group, and of one that lists both.
    expect(unlockedByFilter).toHaveLength(3);
  });

  it('filters by isListed, searches title, slug, service name and code, sorts and pages with an exact total', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    await insertListingRow(db, world.att, { publicTitle: 'Zeta', slug: 'zeta', isListed: true });
    await insertListingRow(db, world.check, { publicTitle: 'Alpha', slug: 'alpha', isListed: false });
    expect(
      (await admin.get('/admin/service-listings?isListed=true')).body.map((r: { slug: string }) => r.slug),
    ).toEqual(['zeta']);
    expect((await admin.get('/admin/service-listings?q=ICL-CHK')).body.map((r: { slug: string }) => r.slug)).toEqual([
      'alpha',
    ]);
    expect((await admin.get('/admin/service-listings?q=premier')).total).toBe(1);
    expect((await admin.get('/admin/service-listings?q=zet')).total).toBe(1);
    const sorted = await admin.get('/admin/service-listings?_sort=publicTitle&_order=desc&_start=0&_end=1');
    expect(sorted.body.map((r: { slug: string }) => r.slug)).toEqual(['zeta']);
    expect(sorted.total).toBe(2);
    expect((await admin.get('/admin/service-listings?_sort=retailPrice')).status).toBe(422);
  });

  it('lists one row per service without a language, combines the search, and refuses the language filter (422)', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const att = await insertListingRow(db, world.att, { publicTitle: 'AT&T USA Unlock' });
    const check = await insertListingRow(db, world.check, { publicTitle: 'iCloud Check' });
    const all = await admin.get('/admin/service-listings?_sort=id&_order=asc');
    expect(all.body.map((row: { id: number }) => row.id)).toEqual([att, check]);
    expect(all.total).toBe(2);
    expect(all.body.filter((row: object) => 'locale' in row)).toEqual([]);
    const searched = await admin.get('/admin/service-listings?q=icloud');
    expect(searched.body.map((row: { id: number }) => row.id)).toEqual([check]);
    expect(searched.total).toBe(1);
    // English only (decision 039): the console's pin picker no longer sends `locale`; the strict list refuses it.
    for (const query of ['locale=en', 'locale_ne=tr']) {
      const res = await admin.get(`/admin/service-listings?${query}`);
      expect(res.status, query).toBe(422);
      expect(res.body.code, query).toBe('VALIDATION_FAILED');
    }
  });

  it('leaves out the listings of an archived service (catalog-3)', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    await insertListingRow(db, world.att);
    const gone = await insertListingRow(db, world.check);
    await db
      .update(s.services)
      .set({ status: 'disabled', archivedAt: new Date() })
      .where(eq(s.services.id, world.check));
    const res = await admin.get('/admin/service-listings');
    expect(res.total).toBe(1);
    expect((await admin.get(`/admin/service-listings/${gone}`)).status).toBe(404);
  });

  it('needs storefront:read', async () => {
    const other = await adminWith(t, ['legal:read']);
    expect((await other.get('/admin/service-listings')).status).toBe(403);
    expect((await admin.anonymous('GET', '/admin/service-listings')).status).toBe(401);
  });
});

describe('GET /admin/service-listings/:id', () => {
  it('shows one listing and answers 404 for an unknown id', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, { publicTitle: 'Premier' });
    expect((await admin.get(`/admin/service-listings/${id}`)).body).toMatchObject({
      id,
      publicTitle: 'Premier',
      floorPrice: '13.5000',
    });
    const missing = await admin.get('/admin/service-listings/999999');
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('NOT_FOUND');
  });
});

describe('the figures of a listing whose service is archived meanwhile', () => {
  it('leaves the listing out of a list and answers 404 for it, never a 500', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const gone = await insertListingRow(db, world.att, { slug: 'gone', isListed: true });
    const kept = await insertListingRow(db, world.check, { slug: 'kept' });
    // The service is archived after the rows were read and before the quotes are: the quote of that service is absent.
    const retail = t.app.get(RetailPrices);
    const real = retail.quotes.bind(retail);
    const spy = spyOn(retail, 'quotes').mockImplementation(async (executor, serviceIds, at) => {
      const quotes = await real(executor, serviceIds, at);
      quotes.delete(world.att);
      return quotes;
    });
    try {
      const list = await admin.get('/admin/service-listings?_start=0&_end=10');
      expect(list.status).toBe(200);
      expect(list.body.map((row: { id: number }) => row.id)).toEqual([kept]);
      expect((await admin.get(`/admin/service-listings/${gone}`)).status).toBe(404);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('POST /admin/service-listings', () => {
  it('creates a listing that is not on the site yet, makes the slug from the title and audits it', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const res = await admin.post('/admin/service-listings', {
      serviceId: world.att,
      publicTitle: '  AT&T USA Premier Unlock ',
    });
    expect(res.status).toBe(201);
    expect(res.body).not.toHaveProperty('locale');
    expect(res.body).toMatchObject({
      serviceId: world.att,
      slug: 'atandt-usa-premier-unlock',
      publicTitle: 'AT&T USA Premier Unlock',
      isListed: false,
      isFeatured: false,
      retailPrice: null,
      locked: false,
    });
    const [audit] = await auditRows();
    expect(audit).toMatchObject({
      actorId: admin.staffId,
      action: 'created listing for',
      entityType: 'listing',
      entityId: res.body.id,
      entityLabel: 'AT&T USA Premier Unlock',
    });
  });

  it('keeps a typed slug and refuses a slug that is not lower-case words, or a title that gives none', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const first = await admin.post('/admin/service-listings', {
      serviceId: world.att,
      publicTitle: 'Premier',
      slug: 'premier-unlock',
    });
    expect(first.body.slug).toBe('premier-unlock');
    const bad = await admin.post('/admin/service-listings', {
      serviceId: world.check,
      publicTitle: 'x',
      slug: 'Not A Slug',
    });
    expect(bad.status).toBe(422);
    expect(bad.body.errors).toEqual([expect.objectContaining({ field: 'slug' })]);
    // A title without a Latin letter or digit makes no slug (a title in another script too: domain/slug.spec.ts).
    const noLatin = await admin.post('/admin/service-listings', {
      serviceId: world.check,
      publicTitle: '*** ***',
    });
    expect(noLatin.status).toBe(422);
    expect(noLatin.body.errors[0].field).toBe('slug');
  });

  it('answers 409 LISTING_EXISTS for a second listing of the service, and for a slug another listing uses', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    await insertListingRow(db, world.att, { slug: 'taken' });
    // One listing per service: a second one is refused whatever its slug or title (decision 039).
    const sameService = await admin.post('/admin/service-listings', {
      serviceId: world.att,
      publicTitle: 'Again',
      slug: 'again',
    });
    expect(sameService.status).toBe(409);
    expect(sameService.body).toMatchObject({
      code: 'LISTING_EXISTS',
      detail: 'This service already has a listing.',
      errors: [expect.objectContaining({ field: 'serviceId' })],
    });
    const sameSlug = await admin.post('/admin/service-listings', {
      serviceId: world.check,
      publicTitle: 'Taken',
      slug: 'taken',
    });
    expect(sameSlug.status).toBe(409);
    expect(sameSlug.body).toMatchObject({
      code: 'LISTING_EXISTS',
      errors: [expect.objectContaining({ field: 'slug' })],
    });
  });

  it('maps a race on the same service to 409, never 500, whatever slug each request makes', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        admin.post('/admin/service-listings', { serviceId: world.att, publicTitle: 'Racing' }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.code === 'LISTING_EXISTS')).toBe(true);
    // Different slugs race on the service alone: the unique key on the service decides.
    const titles = ['Race one', 'Race two', 'Race three'];
    const spread = await Promise.all(
      titles.map((publicTitle) => admin.post('/admin/service-listings', { serviceId: world.check, publicTitle })),
    );
    expect(spread.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(spread.filter((r) => r.status === 409).every((r) => r.body.errors[0].field === 'serviceId')).toBe(true);
    const [{ count }] = (
      await db.execute<{ count: number }>(
        sql`select count(*)::int as count from service_listings where service_id = ${world.check}`,
      )
    ).rows as [{ count: number }];
    expect(count).toBe(1);
  });

  it('answers 422 on serviceId for an unknown or archived service, and 409 LISTING_LOCKED for B2B-only and disabled services', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const unknown = await admin.post('/admin/service-listings', {
      serviceId: 999999,
      publicTitle: 'Nothing',
    });
    expect(unknown.status).toBe(422);
    expect(unknown.body.errors[0].field).toBe('serviceId');

    await db
      .update(s.services)
      .set({ status: 'disabled', archivedAt: new Date() })
      .where(eq(s.services.id, world.check));
    expect((await admin.post('/admin/service-listings', { serviceId: world.check, publicTitle: 'Gone' })).status).toBe(
      422,
    );

    const b2b = await insertCategory(db, { name: 'High risk', allowedGroupIds: [world.groups.standard] });
    const removal = await insertService(db, b2b, { name: 'MDM removal', code: 'IMEI-MDM-PRM' });
    const locked = await admin.post('/admin/service-listings', {
      serviceId: removal,
      publicTitle: 'MDM',
    });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('LISTING_LOCKED');
    expect(locked.body.detail).toBe(
      'B2B only: the category High risk is not offered to storefront customers. This service cannot be listed publicly.',
    );
    const off = await insertService(db, world.categoryId, { name: 'Dead', code: 'IMEI-DEAD', status: 'disabled' });
    const dead = await admin.post('/admin/service-listings', { serviceId: off, publicTitle: 'Dead' });
    expect(dead.body).toMatchObject({
      code: 'LISTING_LOCKED',
      detail: 'Service disabled. This service cannot be listed publicly.',
    });
  });

  it('refuses a blank title on the field, and ignores a language an old client still sends', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const res = await admin.post('/admin/service-listings', { serviceId: world.att, locale: 'fr', publicTitle: '   ' });
    expect(res.status).toBe(422);
    expect(res.body.errors.map((e: { field: string }) => e.field)).toEqual(['publicTitle']);
    // A body key the contract no longer declares is dropped, so the old console's create still works.
    const old = await admin.post('/admin/service-listings', {
      serviceId: world.att,
      locale: 'en',
      publicTitle: 'Premier',
    });
    expect(old.status).toBe(201);
    expect(old.body).not.toHaveProperty('locale');
  });

  it('needs storefront:create', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const reader = await adminWith(t, ['storefront:read']);
    expect((await reader.post('/admin/service-listings', { serviceId: world.att, publicTitle: 'x' })).status).toBe(403);
    expect(
      (
        await admin.withoutCsrf('POST', '/admin/service-listings', {
          serviceId: world.att,
          publicTitle: 'x',
        })
      ).status,
    ).toBe(403);
  });
});

describe('PATCH /admin/service-listings/:id (the switch)', () => {
  it('switches a listing on and off and audits both with the demo phrases', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const on = await admin.patch(`/admin/service-listings/${id}`, { isListed: true });
    expect(on.status).toBe(200);
    expect(on.body.isListed).toBe(true);
    const off = await admin.patch(`/admin/service-listings/${id}`, { isListed: false });
    expect(off.body.isListed).toBe(false);
    const audit = await auditRows();
    expect(audit.map((a) => [a.action, a.entityType, a.entityId, a.entityLabel])).toEqual([
      ['listed on storefront', 'listing', id, 'AT&T USA Premier Unlock'],
      ['unlisted from storefront', 'listing', id, 'AT&T USA Premier Unlock'],
    ]);
    expect(audit[0]?.before).toEqual({ isListed: false });
    expect(audit[0]?.after).toEqual({ isListed: true });
  });

  it('switching a listing on also needs storefront:publish; switching off, a listed listing and content do not (decision 046)', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const url = `/admin/service-listings/${id}`;
    const listed = async () =>
      (await db.select().from(s.serviceListings).where(eq(s.serviceListings.id, id)))[0]!.isListed;
    const editor = await adminWith(t, ['storefront:read', 'storefront:update'], { name: 'Editor' });

    const refused = await editor.patch(url, { isListed: true });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('FORBIDDEN');
    expect(refused.body.detail).toBe('You need the storefront:publish permission to do this.');
    expect(await listed()).toBe(false);
    expect(await auditRows()).toHaveLength(0);

    expect((await editor.patch(url, { summary: 'A short summary' })).status).toBe(200);
    expect((await admin.patch(url, { isListed: true })).status).toBe(200);
    expect((await editor.patch(url, { isListed: true })).status).toBe(200);
    expect((await editor.patch(url, { isListed: false })).status).toBe(200);
    expect(await listed()).toBe(false);
  });

  /** Holds the service row as a concurrent writer would, runs `request` against the listing, lets the writer commit `isListed`, and answers. */
  async function raceWithWriter(
    db: Awaited<ReturnType<typeof testDb>>['db'],
    pool: Awaited<ReturnType<typeof testDb>>['pool'],
    serviceId: number,
    listingId: number,
    request: Record<string, unknown>,
    writerSets: boolean,
  ) {
    let pending: ReturnType<AdminApi['patch']> | undefined;
    await db.transaction(async (tx) => {
      // Hold the service row, as a concurrent writer of the same service would.
      await tx.execute(sql`select id from services where id = ${serviceId} for update`);
      pending = admin.patch(`/admin/service-listings/${listingId}`, request);
      // The request has read the listing (switched off) and now waits for the service lock.
      await eventually(async () => {
        const { rows } = await pool.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        );
        return rows[0]!.n > 0 ? true : undefined;
      });
      // The other writer switches the listing and commits before the request gets the lock.
      await tx.update(s.serviceListings).set({ isListed: writerSets }).where(eq(s.serviceListings.id, listingId));
    });
    return pending!;
  }

  it('audits the value the row had under the service lock, not the one read before it', async () => {
    const { db, pool } = await testDb();
    const world = await listingWorld(db);
    // The listing is off when the request reads it; a concurrent writer switches it on before the request holds the service lock.
    const id = await insertListingRow(db, world.att);
    const res = await raceWithWriter(db, pool, world.att, id, { isListed: false }, true);
    expect(res.status).toBe(200);
    expect(res.body.isListed).toBe(false);
    const [audit, ...rest] = await auditRows();
    expect(rest).toEqual([]);
    expect(audit).toMatchObject({ action: 'unlisted from storefront', entityId: id });
    expect(audit?.before).toEqual({ isListed: true });
    expect(audit?.after).toEqual({ isListed: false });
  });

  it('judges "nothing to change" under the service lock too: the writer already did it, so the request writes no row', async () => {
    const { db, pool } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const res = await raceWithWriter(db, pool, world.att, id, { isListed: true }, true);
    expect(res.status).toBe(200);
    expect(res.body.isListed).toBe(true);
    expect(await auditRows()).toEqual([]);
  });

  it('a switch to the value the listing already has changes nothing: the same request twice writes one audit row (decision 074)', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const url = `/admin/service-listings/${id}`;
    const signals = async () =>
      (await db.select().from(s.outboxEvents).where(eq(s.outboxEvents.type, LISTING_CHANGED_EVENT))).length;

    clock.set('2026-11-07T12:00:00.000Z');
    expect((await admin.patch(url, { isListed: true })).status).toBe(200);
    const afterFirst = { audits: (await auditRows()).length, signals: await signals() };
    expect(afterFirst).toEqual({ audits: 1, signals: 1 });

    clock.set('2026-11-07T12:30:00.000Z');
    const again = await admin.patch(url, { isListed: true });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id, isListed: true, listedAt: '2026-11-07T12:00:00.000Z' });
    expect({ audits: (await auditRows()).length, signals: await signals() }).toEqual(afterFirst);
    const [stored] = await db.select().from(s.serviceListings).where(eq(s.serviceListings.id, id));
    expect(stored!.listedAt?.toISOString()).toBe('2026-11-07T12:00:00.000Z');

    // Off twice, the same.
    expect((await admin.patch(url, { isListed: false })).status).toBe(200);
    expect((await auditRows()).map((a) => a.action)).toEqual(['listed on storefront', 'unlisted from storefront']);
    const afterOff = { audits: 2, signals: await signals() };
    expect((await admin.patch(url, { isListed: false })).status).toBe(200);
    expect((await admin.patch(url, { isListed: false })).status).toBe(200);
    expect({ audits: (await auditRows()).length, signals: await signals() }).toEqual(afterOff);
    clock.set('2026-11-07T12:00:00.000Z');
  });

  it("a switch to the stored value sent with another changed field writes only that field's row (and its search signal)", async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, { isListed: true, summary: 'Old summary' });
    const url = `/admin/service-listings/${id}`;
    const signals = async () =>
      (await db.select().from(s.outboxEvents).where(eq(s.outboxEvents.type, LISTING_CHANGED_EVENT))).length;

    const res = await admin.patch(url, { isListed: true, summary: 'New summary' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ isListed: true, summary: 'New summary' });
    const audits = await auditRows();
    expect(audits.map((a) => a.action)).toEqual(['edited listing of']);
    expect(audits[0]!.before).toEqual({ summary: 'Old summary' });
    expect(audits[0]!.after).toEqual({ summary: 'New summary' });
    expect(await signals()).toBe(1);
  });

  it('a switch to the stored value sent with a retail price writes only the price row', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, { isListed: true });
    const res = await admin.patch(`/admin/service-listings/${id}`, { isListed: true, retailPrice: '25.9900' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ isListed: true, retailPrice: '25.9900' });
    expect((await auditRows()).map((a) => a.action)).toEqual(['changed retail price of']);
  });

  it('keeps every check for a switch to the stored value: permission of the other keys, and the refusals of a locked or disabled service', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, { isListed: true });
    const url = `/admin/service-listings/${id}`;
    // Switching on an already listed listing needs no publish permission (nothing is switched), but a price key still needs pricing:update.
    const editor = await adminWith(t, ['storefront:read', 'storefront:update'], { name: 'Editor' });
    expect((await editor.patch(url, { isListed: true })).status).toBe(200);
    expect(await auditRows()).toEqual([]);
    expect((await editor.patch(url, { isListed: true, retailPrice: '25.9900' })).status).toBe(403);
    // A disabled service is refused as before, even for the value the listing holds.
    await db.update(s.services).set({ status: 'disabled' }).where(eq(s.services.id, world.att));
    const refused = await admin.patch(url, { isListed: true });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('SERVICE_DISABLED');
    expect(await auditRows()).toEqual([]);
  });

  it('refuses switching on a disabled service (409 SERVICE_DISABLED) and a B2B-only one (409 LISTING_LOCKED), but allows switching off', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, { isListed: true });
    await db.update(s.services).set({ status: 'disabled' }).where(eq(s.services.id, world.att));
    const disabled = await admin.patch(`/admin/service-listings/${id}`, { isListed: true });
    expect(disabled.status).toBe(409);
    expect(disabled.body).toMatchObject({
      code: 'SERVICE_DISABLED',
      detail: 'AT&T USA Premier Unlock is disabled. Enable the service first.',
    });
    // Switching off is always allowed, so a disabled service can be taken off the site.
    expect((await admin.patch(`/admin/service-listings/${id}`, { isListed: false })).body.isListed).toBe(false);

    const b2b = await insertCategory(db, { name: 'High risk', allowedGroupIds: [world.groups.standard] });
    const removal = await insertService(db, b2b, { name: 'MDM removal', code: 'IMEI-MDM-PRM' });
    const lockedId = await insertListingRow(db, removal);
    const locked = await admin.patch(`/admin/service-listings/${lockedId}`, { isListed: true });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('LISTING_LOCKED');
    expect((await admin.patch(`/admin/service-listings/${lockedId}`, { isListed: false })).status).toBe(200);
  });

  it('answers 404 for an unknown listing and for a listing whose service is archived, and 422 for an empty body', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    expect((await admin.patch('/admin/service-listings/999999', { isListed: true })).status).toBe(404);
    const id = await insertListingRow(db, world.att);
    expect((await admin.patch(`/admin/service-listings/${id}`, {})).status).toBe(422);
    await db.update(s.services).set({ status: 'disabled', archivedAt: new Date() }).where(eq(s.services.id, world.att));
    expect((await admin.patch(`/admin/service-listings/${id}`, { isListed: true })).status).toBe(404);
  });

  it('needs storefront:update', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const reader = await adminWith(t, ['storefront:read', 'storefront:create']);
    expect((await reader.patch(`/admin/service-listings/${id}`, { isListed: true })).status).toBe(403);
  });
});

describe('PATCH /admin/service-listings/:id (the retail price)', () => {
  it('a retail price needs pricing:update (decision 046); the rule key is gone (decision 083)', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const editor = await adminWith(t, ['storefront:read', 'storefront:update', 'storefront:publish'], {
      name: 'Editor',
    });
    const refused = await editor.patch(`/admin/service-listings/${id}`, { retailPrice: '25.9900' });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('FORBIDDEN');
    expect(refused.body.detail).toBe('You need the pricing:update permission to do this.');
    // No shop price rule any more: the key `retailPricing` is not part of the body, whoever sends it.
    expect((await admin.patch(`/admin/service-listings/${id}`, { retailPricing: 'rule' })).status).toBe(422);
    expect(await retailRow(world.att)).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it('writes the retail group price, works the figures out again, audits it and moves the catalog price version', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const version = await catalogVersionOf(t);
    const res = await admin.patch(`/admin/service-listings/${id}`, { retailPrice: '25.9900' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ retailPrice: '25.9900', floorPrice: '13.5000', marginPct: '48.0569' });
    expect(await retailRow(world.att)).toEqual([
      expect.objectContaining({ groupId: world.groups.retail, price: '25.9900' }),
    ]);
    const [audit] = await auditRows();
    expect(audit).toMatchObject({
      action: 'changed retail price of',
      entityType: 'listing',
      entityId: id,
      entityLabel: 'AT&T USA Premier Unlock',
    });
    expect(audit?.before).toEqual({ retailPrice: null });
    expect(audit?.after).toEqual({ retailPrice: '25.9900' });
    expect(await catalogVersionOf(t)).not.toBe(version);

    const again = await admin.patch(`/admin/service-listings/${id}`, { retailPrice: '27.5000' });
    expect(again.body.retailPrice).toBe('27.5000');
    expect((await retailRow(world.att)).length).toBe(1);
    expect((await auditRows())[1]?.before).toEqual({ retailPrice: '25.9900' });
  });

  it('accepts a price exactly at the cost and refuses one under it, naming the cost on retailPrice', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const under = await admin.patch(`/admin/service-listings/${id}`, { retailPrice: '13.4999' });
    expect(under.status).toBe(422);
    expect(under.body.errors).toEqual([
      expect.objectContaining({
        field: 'retailPrice',
        code: 'below_floor',
        message: 'Below the cost of $13.50. Enter the cost or more.',
      }),
    ]);
    expect(await retailRow(world.att)).toEqual([]);
    // The cost is enough: far under the old 1.10 x base price (19.01).
    expect((await admin.patch(`/admin/service-listings/${id}`, { retailPrice: '13.5000' })).status).toBe(200);
  });

  it('uses the same floor as the group-prices route, so the two writers never disagree', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const catalogAdmin = await adminWith(t, ['pricing:*', 'catalog:read']);
    const viaGroups = await catalogAdmin.put(`/admin/services/${world.att}/group-prices`, {
      prices: [{ groupId: world.groups.retail, price: '13.4999' }],
    });
    expect(viaGroups.status).toBe(422);
    expect((await admin.patch(`/admin/service-listings/${id}`, { retailPrice: '13.4999' })).status).toBe(422);
    expect(
      (
        await catalogAdmin.put(`/admin/services/${world.att}/group-prices`, {
          prices: [{ groupId: world.groups.retail, price: '13.5000' }],
        })
      ).status,
    ).toBe(200);
    expect((await admin.get(`/admin/service-listings/${id}`)).body.retailPrice).toBe('13.5000');
  });

  it('refuses a price of zero or less on retailPrice and answers 422 for a price that is not a 4-decimal amount', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const zero = await admin.patch(`/admin/service-listings/${id}`, { retailPrice: '0.0000' });
    expect(zero.status).toBe(422);
    expect(zero.body.errors[0]).toMatchObject({ field: 'retailPrice', message: 'Enter a price greater than zero.' });
    expect((await admin.patch(`/admin/service-listings/${id}`, { retailPrice: '-5.0000' })).status).toBe(422);
    expect((await admin.patch(`/admin/service-listings/${id}`, { retailPrice: '25.99' })).status).toBe(422);
  });

  it('refuses to price a service that can never be public (409 LISTING_LOCKED)', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const b2b = await insertCategory(db, { name: 'High risk', allowedGroupIds: [world.groups.standard] });
    const removal = await insertService(db, b2b, {
      name: 'MDM removal',
      code: 'IMEI-MDM-PRM',
      basePrice: '30.0000',
      cost: '24.0000',
      effectiveCost: '24.0000',
    });
    const id = await insertListingRow(db, removal);
    const res = await admin.patch(`/admin/service-listings/${id}`, { retailPrice: '40.0000' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('LISTING_LOCKED');
    expect(await retailRow(removal)).toEqual([]);
  });

  it('applies nothing when one of two fields is refused', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const res = await admin.patch(`/admin/service-listings/${id}`, { isListed: true, retailPrice: '1.0000' });
    expect(res.status).toBe(422);
    expect((await admin.get(`/admin/service-listings/${id}`)).body.isListed).toBe(false);
    expect(await auditRows()).toEqual([]);
  });

  it('applies both fields of one request and writes one audit entry for each', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const res = await admin.patch(`/admin/service-listings/${id}`, { isListed: true, retailPrice: '25.9900' });
    expect(res.body).toMatchObject({ isListed: true, retailPrice: '25.9900' });
    expect((await auditRows()).map((a) => a.action)).toEqual(['changed retail price of', 'listed on storefront']);
  });

  it('keeps parallel price writes consistent: the last committed price is the one stored, with one row', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const prices = ['20.0000', '21.0000', '22.0000', '23.0000'];
    const results = await Promise.all(
      prices.map((retailPrice) => admin.patch(`/admin/service-listings/${id}`, { retailPrice })),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const rows = await retailRow(world.att);
    expect(rows).toHaveLength(1);
    expect(prices).toContain(rows[0]!.price);
  });

  it('removes the typed price with null: the shop sells at the cost again, audited, and the catalog price version moves (decision 083)', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    await insertRetailPrice(db, world.att, world.groups.retail, '25.9900');
    const version = await catalogVersionOf(t);

    const res = await admin.patch(`/admin/service-listings/${id}`, { retailPrice: null });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ retailPrice: null, retailPriceSource: null, marginPct: null });
    expect(await retailRow(world.att)).toEqual([]);
    const [audit] = await auditRows();
    expect(audit).toMatchObject({ action: 'changed retail price of', entityType: 'listing', entityId: id });
    expect(audit?.before).toEqual({ retailPrice: '25.9900' });
    expect(audit?.after).toEqual({ retailPrice: null });
    expect(await catalogVersionOf(t)).not.toBe(version);
  });

  it('a null with nothing typed changes nothing and writes no row; null still needs pricing:update', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const version = await catalogVersionOf(t);

    expect((await admin.patch(`/admin/service-listings/${id}`, { retailPrice: null })).status).toBe(200);
    expect(await auditRows()).toEqual([]);
    expect(await catalogVersionOf(t)).toBe(version);

    await insertRetailPrice(db, world.att, world.groups.retail, '25.9900');
    const editor = await adminWith(t, ['storefront:read', 'storefront:update'], { name: 'Editor' });
    expect((await editor.patch(`/admin/service-listings/${id}`, { retailPrice: null })).status).toBe(403);
    expect(await retailRow(world.att)).toHaveLength(1);
  });
});

describe('listing content (feature 22)', () => {
  const listingRows = async (serviceId: number) =>
    (await testDb()).db
      .select()
      .from(s.serviceListings)
      .where(eq(s.serviceListings.serviceId, serviceId))
      .orderBy(s.serviceListings.id);

  it('writes every content field and answers the detail with the Markdown bodies', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, { slug: 'att', publicTitle: 'AT&T' });
    const res = await admin.patch(`/admin/service-listings/${id}`, {
      publicTitle: 'AT&T USA Premier',
      slug: 'att-usa-premier',
      summary: '  Unlock an AT&T iPhone.  ',
      descriptionMd: '# Unlock\n\nSteps.',
      requirementsMd: 'The IMEI.',
      etaText: 'Usually 1 to 3 days',
      seoTitle: 'AT&T unlock',
      seoDescription: 'Unlock an AT&T iPhone online.',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id,
      slug: 'att-usa-premier',
      publicTitle: 'AT&T USA Premier',
      summary: 'Unlock an AT&T iPhone.',
      descriptionMd: '# Unlock\n\nSteps.',
      requirementsMd: 'The IMEI.',
      etaText: 'Usually 1 to 3 days',
      seoTitle: 'AT&T unlock',
      seoDescription: 'Unlock an AT&T iPhone online.',
    });
    // The detail has the bodies, the list leaves them out.
    expect((await admin.get(`/admin/service-listings/${id}`)).body.descriptionMd).toBe('# Unlock\n\nSteps.');
    const [row] = (await admin.get('/admin/service-listings')).body;
    expect(row.summary).toBe('Unlock an AT&T iPhone.');
    expect(row).not.toHaveProperty('descriptionMd');
    expect(row).not.toHaveProperty('requirementsMd');
  });

  it('writes brand, carrier, country, featured and position once, on the one row of the service', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, { slug: 'att', publicTitle: 'AT&T' });
    const other = await insertListingRow(db, world.check, { slug: 'check', publicTitle: 'Check', brand: 'Kept' });
    const res = await admin.patch(`/admin/service-listings/${id}`, {
      brand: 'Apple',
      carrier: 'AT&T',
      country: 'us',
      isFeatured: true,
      sort: 7,
      summary: 'The summary',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ brand: 'Apple', carrier: 'AT&T', country: 'US', isFeatured: true, sort: 7 });
    const rows = await listingRows(world.att);
    expect(rows.map((r) => [r.id, r.brand, r.carrier, r.country, r.isFeatured, r.sort, r.summary])).toEqual([
      [id, 'Apple', 'AT&T', 'US', true, 7, 'The summary'],
    ]);
    // Another service's listing is not touched.
    expect((await admin.get(`/admin/service-listings/${other}`)).body).toMatchObject({ brand: 'Kept', country: '' });
    // Clearing a fact clears it.
    await admin.patch(`/admin/service-listings/${id}`, { country: '' });
    expect((await listingRows(world.att)).map((r) => r.country)).toEqual(['']);
  });

  it('refuses a field over its limit with 422 on that field and changes nothing', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, { slug: 'att' });
    const cases: Array<[string, unknown]> = [
      ['summary', 'x'.repeat(301)],
      ['summary', 'two\nlines'],
      ['etaText', 'y'.repeat(81)],
      ['brand', 'b'.repeat(81)],
      ['carrier', 'tab\there'],
      ['country', 'USA'],
      ['country', '1'],
      ['sort', -1],
      ['sort', 1_000_001],
      ['sort', 1.5],
      ['descriptionMd', 'd'.repeat(20_001)],
      ['requirementsMd', 'r'.repeat(10_001)],
      ['seoTitle', 't'.repeat(201)],
      ['seoDescription', 'd'.repeat(401)],
      ['publicTitle', ''],
      ['slug', 'Not A Slug'],
    ];
    for (const [field, value] of cases) {
      const res = await admin.patch(`/admin/service-listings/${id}`, { [field]: value });
      expect(res.status, `${field} ${String(value).slice(0, 12)}`).toBe(422);
      expect(res.body.errors[0].field, field).toBe(field);
    }
    expect((await listingRows(world.att))[0]).toMatchObject({ slug: 'att', summary: '', sort: 0 });
    expect(await auditRows()).toEqual([]);
  });

  it('refuses a slug another listing uses with 409 on slug (a slug is unique for the site)', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    await insertListingRow(db, world.att, { slug: 'taken' });
    const other = await insertListingRow(db, world.check, { slug: 'mine' });
    const clash = await admin.patch(`/admin/service-listings/${other}`, { slug: 'taken', summary: 'not applied' });
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe('LISTING_EXISTS');
    expect(clash.body.errors[0]).toMatchObject({ field: 'slug' });
    expect((await admin.get(`/admin/service-listings/${other}`)).body).toMatchObject({ slug: 'mine', summary: '' });
    // Sending its own slug is not a clash.
    expect((await admin.patch(`/admin/service-listings/${other}`, { slug: 'mine' })).status).toBe(200);
  });

  it('answers 409 and not 500 when two requests race for the same slug', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const a = await insertListingRow(db, world.att, { slug: 'a' });
    const b = await insertListingRow(db, world.check, { slug: 'b' });
    const [one, two] = await Promise.all([
      admin.patch(`/admin/service-listings/${a}`, { slug: 'same' }),
      admin.patch(`/admin/service-listings/${b}`, { slug: 'same' }),
    ]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
  });

  it('makes the slug from the title when an empty slug is sent', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, { slug: 'old', publicTitle: 'Old' });
    const res = await admin.patch(`/admin/service-listings/${id}`, { slug: '', publicTitle: 'AT&T Premier' });
    expect(res.body.slug).toBe('atandt-premier');
  });

  it('records one audit row with the fields that changed and the Markdown lengths only', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, { slug: 'att', summary: 'Before', brand: 'Old' });
    await admin.patch(`/admin/service-listings/${id}`, {
      summary: 'After',
      brand: 'New',
      descriptionMd: 'a secret body that must not be logged',
      etaText: '',
    });
    const [audit] = await auditRows();
    expect(audit).toMatchObject({ action: 'edited listing of', entityType: 'listing', entityId: id });
    expect(audit!.before).toEqual({ summary: 'Before', brand: 'Old', descriptionMd: { length: 0 } });
    expect(audit!.after).toEqual({
      summary: 'After',
      brand: 'New',
      descriptionMd: { length: 'a secret body that must not be logged'.length },
    });
    expect(JSON.stringify(audit)).not.toContain('secret body');
  });

  it('writes an audit row even when the values sent equal the stored ones', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att, { summary: 'Same' });
    expect((await admin.patch(`/admin/service-listings/${id}`, { summary: 'Same' })).status).toBe(200);
    const audits = await auditRows();
    expect(audits.map((a) => a.action)).toEqual(['edited listing of']);
    expect(audits[0]!.after).toEqual({});
  });

  it('sets listedAt on the first switch-on and keeps it through off and on', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    expect((await admin.get(`/admin/service-listings/${id}`)).body.listedAt).toBeNull();
    clock.set('2026-11-07T12:00:00.000Z');
    const first = await admin.patch(`/admin/service-listings/${id}`, { isListed: true });
    expect(first.body.listedAt).toBe('2026-11-07T12:00:00.000Z');
    clock.set('2026-11-07T12:05:00.000Z');
    await admin.patch(`/admin/service-listings/${id}`, { isListed: false });
    const again = await admin.patch(`/admin/service-listings/${id}`, { isListed: true });
    expect(again.body.listedAt).toBe('2026-11-07T12:00:00.000Z');
    clock.set('2026-11-07T12:00:00.000Z');
  });

  it('creates a listing with its content and the facts of the service, written once on its one row', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const res = await admin.post('/admin/service-listings', {
      serviceId: world.att,
      publicTitle: 'AT&T USA Premier Unlock',
      slug: 'att',
      summary: 'Unlock an AT&T iPhone.',
      descriptionMd: '# Unlock',
      brand: 'Apple',
      carrier: 'AT&T',
      country: 'us',
      isFeatured: true,
      sort: 3,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      summary: 'Unlock an AT&T iPhone.',
      descriptionMd: '# Unlock',
      brand: 'Apple',
      carrier: 'AT&T',
      country: 'US',
      isFeatured: true,
      sort: 3,
      isListed: false,
      listedAt: null,
    });
    expect((await listingRows(world.att)).map((r) => [r.id, r.brand, r.isFeatured, r.sort])).toEqual([
      [res.body.id, 'Apple', true, 3],
    ]);
    const [audit] = await auditRows();
    expect(audit!.after).toEqual({
      slug: 'att',
      publicTitle: 'AT&T USA Premier Unlock',
      isListed: false,
      summary: 'Unlock an AT&T iPhone.',
      descriptionMd: { length: '# Unlock'.length },
      brand: 'Apple',
      carrier: 'AT&T',
      country: 'US',
      isFeatured: true,
      sort: 3,
    });
  });

  it('sorts the admin list by listedAt (never-listed last) and position, and filters by isFeatured', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const a = await insertListingRow(db, world.att, {
      publicTitle: 'A',
      listedAt: new Date('2026-10-01T00:00:00Z'),
      sort: 2,
    });
    const b = await insertListingRow(db, world.check, {
      publicTitle: 'B',
      listedAt: new Date('2026-10-05T00:00:00Z'),
      sort: 1,
      isFeatured: true,
    });
    const third = await insertService(db, world.categoryId, { name: 'Third', code: 'IMEI-THIRD' });
    const c = await insertListingRow(db, third, { publicTitle: 'C', sort: 3 });
    const ids = async (query: string) =>
      (await admin.get(`/admin/service-listings?${query}`)).body.map((r: { id: number }) => r.id);
    expect(await ids('_sort=listedAt&_order=desc')).toEqual([b, a, c]);
    expect(await ids('_sort=listedAt&_order=asc')).toEqual([a, b, c]);
    expect(await ids('_sort=sort&_order=asc')).toEqual([b, a, c]);
    expect(await ids('isFeatured=true')).toEqual([b]);
    expect(await ids('isFeatured=false&_sort=sort')).toEqual([a, c]);
  });

  it('needs storefront:update to change content and storefront:create to send content at creation', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    const reader = await adminWith(t, ['storefront:read']);
    expect((await reader.patch(`/admin/service-listings/${id}`, { summary: 'x' })).status).toBe(403);
    expect((await reader.post('/admin/service-listings', { serviceId: world.check, publicTitle: 'T' })).status).toBe(
      403,
    );
    expect((await listingRows(world.att))[0]!.summary).toBe('');
  });

  it('keeps the old bodies working: only isListed, only retailPrice', async () => {
    const { db } = await testDb();
    const world = await listingWorld(db);
    const id = await insertListingRow(db, world.att);
    expect((await admin.patch(`/admin/service-listings/${id}`, { isListed: true })).body.isListed).toBe(true);
    expect((await admin.patch(`/admin/service-listings/${id}`, { retailPrice: '25.9900' })).body.retailPrice).toBe(
      '25.9900',
    );
    expect((await admin.patch(`/admin/service-listings/${id}`, {})).status).toBe(422);
  });
});
