// Integration tests of PUT /admin/services/:id/group-prices (feature 4b): replace-all, the floor (the effective cost, decision 081, for
// merchant group rows and the storefront row alike, unchanged rows included), repeated and unknown groups, 404, permissions, audit and
// the price version.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import { schema as s } from '@src/infra/db';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory, insertService } from '../../support/catalog';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { catalogVersionOf, insertAtt, insertDemoGroups, insertGroupPrice, insertRule } from '../../support/pricing';

let t: TestApp;
let admin: AdminApi;

beforeAll(async () => {
  t = await createTestApp();
});
beforeEach(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  admin = await adminWith(t, ['pricing:*', 'catalog:read'], { name: 'Rami K.' });
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

const auditRows = async () => (await testDb()).db.select().from(s.auditLogs).orderBy(s.auditLogs.id);
const stored = async (serviceId: number) =>
  (await testDb()).db
    .select({ groupId: s.serviceGroupPrices.groupId, price: s.serviceGroupPrices.price })
    .from(s.serviceGroupPrices)
    .where(eq(s.serviceGroupPrices.serviceId, serviceId))
    .orderBy(s.serviceGroupPrices.groupId);
const put = (serviceId: number, prices: Array<{ groupId: number; price: string | null }>) =>
  admin.put(`/admin/services/${serviceId}/group-prices`, { prices });

describe('PUT /admin/services/:id/group-prices', () => {
  it('replaces the whole set, answers the saved prices by group id and audits the change', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { serviceId } = await insertAtt(db);
    await insertGroupPrice(db, serviceId, groups.wholesale, '16.0000');

    const res = await put(serviceId, [
      { groupId: groups.vip, price: '15.9000' },
      { groupId: groups.standard, price: '17.0000' },
    ]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { groupId: groups.standard, price: '17.0000' },
      { groupId: groups.vip, price: '15.9000' },
    ]);
    // Wholesale was left out and lost its fixed price.
    expect(await stored(serviceId)).toEqual(res.body);

    const [audit] = await auditRows();
    expect(audit).toMatchObject({
      action: 'changed group prices of',
      entityType: 'service',
      entityId: serviceId,
      entityLabel: 'AT&T USA Premier Unlock',
      actorName: 'Rami K.',
    });
    expect(audit?.before).toEqual({ [`group ${groups.wholesale}`]: '16.0000' });
    expect(audit?.after).toEqual({ [`group ${groups.standard}`]: '17.0000', [`group ${groups.vip}`]: '15.9000' });
  });

  it('accepts an empty set: every fixed group price goes', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { serviceId } = await insertAtt(db);
    await insertGroupPrice(db, serviceId, groups.vip, '15.9000');
    const res = await put(serviceId, []);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(await stored(serviceId)).toEqual([]);
  });

  it('refuses a merchant group price under the cost with the one wording on prices.N.price, and saves nothing', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { serviceId } = await insertAtt(db);
    await insertGroupPrice(db, serviceId, groups.vip, '15.9000');

    const res = await put(serviceId, [
      { groupId: groups.standard, price: '17.0000' },
      { groupId: groups.wholesale, price: '13.4900' },
    ]);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.errors).toEqual([
      {
        field: 'prices.1.price',
        code: 'invalid',
        message: 'Below the cost of $13.50. Enter the cost or more.',
      },
    ]);
    expect(await stored(serviceId)).toEqual([{ groupId: groups.vip, price: '15.9000' }]);
    expect(await auditRows()).toHaveLength(0);
  });

  it('holds every group to the cost alone: the minimum profit of the service or of a rule counts for nothing', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { categoryId, serviceId } = await insertAtt(db, { minProfit: '2.0000' });
    await insertRule(db, { scope: 'category', targetId: categoryId, groupId: groups.vip, minProfit: '3' });

    // At the cost (13.50) every group is accepted, whatever the old figures stored say.
    const accepted = await put(serviceId, [
      { groupId: groups.standard, price: '13.5000' },
      { groupId: groups.vip, price: '13.5000' },
    ]);
    expect(accepted.status).toBe(200);
    expect(await stored(serviceId)).toEqual([
      { groupId: groups.standard, price: '13.5000' },
      { groupId: groups.vip, price: '13.5000' },
    ]);

    // One cent under, every group is refused with the same sentence.
    const res = await put(serviceId, [
      { groupId: groups.standard, price: '13.4900' },
      { groupId: groups.vip, price: '13.4900' },
    ]);
    expect(res.status).toBe(422);
    expect(res.body.errors.map((error: { field: string; message: string }) => [error.field, error.message])).toEqual([
      ['prices.0.price', 'Below the cost of $13.50. Enter the cost or more.'],
      ['prices.1.price', 'Below the cost of $13.50. Enter the cost or more.'],
    ]);
  });

  it('holds the storefront row to the cost like any group (no 1.10 x base price), and checks unchanged rows too', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { serviceId } = await insertAtt(db);
    // Stored before, under today's cost of 13.50: re-sending it unchanged is refused.
    await insertGroupPrice(db, serviceId, groups.retail, '13.0000');

    const refused = await put(serviceId, [{ groupId: groups.retail, price: '13.0000' }]);
    expect(refused.status).toBe(422);
    expect(refused.body.errors).toEqual([
      { field: 'prices.0.price', code: 'invalid', message: 'Below the cost of $13.50. Enter the cost or more.' },
    ]);

    // The cost itself is accepted, far under the old 1.10 x base price of 19.01.
    const accepted = await put(serviceId, [{ groupId: groups.retail, price: '13.5000' }]);
    expect(accepted.status).toBe(200);
    expect(await stored(serviceId)).toEqual([{ groupId: groups.retail, price: '13.5000' }]);
  });

  it('names the later occurrence of a repeated group and an unknown group, together with cost problems', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { serviceId } = await insertAtt(db);
    const res = await put(serviceId, [
      { groupId: groups.vip, price: '15.9000' },
      { groupId: groups.wholesale, price: '1.0000' },
      { groupId: groups.vip, price: '16.0000' },
      { groupId: 9999, price: '16.0000' },
    ]);
    expect(res.status).toBe(422);
    expect(res.body.errors.map((error: { field: string; message: string }) => [error.field, error.message])).toEqual([
      ['prices.1.price', 'Below the cost of $13.50. Enter the cost or more.'],
      ['prices.2.groupId', 'Listed twice'],
      ['prices.3.groupId', 'This group does not exist.'],
    ]);
  });

  it('refuses a price that is not above zero on prices.N.price', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { serviceId } = await insertAtt(db);
    const zero = await put(serviceId, [{ groupId: groups.vip, price: '0.0000' }]);
    expect(zero.status).toBe(422);
    expect(zero.body.errors[0].field).toBe('prices.0.price');
    const text = await put(serviceId, [{ groupId: groups.vip, price: '15.9' }]);
    expect(text.status).toBe(422);
  });

  it('answers 404 for an unknown or archived service', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const categoryId = await insertCategory(db);
    const archived = await insertService(db, categoryId, { status: 'disabled', archivedAt: new Date() });
    expect((await put(9999, [])).status).toBe(404);
    expect((await put(archived, [{ groupId: groups.vip, price: '15.9000' }])).status).toBe(404);
  });

  it('needs pricing:update and a CSRF token', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { serviceId } = await insertAtt(db);
    const body = { prices: [{ groupId: groups.vip, price: '15.9000' }] };
    const readOnly = await adminWith(t, ['pricing:read']);
    expect((await readOnly.put(`/admin/services/${serviceId}/group-prices`, body)).status).toBe(403);
    expect((await admin.withoutCsrf('PUT', `/admin/services/${serviceId}/group-prices`, body)).status).toBe(403);
    expect((await admin.anonymous('PUT', `/admin/services/${serviceId}/group-prices`, body)).status).toBe(401);
    expect(await stored(serviceId)).toEqual([]);
  });

  it('moves the catalog price version after a save and not after a refusal', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { serviceId } = await insertAtt(db);
    const before = await catalogVersionOf(t);

    expect((await put(serviceId, [{ groupId: groups.vip, price: '1.0000' }])).status).toBe(422);
    expect(await catalogVersionOf(t)).toBe(before);
    expect((await put(serviceId, [{ groupId: groups.vip, price: '15.9000' }])).status).toBe(200);
    expect(await catalogVersionOf(t)).not.toBe(before);
  });

  it('serialises two saves of the same service: the last whole set wins, never a mix', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { serviceId } = await insertAtt(db);
    const [a, b] = await Promise.all([
      put(serviceId, [
        { groupId: groups.standard, price: '17.0000' },
        { groupId: groups.vip, price: '15.9000' },
      ]),
      put(serviceId, [{ groupId: groups.wholesale, price: '16.0000' }]),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const rows = await stored(serviceId);
    const sets = [
      [
        { groupId: groups.standard, price: '17.0000' },
        { groupId: groups.vip, price: '15.9000' },
      ],
      [{ groupId: groups.wholesale, price: '16.0000' }],
    ];
    expect(sets).toContainEqual(rows);
  });

  it('removes the typed shop price with a retail row of price null, whatever retailPriceSeen says, and audits it (decision 083)', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { serviceId } = await insertAtt(db);
    await insertGroupPrice(db, serviceId, groups.retail, '25.9900');
    await insertGroupPrice(db, serviceId, groups.vip, '15.9000');

    // A form that loaded no shop price (retailPriceSeen null) would keep the stored one; the explicit null removes it.
    const res = await admin.put(`/admin/services/${serviceId}/group-prices`, {
      prices: [
        { groupId: groups.vip, price: '15.9000' },
        { groupId: groups.retail, price: null },
      ],
      retailPriceSeen: null,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ groupId: groups.vip, price: '15.9000' }]);
    expect(await stored(serviceId)).toEqual([{ groupId: groups.vip, price: '15.9000' }]);
    const [audit] = await auditRows();
    expect(audit?.before).toEqual({
      [`group ${groups.vip}`]: '15.9000',
      [`group ${groups.retail}`]: '25.9900',
    });
    expect(audit?.after).toEqual({ [`group ${groups.vip}`]: '15.9000' });
  });

  it('reads a merchant group row of price null as no fixed price, and still checks its group', async () => {
    const { db } = await testDb();
    const groups = await insertDemoGroups(db);
    const { serviceId } = await insertAtt(db);
    await insertGroupPrice(db, serviceId, groups.vip, '15.9000');

    expect((await put(serviceId, [{ groupId: groups.vip, price: null }])).status).toBe(200);
    expect(await stored(serviceId)).toEqual([]);

    const res = await put(serviceId, [
      { groupId: 9999, price: null },
      { groupId: groups.vip, price: '15.9000' },
      { groupId: groups.vip, price: null },
    ]);
    expect(res.status).toBe(422);
    expect(res.body.errors.map((error: { field: string; message: string }) => [error.field, error.message])).toEqual([
      ['prices.0.groupId', 'This group does not exist.'],
      ['prices.2.groupId', 'Listed twice'],
    ]);
  });
});
