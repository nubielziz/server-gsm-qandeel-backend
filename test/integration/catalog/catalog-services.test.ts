// Integration tests of the service routes (feature 4a): list with the worked-out figures and filters, show with parts, create,
// change (floor, cost_was, category/type invariant, code), archive-or-delete, and the effective cost function.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import { Money } from '@src/common/money';
import { schema as s } from '@src/infra/db';
import { floorPrice, recomputeEffectiveCost } from '@src/modules/catalog';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches, insertMerchant } from '../../support/auth';
import { insertCategory, insertService, insertSupplierLink } from '../../support/catalog';
import { MINUTE, TestClock } from '../../support/clock';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { insertOrder, insertUsd } from '../../support/fixtures';
import { catalogVersionOf } from '../../support/pricing';

const clock = new TestClock();
let t: TestApp;
let admin: AdminApi;

beforeAll(async () => {
  t = await createTestApp({ clock });
});
beforeEach(async () => {
  clock.reset();
  await resetDb();
  await clearIdentityCaches(t);
  admin = await adminWith(t, ['catalog:*', 'pricing:update'], { name: 'Rami K.' });
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

const auditRows = async () => (await testDb()).db.select().from(s.auditLogs).orderBy(s.auditLogs.id);
const serviceRow = async (id: number) =>
  (await (await testDb()).db.select().from(s.services).where(eq(s.services.id, id)))[0];

/** The demo's AT&T unlock: cost 13.5, price 17.28 (floor 13.50); the stored minimum profit 0.81 counts for nothing (decision 081). */
async function insertAtt(categoryId: number, values: Partial<typeof s.services.$inferInsert> = {}) {
  const { db } = await testDb();
  return insertService(db, categoryId, {
    name: 'AT&T USA Premier Unlock',
    code: 'IMEI-ATT-USA',
    cost: '13.5000',
    effectiveCost: '13.5000',
    basePrice: '17.2800',
    minProfit: '0.8100',
    slaMinutes: 1440,
    ...values,
  });
}

describe('GET /admin/services', () => {
  it('works out cost, floor, margin and below-floor in SQL: the floor is the cost and minProfit is always 0.0000 (decision 081)', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db, { name: 'Carrier unlock' });
    const att = await insertAtt(category);
    const chrome = await insertService(db, category, {
      name: 'Chrome 1 month',
      code: 'SRV-CHM-1M',
      cost: '19.8000',
      effectiveCost: '19.8000',
      costWas: '17.0000',
      basePrice: '19.5000',
      minProfit: null,
    });

    const res = await admin.get('/admin/services?_start=0&_end=25&_sort=name&_order=asc');
    expect(res.status).toBe(200);
    expect(res.total).toBe(2);
    expect(res.body[0]).toEqual({
      id: att,
      name: 'AT&T USA Premier Unlock',
      code: 'IMEI-ATT-USA',
      type: 'imei',
      status: 'active',
      executionMode: 'auto',
      categoryId: category,
      category: { id: category, name: 'Carrier unlock' },
      basePrice: '17.2800',
      cost: '13.5000',
      // Decision 069: the own cost next to the effective cost, and no code stock.
      ownCost: '13.5000',
      costChangedFrom: null,
      // The stored 0.81 counts for nothing: the floor is the cost.
      minProfit: '0.0000',
      floorPrice: '13.5000',
      marginPct: '21.8750',
      belowFloor: false,
      // Decision 083: no clearance until an Owner switches it on.
      allowBelowCost: false,
      stockDelivery: false,
      stockAvailable: 0,
      slaMinutes: 1440,
      supplier: null,
      fallbackSupplier: null,
      // The merchant's cancel and verification are off until staff switch them on.
      allowCancel: false,
      allowVerify: false,
      verifyWindowH: 0,
      // Decision 063: a service nobody has numbered is at position 0.
      sort: 0,
      minQty: 1,
      maxQty: 1,
      qtyOptions: [],
      // Decision 060: an automatic service with no supplier link needs attention; no shop price. The caller holds neither
      // storefront:read nor pricing:read, so the shop page facts, the rule and the waiting proposal are left out.
      attention: ['no_supplier'],
      retailPrice: null,
      retailPriceSource: null,
    });
    // The floor is the cost, 19.80: the price 19.50 is under it.
    expect(res.body[1]).toMatchObject({
      id: chrome,
      cost: '19.8000',
      costChangedFrom: '17.0000',
      minProfit: '0.0000',
      floorPrice: '19.8000',
      marginPct: '-1.5385',
      belowFloor: true,
    });
  });

  it('agrees with the domain floorPrice() on many costs, a cost of 0 included (0.0001)', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const costs = [
      '0.0000',
      '0.0800',
      '0.4159',
      '0.4167',
      '0.2475',
      '8.2500',
      '13.5000',
      '99.9999',
      '1234.5678',
      '0.0001',
    ];
    for (let i = 0; i < 25; i++) costs.push((Math.floor(Math.random() * 5_000_000) / 10_000).toFixed(4));
    const ids = new Map<number, string>();
    for (const cost of costs)
      ids.set(await insertService(db, category, { cost, effectiveCost: cost, minProfit: null }), cost);
    const res = await admin.get('/admin/services?_start=0&_end=100');
    expect(res.body.length).toBe(costs.length);
    for (const row of res.body) {
      const cost = Money.of(ids.get(row.id)!);
      expect(row.minProfit).toBe('0.0000');
      expect(row.floorPrice).toBe(floorPrice(cost, false).toWire());
    }
  });

  it('filters by type, status, category and below-floor, which combine, and hides archived services', async () => {
    const { db } = await testDb();
    const apple = await insertCategory(db, { name: 'Apple' });
    const server = await insertCategory(db, { name: 'Credits', type: 'server' });
    const ok = await insertService(db, apple, {
      name: 'Alpha',
      cost: '1.0000',
      effectiveCost: '1.0000',
      basePrice: '5.0000',
    });
    // The floor is the cost (decision 081): 4.99 is under 5.00, and 5.00 itself is not.
    const low = await insertService(db, apple, {
      name: 'Bravo',
      cost: '5.0000',
      effectiveCost: '5.0000',
      basePrice: '4.9900',
    });
    const off = await insertService(db, apple, {
      name: 'Charlie',
      status: 'disabled',
      cost: '5.0000',
      effectiveCost: '5.0000',
      basePrice: '4.9900',
    });
    const credits = await insertService(db, server, { name: 'Delta', type: 'server' });
    await insertService(db, apple, { name: 'Gone', status: 'disabled', archivedAt: new Date() });
    const atCost = await insertService(db, apple, {
      name: 'Echo',
      cost: '5.0000',
      effectiveCost: '5.0000',
      basePrice: '5.0000',
    });
    const ids = (body: Array<{ id: number }>) => body.map((row) => row.id);

    expect(ids((await admin.get('/admin/services')).body)).toEqual([ok, low, off, credits, atCost]);
    expect(ids((await admin.get('/admin/services?type=server')).body)).toEqual([credits]);
    expect(ids((await admin.get('/admin/services?status=disabled')).body)).toEqual([off]);
    expect(ids((await admin.get(`/admin/services?categoryId=${apple}`)).body)).toEqual([ok, low, off, atCost]);
    expect(ids((await admin.get('/admin/services?belowFloor=true')).body)).toEqual([low, off]);
    expect(ids((await admin.get('/admin/services?belowFloor=false')).body)).toEqual([ok, credits, atCost]);
    // The header count of the console: below the floor and still active.
    const header = await admin.get('/admin/services?belowFloor=true&status=active&_start=0&_end=1');
    expect(header.total).toBe(1);
    expect(ids(header.body)).toEqual([low]);
    expect((await admin.get('/admin/services?type=phone')).status).toBe(422);
  });

  it('searches name, code and category name, and sorts by cost and base price on the effective cost', async () => {
    const { db } = await testDb();
    const apple = await insertCategory(db, { name: 'Apple' });
    const credits = await insertCategory(db, { name: 'Z3X credits', type: 'server' });
    const a = await insertService(db, apple, {
      name: 'Alpha',
      code: 'IMEI-A',
      cost: '2.0000',
      effectiveCost: '9.0000',
      basePrice: '12.0000',
    });
    const b = await insertService(db, apple, {
      name: 'Bravo',
      code: 'IMEI-B',
      cost: '3.0000',
      effectiveCost: '3.0000',
      basePrice: '4.0000',
    });
    const c = await insertService(db, credits, { name: 'Charlie', type: 'server', code: 'SRV-C' });
    const ids = (body: Array<{ id: number }>) => body.map((row) => row.id);
    expect(ids((await admin.get('/admin/services?q=alpha')).body)).toEqual([a]);
    expect(ids((await admin.get('/admin/services?q=imei-b')).body)).toEqual([b]);
    expect(ids((await admin.get('/admin/services?q=z3x')).body)).toEqual([c]);
    // The effective cost (9) is what sorts, not the stored cost (2).
    expect(ids((await admin.get('/admin/services?_sort=cost&_order=desc&q=imei')).body)).toEqual([a, b]);
    expect(ids((await admin.get('/admin/services?_sort=basePrice&_order=asc&q=imei')).body)).toEqual([b, a]);
    expect((await admin.get('/admin/services?_sort=code')).status).toBe(422);
  });

  it('shows the suppliers of the first two active links by priority', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertService(db, category);
    await insertSupplierLink(db, id, { supplier: 'Third', priority: 3 });
    await insertSupplierLink(db, id, { supplier: 'Second', priority: 2 });
    await insertSupplierLink(db, id, { supplier: 'Off', priority: 1, isActive: false });
    await insertSupplierLink(db, id, { supplier: 'First', priority: 1 });
    const res = await admin.get('/admin/services');
    expect(res.body[0].supplier.name).toBe('First');
    expect(res.body[0].fallbackSupplier.name).toBe('Second');
  });

  it('needs catalog:read', async () => {
    const other = await adminWith(t, ['groups:read']);
    expect((await other.get('/admin/services')).status).toBe(403);
  });
});

