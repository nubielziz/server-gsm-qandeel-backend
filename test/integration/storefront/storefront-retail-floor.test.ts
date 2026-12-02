// The one retail floor (RESOLUTIONS b2c-7, catalog-12, decision 081): the console's listing admin, the public list, the service page and the
// checkout all take the floor from catalog's RetailPrices, so a retail price under the effective cost is sold at the cost everywhere and
// the console shows the same figure. There is no 1.10 x base price and no minimum profit above the cost. Decision 083: a service with no
// typed shop price is sold at its cost, one with neither a typed price nor a cost is not sold, and a service on clearance is sold at a
// typed price under its cost.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import { schema as s } from '@src/infra/db';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { TestClock } from '../../support/clock';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { freshClientIp } from '../../support/pipeline-routes';
import { APPLE_IMEI, TURNSTILE_HEADERS, storefrontWorld } from '../../support/storefront';

const clock = new TestClock('2026-11-07T12:00:00.000Z');
let t: TestApp;
let admin: AdminApi;

beforeAll(async () => {
  t = await createTestApp({ clock });
});
beforeEach(async () => {
  clock.set('2026-11-07T12:00:00.000Z');
  await resetDb();
  await clearIdentityCaches(t);
  admin = await adminWith(t, ['storefront:*', 'pricing:update']);
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test bodies are untyped JSON
const body = (res: { json: () => any }): any => res.json();
const get = (url: string) => t.app.inject({ method: 'GET', url, remoteAddress: freshClientIp() });
const openCheckout = (serviceId: number) =>
  t.app.inject({
    method: 'POST',
    url: '/store/v1/checkout-sessions',
    headers: { 'user-agent': 'Mozilla/5.0 (test)', ...TURNSTILE_HEADERS },
    remoteAddress: freshClientIp(),
    payload: { serviceId, email: 'sam@mail.example', country: 'GB', currency: 'GBP', imei: APPLE_IMEI },
  });

describe('the retail floor', () => {
  it('sells a retail price under the cost at the cost, in the console, the list, the page and the checkout alike', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    // AT&T: base 17.28, cost 13.50, so the floor is 13.50. A stored 13.00 is under it (an old price, or a cost rise after the price
    // was set).
    await db
      .update(s.serviceGroupPrices)
      .set({ price: '13.0000' })
      .where(eq(s.serviceGroupPrices.serviceId, world.att.serviceId));

    // The console shows the floor the shop sells at (and still the price staff stored).
    const listing = await admin.get(`/admin/service-listings/${world.att.listingId}`);
    expect(listing.body).toMatchObject({ retailPrice: '13.0000', floorPrice: '13.5000' });

    const list = body(await get('/store/v1/services?q=AT%26T'));
    expect(list[0].price.net).toBe(listing.body.floorPrice);
    const page = body(await get(`/store/v1/services/${world.att.slug}`));
    expect(page.price.net).toBe(listing.body.floorPrice);

    const opened = await openCheckout(world.att.serviceId);
    expect(opened.statusCode).toBe(201);
    expect(body(opened).amounts.usd.net).toBe(listing.body.floorPrice);
  });

  it('sells a retail price above the cost as staff set it, even under the old 1.10 x base price', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    // 16.00 is above the cost 13.50 and under the old floor base x 1.10 = 19.01: it is sold as set.
    await db
      .update(s.serviceGroupPrices)
      .set({ price: '16.0000' })
      .where(eq(s.serviceGroupPrices.serviceId, world.att.serviceId));
    const listing = await admin.get(`/admin/service-listings/${world.att.listingId}`);
    expect(listing.body).toMatchObject({ retailPrice: '16.0000', floorPrice: '13.5000' });
    expect(body(await get(`/store/v1/services/${world.att.slug}`)).price.net).toBe('16.0000');
    expect(body(await openCheckout(world.att.serviceId)).amounts.usd.net).toBe('16.0000');
  });

  it('keeps a retail price above the cost as staff set it, and the console refuses a price under the cost it shows', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const refused = await admin.patch(`/admin/service-listings/${world.att.listingId}`, { retailPrice: '13.4900' });
    expect(refused.status).toBe(422);
    expect(refused.body.errors[0]).toMatchObject({ field: 'retailPrice', code: 'below_floor' });
    expect(refused.body.errors[0].message).toBe('Below the cost of $13.50. Enter the cost or more.');

    // Exactly the cost is accepted and sold; a higher price is sold as set.
    expect(
      (await admin.patch(`/admin/service-listings/${world.att.listingId}`, { retailPrice: '13.5000' })).status,
    ).toBe(200);
    expect(body(await get(`/store/v1/services/${world.att.slug}`)).price.net).toBe('13.5000');
    expect(
      (await admin.patch(`/admin/service-listings/${world.att.listingId}`, { retailPrice: '30.0000' })).status,
    ).toBe(200);
    expect(body(await get(`/store/v1/services/${world.att.slug}`)).price.net).toBe('30.0000');
    expect(body(await openCheckout(world.att.serviceId)).amounts.usd.net).toBe('30.0000');
  });

  it('sells a service with no typed price at its cost (decision 083): the list, the page and the checkout alike', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    await db.delete(s.serviceGroupPrices).where(eq(s.serviceGroupPrices.serviceId, world.att.serviceId));
    const listing = await admin.get(`/admin/service-listings/${world.att.listingId}`);
    expect(listing.body).toMatchObject({ retailPrice: null, retailPriceSource: null, floorPrice: '13.5000' });
    expect(body(await get('/store/v1/services?q=AT%26T'))[0].price.net).toBe('13.5000');
    expect(body(await get(`/store/v1/services/${world.att.slug}`)).price.net).toBe('13.5000');
    const opened = await openCheckout(world.att.serviceId);
    expect(opened.statusCode).toBe(201);
    expect(body(opened).amounts.usd.net).toBe('13.5000');
    // A cost with more than two decimals is charged in whole cents, rounded up: never under the cost.
    await db
      .update(s.services)
      .set({ cost: '13.4567', effectiveCost: '13.4567' })
      .where(eq(s.services.id, world.att.serviceId));
    expect(body(await get(`/store/v1/services/${world.att.slug}`)).price.net).toBe('13.4600');
  });

  it('does not sell a service with no typed price and no cost (decision 083): off the list, no page, no checkout', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    await db.delete(s.serviceGroupPrices).where(eq(s.serviceGroupPrices.serviceId, world.att.serviceId));
    await db.update(s.services).set({ cost: '0', effectiveCost: '0' }).where(eq(s.services.id, world.att.serviceId));
    expect(body(await get('/store/v1/services?q=AT%26T'))).toEqual([]);
    expect((await get(`/store/v1/services/${world.att.slug}`)).statusCode).toBe(404);
    expect((await openCheckout(world.att.serviceId)).statusCode).not.toBe(201);
  });

  it('on clearance (decision 083) a typed price under the cost is accepted and charged as typed, in the list, the page and the checkout', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    await db.update(s.services).set({ allowBelowCost: true }).where(eq(s.services.id, world.att.serviceId));
    const saved = await admin.patch(`/admin/service-listings/${world.att.listingId}`, { retailPrice: '9.9900' });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ retailPrice: '9.9900', floorPrice: '0.0001' });
    expect(body(await get('/store/v1/services?q=AT%26T'))[0].price.net).toBe('9.9900');
    expect(body(await get(`/store/v1/services/${world.att.slug}`)).price.net).toBe('9.9900');
    const opened = await openCheckout(world.att.serviceId);
    expect(opened.statusCode).toBe(201);
    expect(body(opened).amounts.usd.net).toBe('9.9900');
    // Off clearance the same stored price is sold at the cost again.
    await db.update(s.services).set({ allowBelowCost: false }).where(eq(s.services.id, world.att.serviceId));
    expect(body(await get(`/store/v1/services/${world.att.slug}`)).price.net).toBe('13.5000');
  });

  it('follows a cost rise: the console and the shop use the new cost as the floor', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    // Effective cost 19.00 is the floor now (no profit is added to it).
    await db
      .update(s.services)
      .set({ cost: '19.0000', effectiveCost: '19.0000' })
      .where(eq(s.services.id, world.att.serviceId));
    const listing = await admin.get(`/admin/service-listings/${world.att.listingId}`);
    expect(listing.body.floorPrice).toBe('19.0000');
    // The stored price 25.99 is above the floor and stays; a stored price under the new floor is lifted to it.
    expect(body(await get(`/store/v1/services/${world.att.slug}`)).price.net).toBe('25.9900');
    await db
      .update(s.serviceGroupPrices)
      .set({ price: '18.5000' })
      .where(eq(s.serviceGroupPrices.serviceId, world.att.serviceId));
    expect(body(await get(`/store/v1/services/${world.att.slug}`)).price.net).toBe(listing.body.floorPrice);
    expect(body(await openCheckout(world.att.serviceId)).amounts.usd.net).toBe(listing.body.floorPrice);
  });
});
