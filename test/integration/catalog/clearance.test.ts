// Integration tests of the clearance switch (decision 083): `allowBelowCost` on `PATCH /admin/services/:id`, which only an Owner with
// `pricing:update` changes; while it is on, the floor of every price of the service (base, group, client, shop) is the least amount, so a
// price under the cost is saved and never lifted, a merchant order is placed at it and the resolver does not clamp it; turning it off
// raises every stored price under the cost to the cost in one transaction, and the audit row lists what was raised. Real application,
// Postgres and Redis.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { type Database, schema as s } from '@src/infra/db';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory, insertService } from '../../support/catalog';
import { TestClock } from '../../support/clock';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { eventually } from '../../support/infra';
import { IMEIS, addImeiField, json, orderRow, ordersWorld, portalFor } from '../../support/orders';
import { catalogVersionOf, insertClientPriceRow, insertDemoGroups, insertMerchantIn } from '../../support/pricing';
import { insertListingRow, insertRetailPrice } from '../../support/storefront';

const clock = new TestClock();
let t: TestApp;
let owner: AdminApi;
let pricer: AdminApi;
let clerk: AdminApi;

beforeAll(async () => {
  t = await createTestApp({ clock });
});
beforeEach(async () => {
  clock.reset();
  await resetDb();
  await clearIdentityCaches(t);
  owner = await adminWith(t, ['*'], { name: 'Owner' });
  pricer = await adminWith(t, ['catalog:*', 'pricing:*', 'storefront:*'], { name: 'Pricer' });
  clerk = await adminWith(t, ['catalog:*'], { name: 'Clerk' });
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

const OWNER_ONLY = 'Only an Owner can allow selling below the cost.';

/** The demo groups and one service: cost 10.0000, base price 12.0000 (floor 10.00, the cost). */
async function world(values: Partial<typeof s.services.$inferInsert> = {}) {
  const { db } = await testDb();
  const groups = await insertDemoGroups(db);
  const categoryId = await insertCategory(db, { name: 'Carrier unlock' });
  const serviceId = await insertService(db, categoryId, {
    name: 'Clearance unlock',
    cost: '10.0000',
    effectiveCost: '10.0000',
    basePrice: '12.0000',
    ...values,
  });
  return { db, groups, categoryId, serviceId };
}

const serviceOf = async (db: Database, id: number) =>
  (await db.select().from(s.services).where(eq(s.services.id, id)))[0]!;

const groupPricesOf = async (db: Database, serviceId: number) =>
  Object.fromEntries(
    (await db.select().from(s.serviceGroupPrices).where(eq(s.serviceGroupPrices.serviceId, serviceId))).map((row) => [
      row.groupId,
      row.price,
    ]),
  );

const clientPricesOf = async (db: Database, serviceId: number) =>
  Object.fromEntries(
    (await db.select().from(s.serviceClientPrices).where(eq(s.serviceClientPrices.serviceId, serviceId))).map((row) => [
      row.clientId,
      row.price,
    ]),
  );

const auditsOf = (db: Database, action: string) =>
  db.select().from(s.auditLogs).where(eq(s.auditLogs.action, action)).orderBy(s.auditLogs.id);

/**
 * Waits until a statement of the test database waits for a lock, or until `work` is over because it never had to wait (the fault a
 * lock-order test guards against: the outcome asserted afterwards is then wrong).
 */
async function waitingOrDone(work: Promise<unknown>): Promise<void> {
  const { pool } = await testDb();
  let over = false;
  work.then(
    () => (over = true),
    () => (over = true),
  );
  await eventually(async () => {
    if (over) return true;
    const { rows } = await pool.query<{ waiting: number }>(
      `select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    return rows[0]!.waiting >= 1 ? true : undefined;
  });
}

describe('PATCH /admin/services/:id allowBelowCost: who may change it', () => {
  it('needs pricing:update, then an Owner: anyone else gets 403 with its words, and nothing changes', async () => {
    const { db, serviceId } = await world();
    const version = await catalogVersionOf(t);

    const noPricing = await clerk.patch(`/admin/services/${serviceId}`, { allowBelowCost: true });
    expect(noPricing.status).toBe(403);
    expect(noPricing.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(noPricing.body.detail).toContain('pricing:update');

    const notOwner = await pricer.patch(`/admin/services/${serviceId}`, { allowBelowCost: true });
    expect(notOwner.status).toBe(403);
    expect(notOwner.body).toMatchObject({ code: 'FORBIDDEN', detail: OWNER_ONLY });
    // Refused before any write, a base price sent with it included.
    const withPrice = await pricer.patch(`/admin/services/${serviceId}`, {
      allowBelowCost: true,
      basePrice: '11.0000',
    });
    expect(withPrice.status).toBe(403);

    expect(await serviceOf(db, serviceId)).toMatchObject({ allowBelowCost: false, basePrice: '12.0000' });
    expect(await auditsOf(db, 'allowed selling below cost for')).toHaveLength(0);
    expect(await auditsOf(db, 'edited service')).toHaveLength(0);
    expect(await catalogVersionOf(t)).toBe(version);
  });

  it('the value it already has, sent again, needs no Owner and writes no audit row', async () => {
    const { db, serviceId } = await world();
    const same = await pricer.patch(`/admin/services/${serviceId}`, { allowBelowCost: false });
    expect(same.status).toBe(200);
    expect(same.body.allowBelowCost).toBe(false);
    expect(await db.select().from(s.auditLogs)).toHaveLength(0);
  });
});

describe('allowBelowCost turned on (decision 083)', () => {
  it('makes the floor 0.0001, is audited with its own words, moves the price version and writes the price signal', async () => {
    const { db, serviceId } = await world();
    const version = await catalogVersionOf(t);

    const on = await owner.patch(`/admin/services/${serviceId}`, { allowBelowCost: true });

    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ allowBelowCost: true, floorPrice: '0.0001', belowFloor: false, cost: '10.0000' });
    expect((await owner.get(`/admin/services/${serviceId}`)).body).toMatchObject({ allowBelowCost: true });
    const [audit] = await auditsOf(db, 'allowed selling below cost for');
    expect(audit).toMatchObject({ entityType: 'service', entityId: serviceId, entityLabel: 'Clearance unlock' });
    expect(audit!.before).toEqual({ allowBelowCost: false });
    expect(audit!.after).toEqual({ allowBelowCost: true });
    // A request that sends only the switch has no edit row.
    expect(await auditsOf(db, 'edited service')).toHaveLength(0);
    expect(await catalogVersionOf(t)).not.toBe(version);
    const signals = await db.select().from(s.outboxEvents).where(eq(s.outboxEvents.type, 'catalog.services_changed'));
    expect(signals.map((row) => row.payload)).toContainEqual(
      expect.objectContaining({ serviceIds: [serviceId], reason: 'price' }),
    );
  });

  it('saves every price under the cost: the base, the group, the client and the shop price, and the resolver lifts none', async () => {
    const { db, groups, serviceId } = await world({ allowBelowCost: true });
    const merchant = await insertMerchantIn(db, groups.standard);

    const base = await pricer.patch(`/admin/services/${serviceId}`, { basePrice: '8.0000' });
    expect(base.status).toBe(200);
    expect(base.body).toMatchObject({ basePrice: '8.0000', floorPrice: '0.0001', belowFloor: false });
    expect(base.body.marginPct).toBe('-25.0000');

    const grouped = await pricer.put(`/admin/services/${serviceId}/group-prices`, {
      prices: [
        { groupId: groups.wholesale, price: '7.0000' },
        { groupId: groups.retail, price: '6.0000' },
      ],
    });
    expect(grouped.status).toBe(200);
    expect(await groupPricesOf(db, serviceId)).toEqual({ [groups.wholesale]: '7.0000', [groups.retail]: '6.0000' });

    const client = await pricer.post('/admin/client-prices', { clientId: merchant, serviceId, price: '5.0000' });
    expect(client.status).toBe(201);
    expect(client.body.service.floorPrice).toBe('0.0001');

    const listingId = await insertListingRow(db, serviceId);
    const shop = await pricer.patch(`/admin/service-listings/${listingId}`, { retailPrice: '4.0000' });
    expect(shop.status).toBe(200);
    expect(shop.body).toMatchObject({ retailPrice: '4.0000', floorPrice: '0.0001' });

    // The resolver gives the merchant its fixed price, under the cost, unclamped.
    const resolved = await pricer.get(`/admin/pricing/resolve?serviceId=${serviceId}&clientId=${merchant}`);
    expect(resolved.status).toBe(200);
    expect(resolved.body).toMatchObject({ price: '5.0000', floor: '0.0001', clamped: false });
  });

  it('judges a base price sent with the switch against the floor the switch sets', async () => {
    const { db, serviceId } = await world();
    const both = await owner.patch(`/admin/services/${serviceId}`, { allowBelowCost: true, basePrice: '1.0000' });
    expect(both.status).toBe(200);
    expect(both.body).toMatchObject({ allowBelowCost: true, basePrice: '1.0000' });
    // The edit of the base price is audited as an edit; the switch on its own row.
    expect(await auditsOf(db, 'edited service')).toHaveLength(1);
    expect(await auditsOf(db, 'allowed selling below cost for')).toHaveLength(1);
  });
});

describe('allowBelowCost turned off (decision 083)', () => {
  it('raises every stored price under the cost to the cost in one transaction, and the audit row lists them', async () => {
    const { db, groups, serviceId } = await world({ allowBelowCost: true, basePrice: '8.0000' });
    const low = await insertMerchantIn(db, groups.standard);
    const high = await insertMerchantIn(db, groups.standard);
    await db.insert(s.serviceGroupPrices).values([
      { serviceId, groupId: groups.standard, price: '7.0000' },
      { serviceId, groupId: groups.wholesale, price: '12.0000' },
    ]);
    await insertRetailPrice(db, serviceId, groups.retail, '6.0000');
    await insertClientPriceRow(db, serviceId, low, '5.0000');
    await insertClientPriceRow(db, serviceId, high, '11.0000');

    const off = await owner.patch(`/admin/services/${serviceId}`, { allowBelowCost: false });

    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({
      allowBelowCost: false,
      basePrice: '10.0000',
      floorPrice: '10.0000',
      belowFloor: false,
    });
    expect(await groupPricesOf(db, serviceId)).toEqual({
      [groups.standard]: '10.0000',
      [groups.wholesale]: '12.0000',
      [groups.retail]: '10.0000',
    });
    expect(await clientPricesOf(db, serviceId)).toEqual({ [low]: '10.0000', [high]: '11.0000' });
    const [audit] = await auditsOf(db, 'stopped selling below cost for');
    expect(audit!.before).toEqual({ allowBelowCost: true });
    expect(audit!.after).toEqual({
      allowBelowCost: false,
      raisedTo: '10.0000',
      raised: {
        basePrice: '8.0000',
        groupPrices: { [groups.standard]: '7.0000' },
        clientPrices: { [low]: '5.0000' },
        shopPrice: '6.0000',
      },
    });
  });

  it('a client price saved while the switch is being turned off waits for it and is judged against the cost (lock order)', async () => {
    const { db, groups, serviceId } = await world({ allowBelowCost: true });
    const merchant = await insertMerchantIn(db, groups.standard);
    // At the cost or above: turning the switch off raises nothing here, so only the service row can make the save wait.
    const priceId = await insertClientPriceRow(db, serviceId, merchant, '11.0000');
    const { pool } = await testDb();
    const holder = await pool.connect();
    try {
      // What turning the switch off holds until it commits: the service row FOR UPDATE, and the flag written.
      await holder.query('begin');
      await holder.query('select id from services where id = $1 for update', [serviceId]);
      await holder.query('update services set allow_below_cost = false where id = $1', [serviceId]);
      const save = pricer.patch(`/admin/client-prices/${priceId}`, { price: '5.0000' });
      await waitingOrDone(save);
      await holder.query('commit');
      const answer = await save;
      expect(answer.status).toBe(422);
      expect(answer.body.errors[0]).toMatchObject({ field: 'price', code: 'below_floor' });
    } finally {
      await holder.query('rollback').catch(() => undefined);
      holder.release();
    }
    expect(await clientPricesOf(db, serviceId)).toEqual({ [merchant]: '11.0000' });
  });

  it('raises nothing when every price is at or above the cost, and still audits the switch', async () => {
    const { db, serviceId } = await world({ allowBelowCost: true });
    const off = await owner.patch(`/admin/services/${serviceId}`, { allowBelowCost: false });
    expect(off.status).toBe(200);
    expect(off.body.basePrice).toBe('12.0000');
    const [audit] = await auditsOf(db, 'stopped selling below cost for');
    expect(audit!.after).toEqual({
      allowBelowCost: false,
      raisedTo: '10.0000',
      raised: { groupPrices: {}, clientPrices: {} },
    });
  });

  it('refuses a base price under the cost sent with the switch off, and changes nothing', async () => {
    const { db, serviceId } = await world({ allowBelowCost: true, basePrice: '8.0000' });
    const refused = await owner.patch(`/admin/services/${serviceId}`, { allowBelowCost: false, basePrice: '9.0000' });
    expect(refused.status).toBe(422);
    expect(refused.body.errors[0]).toMatchObject({ field: 'basePrice', code: 'below_floor' });
    expect(await serviceOf(db, serviceId)).toMatchObject({ allowBelowCost: true, basePrice: '8.0000' });
    expect(await db.select().from(s.auditLogs)).toHaveLength(0);
  });

  it('a base price at the cost sent with the switch off is kept as sent', async () => {
    const { db, serviceId } = await world({ allowBelowCost: true, basePrice: '8.0000' });
    const off = await owner.patch(`/admin/services/${serviceId}`, { allowBelowCost: false, basePrice: '10.5000' });
    expect(off.status).toBe(200);
    expect(await serviceOf(db, serviceId)).toMatchObject({ allowBelowCost: false, basePrice: '10.5000' });
    // The base price was sent, so it is not in the raised list.
    expect((await auditsOf(db, 'stopped selling below cost for'))[0]!.after).toMatchObject({
      raised: { groupPrices: {}, clientPrices: {} },
    });
  });
});

describe('a merchant order at a price under the cost (decision 083)', () => {
  it('is placed at that price on clearance, unclamped, and lifted to the cost when the switch is off', async () => {
    const { db } = await testDb();
    const orders = await ordersWorld(db);
    await addImeiField(db, orders.auto.serviceId);
    // Cost 13.50; the base price is set under it.
    await db
      .update(s.services)
      .set({ basePrice: '10.0000', allowBelowCost: true })
      .where(eq(s.services.id, orders.auto.serviceId));
    const portal = await portalFor(t, orders.merchant.id);

    const placed = await portal.post('/client/orders', { serviceId: orders.auto.serviceId, imei: IMEIS[0] });
    expect(placed.statusCode).toBe(201);
    const order = await orderRow(db, json(placed).orders[0].id);
    expect(order).toMatchObject({ unitPrice: '10.0000', unitCost: '13.5000' });
    expect(order.pricingSnapshot).toMatchObject({ price: '10.0000', floor: '0.0001', clamped: false });

    await db.update(s.services).set({ allowBelowCost: false }).where(eq(s.services.id, orders.auto.serviceId));
    const lifted = await portal.post('/client/orders', { serviceId: orders.auto.serviceId, imei: IMEIS[1] });
    expect(lifted.statusCode).toBe(201);
    const second = await orderRow(db, json(lifted).orders[0].id);
    expect(second).toMatchObject({ unitPrice: '13.5000' });
    expect(second.pricingSnapshot).toMatchObject({ floor: '13.5000', clamped: true });
    expect(
      await db
        .select()
        .from(s.orders)
        .where(and(eq(s.orders.serviceId, orders.auto.serviceId), eq(s.orders.accountId, orders.merchant.id))),
    ).toHaveLength(2);
  });
});
