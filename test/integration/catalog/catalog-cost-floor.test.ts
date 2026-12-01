// Decision 081 on a service that costs 130.00: the floor of every price is the effective cost, so the base price, a group price, a client
// price and the shop price of 131.00 (and of 130.00, the cost itself) are accepted, and 129.99 is refused with the one sentence, on the same
// field as before. Before the decision a base price of 131.00 was refused (cost + 6 % = 137.80) and so was a shop price of 131.00
// (base price x 1.10 = 151.58).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import { schema as s } from '@src/infra/db';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory, insertService } from '../../support/catalog';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { insertDemoGroups, insertMerchantIn } from '../../support/pricing';
import { insertListingRow } from '../../support/storefront';

let t: TestApp;
let admin: AdminApi;

beforeAll(async () => {
  t = await createTestApp();
});
beforeEach(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  admin = await adminWith(t, ['*'], { name: 'Rami K.' });
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

const REFUSAL = 'Below the cost of $130.00. Enter the cost or more.';

/** A service that costs 130.00 and is sold at 200.00, the demo's groups, a Standard merchant and a second one. */
async function world() {
  const { db } = await testDb();
  const groups = await insertDemoGroups(db);
  const categoryId = await insertCategory(db, { name: 'Carrier unlock' });
  const serviceId = await insertService(db, categoryId, {
    name: 'Premium unlock',
    code: 'PREMIUM',
    cost: '130.0000',
    effectiveCost: '130.0000',
    basePrice: '200.0000',
  });
  const erbil = await insertMerchantIn(db, groups.standard, { name: 'Erbil' });
  const cairo = await insertMerchantIn(db, groups.vip, { name: 'Cairo' });
  return { db, groups, categoryId, serviceId, erbil, cairo };
}

const storedBasePrice = async (serviceId: number) =>
  (await (await testDb()).db.select().from(s.services).where(eq(s.services.id, serviceId)))[0]!.basePrice;

describe('a service that costs 130.00 takes any price from 130.00 up (decision 081)', () => {
  it('base price: 131.00 and 130.00 are saved, 129.99 is refused on basePrice', async () => {
    const { serviceId } = await world();
    for (const price of ['131.0000', '130.0000']) {
      const res = await admin.patch(`/admin/services/${serviceId}`, { basePrice: price });
      expect(res.status, price).toBe(200);
      expect(res.body).toMatchObject({
        basePrice: price,
        floorPrice: '130.0000',
        minProfit: '0.0000',
        belowFloor: false,
      });
    }
    const refused = await admin.patch(`/admin/services/${serviceId}`, { basePrice: '129.9900' });
    expect(refused.status).toBe(422);
    expect(refused.body.errors).toEqual([
      expect.objectContaining({ field: 'basePrice', code: 'below_floor', message: REFUSAL }),
    ]);
    expect(await storedBasePrice(serviceId)).toBe('130.0000');
  });

  it('group price: 131.00 and 130.00 are saved for a merchant group, 129.99 is refused on prices.N.price', async () => {
    const { groups, serviceId } = await world();
    for (const price of ['131.0000', '130.0000']) {
      const res = await admin.put(`/admin/services/${serviceId}/group-prices`, {
        prices: [{ groupId: groups.wholesale, price }],
      });
      expect(res.status, price).toBe(200);
      expect(res.body).toEqual([{ groupId: groups.wholesale, price }]);
    }
    const refused = await admin.put(`/admin/services/${serviceId}/group-prices`, {
      prices: [{ groupId: groups.wholesale, price: '129.9900' }],
    });
    expect(refused.status).toBe(422);
    expect(refused.body.errors).toEqual([{ field: 'prices.0.price', code: 'invalid', message: REFUSAL }]);
    const { db } = await testDb();
    expect(
      (await db.select().from(s.serviceGroupPrices).where(eq(s.serviceGroupPrices.serviceId, serviceId))).map(
        (row) => row.price,
      ),
    ).toEqual(['130.0000']);
  });

  it('client price: 131.00 and 130.00 are saved for a merchant, 129.99 is refused on price', async () => {
    const { serviceId, erbil, cairo } = await world();
    const created = await admin.post('/admin/client-prices', { clientId: erbil, serviceId, price: '131.0000' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ price: '131.0000', service: { floorPrice: '130.0000' } });
    const atCost = await admin.patch(`/admin/client-prices/${created.body.id}`, { price: '130.0000' });
    expect(atCost.status).toBe(200);
    expect(atCost.body.price).toBe('130.0000');
    const lowered = await admin.patch(`/admin/client-prices/${created.body.id}`, { price: '129.9900' });
    expect(lowered.status).toBe(422);
    expect(lowered.body.errors).toEqual([{ field: 'price', code: 'below_floor', message: REFUSAL }]);
    const refused = await admin.post('/admin/client-prices', { clientId: cairo, serviceId, price: '129.9900' });
    expect(refused.status).toBe(422);
    expect(refused.body.errors).toEqual([{ field: 'price', code: 'below_floor', message: REFUSAL }]);
    const { db } = await testDb();
    expect((await db.select().from(s.serviceClientPrices)).map((row) => row.price)).toEqual(['130.0000']);
  });

  it('shop price (the retail row of the group prices): 131.00 and 130.00 are saved, 129.99 is refused on prices.N.price', async () => {
    const { groups, serviceId } = await world();
    for (const price of ['131.0000', '130.0000']) {
      const res = await admin.put(`/admin/services/${serviceId}/group-prices`, {
        prices: [{ groupId: groups.retail, price }],
      });
      expect(res.status, price).toBe(200);
      expect(res.body).toEqual([{ groupId: groups.retail, price }]);
    }
    const refused = await admin.put(`/admin/services/${serviceId}/group-prices`, {
      prices: [{ groupId: groups.retail, price: '129.9900' }],
    });
    expect(refused.status).toBe(422);
    expect(refused.body.errors).toEqual([{ field: 'prices.0.price', code: 'invalid', message: REFUSAL }]);
  });

  it('shop price (the listing route): 131.00 and 130.00 are saved, 129.99 is refused on retailPrice', async () => {
    const { db, serviceId } = await world();
    const listingId = await insertListingRow(db, serviceId, { publicTitle: 'Premium unlock' });
    for (const price of ['131.0000', '130.0000']) {
      const res = await admin.patch(`/admin/service-listings/${listingId}`, { retailPrice: price });
      expect(res.status, price).toBe(200);
      expect(res.body).toMatchObject({ retailPrice: price, floorPrice: '130.0000' });
    }
    const refused = await admin.patch(`/admin/service-listings/${listingId}`, { retailPrice: '129.9900' });
    expect(refused.status).toBe(422);
    expect(refused.body.errors).toEqual([
      expect.objectContaining({ field: 'retailPrice', code: 'below_floor', message: REFUSAL }),
    ]);
  });

  it('a price stored under the cost since (a cost rise) is charged at the cost, and one at the cost as it is', async () => {
    const { db, groups, serviceId, erbil } = await world();
    await db.insert(s.serviceGroupPrices).values({ serviceId, groupId: groups.standard, price: '129.9900' });
    const resolve = () => admin.get(`/admin/pricing/resolve?serviceId=${serviceId}&clientId=${erbil}`);
    expect((await resolve()).body).toMatchObject({
      price: '130.0000',
      rawPrice: '129.9900',
      floor: '130.0000',
      clamped: true,
      minProfit: '0.0000',
    });
    await db
      .update(s.serviceGroupPrices)
      .set({ price: '130.0000' })
      .where(eq(s.serviceGroupPrices.serviceId, serviceId));
    expect((await resolve()).body).toMatchObject({ price: '130.0000', rawPrice: '130.0000', clamped: false });
  });
});