describe('GET /admin/services/:id', () => {
  it('shows the row with fields in order, options and group prices; archived and unknown services are 404', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category);
    await db.insert(s.serviceFields).values([
      { serviceId: id, key: 'b', label: 'B', sort: 1, supplierKey: 'b' },
      {
        serviceId: id,
        key: 'a',
        label: 'A',
        sort: 0,
        fieldType: 'select',
        options: ['x', 'y'],
        required: true,
        supplierKey: 'user',
      },
    ]);
    await db.insert(s.serviceOptions).values([
      { serviceId: id, list: 'model', value: 'iphone15', label: 'iPhone 15' },
      { serviceId: id, list: 'network', value: 'att', label: 'AT&T', supplierValue: 'ATT' },
    ]);
    const [group] = await db.insert(s.clientGroups).values({ name: 'VIP' }).returning({ id: s.clientGroups.id });
    await db.insert(s.serviceGroupPrices).values({ serviceId: id, groupId: group!.id, price: '15.9' });

    const res = await admin.get(`/admin/services/${id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, code: 'IMEI-ATT-USA', floorPrice: '13.5000' });
    expect(res.body.fields).toEqual([
      {
        key: 'a',
        name: 'user',
        label: 'A',
        fieldType: 'select',
        required: true,
        options: ['x', 'y'],
        regex: '',
        isMainInput: false,
      },
      {
        key: 'b',
        name: 'b',
        label: 'B',
        fieldType: 'text',
        required: false,
        options: [],
        regex: '',
        isMainInput: false,
      },
    ]);
    expect(res.body.fields[0]).not.toHaveProperty('supplierKey');
    expect(res.body.options).toEqual([
      { list: 'model', value: 'iphone15', label: 'iPhone 15', supplierValue: '' },
      { list: 'network', value: 'att', label: 'AT&T', supplierValue: 'ATT' },
    ]);
    expect(res.body.groupPrices).toEqual([{ groupId: group!.id, price: '15.9000' }]);

    const archived = await insertService(db, category, { status: 'disabled', archivedAt: new Date() });
    expect((await admin.get(`/admin/services/${archived}`)).status).toBe(404);
    expect((await admin.get('/admin/services/999999')).body.code).toBe('NOT_FOUND');
  });
});

describe('POST /admin/services', () => {
  const body = (categoryId: number) => ({
    name: ' New Check ',
    code: ' IMEI-NEW-1 ',
    categoryId,
    type: 'imei',
    slaMinutes: 90,
    basePrice: '2.5000',
  });

  it('creates an active auto service with the server defaults, its figures and an audit row', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db, { name: 'Apple' });
    const res = await admin.post('/admin/services', body(category));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      name: 'New Check',
      code: 'IMEI-NEW-1',
      type: 'imei',
      status: 'active',
      executionMode: 'auto',
      categoryId: category,
      category: { id: category, name: 'Apple' },
      basePrice: '2.5000',
      cost: '0.0000',
      costChangedFrom: null,
      minProfit: '0.0000',
      // No cost yet: the floor is the least amount above zero.
      floorPrice: '0.0001',
      marginPct: '100.0000',
      belowFloor: false,
      slaMinutes: 90,
      supplier: null,
      fallbackSupplier: null,
    });
    const row = (await serviceRow(res.body.id))!;
    expect(row).toMatchObject({
      priceMode: 'fixed',
      duplicateRule: 'block_open',
      fulfillment: 'auto',
      status: 'active',
      effectiveCost: '0.0000',
      cost: '0.0000',
      minProfit: null,
      deliveryTime: '1 h 30 min',
      archivedAt: null,
    });
    const [audit] = await auditRows();
    expect(audit).toMatchObject({
      actorId: admin.staffId,
      action: 'created service',
      entityType: 'service',
      entityId: res.body.id,
      entityLabel: 'New Check',
    });
  });

  it('gives a new IMEI service its default IMEI field in the same transaction, audited like a field save (decision 073)', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db, { name: 'Apple' });
    const res = await admin.post('/admin/services', body(category));
    expect(res.status).toBe(201);
    const shown = await admin.get(`/admin/services/${res.body.id}`);
    const imeiField = {
      key: 'imei',
      name: 'IMEI',
      label: 'IMEI',
      fieldType: 'imei',
      required: true,
      options: [],
      regex: '',
      isMainInput: true,
    };
    expect(shown.body.fields).toEqual([imeiField]);
    const [created, fields] = await auditRows();
    expect(created).toMatchObject({ action: 'created service', entityId: res.body.id });
    expect(fields).toMatchObject({
      actorId: admin.staffId,
      action: 'replaced custom fields of service',
      entityType: 'service',
      entityId: res.body.id,
      entityLabel: 'New Check',
      before: { fields: [] },
      after: {
        fields: [
          { key: 'imei', name: 'IMEI', label: 'IMEI', fieldType: 'imei', regex: '', required: true, isMainInput: true },
        ],
      },
    });

    // A service of another type gets no field.
    const serverCategory = await insertCategory(db, { name: 'Server', type: 'server' });
    const server = await admin.post('/admin/services', {
      ...body(serverCategory),
      code: 'SRV-NEW-1',
      type: 'server',
    });
    expect(server.status).toBe(201);
    expect((await admin.get(`/admin/services/${server.body.id}`)).body.fields).toEqual([]);

    // Then staff are free: rename it, make it text and optional, no main input; or no fields at all.
    const changed = await admin.put(`/admin/services/${res.body.id}/fields`, {
      fields: [
        {
          key: 'imei',
          name: 'ECID',
          label: 'ECID',
          fieldType: 'text',
          required: false,
          options: [],
          regex: '',
          isMainInput: false,
        },
      ],
    });
    expect(changed.status).toBe(200);
    // The audit row shows that the IMEI check went away with the type (decision 073).
    const changeAudit = (await auditRows()).at(-1)!;
    expect(changeAudit).toMatchObject({
      action: 'replaced custom fields of service',
      before: { fields: [{ key: 'imei', fieldType: 'imei', required: true, isMainInput: true }] },
      after: {
        fields: [{ key: 'imei', name: 'ECID', fieldType: 'text', regex: '', required: false, isMainInput: false }],
      },
    });
    expect(changed.body).toEqual([
      {
        key: 'imei',
        name: 'ECID',
        label: 'ECID',
        fieldType: 'text',
        required: false,
        options: [],
        regex: '',
        isMainInput: false,
      },
    ]);
    const none = await admin.put(`/admin/services/${res.body.id}/fields`, { fields: [] });
    expect(none.status).toBe(200);
    expect(none.body).toEqual([]);
  });

  it('accepts the merchant switches (cancel, verify and its window), stores them and audits them', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db, { name: 'Apple' });
    const res = await admin.post('/admin/services', {
      ...body(category),
      allowCancel: true,
      allowVerify: true,
      verifyWindowH: 48,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ allowCancel: true, allowVerify: true, verifyWindowH: 48 });
    expect(await serviceRow(res.body.id)).toMatchObject({ allowCancel: true, allowVerify: true, verifyWindowH: 48 });
    const [audit] = await auditRows();
    expect(audit).toMatchObject({ action: 'created service', entityType: 'service', entityId: res.body.id });
    expect(audit!.after).toMatchObject({ allowCancel: true, allowVerify: true, verifyWindowH: 48 });
  });

  it('keeps the switches off when the body leaves them out (the console never sends them)', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db, { name: 'Apple' });
    const res = await admin.post('/admin/services', body(category));
    expect(res.body).toMatchObject({ allowCancel: false, allowVerify: false, verifyWindowH: 0 });
    expect(await serviceRow(res.body.id)).toMatchObject({ allowCancel: false, allowVerify: false, verifyWindowH: 0 });
  });

  it('refuses a verification window outside 0 to 720 hours, on the field', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db, { name: 'Apple' });
    for (const verifyWindowH of [-1, 721, 1.5]) {
      const res = await admin.post('/admin/services', { ...body(category), verifyWindowH });
      expect(res.status, String(verifyWindowH)).toBe(422);
      expect(res.body.errors[0].field).toBe('verifyWindowH');
    }
    expect((await admin.post('/admin/services', { ...body(category), verifyWindowH: 720 })).status).toBe(201);
  });

  it('refuses a code another live service has, in any case, with the owner in the message (409 CODE_TAKEN)', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    await insertAtt(category);
    const res = await admin.post('/admin/services', { ...body(category), code: 'imei-att-usa' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CODE_TAKEN');
    expect(res.body.errors).toEqual([
      expect.objectContaining({
        field: 'code',
        message: 'The code imei-att-usa is already used by AT&T USA Premier Unlock.',
      }),
    ]);
  });

  describe('without a code (decision 074: the server makes it)', () => {
    /** The body of a create that leaves the code out. */
    const bodyWithoutCode = (categoryId: number, type = 'imei') => ({
      name: 'Made Code Check',
      categoryId,
      type,
      slaMinutes: 90,
      basePrice: '2.5000',
    });

    it('makes <PREFIX>-<id> for each of the five types, and the row, the answer and the audit row carry it', async () => {
      const { db } = await testDb();
      const prefixes = { imei: 'IMEI', server: 'SRV', remote: 'RMT', file: 'FILE', rent: 'RENT' } as const;
      for (const [type, prefix] of Object.entries(prefixes)) {
        const category = await insertCategory(db, { name: `Made ${type}`, type: type as keyof typeof prefixes });
        const res = await admin.post('/admin/services', bodyWithoutCode(category, type));
        expect(res.status, type).toBe(201);
        expect(res.body.code, type).toBe(`${prefix}-${res.body.id}`);
        expect((await serviceRow(res.body.id))!.code, type).toBe(res.body.code);
        expect((await admin.get(`/admin/services/${res.body.id}`)).body.code, type).toBe(res.body.code);
        const audit = (await auditRows()).find((a) => a.action === 'created service' && a.entityId === res.body.id);
        expect(audit?.after, type).toMatchObject({ code: res.body.code });
      }
      // No placeholder is left anywhere: every stored code is a made one.
      const stored = await db.select({ id: s.services.id, code: s.services.code }).from(s.services);
      expect(stored).toHaveLength(5);
      for (const row of stored) expect(row.code).toMatch(/^(IMEI|SRV|RMT|FILE|RENT)-\d+$/);
    });

    it('takes -2, -3, ... when a live service holds the made code already, ignoring case', async () => {
      const { db } = await testDb();
      const category = await insertCategory(db);
      const first = await insertService(db, category);
      // The next create takes the id after the two rows made here, so the codes it would make are known.
      const next = first + 3;
      await insertService(db, category, { code: `imei-${next}` });
      await insertService(db, category, { code: `IMEI-${next}-2` });
      const res = await admin.post('/admin/services', bodyWithoutCode(category));
      expect(res.status).toBe(201);
      expect(res.body.id).toBe(next);
      expect(res.body.code).toBe(`IMEI-${next}-3`);
      expect((await serviceRow(next))!.code).toBe(`IMEI-${next}-3`);
      const audit = (await auditRows()).find((a) => a.action === 'created service');
      expect(audit?.after).toMatchObject({ code: `IMEI-${next}-3` });
    });

    it('does not count an archived service: its code is free', async () => {
      const { db } = await testDb();
      const category = await insertCategory(db);
      const first = await insertService(db, category);
      const next = first + 2;
      await insertService(db, category, { code: `IMEI-${next}`, status: 'disabled', archivedAt: new Date() });
      const res = await admin.post('/admin/services', bodyWithoutCode(category));
      expect(res.body.code).toBe(`IMEI-${next}`);
    });

    it('lets many creates at the same moment all succeed, each with its own code', async () => {
      const { db } = await testDb();
      const category = await insertCategory(db);
      const results = await Promise.all(
        Array.from({ length: 6 }, () => admin.post('/admin/services', bodyWithoutCode(category))),
      );
      expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201, 201]);
      const codes = results.map((r) => r.body.code as string);
      expect(new Set(codes).size).toBe(6);
      for (const r of results) expect(r.body.code).toBe(`IMEI-${r.body.id}`);
      expect(await db.select().from(s.services)).toHaveLength(6);
    });

    it('keeps a typed code exactly as typed (trimmed) and judges it as before', async () => {
      const { db } = await testDb();
      const category = await insertCategory(db);
      const typed = await admin.post('/admin/services', { ...bodyWithoutCode(category), code: '  Fix Phone  ' });
      expect(typed.status).toBe(201);
      expect(typed.body.code).toBe('Fix Phone');
      const again = await admin.post('/admin/services', { ...bodyWithoutCode(category), code: 'fix phone' });
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('CODE_TAKEN');
      // A typed code that looks like a made one is kept; the made code of the next service steps around it.
      const lookalike = await admin.post('/admin/services', {
        ...bodyWithoutCode(category),
        code: `IMEI-${typed.body.id + 2}`,
      });
      expect(lookalike.body.code).toBe(`IMEI-${typed.body.id + 2}`);
      const made = await admin.post('/admin/services', bodyWithoutCode(category));
      expect(made.body.id).toBe(typed.body.id + 2);
      expect(made.body.code).toBe(`IMEI-${made.body.id}-2`);
    });

    it('still refuses an empty typed code on the field (the code is optional, not blank)', async () => {
      const { db } = await testDb();
      const category = await insertCategory(db);
      const res = await admin.post('/admin/services', { ...bodyWithoutCode(category), code: '   ' });
      expect(res.status).toBe(422);
      expect(res.body.errors[0].field).toBe('code');
      expect(await db.select().from(s.services)).toEqual([]);
    });

    it('leaves no row and no audit row behind when the create is refused after the row was written', async () => {
      const { db } = await testDb();
      const category = await insertCategory(db);
      // The floor (the cost) is judged after the insert (decision 069): the whole transaction, with its made code, goes back.
      const res = await admin.post('/admin/services', {
        ...bodyWithoutCode(category),
        ownCost: '5.0000',
        basePrice: '1.0000',
      });
      expect(res.status).toBe(422);
      expect(res.body.errors[0]).toMatchObject({ field: 'basePrice', code: 'below_floor' });
      expect(await db.select().from(s.services)).toEqual([]);
      expect(await auditRows()).toEqual([]);
    });

    it('does not change PATCH: it still takes a code, and a made code can be changed by hand', async () => {
      const { db } = await testDb();
      const category = await insertCategory(db);
      const made = await admin.post('/admin/services', bodyWithoutCode(category));
      const patched = await admin.patch(`/admin/services/${made.body.id}`, { code: 'Fix Phone' });
      expect(patched.status).toBe(200);
      expect(patched.body.code).toBe('Fix Phone');
    });
  });

  it('answers 409 CODE_TAKEN, never 500, when two creates race on a code', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const results = await Promise.all(Array.from({ length: 4 }, () => admin.post('/admin/services', body(category))));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
  });

  it('frees the code of an archived service', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    await insertService(db, category, { code: 'IMEI-NEW-1', status: 'disabled', archivedAt: new Date() });
    expect((await admin.post('/admin/services', body(category))).status).toBe(201);
  });

  it('refuses a type that differs from the category type, an unknown category and a price of zero, on the field', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db, { name: 'Apple', type: 'imei' });
    const mismatch = await admin.post('/admin/services', { ...body(category), type: 'file' });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.errors).toEqual([
      expect.objectContaining({ field: 'categoryId', message: 'Apple holds imei services.' }),
    ]);
    const unknown = await admin.post('/admin/services', body(999999));
    expect(unknown.body.errors[0].field).toBe('categoryId');
    const zero = await admin.post('/admin/services', { ...body(category), basePrice: '0.0000' });
    expect(zero.status).toBe(422);
    expect(zero.body.errors[0].field).toBe('basePrice');
    const bad = await admin.post('/admin/services', {
      name: '',
      code: '',
      categoryId: category,
      type: 'imei',
      slaMinutes: 0,
      basePrice: '1',
    });
    expect(bad.body.errors.map((e: { field: string }) => e.field).sort()).toEqual([
      'basePrice',
      'code',
      'name',
      'slaMinutes',
    ]);
    expect(await db.select().from(s.services)).toEqual([]);
  });

  it('needs catalog:create', async () => {
    const other = await adminWith(t, ['catalog:read']);
    expect((await other.post('/admin/services', body(1))).status).toBe(403);
  });
});

describe('PATCH /admin/services/:id', () => {
  it('changes only the keys sent (the switches), derives the delivery time and audits the change', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category);
    const off = await admin.patch(`/admin/services/${id}`, { status: 'disabled' });
    expect(off.body).toMatchObject({ status: 'disabled', basePrice: '17.2800', executionMode: 'auto' });
    expect((await admin.patch(`/admin/services/${id}`, { executionMode: 'manual' })).body.executionMode).toBe('manual');
    const renamed = await admin.patch(`/admin/services/${id}`, {
      name: 'AT&T Unlock',
      slaMinutes: 120,
      code: 'imei-att-usa',
    });
    expect(renamed.body).toMatchObject({ name: 'AT&T Unlock', slaMinutes: 120, code: 'imei-att-usa' });
    expect((await serviceRow(id))!.deliveryTime).toBe('2 hours');
    const audits = await auditRows();
    expect(audits.length).toBe(3);
    expect(audits[0]).toMatchObject({ action: 'edited service', entityType: 'service', entityId: id });
    expect(audits[0]!.before).toMatchObject({ status: 'active' });
    expect(audits[0]!.after).toMatchObject({ status: 'disabled' });
  });

  it('sets the merchant switches, changes them one by one and audits the change', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category);
    const on = await admin.patch(`/admin/services/${id}`, { allowCancel: true, allowVerify: true, verifyWindowH: 24 });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ allowCancel: true, allowVerify: true, verifyWindowH: 24 });
    // Only the key sent changes; a window of 0 means no window.
    const window = await admin.patch(`/admin/services/${id}`, { verifyWindowH: 0 });
    expect(window.body).toMatchObject({ allowCancel: true, allowVerify: true, verifyWindowH: 0 });
    expect(await serviceRow(id)).toMatchObject({ allowCancel: true, allowVerify: true, verifyWindowH: 0 });
    const off = await admin.patch(`/admin/services/${id}`, { allowCancel: false });
    expect(off.body).toMatchObject({ allowCancel: false, allowVerify: true });
    const audits = await auditRows();
    expect(audits.map((row) => row.action)).toEqual(['edited service', 'edited service', 'edited service']);
    expect(audits[0]!.before).toMatchObject({ allowCancel: false, allowVerify: false, verifyWindowH: 0 });
    expect(audits[0]!.after).toMatchObject({ allowCancel: true, allowVerify: true, verifyWindowH: 24 });
    // The switches are part of the reads: the list and the detail say them too.
    const list = await admin.get('/admin/services?_start=0&_end=25');
    expect(list.body[0]).toMatchObject({ allowCancel: false, allowVerify: true, verifyWindowH: 0 });
    expect((await admin.get(`/admin/services/${id}`)).body).toMatchObject({ allowCancel: false, allowVerify: true });
  });

  it('refuses a verification window outside 0 to 720 hours, on the field', async () => {
    const { db } = await testDb();
    const id = await insertAtt(await insertCategory(db));
    for (const verifyWindowH of [-1, 721]) {
      const res = await admin.patch(`/admin/services/${id}`, { verifyWindowH });
      expect(res.status, String(verifyWindowH)).toBe(422);
      expect(res.body.errors[0].field).toBe('verifyWindowH');
    }
    expect((await admin.patch(`/admin/services/${id}`, { verifyWindowH: 720 })).status).toBe(200);
  });

  it('returns the floor and margin after a price change, and refuses a price under the cost on basePrice', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category);
    const ok = await admin.patch(`/admin/services/${id}`, { basePrice: '15.0000' });
    expect(ok.body).toMatchObject({
      basePrice: '15.0000',
      floorPrice: '13.5000',
      marginPct: '10.0000',
      belowFloor: false,
    });
    const refused = await admin.patch(`/admin/services/${id}`, { basePrice: '13.4900' });
    expect(refused.status).toBe(422);
    expect(refused.body.errors).toEqual([
      expect.objectContaining({
        field: 'basePrice',
        code: 'below_floor',
        message: 'Below the cost of $13.50. Enter the cost or more.',
      }),
    ]);
    expect((await serviceRow(id))!.basePrice).toBe('15.0000');
    // Exactly the cost is allowed, and the old floor of 14.31 (cost + 6 %) is far above it.
    expect((await admin.patch(`/admin/services/${id}`, { basePrice: '13.5000' })).status).toBe(200);
    expect((await serviceRow(id))!.basePrice).toBe('13.5000');
    expect((await admin.patch(`/admin/services/${id}`, { basePrice: '0.0000' })).body.errors[0].field).toBe(
      'basePrice',
    );
    void db;
  });

  it('accepts a minimum profit and counts it for nothing: the price is checked against the cost alone (decision 081)', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category);
    // A minimum profit sent with the price does not raise the floor: 15.00 is above the cost 13.50.
    const saved = await admin.patch(`/admin/services/${id}`, { basePrice: '15.0000', minProfit: '2.0000' });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      basePrice: '15.0000',
      minProfit: '0.0000',
      floorPrice: '13.5000',
      belowFloor: false,
    });
    // A huge one, or null, changes no figure either.
    for (const minProfit of ['500.0000', null]) {
      const res = await admin.patch(`/admin/services/${id}`, { minProfit });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ minProfit: '0.0000', floorPrice: '13.5000', belowFloor: false });
    }
    // The base price is still held to the cost alone, with a minimum profit in the same request too.
    const refused = await admin.patch(`/admin/services/${id}`, { basePrice: '13.4900', minProfit: '0.0000' });
    expect(refused.status).toBe(422);
    expect(refused.body.errors[0].message).toBe('Below the cost of $13.50. Enter the cost or more.');
    expect((await admin.patch(`/admin/services/${id}`, { minProfit: '-1.0000' })).body.errors[0].field).toBe(
      'minProfit',
    );
    void db;
  });

  it('clears costChangedFrom when a base price is saved, not for a minimum-profit-only change', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category, { costWas: '12.0000' });
    expect((await admin.patch(`/admin/services/${id}`, { minProfit: '0.5000' })).body.costChangedFrom).toBe('12.0000');
    expect((await admin.patch(`/admin/services/${id}`, { basePrice: '17.2800' })).body.costChangedFrom).toBeNull();
    expect((await serviceRow(id))!.costWas).toBeNull();
    void db;
  });

  it('uses the cost of the first active supplier link as the effective cost for the floor (the floor is that cost)', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category);
    // The supplier now charges 20 credits at 1.1 = 22.00, above the service cost of 13.50.
    await insertSupplierLink(db, id, { credit: '20', creditRate: '1.1' });
    const refused = await admin.patch(`/admin/services/${id}`, { basePrice: '21.9900' });
    expect(refused.status).toBe(422);
    expect(refused.body.errors[0].message).toBe('Below the cost of $22.00. Enter the cost or more.');
    const ok = await admin.patch(`/admin/services/${id}`, { basePrice: '22.0000' });
    expect(ok.body).toMatchObject({ cost: '22.0000', floorPrice: '22.0000', costChangedFrom: null });
  });

  it('keeps the category and the type in agreement, naming the field that was sent', async () => {
    const { db } = await testDb();
    const apple = await insertCategory(db, { name: 'Apple', type: 'imei' });
    const files = await insertCategory(db, { name: 'Files', type: 'file' });
    const id = await insertAtt(apple);
    const byCategory = await admin.patch(`/admin/services/${id}`, { categoryId: files });
    expect(byCategory.status).toBe(422);
    expect(byCategory.body.errors).toEqual([
      expect.objectContaining({ field: 'categoryId', message: 'Files holds file services.' }),
    ]);
    const byType = await admin.patch(`/admin/services/${id}`, { type: 'file' });
    expect(byType.body.errors).toEqual([
      expect.objectContaining({ field: 'type', message: 'Apple holds imei services.' }),
    ]);
    const both = await admin.patch(`/admin/services/${id}`, { categoryId: files, type: 'file' });
    expect(both.status).toBe(200);
    expect(both.body).toMatchObject({ categoryId: files, type: 'file', category: { id: files, name: 'Files' } });
    expect((await admin.patch(`/admin/services/${id}`, { categoryId: 999999 })).body.errors[0].field).toBe(
      'categoryId',
    );
  });

  it('refuses a code another live service has (409), allows its own, and answers 404 for archived and unknown services', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category);
    await insertService(db, category, { code: 'OTHER-1', name: 'Other' });
    const taken = await admin.patch(`/admin/services/${id}`, { code: 'other-1' });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('CODE_TAKEN');
    expect(taken.body.errors[0].message).toBe('The code other-1 is already used by Other.');
    expect((await admin.patch(`/admin/services/${id}`, { code: 'IMEI-ATT-USA' })).status).toBe(200);
    const archived = await insertService(db, category, { status: 'disabled', archivedAt: new Date() });
    expect((await admin.patch(`/admin/services/${archived}`, { name: 'X' })).status).toBe(404);
    expect((await admin.patch('/admin/services/999999', { name: 'X' })).status).toBe(404);
    expect((await admin.patch(`/admin/services/${id}`, {})).status).toBe(422);
  });

  it('needs catalog:update', async () => {
    const other = await adminWith(t, ['catalog:read', 'catalog:create']);
    expect((await other.patch('/admin/services/1', { name: 'X' })).status).toBe(403);
  });

  it('basePrice and minProfit also need pricing:update; other keys do not (decision 046)', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category);
    const editor = await adminWith(t, ['catalog:read', 'catalog:update'], { name: 'Editor' });
    for (const change of [{ basePrice: '15.0000' }, { minProfit: '1.0000' }, { minProfit: null }]) {
      const refused = await editor.patch(`/admin/services/${id}`, change);
      expect(refused.status, JSON.stringify(change)).toBe(403);
      expect(refused.body.code).toBe('FORBIDDEN');
      expect(refused.body.detail).toBe('You need the pricing:update permission to do this.');
    }
    expect(await serviceRow(id)).toMatchObject({ basePrice: '17.2800', minProfit: '0.8100' });
    expect(await auditRows()).toHaveLength(0);
    expect((await editor.patch(`/admin/services/${id}`, { name: 'Renamed service' })).status).toBe(200);
  });
});

describe('DELETE /admin/services/:id', () => {
  it('hard deletes a service nothing refers to, with its parts and its service pricing rules', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category);
    const other = await insertService(db, category);
    await db.insert(s.serviceFields).values({ serviceId: id, key: 'a', label: 'A', supplierKey: 'a' });
    await db.insert(s.serviceOptions).values({ serviceId: id, list: 'model', value: 'x', label: 'X' });
    const [group] = await db.insert(s.clientGroups).values({ name: 'VIP' }).returning({ id: s.clientGroups.id });
    await db.insert(s.serviceGroupPrices).values({ serviceId: id, groupId: group!.id, price: '5' });
    const rules = await db
      .insert(s.pricingRules)
      .values([
        { scope: 'service', targetId: id, kind: 'discount', percent: '2' },
        { scope: 'service', targetId: other, kind: 'discount', percent: '2' },
      ])
      .returning({ id: s.pricingRules.id });

    const res = await admin.delete(`/admin/services/${id}`);
    expect(res.status).toBe(204);
    expect((await db.select().from(s.services)).map((row) => row.id)).toEqual([other]);
    expect(await db.select().from(s.serviceFields)).toEqual([]);
    expect(await db.select().from(s.serviceOptions)).toEqual([]);
    expect(await db.select().from(s.serviceGroupPrices)).toEqual([]);
    expect((await db.select().from(s.pricingRules)).map((r) => r.id)).toEqual([rules[1]!.id]);
    const [audit] = await auditRows();
    expect(audit).toMatchObject({
      action: 'deleted service',
      entityType: 'service',
      entityId: id,
      entityLabel: 'AT&T USA Premier Unlock',
    });
    expect(audit!.before).toMatchObject({ removedPricingRuleIds: [rules[0]!.id] });
    expect((await admin.delete(`/admin/services/${id}`)).status).toBe(404);
  });

  /** Each kind of reference makes the delete an archive. */
  const references: Array<[string, (serviceId: number) => Promise<void>]> = [
    [
      'an order',
      async (serviceId) => {
        const { db } = await testDb();
        await insertUsd(db);
        const clientId = await insertMerchant(db);
        await insertOrder(db, { clientId, serviceId });
      },
    ],
    [
      'a supplier link',
      async (serviceId) => {
        await insertSupplierLink((await testDb()).db, serviceId);
      },
    ],
    [
      'an inventory code',
      async (serviceId) => {
        await (
          await testDb()
        ).db
          .insert(s.inventoryCodes)
          .values({ serviceId, codeEnc: 'x', codeHash: 'h', codeLast4: '1234', batchRef: 'B-0001' });
      },
    ],
    [
      'a storefront listing',
      async (serviceId) => {
        await (await testDb()).db.insert(s.serviceListings).values({ serviceId, slug: 'att', publicTitle: 'AT&T' });
      },
    ],
    [
      'a help article',
      async (serviceId) => {
        await (
          await testDb()
        ).db
          .insert(s.helpArticles)
          .values({ category: 'Unlock', question: 'How?', answerMd: 'Like this', serviceId });
      },
    ],
  ];
  for (const [name, refer] of references) {
    it(`archives a service that has ${name}: disabled, hidden everywhere, rules off, code freed`, async () => {
      const { db } = await testDb();
      const category = await insertCategory(db);
      const id = await insertAtt(category);
      await refer(id);
      const [rule] = await db
        .insert(s.pricingRules)
        .values({ scope: 'service', targetId: id, kind: 'discount', percent: '2' })
        .returning({ id: s.pricingRules.id });
      await db.insert(s.serviceFields).values({ serviceId: id, key: 'a', label: 'A', supplierKey: 'a' });
      clock.advance(5 * MINUTE);

      const res = await admin.delete(`/admin/services/${id}`);
      expect(res.status).toBe(204);
      const row = (await serviceRow(id))!;
      expect(row.status).toBe('disabled');
      expect(row.archivedAt?.getTime()).toBe(clock.nowMs());
      expect((await db.select().from(s.pricingRules).where(eq(s.pricingRules.id, rule!.id)))[0]!.isActive).toBe(false);
      expect(await db.select().from(s.serviceFields)).toHaveLength(1);

      expect((await admin.get('/admin/services')).total).toBe(0);
      expect((await admin.get(`/admin/services/${id}`)).status).toBe(404);
      expect((await admin.patch(`/admin/services/${id}`, { name: 'X' })).status).toBe(404);
      expect((await admin.put(`/admin/services/${id}/fields`, { fields: [] })).status).toBe(404);
      expect((await admin.delete(`/admin/services/${id}`)).status).toBe(404);
      // The code is free again for a new live service.
      const again = await admin.post('/admin/services', {
        name: 'Again',
        code: 'IMEI-ATT-USA',
        categoryId: category,
        type: 'imei',
        slaMinutes: 5,
        basePrice: '3.0000',
      });
      expect(again.status).toBe(201);
      const [audit] = (await auditRows()).slice(0, 1);
      expect(audit).toMatchObject({ action: 'archived service', entityType: 'service', entityId: id });
      expect(audit!.after).toMatchObject({ status: 'disabled', deactivatedPricingRuleIds: [rule!.id] });
    });
  }

  it('answers 404 for an unknown service and needs catalog:delete', async () => {
    expect((await admin.delete('/admin/services/999999')).status).toBe(404);
    const other = await adminWith(t, ['catalog:read', 'catalog:update']);
    expect((await other.delete('/admin/services/1')).status).toBe(403);
  });
});

describe('recomputeEffectiveCost', () => {
  it('takes the larger of the cost and the first active link cost, keeps the first previous cost and skips unchanged services', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertService(db, category, { cost: '5.0000', effectiveCost: '5.0000' });
    const untouched = await insertService(db, category, { cost: '1.0000', effectiveCost: '1.0000' });

    // No link: the cost itself.
    expect(await recomputeEffectiveCost(db, [id, untouched])).toEqual([]);
    // First active link by priority: 4 credits at 2.5 = 10.00.
    await insertSupplierLink(db, id, { credit: '4', creditRate: '2.5', priority: 2 });
    await insertSupplierLink(db, id, { credit: '100', creditRate: '9', priority: 1, isActive: false });
    expect(await recomputeEffectiveCost(db, [id, untouched, id])).toEqual([id]);
    expect(await serviceRow(id)).toMatchObject({ effectiveCost: '10.0000', costWas: '5.0000', cost: '5.0000' });
    // A cheaper link by priority: the effective cost falls to the service cost, cost_was stays.
    const cheap = await insertSupplierLink(db, id, { credit: '1', creditRate: '1', priority: 0 });
    await recomputeEffectiveCost(db, [id]);
    expect(await serviceRow(id)).toMatchObject({ effectiveCost: '5.0000', costWas: '5.0000' });
    // A later rise keeps the first previous value (coalesce): the cheap link now charges 7 credits.
    await db
      .update(s.supplierServices)
      .set({ credit: '7.0000' })
      .where(eq(s.supplierServices.id, cheap.supplierServiceId));
    await recomputeEffectiveCost(db, [id]);
    expect(await serviceRow(id)).toMatchObject({ effectiveCost: '7.0000', costWas: '5.0000' });
    expect(await recomputeEffectiveCost(db, [])).toEqual([]);
  });

  it('rounds the supplier cost half-up to four decimals', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertService(db, category, { cost: '0.0000', effectiveCost: '0.0000' });
    // 3.3333 credits x 1.12345678 = 3.74482... -> 3.7448 ; and a half case: 1.0001 x 1.5 = 1.50015 -> 1.5002
    await insertSupplierLink(db, id, { credit: '1.0001', creditRate: '1.5' });
    await recomputeEffectiveCost(db, [id]);
    expect((await serviceRow(id))!.effectiveCost).toBe('1.5002');
  });
});

describe('the quantity rule of a service (feature 25)', () => {
  const body = (categoryId: number, quantity: Record<string, unknown> = {}) => ({
    name: 'Bulk Check',
    code: 'IMEI-BULK-1',
    categoryId,
    type: 'imei',
    slaMinutes: 90,
    basePrice: '2.5000',
    ...quantity,
  });
  const errorsOf = (res: { body: { errors?: Array<{ field: string; code: string }> } }) =>
    (res.body.errors ?? []).map((error) => `${error.field}:${error.code}`);

  it('sends the three keys in the list, the show and the POST and PATCH answers', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category, { minQty: 5, maxQty: 10, qtyOptions: [5, 10] });
    const list = await admin.get('/admin/services?_start=0&_end=25');
    expect(list.body[0]).toMatchObject({ minQty: 5, maxQty: 10, qtyOptions: [5, 10] });
    expect((await admin.get(`/admin/services/${id}`)).body).toMatchObject({
      minQty: 5,
      maxQty: 10,
      qtyOptions: [5, 10],
    });
    const created = await admin.post('/admin/services', body(category));
    expect(created.body).toMatchObject({ minQty: 1, maxQty: 1, qtyOptions: [] });
    const patched = await admin.patch(`/admin/services/${id}`, { name: 'Renamed' });
    expect(patched.body).toMatchObject({ minQty: 5, maxQty: 10, qtyOptions: [5, 10] });
  });

  it('POST stores a range, sorts the packs and derives the smallest and largest from them', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const range = await admin.post('/admin/services', body(category, { minQty: 2, maxQty: 50 }));
    expect(range.status).toBe(201);
    expect(range.body).toMatchObject({ minQty: 2, maxQty: 50, qtyOptions: [] });
    expect(await serviceRow(range.body.id)).toMatchObject({ minQty: 2, maxQty: 50, qtyOptions: [] });

    const packs = await admin.post('/admin/services', {
      ...body(category, { qtyOptions: [25, 5, 10] }),
      code: 'IMEI-BULK-2',
    });
    expect(packs.status).toBe(201);
    expect(packs.body).toMatchObject({ minQty: 5, maxQty: 25, qtyOptions: [5, 10, 25] });
    expect(await serviceRow(packs.body.id)).toMatchObject({ minQty: 5, maxQty: 25, qtyOptions: [5, 10, 25] });
  });

  it('POST refuses each broken rule on its field with the rule code', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const refuse = async (quantity: Record<string, unknown>) => {
      const res = await admin.post('/admin/services', body(category, quantity));
      expect(res.status, JSON.stringify(quantity)).toBe(422);
      expect(res.body.code ?? res.body.type).toBeDefined();
      return errorsOf(res);
    };
    expect(await refuse({ minQty: 8, maxQty: 3 })).toEqual(['maxQty:below_min']);
    expect(await refuse({ minQty: 5 })).toEqual(['minQty:above_max']);
    expect(await refuse({ qtyOptions: [5, 0] })).toEqual(['qtyOptions:invalid_pack']);
    expect(await refuse({ qtyOptions: [5, 2.5] })).toEqual(['qtyOptions:invalid_pack']);
    expect(await refuse({ qtyOptions: [5, 100_001] })).toEqual(['qtyOptions:invalid_pack']);
    expect(await refuse({ qtyOptions: [5, 10, 5] })).toEqual(['qtyOptions:duplicate_pack']);
    expect(await refuse({ minQty: 1, qtyOptions: [5, 10] })).toEqual(['minQty:packs_set']);
    expect(await refuse({ minQty: 1, maxQty: 99, qtyOptions: [5, 10] })).toEqual([
      'minQty:packs_set',
      'maxQty:packs_set',
    ]);
    // The pipeline's own checks: limits and a whole number.
    expect((await refuse({ minQty: 0 }))[0]).toStartWith('minQty:');
    expect((await refuse({ maxQty: 100_001 }))[0]).toStartWith('maxQty:');
    expect((await refuse({ minQty: 1.5 }))[0]).toStartWith('minQty:');
    expect((await refuse({ qtyOptions: Array.from({ length: 51 }, (_, i) => i + 1) }))[0]).toStartWith('qtyOptions:');
    expect((await (await testDb()).db.select().from(s.services)).length).toBe(0);
  });

  it('PATCH leaves the rule alone when no quantity key is sent, even a stored shape the rule would not produce', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category, { minQty: 1, maxQty: 1, qtyOptions: [10, 5, 20] });
    const res = await admin.patch(`/admin/services/${id}`, { name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(await serviceRow(id)).toMatchObject({ minQty: 1, maxQty: 1, qtyOptions: [10, 5, 20] });
  });

  it('PATCH changes one key, writes all three columns, heals a stored shape and clears the packs with []', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category, { minQty: 2, maxQty: 9 });
    const wider = await admin.patch(`/admin/services/${id}`, { maxQty: 20 });
    expect(wider.body).toMatchObject({ minQty: 2, maxQty: 20, qtyOptions: [] });
    expect(errorsOf(await admin.patch(`/admin/services/${id}`, { maxQty: 1 }))).toEqual(['maxQty:below_min']);
    expect(errorsOf(await admin.patch(`/admin/services/${id}`, { minQty: 30 }))).toEqual(['minQty:above_max']);

    const packs = await admin.patch(`/admin/services/${id}`, { qtyOptions: [10, 5] });
    expect(packs.body).toMatchObject({ minQty: 5, maxQty: 10, qtyOptions: [5, 10] });
    expect(errorsOf(await admin.patch(`/admin/services/${id}`, { maxQty: 99 }))).toEqual(['maxQty:packs_set']);
    expect((await admin.patch(`/admin/services/${id}`, { minQty: 5, maxQty: 10 })).status).toBe(200);

    const cleared = await admin.patch(`/admin/services/${id}`, { qtyOptions: [] });
    expect(cleared.body).toMatchObject({ minQty: 5, maxQty: 10, qtyOptions: [] });
    const range = await admin.patch(`/admin/services/${id}`, { minQty: 1, maxQty: 100, qtyOptions: [] });
    expect(range.body).toMatchObject({ minQty: 1, maxQty: 100, qtyOptions: [] });

    // A stored shape the rule never produces (a pack list whose smallest is not the minimum) is healed by any quantity key.
    const odd = await insertAtt(category, { code: 'IMEI-ODD', minQty: 1, maxQty: 1, qtyOptions: [20, 10] });
    const healed = await admin.patch(`/admin/services/${odd}`, { qtyOptions: [20, 10] });
    expect(healed.body).toMatchObject({ minQty: 10, maxQty: 20, qtyOptions: [10, 20] });
  });

  it('audits the rule: the created row in after, the edited row before and after, with the actor', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const created = await admin.post('/admin/services', body(category, { qtyOptions: [10, 5] }));
    await admin.patch(`/admin/services/${created.body.id}`, { qtyOptions: [5, 10, 25] });
    // An IMEI service: its default field is audited right after the create (decision 073).
    const [first, fields, second] = await auditRows();
    expect(first).toMatchObject({ action: 'created service', actorId: admin.staffId });
    expect(first!.after).toMatchObject({ minQty: 5, maxQty: 10, qtyOptions: [5, 10] });
    expect(fields).toMatchObject({ action: 'replaced custom fields of service', actorId: admin.staffId });
    expect(second).toMatchObject({ action: 'edited service', actorId: admin.staffId });
    expect(second!.before).toMatchObject({ minQty: 5, maxQty: 10, qtyOptions: [5, 10] });
    expect(second!.after).toMatchObject({ minQty: 5, maxQty: 25, qtyOptions: [5, 10, 25] });
    await admin.delete(`/admin/services/${created.body.id}`);
    const deleted = (await auditRows()).at(-1)!;
    expect(deleted.action).toBe('deleted service');
    expect(deleted.before).toMatchObject({ minQty: 5, maxQty: 25, qtyOptions: [5, 10, 25] });
  });

  it('moves the catalog version after the commit of a change that carries the rule', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category);
    const before = await catalogVersionOf(t);
    expect((await admin.patch(`/admin/services/${id}`, { maxQty: 5 })).status).toBe(200);
    const after = await catalogVersionOf(t);
    expect(after).not.toBe(before);
    // A refused change moves nothing.
    expect((await admin.patch(`/admin/services/${id}`, { maxQty: 0 })).status).toBe(422);
    expect(await catalogVersionOf(t)).toBe(after);
  });

  it('the database refuses a pack of 0, 51 packs and a largest of 100001 (services_qty_limits_check)', async () => {
    const { db } = await testDb();
    const category = await insertCategory(db);
    const id = await insertAtt(category);
    const refused = async (set: Partial<typeof s.services.$inferInsert>) => {
      let message = '';
      try {
        await db.update(s.services).set(set).where(eq(s.services.id, id));
      } catch (error) {
        message = JSON.stringify(error, Object.getOwnPropertyNames(error));
      }
      expect(message, JSON.stringify(set)).toContain('services_qty_limits_check');
    };
    await refused({ qtyOptions: [5, 0] });
    await refused({ qtyOptions: [5, 100_001] });
    await refused({ qtyOptions: Array.from({ length: 51 }, (_, i) => i + 1) });
    await refused({ maxQty: 100_001 });
    // The shapes the readers' tests write on purpose still pass.
    await db
      .update(s.services)
      .set({ qtyOptions: [10, 5, 20] })
      .where(eq(s.services.id, id));
    await db.update(s.services).set({ minQty: 1, maxQty: 100_000, qtyOptions: [] }).where(eq(s.services.id, id));
  });

  it('still needs catalog:update to change the rule', async () => {
    const other = await adminWith(t, ['catalog:read', 'catalog:create']);
    expect((await other.patch('/admin/services/1', { maxQty: 5 })).status).toBe(403);
  });
});
