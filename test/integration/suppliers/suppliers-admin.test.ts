// The supplier admin routes of feature 6: add, list, show, change and delete a supplier, test the connection, sync (through the real
// queue and a worker), the supplier's services, the import and the supplier chain of a service, and the call log. Real Postgres and
// Redis, the fake Dhru supplier; the worker runs inside the test process.
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { EncryptionService } from '@src/infra/crypto';
import { schema as s } from '@src/infra/db';
import { QueueWorkersModule, QueuesService } from '@src/infra/queues';
import { RedisService } from '@src/infra/redis';
import { KEY_AGAIN_MESSAGE } from '@src/modules/suppliers/application/supplier-admin.service';
import { SupplierJobsModule, apiKeyHintOf } from '@src/modules/suppliers';
import { BALANCE_OUT_OF_RANGE_MESSAGE } from '@src/modules/suppliers/domain/dhru-protocol';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory, insertService } from '../../support/catalog';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { auditOf, insertOrderRow, ordersWorld, type OrdersWorld } from '../../support/orders';
import { migrationStatements } from '../../support/migration-files';
import { deleteBullKeys, testBullPrefix } from '../../support/queues';
import { FakeDhruSupplier, SupplierTestModule, insertFakeSupplier, linkService, logsOf } from '../../support/suppliers';
import { insertUsd } from '../../support/fixtures';

setDefaultTimeout(30_000);

const fake = new FakeDhruSupplier();
const prefix = testBullPrefix();
let t: TestApp;
let world: OrdersWorld;
let staff: AdminApi;
let encryption: EncryptionService;

beforeAll(async () => {
  t = await createTestApp({
    imports: [SupplierTestModule, QueueWorkersModule, SupplierJobsModule],
    env: { BULL_PREFIX: prefix },
  });
  await resetDb();
  await clearIdentityCaches(t);
  world = await ordersWorld((await testDb()).db);
  staff = await adminWith(t, ['suppliers:*', 'catalog:*', 'orders:read'], { name: 'Lina S.' });
  encryption = t.app.get(EncryptionService, { strict: false });
});
afterAll(async () => {
  await fake.stop();
  await resetDb();
  await clearIdentityCaches(t);
  const redis = t.app.get(RedisService, { strict: false });
  await deleteBullKeys(redis.queue, prefix);
  await t.close();
  await closeTestDb();
});
beforeEach(() => fake.reset());

/**
 * The audit rows of one entity, oldest first.
 *
 * Why: a read without ORDER BY has no order (the last row of the list was sometimes not the last written), and a supplier and a
 * service can have the same number, so the entity type is part of the filter.
 */
const auditOfEntity = (entityType: string, entityId: number) =>
  world.db
    .select()
    .from(s.auditLogs)
    .where(and(eq(s.auditLogs.entityType, entityType), eq(s.auditLogs.entityId, entityId)))
    .orderBy(s.auditLogs.id);

let counter = 0;
const newBody = (overrides: Record<string, unknown> = {}) => ({
  name: `Gulf Server Hub ${(counter += 1)}`,
  driver: 'dhru',
  baseUrl: fake.url,
  username: fake.username,
  apiKey: fake.apiKey,
  currency: 'USD',
  ...overrides,
});

async function createSupplier(overrides: Record<string, unknown> = {}) {
  const res = await staff.post('/admin/suppliers', newBody(overrides));
  expect(res.status).toBe(201);
  return res.body as { id: number; name: string };
}

describe('POST /admin/suppliers', () => {
  it('adds a supplier with the server defaults, the key stored encrypted with its masked hint and the format of the driver', async () => {
    const res = await staff.post('/admin/suppliers', newBody({ baseUrl: `${fake.url}/` }));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      driver: 'dhru',
      baseUrl: fake.url,
      status: 'active',
      apiKeyHint: apiKeyHintOf(fake.apiKey),
      creditRate: '1.00000000',
      balance: '0.0000',
      balanceCheckedAt: null,
      lowBalanceAlert: '150.0000',
      maxConcurrency: 5,
      rateLimitPerMin: 60,
      timeoutMs: 15000,
      health: 'up',
      successRate1h: null,
      p50Ms: null,
      openOrders: 0,
      reviewOrders: 0,
      // A new supplier has no balance yet: below its alert amount.
      lowBalance: true,
      runwayDays: null,
      history: [],
      links: [],
    });
    expect(JSON.stringify(res.body)).not.toContain(fake.apiKey);
    const [row] = await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, res.body.id));
    expect(row).toMatchObject({ paramFormat: 'dhru_xml', apiKeyHint: apiKeyHintOf(fake.apiKey) });
    expect(row!.apiKeyEnc).toMatch(/^v1:/);
    expect(row!.apiKeyEnc).not.toContain(fake.apiKey);
    expect(encryption.decrypt(row!.apiKeyEnc!, 'suppliers.api_key_enc')).toBe(fake.apiKey);
    const audit = (await auditOfEntity('supplier', res.body.id)).at(-1)!;
    expect(audit).toMatchObject({ action: 'added supplier', entityType: 'supplier', actorType: 'staff' });
    expect(JSON.stringify(audit)).not.toContain(fake.apiKey);
  });

  it('derives the JSON format from the rest driver and takes the limits it is given', async () => {
    const res = await staff.post(
      '/admin/suppliers',
      newBody({ driver: 'rest', maxConcurrency: 2, rateLimitPerMin: 10, timeoutMs: 5000, lowBalanceAlert: '20.0000' }),
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      driver: 'rest',
      maxConcurrency: 2,
      rateLimitPerMin: 10,
      timeoutMs: 5000,
      lowBalanceAlert: '20.0000',
    });
    const [row] = await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, res.body.id));
    expect(row!.paramFormat).toBe('json');
  });

  it.each([
    ['a name under 2 characters', { name: 'A' }, 'name'],
    ['an unknown driver', { driver: 'soap' }, 'driver'],
    ['an address that is not http(s)', { baseUrl: 'ftp://x.example' }, 'baseUrl'],
    ['no key', { apiKey: '' }, 'apiKey'],
    ['a currency that is not 3 capitals', { currency: 'usd' }, 'currency'],
    ['maxConcurrency 0', { maxConcurrency: 0 }, 'maxConcurrency'],
    ['maxConcurrency 101', { maxConcurrency: 101 }, 'maxConcurrency'],
    ['rateLimitPerMin 10001', { rateLimitPerMin: 10001 }, 'rateLimitPerMin'],
    ['timeoutMs 999', { timeoutMs: 999 }, 'timeoutMs'],
    ['timeoutMs 120001', { timeoutMs: 120001 }, 'timeoutMs'],
    ['a negative low balance alert', { lowBalanceAlert: '-1.0000' }, 'lowBalanceAlert'],
  ])('refuses %s with 422 on %s', async (_what, overrides, field) => {
    const res = await staff.post('/admin/suppliers', newBody(overrides));
    expect(res.status).toBe(422);
    expect(res.body.errors.map((error: { field: string }) => error.field)).toContain(field);
  });

  it('refuses a name already used, ignoring case (422 on name)', async () => {
    const first = await createSupplier({ name: 'Rapid IMEI Twin' });
    const res = await staff.post('/admin/suppliers', newBody({ name: first.name.toUpperCase() }));
    expect(res.status).toBe(422);
    expect(res.body.errors[0]).toMatchObject({ field: 'name' });
  });

  it('needs suppliers:create', async () => {
    const reader = await adminWith(t, ['suppliers:read']);
    expect((await reader.post('/admin/suppliers', newBody())).status).toBe(403);
  });
});

describe('GET /admin/suppliers and /:id', () => {
  it('lists suppliers with a total, a status filter, a search and the sorts, and shows one', async () => {
    const a = await createSupplier({ name: 'Zeta Supply' });
    const b = await createSupplier({ name: 'Alpha Supply' });
    await staff.patch(`/admin/suppliers/${b.id}`, { status: 'disabled' });
    const list = await staff.get('/admin/suppliers?_start=0&_end=200&q=supply&_sort=name&_order=asc');
    expect(list.status).toBe(200);
    expect(list.total).toBe(2);
    expect(list.body.map((row: { name: string }) => row.name)).toEqual(['Alpha Supply', 'Zeta Supply']);
    expect(
      (await staff.get('/admin/suppliers?status=disabled&q=supply')).body.map((row: { id: number }) => row.id),
    ).toEqual([b.id]);
    expect((await staff.get(`/admin/suppliers/${a.id}`)).body).toMatchObject({
      id: a.id,
      name: 'Zeta Supply',
      history: [],
      links: [],
    });
    expect((await staff.get('/admin/suppliers/999999')).status).toBe(404);
    expect((await staff.get('/admin/suppliers?_sort=balance')).status).toBe(422);
  });

  it('reads creditRate with 8 decimals as stored, and the open and review order counts from the orders', async () => {
    const supplierId = await insertFakeSupplier(world.db, encryption, fake, {
      name: 'Counts Supplier',
      creditRate: '1.12345678',
    });
    const serviceId = await insertService(world.db, world.auto.categoryId, { name: 'Counts service' });
    await insertOrderRow(world.db, {
      serviceId,
      accountId: world.merchant.id,
      supplierId,
      status: 'processing',
      dispatchState: 'sent',
    });
    await insertOrderRow(world.db, {
      serviceId,
      accountId: world.merchant.id,
      supplierId,
      status: 'processing',
      dispatchState: 'needs_attention',
    });
    await insertOrderRow(world.db, {
      serviceId,
      accountId: world.merchant.id,
      supplierId,
      status: 'completed',
      dispatchState: 'done',
    });
    const row = (await staff.get('/admin/suppliers?q=Counts%20Supplier')).body[0];
    expect(row.creditRate).toBe('1.12345678');
    expect(row.creditRate).toMatch(/^\d+\.\d{8}$/);
    expect(row).toMatchObject({ openOrders: 2, reviewOrders: 1 });
  });

  it('computes runway days from the 7-day supplier cost and flags a low balance (orders-suppliers-7)', async () => {
    const supplierId = await insertFakeSupplier(world.db, encryption, fake, {
      name: 'Runway Supplier',
      balance: '70.0000',
      lowBalanceAlert: '10.0000',
    });
    const serviceId = await insertService(world.db, world.auto.categoryId, { name: 'Runway service' });
    // 49 USD of supplier cost completed in the last 7 days: 7 a day, so 70 lasts 10 days.
    await insertOrderRow(world.db, {
      serviceId,
      accountId: world.merchant.id,
      supplierId,
      status: 'completed',
      dispatchState: 'done',
      totalCost: '49.0000',
      unitCost: '49.0000',
      completedAt: new Date(),
    });
    let row = (await staff.get('/admin/suppliers?q=Runway%20Supplier')).body[0];
    expect(row).toMatchObject({ runwayDays: 10, lowBalance: false });
    await world.db.update(s.suppliers).set({ balance: '10.0000' }).where(eq(s.suppliers.id, supplierId));
    row = (await staff.get('/admin/suppliers?q=Runway%20Supplier')).body[0];
    expect(row).toMatchObject({ runwayDays: 1.4, lowBalance: true });
  });

  it('derives health, success rates, latency and the hourly history from the call log', async () => {
    const supplierId = await insertFakeSupplier(world.db, encryption, fake, { name: 'Health Supplier' });
    const now = new Date();
    const calls = [
      ...Array.from({ length: 8 }, () => ({ outcome: 'ok' as const, httpStatus: 200, durationMs: 400, error: '' })),
      { outcome: 'error' as const, httpStatus: 500, durationMs: 100, error: 'HTTP 500' },
      { outcome: 'timeout' as const, httpStatus: 0, durationMs: 1500, error: 'Timed out after 1500 ms' },
    ];
    await world.db
      .insert(s.supplierApiLogs)
      .values(calls.map((call) => ({ supplierId, action: 'getimeiorder', createdAt: now, ...call })));
    const detail = (await staff.get(`/admin/suppliers/${supplierId}`)).body;
    // 2 failures in 10 calls over the last 15 minutes is 20 %: down.
    expect(detail).toMatchObject({
      health: 'down',
      successRate1h: 80,
      successRate24h: 80,
      p50Ms: 400,
      p95Ms: expect.any(Number),
    });
    expect(detail.history).toHaveLength(1);
    expect(detail.history[0]).toMatchObject({ successRate: 80, medianMs: 400 });
    expect(detail.history[0].at).toMatch(/:00:00\.000Z$/);
  });

  it('only ever answers up, degraded or down for the health of a supplier', async () => {
    const list = (await staff.get('/admin/suppliers?_end=200')).body as Array<{ health: string }>;
    for (const row of list) expect(['up', 'degraded', 'down']).toContain(row.health);
  });

  it('shows the services linked to a supplier with the cost credit x rate and the whole chain', async () => {
    const first = await insertFakeSupplier(world.db, encryption, fake, {
      name: 'Chain First',
      creditRate: '2.00000000',
    });
    const second = await insertFakeSupplier(world.db, encryption, fake, { name: 'Chain Second' });
    const serviceId = await insertService(world.db, world.auto.categoryId, {
      name: 'Chained service',
      code: 'CHAIN-1',
      slaMinutes: 45,
    });
    const one = await linkService(world.db, serviceId, first, {
      remoteId: 'c1',
      credit: '5.0000',
      name: 'First remote',
    });
    const two = await linkService(world.db, serviceId, second, {
      remoteId: 'c2',
      credit: '6.0000',
      priority: 2,
      name: 'Second remote',
    });
    const detail = (await staff.get(`/admin/suppliers/${first}`)).body;
    expect(detail.links).toEqual([
      {
        serviceId,
        serviceName: 'Chained service',
        serviceCode: 'CHAIN-1',
        serviceStatus: 'active',
        supplierServiceId: one.supplierServiceId,
        supplierServiceName: 'First remote',
        priority: 1,
        cost: '10.0000',
        slaMinutes: 45,
        chain: [
          {
            priority: 1,
            supplierId: first,
            supplierName: 'Chain First',
            supplierServiceId: one.supplierServiceId,
            supplierServiceName: 'First remote',
          },
          {
            priority: 2,
            supplierId: second,
            supplierName: 'Chain Second',
            supplierServiceId: two.supplierServiceId,
            supplierServiceName: 'Second remote',
          },
        ],
      },
    ]);
  });
});

describe('PATCH /admin/suppliers/:id', () => {
  it('changes only the keys sent: a new key replaces the key and its hint, an omitted key keeps both', async () => {
    const { id } = await createSupplier();
    const [before] = await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, id));
    const same = await staff.patch(`/admin/suppliers/${id}`, { maxConcurrency: 3 });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ maxConcurrency: 3, apiKeyHint: apiKeyHintOf(fake.apiKey) });
    const [kept] = await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, id));
    expect(kept!.apiKeyEnc).toBe(before!.apiKeyEnc);

    // A new username travels with the key (decision 051), which is saved again with the same text.
    const renamed = await staff.patch(`/admin/suppliers/${id}`, {
      username: 'new-user',
      maxConcurrency: 3,
      apiKey: fake.apiKey,
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({
      username: 'new-user',
      maxConcurrency: 3,
      apiKeyHint: apiKeyHintOf(fake.apiKey),
    });

    const rekeyed = await staff.patch(`/admin/suppliers/${id}`, { apiKey: 'brand-new-secret-key' });
    expect(rekeyed.body.apiKeyHint).toBe('••••ey');
    const [after] = await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, id));
    expect(encryption.decrypt(after!.apiKeyEnc!, 'suppliers.api_key_enc')).toBe('brand-new-secret-key');
    expect(after!.apiKeyEnc).not.toBe(before!.apiKeyEnc);
  });

  it("switches the supplier with the demo's verbs in the audit: paused, resumed, disabled, enabled", async () => {
    const { id } = await createSupplier();
    const verbs: string[] = [];
    for (const status of ['paused', 'active', 'disabled', 'active']) {
      expect((await staff.patch(`/admin/suppliers/${id}`, { status })).body.status).toBe(status);
      verbs.push((await auditOfEntity('supplier', id)).at(-1)!.action);
    }
    expect(verbs).toEqual(['paused supplier', 'resumed supplier', 'disabled supplier', 'enabled supplier']);
  });

  it('derives the format again when the driver changes, and refuses a taken name, a bad driver and an empty change', async () => {
    const { id } = await createSupplier();
    const other = await createSupplier();
    expect((await staff.patch(`/admin/suppliers/${id}`, { driver: 'rest', apiKey: fake.apiKey })).body.driver).toBe(
      'rest',
    );
    expect((await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, id)))[0]!.paramFormat).toBe('json');
    expect(
      (await staff.patch(`/admin/suppliers/${id}`, { name: other.name.toLowerCase() })).body.errors[0],
    ).toMatchObject({ field: 'name' });
    expect((await staff.patch(`/admin/suppliers/${id}`, { driver: 'soap' })).body.errors[0]).toMatchObject({
      field: 'driver',
    });
    expect((await staff.patch(`/admin/suppliers/${id}`, {})).status).toBe(422);
    expect((await staff.patch('/admin/suppliers/999999', { username: 'x' })).status).toBe(404);
  });
});

describe('DELETE /admin/suppliers/:id', () => {
  it('deletes a supplier that was only tested and synced, with the logs of those calls (204)', async () => {
    const { id } = await createSupplier();
    expect((await staff.post(`/admin/suppliers/${id}/test`)).status).toBe(200);
    expect((await staff.post(`/admin/suppliers/${id}/sync`)).status).toBe(200);
    expect((await logsOf(world.db, id)).length).toBeGreaterThan(0);
    expect((await staff.delete(`/admin/suppliers/${id}`)).status).toBe(204);
    expect((await staff.get(`/admin/suppliers/${id}`)).status).toBe(404);
    expect(await world.db.select().from(s.supplierApiLogs).where(eq(s.supplierApiLogs.supplierId, id))).toHaveLength(0);
    expect(await world.db.select().from(s.supplierServices).where(eq(s.supplierServices.supplierId, id))).toHaveLength(
      0,
    );
    expect((await staff.get('/admin/audit-logs?entityType=supplier')).status).toBe(403);
  });

  it('refuses with SUPPLIER_IN_USE: open orders, order history, a service link, an order call', async () => {
    const serviceId = await insertService(world.db, world.auto.categoryId, { name: 'Delete guard service' });
    const open = await insertFakeSupplier(world.db, encryption, fake, { name: 'In use open' });
    await insertOrderRow(world.db, {
      serviceId,
      accountId: world.merchant.id,
      supplierId: open,
      status: 'processing',
      dispatchState: 'sent',
    });
    const openAnswer = await staff.delete(`/admin/suppliers/${open}`);
    expect(openAnswer.status).toBe(409);
    expect(openAnswer.body).toMatchObject({ code: 'SUPPLIER_IN_USE', detail: expect.stringContaining('1 open order') });

    const history = await insertFakeSupplier(world.db, encryption, fake, { name: 'In use history' });
    await insertOrderRow(world.db, {
      serviceId,
      accountId: world.merchant.id,
      supplierId: history,
      status: 'completed',
      dispatchState: 'done',
    });
    expect((await staff.delete(`/admin/suppliers/${history}`)).body).toMatchObject({
      code: 'SUPPLIER_IN_USE',
      detail: expect.stringContaining('order history'),
    });

    const linked = await insertFakeSupplier(world.db, encryption, fake, { name: 'In use link' });
    await linkService(world.db, serviceId, linked, { remoteId: 'l1' });
    expect((await staff.delete(`/admin/suppliers/${linked}`)).body).toMatchObject({
      code: 'SUPPLIER_IN_USE',
      detail: expect.stringContaining('still use'),
    });

    const called = await insertFakeSupplier(world.db, encryption, fake, { name: 'In use calls' });
    const order = await insertOrderRow(world.db, {
      serviceId,
      accountId: world.merchant.id,
      status: 'rejected',
      dispatchState: 'done',
    });
    await world.db
      .insert(s.supplierApiLogs)
      .values({ supplierId: called, orderId: order.id, action: 'placeimeiorder' });
    expect((await staff.delete(`/admin/suppliers/${called}`)).body).toMatchObject({ code: 'SUPPLIER_IN_USE' });
    expect((await staff.delete('/admin/suppliers/999999')).status).toBe(404);
  });
});

describe('POST /admin/suppliers/:id/test', () => {
  it('calls accountinfo, saves the balance and logs the call with no order (ok true)', async () => {
    fake.credit = '987.65';
    const { id } = await createSupplier();
    const res = await staff.post(`/admin/suppliers/${id}/test`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      httpStatus: 200,
      accountName: fake.mail,
      balance: '987.6500',
      message: expect.stringContaining('987.6500'),
    });
    expect(res.body.durationMs).toBeGreaterThanOrEqual(0);
    const [row] = await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, id));
    expect(row).toMatchObject({ balance: '987.6500' });
    expect(row!.balanceCheckedAt).not.toBeNull();
    expect(await logsOf(world.db, id)).toMatchObject([
      { action: 'accountinfo', orderId: null, httpStatus: 200, error: '', outcome: 'ok' },
    ]);
    expect((await auditOfEntity('supplier', id)).at(-1)).toMatchObject({
      action: 'tested connection to',
    });
  });

  it('answers ok false with a readable message when the supplier refuses the key or is down, never a problem', async () => {
    const { id } = await createSupplier({ apiKey: 'wrong-key-wrong' });
    const refused = await staff.post(`/admin/suppliers/${id}/test`);
    expect(refused.status).toBe(200);
    expect(refused.body).toMatchObject({ ok: false, message: 'Authentication Failed', httpStatus: 200 });
    expect((await staff.get(`/admin/suppliers/${id}`)).body.balanceCheckedAt).toBeNull();

    fake.forceHttp = 502;
    const down = await staff.post(`/admin/suppliers/${id}/test`);
    expect(down.body).toMatchObject({ ok: false, httpStatus: 502, message: expect.stringContaining('HTTP 502') });

    const unreachable = await createSupplier({ baseUrl: 'http://127.0.0.1:1' });
    const refusedConnection = await staff.post(`/admin/suppliers/${unreachable.id}/test`);
    expect(refusedConnection.body).toMatchObject({ ok: false, httpStatus: null, message: 'Connection failed' });
    expect((await logsOf(world.db, unreachable.id))[0]).toMatchObject({
      httpStatus: 0,
      outcome: 'error',
      error: 'Connection failed',
    });
    expect((await staff.post('/admin/suppliers/999999/test')).status).toBe(404);
  });

  it('answers a call to a rest supplier with a clear refusal', async () => {
    const { id } = await createSupplier({ driver: 'rest' });
    const res = await staff.post(`/admin/suppliers/${id}/test`);
    expect(res.body).toMatchObject({
      ok: false,
      message: expect.stringContaining('REST suppliers are not supported yet'),
    });
    expect(fake.calls).toHaveLength(0);
  });
});

describe('POST /admin/suppliers/:id/sync', () => {
  it('syncs the services and the balance through the worker, answers the counts and logs both calls with no order', async () => {
    const { id } = await createSupplier();
    const res = await staff.post(`/admin/suppliers/${id}/sync`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ services: 3, added: 3, changed: 0, removed: 0, balance: '1240.5000' });
    expect(res.body.balanceCheckedAt).toMatch(/Z$/);

    const rows = await world.db
      .select()
      .from(s.supplierServices)
      .where(eq(s.supplierServices.supplierId, id))
      .orderBy(s.supplierServices.remoteId);
    expect(rows.map((row) => [row.remoteId, row.name, row.credit, row.type, row.remoteGroup, row.isAvailable])).toEqual(
      [
        ['4411', 'AT&T USA Premier', '13.5000', 'IMEI', 'Carrier unlock', true],
        ['4412', 'Chimera 1 month', '19.8000', 'SERVER', 'Server tools', true],
        ['4413', 'Octoplus Credits x25', '2.5000', 'Credits', 'Credits', true],
      ],
    );
    const [supplier] = await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, id));
    expect(supplier).toMatchObject({ balance: '1240.5000' });
    expect(supplier!.balanceCheckedAt).not.toBeNull();
    expect(supplier!.pricesSyncedAt).not.toBeNull();
    const logs = await logsOf(world.db, id);
    expect(logs.map((log) => [log.action, log.orderId, log.outcome])).toEqual([
      ['imeiservicelist', null, 'ok'],
      ['accountinfo', null, 'ok'],
    ]);
    expect(logs[0]!.response).toEqual({ services: 3, skipped: 0 });
    expect((await auditOfEntity('supplier', id)).at(-1)).toMatchObject({
      action: 'synced services from',
    });
  });

  it('counts a changed price, a new service and a removed one, marks price_changed_at and recomputes the effective cost of linked services', async () => {
    const { id } = await createSupplier();
    await staff.post(`/admin/suppliers/${id}/sync`);
    const serviceId = await insertService(world.db, world.auto.categoryId, {
      name: 'Synced link service',
      cost: '10.0000',
      effectiveCost: '13.5000',
    });
    const [remote] = await world.db
      .select()
      .from(s.supplierServices)
      .where(and(eq(s.supplierServices.supplierId, id), eq(s.supplierServices.remoteId, '4411')));
    await world.db.insert(s.serviceSupplierLinks).values({ serviceId, supplierServiceId: remote!.id, priority: 1 });
    await world.db.update(s.suppliers).set({ creditRate: '1' }).where(eq(s.suppliers.id, id));

    fake.services = fake.services.filter((service) => service.id !== '4413');
    fake.services[0]!.credit = '15.2500';
    fake.services.push({
      id: '4414',
      group: 'Carrier unlock',
      type: 'IMEI',
      name: 'Vodafone UK',
      credit: '4.0000',
      time: '1 day',
    });
    const res = await staff.post(`/admin/suppliers/${id}/sync`);
    expect(res.body).toMatchObject({ services: 3, added: 1, changed: 1, removed: 1 });

    const rows = await world.db.select().from(s.supplierServices).where(eq(s.supplierServices.supplierId, id));
    const byRemote = new Map(rows.map((row) => [row.remoteId, row]));
    expect(byRemote.get('4411')).toMatchObject({ credit: '15.2500' });
    expect(byRemote.get('4411')!.priceChangedAt).not.toBeNull();
    expect(byRemote.get('4412')!.priceChangedAt).toBeNull();
    expect(byRemote.get('4413')).toMatchObject({ isAvailable: false });
    expect(byRemote.get('4414')).toMatchObject({ isAvailable: true, name: 'Vodafone UK' });

    // The supplier's new price is above the service cost: the effective cost (the price floor) follows it, and the old one is kept.
    const [service] = await world.db.select().from(s.services).where(eq(s.services.id, serviceId));
    expect(service).toMatchObject({ effectiveCost: '15.2500' });
    expect(service!.costWas).toBe('13.5000');
  });

  it('answers SUPPLIER_DISABLED for a disabled supplier and SUPPLIER_UNAVAILABLE when the supplier fails during the sync', async () => {
    const disabled = await createSupplier();
    await staff.patch(`/admin/suppliers/${disabled.id}`, { status: 'disabled' });
    const refused = await staff.post(`/admin/suppliers/${disabled.id}/sync`);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'SUPPLIER_DISABLED' });

    const paused = await createSupplier();
    await staff.patch(`/admin/suppliers/${paused.id}`, { status: 'paused' });
    expect((await staff.post(`/admin/suppliers/${paused.id}/sync`)).status).toBe(200);

    const down = await createSupplier();
    fake.forceHttp = 503;
    const failed = await staff.post(`/admin/suppliers/${down.id}/sync`);
    expect(failed.status).toBe(409);
    expect(failed.body).toMatchObject({ code: 'SUPPLIER_UNAVAILABLE', detail: expect.stringContaining('HTTP 503') });
    expect(
      await world.db.select().from(s.supplierServices).where(eq(s.supplierServices.supplierId, down.id)),
    ).toHaveLength(0);
    expect((await staff.post('/admin/suppliers/999999/sync')).status).toBe(404);
  });

  it('answers SUPPLIER_TIMEOUT when the job is still running after timeout + 5 s, and the job finishes in the background', async () => {
    const { id } = await createSupplier({ timeoutMs: 1000 });
    const queues = t.app.get(QueuesService, { strict: false });
    await queues.queue('supplier-sync').pause();
    try {
      const res = await staff.post(`/admin/suppliers/${id}/sync`);
      expect(res.status).toBe(504);
      expect(res.body).toMatchObject({
        code: 'SUPPLIER_TIMEOUT',
        detail: expect.stringContaining('continues in the background'),
      });
    } finally {
      await queues.queue('supplier-sync').resume();
    }
    // The job was queued and runs now.
    for (let waited = 0; waited < 8000; waited += 200) {
      const [row] = await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, id));
      if (row!.pricesSyncedAt !== null) break;
      await Bun.sleep(200);
    }
    expect((await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, id)))[0]!.pricesSyncedAt).not.toBeNull();
  });
});

describe("the supplier's services and the import", () => {
  let supplierId: number;
  let remoteByRemoteId: Map<string, number>;

  beforeAll(async () => {
    fake.reset();
    fake.services = [
      {
        id: 'a1',
        group: 'Carrier unlock',
        type: 'IMEI',
        name: 'Telstra Australia',
        credit: '10.0000',
        time: '1-2 hours',
      },
      { id: 'a2', group: '', type: 'SERVER', name: 'Server pack', credit: '6.0000', time: 'Instant' },
      { id: 'a3', group: 'Credits', type: 'Credits', name: 'Credit bundle', credit: '3.0000', time: '2 hours' },
      { id: 'a4', group: 'Carrier unlock', type: 'IMEI', name: 'Rogers Canada', credit: '8.0000', time: 'soon' },
    ];
    supplierId = (await createSupplier({ name: 'Import Source' })).id;
    await staff.post(`/admin/suppliers/${supplierId}/sync`);
    const rows = await world.db.select().from(s.supplierServices).where(eq(s.supplierServices.supplierId, supplierId));
    remoteByRemoteId = new Map(rows.map((row) => [row.remoteId, row.id]));
    // Server pack carries a custom field description.
    await world.db
      .update(s.supplierServices)
      .set({
        customFields: [{ fieldname: 'Account User', fieldtype: 'text', description: 'Account name', required: '1' }],
      })
      .where(eq(s.supplierServices.id, remoteByRemoteId.get('a2')!));
  });

  it('lists the synced services with imported and linkedServiceId, filters, searches and sorts them', async () => {
    const serviceId = await insertService(world.db, world.auto.categoryId, {
      name: 'Linked to a1',
      cost: '10.0000',
      effectiveCost: '10.0000',
    });
    await world.db
      .insert(s.serviceSupplierLinks)
      .values({ serviceId, supplierServiceId: remoteByRemoteId.get('a1')!, priority: 1 });
    const all = await staff.get(`/admin/suppliers/${supplierId}/services?_start=0&_end=50&_sort=name&_order=asc`);
    expect(all.status).toBe(200);
    expect(all.total).toBe(4);
    expect(all.body.map((row: { name: string }) => row.name)).toEqual([
      'Credit bundle',
      'Rogers Canada',
      'Server pack',
      'Telstra Australia',
    ]);
    expect(all.body.find((row: { remoteId: string }) => row.remoteId === 'a1')).toMatchObject({
      imported: true,
      linkedServiceId: serviceId,
      credit: '10.0000',
      time: '1-2 hours',
    });
    expect(all.body[0]).not.toHaveProperty('raw');
    expect((await staff.get(`/admin/suppliers/${supplierId}/services?imported=false`)).total).toBe(3);
    expect(
      (await staff.get(`/admin/suppliers/${supplierId}/services?q=canada`)).body.map(
        (row: { remoteId: string }) => row.remoteId,
      ),
    ).toEqual(['a4']);
    expect((await staff.get('/admin/suppliers/999999/services')).status).toBe(404);
  });

  it('narrows the list to one supplier group, a type or availability (feature 26, B215), alone and together', async () => {
    const remoteIds = (answer: { body: Array<{ remoteId: string }> }) => answer.body.map((row) => row.remoteId).sort();
    const base = `/admin/suppliers/${supplierId}/services?_start=0&_end=50`;

    const group = await staff.get(`${base}&remoteGroup=${encodeURIComponent('Carrier unlock')}`);
    expect(group.status).toBe(200);
    expect(group.total).toBe(2);
    expect(remoteIds(group)).toEqual(['a1', 'a4']);
    expect(group.body.every((row: { remoteGroup: string }) => row.remoteGroup === 'Carrier unlock')).toBe(true);

    const type = await staff.get(`${base}&type=IMEI`);
    expect(type.total).toBe(2);
    expect(remoteIds(type)).toEqual(['a1', 'a4']);
    // The match is exact, as the stored text is.
    expect((await staff.get(`${base}&type=imei`)).total).toBe(0);
    expect((await staff.get(`${base}&remoteGroup=Carrier`)).total).toBe(0);

    // A group is the pair: the same name under another type is another group.
    expect((await staff.get(`${base}&type=SERVER&remoteGroup=${encodeURIComponent('Carrier unlock')}`)).total).toBe(0);
    const together = await staff.get(
      `${base}&type=IMEI&remoteGroup=${encodeURIComponent('Carrier unlock')}&imported=false`,
    );
    expect(together.total).toBe(1);
    expect(remoteIds(together)).toEqual(['a4']);

    // An empty value is skipped, so the group without a name cannot be filtered.
    const empty = await staff.get(`${base}&remoteGroup=&type=SERVER`);
    expect(empty.total).toBe(1);
    expect(remoteIds(empty)).toEqual(['a2']);

    const gone = remoteByRemoteId.get('a3')!;
    await world.db.update(s.supplierServices).set({ isAvailable: false }).where(eq(s.supplierServices.id, gone));
    try {
      const unavailable = await staff.get(`${base}&isAvailable=false`);
      expect(unavailable.total).toBe(1);
      expect(remoteIds(unavailable)).toEqual(['a3']);
      expect((await staff.get(`${base}&isAvailable=true`)).total).toBe(3);
      expect((await staff.get(`${base}&isAvailable=false&type=IMEI`)).total).toBe(0);
    } finally {
      await world.db.update(s.supplierServices).set({ isAvailable: true }).where(eq(s.supplierServices.id, gone));
    }

    // Only exact values are allowed on the two text filters.
    const range = await staff.get(`${base}&remoteGroup_like=Carrier`);
    expect(range.status).toBe(422);
  });

  it('previews: new, matching and changed with the previous cost and the price a new service starts at (its cost)', async () => {
    const [linked] = await world.db.select().from(s.services).where(eq(s.services.name, 'Linked to a1'));
    const matching = await staff.post(`/admin/suppliers/${supplierId}/import/preview`, {
      supplierServiceIds: [remoteByRemoteId.get('a1')!],
    });
    expect(matching.body.items).toEqual([
      {
        supplierServiceId: remoteByRemoteId.get('a1'),
        name: 'Telstra Australia',
        type: 'IMEI',
        state: 'matching',
        serviceId: linked!.id,
        serviceName: 'Linked to a1',
        cost: '10.0000',
        previousCost: null,
        suggestedPrice: null,
        minQty: 1,
        maxQty: 1,
        qtyOptions: [],
        quantityDiffers: false,
      },
    ]);
    await world.db.update(s.services).set({ cost: '9.0000' }).where(eq(s.services.id, linked!.id));
    const preview = await staff.post(`/admin/suppliers/${supplierId}/import/preview`, {
      supplierServiceIds: [remoteByRemoteId.get('a1')!, remoteByRemoteId.get('a4')!],
    });
    expect(preview.status).toBe(200);
    expect(preview.body.items[0]).toMatchObject({
      state: 'changed',
      cost: '10.0000',
      previousCost: '9.0000',
      suggestedPrice: '10.0000',
    });
    expect(preview.body.items[1]).toMatchObject({
      state: 'new',
      serviceId: null,
      cost: '8.0000',
      previousCost: null,
      suggestedPrice: '8.0000',
    });
    expect((await staff.post(`/admin/suppliers/${supplierId}/import/preview`, { supplierServiceIds: [] })).status).toBe(
      422,
    );
    await world.db.update(s.services).set({ cost: '10.0000' }).where(eq(s.services.id, linked!.id));
  });

  it('imports a new item as a service with the defaults, a category, its cost as the price, the SLA, a link and its custom fields', async () => {
    const res = await staff.post(`/admin/suppliers/${supplierId}/import`, {
      supplierServiceIds: [remoteByRemoteId.get('a2')!, remoteByRemoteId.get('a4')!],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ created: 2, updated: 0, unchanged: 0, createdServiceIds: expect.any(Array) });

    const [server] = await world.db
      .select()
      .from(s.services)
      .where(eq(s.services.code, `IMP-${remoteByRemoteId.get('a2')}`));
    expect(server).toMatchObject({
      name: 'Server pack',
      type: 'server',
      status: 'active',
      fulfillment: 'auto',
      priceMode: 'fixed',
      duplicateRule: 'block_open',
      cost: '6.0000',
      effectiveCost: '6.0000',
      basePrice: '6.0000',
      slaMinutes: 5,
      deliveryTime: 'Instant',
    });
    const [category] = await world.db
      .select()
      .from(s.serviceCategories)
      .where(eq(s.serviceCategories.id, server!.categoryId!));
    expect(category).toMatchObject({ name: 'Imported', type: 'server' });
    const [imei] = await world.db
      .select()
      .from(s.services)
      .where(eq(s.services.code, `IMP-${remoteByRemoteId.get('a4')}`));
    const [imeiCategory] = await world.db
      .select()
      .from(s.serviceCategories)
      .where(eq(s.serviceCategories.id, imei!.categoryId!));
    expect(imeiCategory).toMatchObject({ name: 'Carrier unlock', type: 'imei' });
    // 'soon' cannot be read: the setting's default of 1440 minutes.
    expect(imei).toMatchObject({ slaMinutes: 1440, basePrice: '8.0000' });
    // Decision 060: the two services this call created, in creation order (ids grow with each insert).
    expect(res.body.createdServiceIds).toEqual([server!.id, imei!.id].sort((a, b) => a - b));
    const [link] = await world.db
      .select()
      .from(s.serviceSupplierLinks)
      .where(eq(s.serviceSupplierLinks.serviceId, server!.id));
    expect(link).toMatchObject({ priority: 1, isActive: true, supplierServiceId: remoteByRemoteId.get('a2') });
    const fields = await world.db.select().from(s.serviceFields).where(eq(s.serviceFields.serviceId, server!.id));
    expect(fields).toMatchObject([
      {
        key: 'account_user',
        label: 'Account name',
        fieldType: 'text',
        required: true,
        supplierKey: 'Account User',
        isMainInput: false,
      },
    ]);
    expect((await auditOfEntity('supplier', supplierId)).at(-1)).toMatchObject({ action: 'imported services from' });
    // Imported again: both match now.
    expect(
      (await staff.post(`/admin/suppliers/${supplierId}/import`, { supplierServiceIds: [remoteByRemoteId.get('a2')!] }))
        .body,
    ).toEqual({ created: 0, updated: 0, unchanged: 1, createdServiceIds: [] });
  });

  it('takes the next free code on a collision', async () => {
    const code = `IMP-${remoteByRemoteId.get('a3')}`;
    await world.db
      .update(s.supplierServices)
      .set({ type: 'FILE' })
      .where(eq(s.supplierServices.id, remoteByRemoteId.get('a3')!));
    await insertService(world.db, world.auto.categoryId, { name: 'Squatter', code: code.toLowerCase() });
    const res = await staff.post(`/admin/suppliers/${supplierId}/import`, {
      supplierServiceIds: [remoteByRemoteId.get('a3')!],
    });
    expect(res.body.created).toBe(1);
    expect(
      await world.db
        .select()
        .from(s.services)
        .where(eq(s.services.code, `${code}-2`)),
    ).toHaveLength(1);
  });

  it('updates the cost of a linked service whose supplier price changed, never its price, and adds an archived one again as new (decision 084)', async () => {
    const [linked] = await world.db.select().from(s.services).where(eq(s.services.name, 'Linked to a1'));
    await world.db
      .update(s.services)
      .set({ cost: '9.0000', effectiveCost: '10.0000', basePrice: '12.0000' })
      .where(eq(s.services.id, linked!.id));
    const res = await staff.post(`/admin/suppliers/${supplierId}/import`, {
      supplierServiceIds: [remoteByRemoteId.get('a1')!],
    });
    expect(res.body).toEqual({ created: 0, updated: 1, unchanged: 0, createdServiceIds: [] });
    expect((await world.db.select().from(s.services).where(eq(s.services.id, linked!.id)))[0]).toMatchObject({
      cost: '10.0000',
      basePrice: '12.0000',
    });

    await world.db
      .update(s.services)
      .set({ cost: '9.0000', status: 'disabled', archivedAt: new Date() })
      .where(eq(s.services.id, linked!.id));
    const again = (
      await staff.post(`/admin/suppliers/${supplierId}/import`, { supplierServiceIds: [remoteByRemoteId.get('a1')!] })
    ).body;
    expect(again).toMatchObject({ created: 1, updated: 0, unchanged: 0 });
    // The archived service is left as it was, with its link (its orders keep their history); the new service has a link of its own.
    expect((await world.db.select().from(s.services).where(eq(s.services.id, linked!.id)))[0]).toMatchObject({
      cost: '9.0000',
    });
    const fresh = again.createdServiceIds[0] as number;
    expect(fresh).not.toBe(linked!.id);
    const links = await world.db
      .select()
      .from(s.serviceSupplierLinks)
      .where(eq(s.serviceSupplierLinks.supplierServiceId, remoteByRemoteId.get('a1')!));
    expect(links.map((link) => link.serviceId).sort((a, b) => a - b)).toEqual(
      [linked!.id, fresh].sort((a, b) => a - b),
    );
    // A second import finds the new live service: nothing more is created.
    expect(
      (await staff.post(`/admin/suppliers/${supplierId}/import`, { supplierServiceIds: [remoteByRemoteId.get('a1')!] }))
        .body,
    ).toMatchObject({ created: 0 });
  });

  it('answers createdServiceIds: the services this call created, in creation order, never the updated or unchanged ones (decision 060)', async () => {
    fake.services = [
      {
        id: 'a1',
        group: 'Carrier unlock',
        type: 'IMEI',
        name: 'Telstra Australia',
        credit: '10.0000',
        time: '1-2 hours',
      },
      { id: 'a2', group: '', type: 'SERVER', name: 'Server pack', credit: '6.0000', time: 'Instant' },
      { id: 'a4', group: 'Carrier unlock', type: 'IMEI', name: 'Rogers Canada', credit: '8.0000', time: 'soon' },
    ];
    const other = (await createSupplier({ name: 'Second import source' })).id;
    await staff.post(`/admin/suppliers/${other}/sync`);
    const rows = await world.db.select().from(s.supplierServices).where(eq(s.supplierServices.supplierId, other));
    const remote = new Map(rows.map((row) => [row.remoteId, row.id]));
    const serviceOf = async (remoteId: string) =>
      (
        await world.db
          .select({ serviceId: s.serviceSupplierLinks.serviceId })
          .from(s.serviceSupplierLinks)
          .where(eq(s.serviceSupplierLinks.supplierServiceId, remote.get(remoteId)!))
      )[0]!.serviceId;

    const first = await staff.post(`/admin/suppliers/${other}/import`, {
      supplierServiceIds: [remote.get('a4')!, remote.get('a2')!],
    });
    expect(first.status).toBe(200);
    const made = [await serviceOf('a2'), await serviceOf('a4')].sort((a, b) => a - b);
    expect(first.body).toEqual({ created: 2, updated: 0, unchanged: 0, createdServiceIds: made });

    // a1 is new, a2 matches now and a4's price moved at the supplier (synced again): only a1 is created by this call.
    fake.services = fake.services.map((entry) => (entry.id === 'a4' ? { ...entry, credit: '9.0000' } : entry));
    await staff.post(`/admin/suppliers/${other}/sync`);
    const second = await staff.post(`/admin/suppliers/${other}/import`, {
      supplierServiceIds: [remote.get('a1')!, remote.get('a2')!, remote.get('a4')!],
    });
    expect(second.body).toEqual({ created: 1, updated: 1, unchanged: 1, createdServiceIds: [await serviceOf('a1')] });
  });

  it('refuses the whole import when an item has a type that is not imei, server, remote or file (422 on supplierServiceIds)', async () => {
    const credits = remoteByRemoteId.get('a3')!;
    await world.db.update(s.supplierServices).set({ type: 'Credits' }).where(eq(s.supplierServices.id, credits));
    await world.db
      .update(s.serviceSupplierLinks)
      .set({ isActive: false })
      .where(eq(s.serviceSupplierLinks.supplierServiceId, credits));
    await world.db.delete(s.serviceSupplierLinks).where(eq(s.serviceSupplierLinks.supplierServiceId, credits));
    const before = await world.db.select().from(s.services);
    const res = await staff.post(`/admin/suppliers/${supplierId}/import`, {
      supplierServiceIds: [credits, remoteByRemoteId.get('a4')!],
    });
    expect(res.status).toBe(422);
    expect(res.body.errors[0]).toMatchObject({
      field: 'supplierServiceIds',
      message: expect.stringContaining('Credit bundle'),
    });
    expect(await world.db.select().from(s.services)).toHaveLength(before.length);
    // An id of another supplier is ignored; nothing of this supplier means 422.
    const other = await createSupplier();
    const foreign = await staff.post(`/admin/suppliers/${other.id}/import`, {
      supplierServiceIds: [remoteByRemoteId.get('a1')!],
    });
    expect(foreign.status).toBe(422);
    expect((await staff.post('/admin/suppliers/999999/import', { supplierServiceIds: [1] })).status).toBe(404);
  });
});

describe("the supplier's quantity rule (feature 25)", () => {
  let supplierId: number;
  let remote: Map<string, number>;
  const entry = (id: string, extra: Partial<(typeof fake.services)[number]> = {}) => ({
    id,
    group: 'Bulk',
    type: 'IMEI',
    name: `Bulk ${id}`,
    credit: '5.0000',
    time: '1-2 hours',
    ...extra,
  });
  const serviceOf = async (remoteId: string) =>
    (
      await world.db
        .select()
        .from(s.services)
        .where(eq(s.services.code, `IMP-${remote.get(remoteId)}`))
    )[0]!;
  const preview = async (...remoteIds: string[]) =>
    (
      await staff.post(`/admin/suppliers/${supplierId}/import/preview`, {
        supplierServiceIds: remoteIds.map((id) => remote.get(id)!),
      })
    ).body.items;
  const importIds = async (...remoteIds: string[]) =>
    (
      await staff.post(`/admin/suppliers/${supplierId}/import`, {
        supplierServiceIds: remoteIds.map((id) => remote.get(id)!),
      })
    ).body;
  const sync = async () => {
    expect((await staff.post(`/admin/suppliers/${supplierId}/sync`)).status).toBe(200);
    const rows = await world.db.select().from(s.supplierServices).where(eq(s.supplierServices.supplierId, supplierId));
    remote = new Map(rows.map((row) => [row.remoteId, row.id]));
  };

  beforeEach(async () => {
    fake.services = [
      entry('q1', { qnt: '1', minQnt: '2', maxQnt: '50' }),
      entry('q2', { qnt: 1, qntOptions: '25, 5;10' }),
      entry('q3', { qnt: '1', minQnt: 'abc', maxQnt: '-3', qntOptions: 'x,0' }),
      entry('q4'),
    ];
    supplierId = (await createSupplier({ name: `Quantity Source ${(counter += 1)}` })).id;
    await sync();
  });

  it('keeps the four fields of a synced entry in raw', async () => {
    const [row] = await world.db
      .select()
      .from(s.supplierServices)
      .where(eq(s.supplierServices.id, remote.get('q1')!));
    expect(row!.raw).toMatchObject({ QNT: '1', MINQNT: '2', MAXQNT: '50' });
    const [packs] = await world.db
      .select()
      .from(s.supplierServices)
      .where(eq(s.supplierServices.id, remote.get('q2')!));
    expect(packs!.raw).toMatchObject({ QNT: 1, QNTOPTIONS: '25, 5;10' });
  });

  it('previews the supplier rule of each item, as the service would get it, with quantityDiffers false for new items', async () => {
    const items = await preview('q1', 'q2', 'q3', 'q4');
    expect(
      items.map((item: Record<string, unknown>) => [item.minQty, item.maxQty, item.qtyOptions, item.quantityDiffers]),
    ).toEqual([
      [2, 50, [], false],
      [5, 25, [5, 10, 25], false],
      [1, 1, [], false],
      [1, 1, [], false],
    ]);
  });

  it('imports the range and the packs (smallest and largest derived), garbage as one per order, and counts them in the audit', async () => {
    const imported = await importIds('q1', 'q2', 'q3', 'q4');
    const created = await Promise.all(['q1', 'q2', 'q3', 'q4'].map(async (id) => (await serviceOf(id)).id));
    expect(imported).toEqual({
      created: 4,
      updated: 0,
      unchanged: 0,
      createdServiceIds: created.sort((a, b) => a - b),
    });
    expect(await serviceOf('q1')).toMatchObject({ minQty: 2, maxQty: 50, qtyOptions: [] });
    expect(await serviceOf('q2')).toMatchObject({ minQty: 5, maxQty: 25, qtyOptions: [5, 10, 25] });
    expect(await serviceOf('q3')).toMatchObject({ minQty: 1, maxQty: 1, qtyOptions: [] });
    expect(await serviceOf('q4')).toMatchObject({ minQty: 1, maxQty: 1, qtyOptions: [] });
    const audit = (await auditOfEntity('supplier', supplierId)).at(-1)!;
    expect(audit).toMatchObject({ action: 'imported services from', actorId: staff.staffId });
    expect(audit.after).toEqual({ created: 4, updated: 0, unchanged: 0, createdWithQuantity: 2 });
  });

  it('never applies a supplier rule after creation: staff edits win over a new sync and a second import', async () => {
    await importIds('q1', 'q2');
    const q1 = await serviceOf('q1');
    // Staff change the rule of q1 (a range 1..10).
    expect((await staff.patch(`/admin/services/${q1.id}`, { minQty: 1, maxQty: 10 })).status).toBe(200);

    // The supplier changes its rules and its price, and the services are synced again.
    fake.services = [
      entry('q1', { qnt: '1', minQnt: '3', maxQnt: '99', credit: '7.0000' }),
      entry('q2', { qnt: '1', qntOptions: '100,200' }),
      entry('q3'),
      entry('q4'),
    ];
    await sync();
    const [raw] = await world.db
      .select()
      .from(s.supplierServices)
      .where(eq(s.supplierServices.id, remote.get('q1')!));
    expect(raw!.raw).toMatchObject({ MINQNT: '3', MAXQNT: '99' });

    const items = await preview('q1', 'q2');
    expect(items[0]).toMatchObject({ state: 'changed', minQty: 3, maxQty: 99, qtyOptions: [], quantityDiffers: true });
    expect(items[1]).toMatchObject({
      state: 'matching',
      minQty: 100,
      maxQty: 200,
      qtyOptions: [100, 200],
      quantityDiffers: true,
    });

    // A second import updates the cost of q1 and nothing else.
    expect(await importIds('q1', 'q2')).toEqual({ created: 0, updated: 1, unchanged: 1, createdServiceIds: [] });
    expect(await serviceOf('q1')).toMatchObject({ cost: '7.0000', minQty: 1, maxQty: 10, qtyOptions: [] });
    expect(await serviceOf('q2')).toMatchObject({ minQty: 5, maxQty: 25, qtyOptions: [5, 10, 25] });
    const audit = (await auditOfEntity('supplier', supplierId)).at(-1)!;
    expect(audit.after).toEqual({ created: 0, updated: 1, unchanged: 1, createdWithQuantity: 0 });
  });

  it('says quantityDiffers false when the service already sells the supplier rule, and an archived link is new again', async () => {
    await importIds('q1', 'q4');
    expect((await preview('q1', 'q4')).map((item: { quantityDiffers: boolean }) => item.quantityDiffers)).toEqual([
      false,
      false,
    ]);
    const q4 = await serviceOf('q4');
    await world.db
      .update(s.services)
      .set({ status: 'disabled', archivedAt: new Date() })
      .where(eq(s.services.id, q4.id));
    fake.services = [entry('q1', { qnt: '1', minQnt: '2', maxQnt: '50' }), entry('q4', { qnt: '1', maxQnt: '9' })];
    await sync();
    const [archived] = await preview('q4');
    expect(archived).toMatchObject({ state: 'new', maxQty: 9, quantityDiffers: false });
  });
});

describe('PUT /admin/services/:id/supplier-links', () => {
  it('replaces the chain: renumbers 1..n, answers the steps with names, recomputes the effective cost and audits', async () => {
    const supplierA = await insertFakeSupplier(world.db, encryption, fake, { name: 'Link Alpha' });
    const supplierB = await insertFakeSupplier(world.db, encryption, fake, { name: 'Link Beta' });
    const serviceId = await insertService(world.db, world.auto.categoryId, {
      name: 'Link target',
      cost: '5.0000',
      effectiveCost: '5.0000',
    });
    const a = await linkService(world.db, serviceId, supplierA, {
      remoteId: 'x1',
      credit: '7.0000',
      name: 'Alpha remote',
    });
    const b = await linkService(world.db, serviceId, supplierB, {
      remoteId: 'x2',
      credit: '9.0000',
      name: 'Beta remote',
      priority: 5,
    });
    // The links exist already; a new chain puts Beta first.
    const res = await staff.put(`/admin/services/${serviceId}/supplier-links`, {
      links: [
        { supplierServiceId: a.supplierServiceId, priority: 2 },
        { supplierServiceId: b.supplierServiceId, priority: 1 },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        priority: 1,
        supplierId: supplierB,
        supplierName: 'Link Beta',
        supplierServiceId: b.supplierServiceId,
        supplierServiceName: 'Beta remote',
      },
      {
        priority: 2,
        supplierId: supplierA,
        supplierName: 'Link Alpha',
        supplierServiceId: a.supplierServiceId,
        supplierServiceName: 'Alpha remote',
      },
    ]);
    // The first link costs 9.00: that is the new effective cost (the floor of the prices).
    expect((await world.db.select().from(s.services).where(eq(s.services.id, serviceId)))[0]).toMatchObject({
      effectiveCost: '9.0000',
    });
    // Filter by the entity type too: a supplier can have the same numeric id as the service, and its audit rows are not this one.
    const serviceAudit = await auditOfEntity('service', serviceId);
    expect(serviceAudit.at(-1)).toMatchObject({
      action: 'changed supplier links of',
      entityType: 'service',
    });
  });

  it('keeps the field map of a link that stays, and unlinks with []', async () => {
    const supplierId = await insertFakeSupplier(world.db, encryption, fake);
    const serviceId = await insertService(world.db, world.auto.categoryId, { name: 'Unlink target' });
    const link = await linkService(world.db, serviceId, supplierId, {
      remoteId: 'y1',
      fieldMap: { username: 'AccountUser' },
    });
    expect(
      (
        await staff.put(`/admin/services/${serviceId}/supplier-links`, {
          links: [{ supplierServiceId: link.supplierServiceId, priority: 1 }],
        })
      ).status,
    ).toBe(200);
    expect(
      (await world.db.select().from(s.serviceSupplierLinks).where(eq(s.serviceSupplierLinks.serviceId, serviceId)))[0],
    ).toMatchObject({ fieldMap: { username: 'AccountUser' }, priority: 1 });
    const cleared = await staff.put(`/admin/services/${serviceId}/supplier-links`, { links: [] });
    expect(cleared.body).toEqual([]);
    expect(
      await world.db.select().from(s.serviceSupplierLinks).where(eq(s.serviceSupplierLinks.serviceId, serviceId)),
    ).toHaveLength(0);
  });

  it('refuses an unknown or repeated supplier service (422 on links), an unknown service (404) and a missing permission', async () => {
    const supplierId = await insertFakeSupplier(world.db, encryption, fake);
    const serviceId = await insertService(world.db, world.auto.categoryId, { name: 'Refusal target' });
    const link = await linkService(world.db, serviceId, supplierId, { remoteId: 'z1' });
    const unknown = await staff.put(`/admin/services/${serviceId}/supplier-links`, {
      links: [{ supplierServiceId: 999_999, priority: 1 }],
    });
    expect(unknown.status).toBe(422);
    expect(unknown.body.errors[0]).toMatchObject({ field: 'links' });
    const repeated = await staff.put(`/admin/services/${serviceId}/supplier-links`, {
      links: [
        { supplierServiceId: link.supplierServiceId, priority: 1 },
        { supplierServiceId: link.supplierServiceId, priority: 2 },
      ],
    });
    expect(repeated.status).toBe(422);
    expect((await staff.put('/admin/services/999999/supplier-links', { links: [] })).status).toBe(404);
    const reader = await adminWith(t, ['catalog:read']);
    expect((await reader.put(`/admin/services/${serviceId}/supplier-links`, { links: [] })).status).toBe(403);
  });
});

describe('GET /admin/services/:id/supplier-links (decision 060)', () => {
  it('reads every link in priority order, switched-off ones too, as the PUT answers it', async () => {
    const supplierA = await insertFakeSupplier(world.db, encryption, fake, { name: 'Chain Alpha' });
    const supplierB = await insertFakeSupplier(world.db, encryption, fake, { name: 'Chain Beta' });
    const serviceId = await insertService(world.db, world.auto.categoryId, { name: 'Chain target' });
    const a = await linkService(world.db, serviceId, supplierA, { remoteId: 'c1', name: 'Alpha remote', priority: 2 });
    const b = await linkService(world.db, serviceId, supplierB, {
      remoteId: 'c2',
      name: 'Beta remote',
      priority: 1,
      isActive: false,
    });
    const reader = await adminWith(t, ['catalog:read']);
    const res = await reader.get(`/admin/services/${serviceId}/supplier-links`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        priority: 1,
        supplierId: supplierB,
        supplierName: 'Chain Beta',
        supplierServiceId: b.supplierServiceId,
        supplierServiceName: 'Beta remote',
      },
      {
        priority: 2,
        supplierId: supplierA,
        supplierName: 'Chain Alpha',
        supplierServiceId: a.supplierServiceId,
        supplierServiceName: 'Alpha remote',
      },
    ]);
    // After a replace, the read equals what the PUT answered.
    const saved = await staff.put(`/admin/services/${serviceId}/supplier-links`, {
      links: [{ supplierServiceId: a.supplierServiceId, priority: 1 }],
    });
    expect(saved.status).toBe(200);
    expect((await reader.get(`/admin/services/${serviceId}/supplier-links`)).body).toEqual(saved.body);
  });

  it('answers [] for a service with no link, 404 for an unknown or archived one, and needs catalog:read', async () => {
    const unlinked = await insertService(world.db, world.auto.categoryId, { name: 'Chain none' });
    const archived = await insertService(world.db, world.auto.categoryId, {
      name: 'Chain archived',
      status: 'disabled',
      archivedAt: new Date(),
    });
    const reader = await adminWith(t, ['catalog:read']);
    const empty = await reader.get(`/admin/services/${unlinked}/supplier-links`);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual([]);
    expect((await reader.get(`/admin/services/${archived}/supplier-links`)).status).toBe(404);
    const unknown = await reader.get('/admin/services/999999/supplier-links');
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('NOT_FOUND');
    const outsider = await adminWith(t, ['suppliers:read']);
    expect((await outsider.get(`/admin/services/${unlinked}/supplier-links`)).status).toBe(403);
  });
});

describe('GET /admin/supplier-api-logs', () => {
  it('lists calls newest first without bodies, filters by supplier, order, action and outcome, and shows a call with masked bodies', async () => {
    const supplierId = await insertFakeSupplier(world.db, encryption, fake, { name: 'Log Supplier' });
    const serviceId = await insertService(world.db, world.auto.categoryId, { name: 'Log service' });
    const order = await insertOrderRow(world.db, { serviceId, accountId: world.merchant.id });
    const [first, second] = await world.db
      .insert(s.supplierApiLogs)
      .values([
        {
          supplierId,
          orderId: order.id,
          action: 'placeimeiorder',
          request: { action: 'placeimeiorder', apiaccesskey: '••••••••' },
          response: { SUCCESS: [{ REFERENCEID: '1' }] },
          httpStatus: 200,
          durationMs: 640,
        },
        {
          supplierId,
          orderId: null,
          action: 'accountinfo',
          request: null,
          response: null,
          httpStatus: 0,
          durationMs: 1500,
          error: 'Timed out after 1500 ms',
          outcome: 'timeout',
        },
      ])
      .returning();
    const list = await staff.get(`/admin/supplier-api-logs?supplierId=${supplierId}`);
    expect(list.status).toBe(200);
    expect(list.total).toBe(2);
    expect(list.body.map((row: { id: number }) => row.id)).toEqual([second!.id, first!.id]);
    expect(list.body[0]).toEqual({
      id: second!.id,
      supplierId,
      orderId: null,
      action: 'accountinfo',
      httpStatus: 0,
      durationMs: 1500,
      error: 'Timed out after 1500 ms',
      createdAt: expect.stringMatching(/Z$/),
    });
    expect(list.body[0]).not.toHaveProperty('request');
    expect((await staff.get(`/admin/supplier-api-logs?supplierId=${supplierId}&outcome=timeout`)).total).toBe(1);
    expect((await staff.get(`/admin/supplier-api-logs?orderId=${order.id}`)).body[0].id).toBe(first!.id);
    expect((await staff.get(`/admin/supplier-api-logs?supplierId=${supplierId}&action=placeimeiorder`)).total).toBe(1);

    const detail = await staff.get(`/admin/supplier-api-logs/${first!.id}`);
    expect(detail.body).toMatchObject({
      id: first!.id,
      orderId: order.id,
      request: { apiaccesskey: '••••••••' },
      response: { SUCCESS: [{ REFERENCEID: '1' }] },
    });
    // No body at all is `{}` on the wire, never null.
    expect((await staff.get(`/admin/supplier-api-logs/${second!.id}`)).body).toMatchObject({
      request: {},
      response: {},
    });
    expect((await staff.get('/admin/supplier-api-logs/999999')).status).toBe(404);
  });

  it('needs suppliers:read', async () => {
    const nobody = await adminWith(t, ['orders:read']);
    expect((await nobody.get('/admin/supplier-api-logs')).status).toBe(403);
    expect((await nobody.get('/admin/suppliers')).status).toBe(403);
  });
});

describe('a saved key stays where it was saved (decision 051)', () => {
  const second = new FakeDhruSupplier('other-user', 'other-fake-key-0001');
  afterAll(() => second.stop());
  beforeEach(() => second.reset());

  /** The columns of a supplier a refused change must leave alone. */
  const stored = async (id: number) => {
    const [row] = await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, id));
    return {
      baseUrl: row!.baseUrl,
      username: row!.username,
      driver: row!.driver,
      apiKeyEnc: row!.apiKeyEnc,
      apiKeyHint: row!.apiKeyHint,
    };
  };

  it('keeps a saved key where it was saved: another origin, username or driver without the key is 422 on apiKey and changes nothing', async () => {
    const { id } = await createSupplier();
    const before = await stored(id);
    const auditBefore = (await auditOfEntity('supplier', id)).length;
    for (const change of [
      { baseUrl: 'https://other.example' },
      { baseUrl: fake.url.replace('127.0.0.1', 'localhost') },
      { username: 'someone-else' },
      { driver: 'rest' },
    ]) {
      const res = await staff.patch(`/admin/suppliers/${id}`, change);
      expect(res.status, JSON.stringify(change)).toBe(422);
      expect(res.body.errors[0]).toEqual({ field: 'apiKey', code: 'required', message: KEY_AGAIN_MESSAGE });
      expect(await stored(id)).toEqual(before);
    }
    expect(await auditOfEntity('supplier', id)).toHaveLength(auditBefore);
  });

  it('never sends a saved key to an address it was not saved for', async () => {
    const { id } = await createSupplier();
    const moved = await staff.patch(`/admin/suppliers/${id}`, { baseUrl: second.url });
    expect(moved.status).toBe(422);
    const tested = await staff.post(`/admin/suppliers/${id}/test`);
    expect(tested.body).toMatchObject({ ok: true });
    expect(fake.callsOf('accountinfo')).toHaveLength(1);
    expect(fake.callsOf('accountinfo')[0]!.apiKey).toBe(fake.apiKey);
    expect(second.calls).toHaveLength(0);
  });

  it('accepts a new path on the same origin, a status or limit change and a move that carries the key', async () => {
    const { id } = await createSupplier();
    expect((await staff.patch(`/admin/suppliers/${id}`, { baseUrl: `${fake.url}/api/index.php` })).status).toBe(200);
    expect((await staff.patch(`/admin/suppliers/${id}`, { status: 'paused' })).status).toBe(200);
    expect((await staff.patch(`/admin/suppliers/${id}`, { maxConcurrency: 2, name: 'Renamed supplier' })).status).toBe(
      200,
    );
    const moved = await staff.patch(`/admin/suppliers/${id}`, {
      baseUrl: second.url,
      apiKey: 'second-supplier-key-01',
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ baseUrl: second.url, apiKeyHint: '••••01' });

    // Without a stored key there is nothing to bind: the supplier may move without one.
    const keyless = await insertFakeSupplier(world.db, encryption, fake, { apiKeyEnc: null, apiKeyHint: null });
    const free = await staff.patch(`/admin/suppliers/${keyless}`, { baseUrl: second.url, username: 'x' });
    expect(free.status).toBe(200);
    expect(free.body).toMatchObject({ baseUrl: second.url, username: 'x', apiKeyHint: null });
  });

  it("shows a hint without the key's first characters, in the answer and the audit row", async () => {
    const created = await staff.post('/admin/suppliers', newBody());
    expect(created.body.apiKeyHint).toBe('••••01');
    expect((await staff.get(`/admin/suppliers/${created.body.id}`)).body.apiKeyHint).toBe('••••01');
    const audit = (await auditOfEntity('supplier', created.body.id)).at(-1)!;
    expect((audit.after as { apiKeyHint: string }).apiKeyHint).toBe('••••01');
    expect(JSON.stringify(audit)).not.toContain(fake.apiKey.slice(0, 5));

    const short = await staff.post('/admin/suppliers', newBody({ apiKey: 'short-key' }));
    expect(short.body.apiKeyHint).toBe('••••');
    expect(JSON.stringify((await auditOfEntity('supplier', short.body.id)).at(-1))).not.toContain('short');
  });

  it('masks the hints stored before (migration)', async () => {
    const old = await insertFakeSupplier(world.db, encryption, fake, { apiKeyHint: 'abcde' });
    const none = await insertFakeSupplier(world.db, encryption, fake, { apiKeyHint: null });
    const statement = migrationStatements('_supplier_safety.sql').find((text) =>
      text.startsWith('UPDATE "suppliers"'),
    )!;
    expect(statement).toBeDefined();
    await world.db.execute(sql.raw(statement));
    const rows = await world.db
      .select()
      .from(s.suppliers)
      .where(inArray(s.suppliers.id, [old, none]));
    const hints = Object.fromEntries(rows.map((row) => [row.id, row.apiKeyHint]));
    expect(hints).toEqual({ [old]: '••••', [none]: null });
  });
});

describe('what a sync does with answers it cannot use (decision 051)', () => {
  it('syncs past prices and a balance out of range: the bad services are left out and counted, the balance is kept', async () => {
    const { id } = await createSupplier();
    expect((await staff.post(`/admin/suppliers/${id}/sync`)).body).toMatchObject({ balance: '1240.5000' });

    fake.services.push(
      {
        id: '5001',
        group: 'Carrier unlock',
        type: 'IMEI',
        name: 'Huge price',
        credit: '100000000000000000000',
        time: '1 day',
      },
      { id: '5002', group: 'Carrier unlock', type: 'IMEI', name: 'Negative price', credit: '-5', time: '1 day' },
      { id: '5003', group: 'Carrier unlock', type: 'IMEI', name: 'Bad\u0000 name', credit: '3', time: '1 day' },
    );
    fake.credit = '100000000000000000000';
    const res = await staff.post(`/admin/suppliers/${id}/sync`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ balance: '1240.5000' });

    const rows = await world.db.select().from(s.supplierServices).where(eq(s.supplierServices.supplierId, id));
    const available = rows.filter((row) => row.isAvailable).map((row) => row.remoteId);
    expect(available).not.toContain('5001');
    expect(available).not.toContain('5002');
    expect(rows.find((row) => row.remoteId === '5003')).toMatchObject({ name: 'Bad name', isAvailable: true });
    const audit = (await auditOfEntity('supplier', id)).at(-1)!;
    expect(audit.after).toMatchObject({ skipped: 2, balanceSkipped: true });
    const listLog = (await logsOf(world.db, id)).filter((log) => log.action === 'imeiservicelist').at(-1)!;
    expect(listLog.response).toEqual({ services: 4, skipped: 2 });
    const [supplier] = await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, id));
    expect(supplier!.balance).toBe('1240.5000');
  });

  it('marks a stored service unavailable when its price turns unreadable, and available again with a usable price', async () => {
    const { id } = await createSupplier();
    await staff.post(`/admin/suppliers/${id}/sync`);
    fake.services[0]!.credit = '-1';
    expect((await staff.post(`/admin/suppliers/${id}/sync`)).body).toMatchObject({ services: 2, removed: 1 });
    const read = async () =>
      (await world.db.select().from(s.supplierServices).where(eq(s.supplierServices.supplierId, id))).find(
        (row) => row.remoteId === '4411',
      )!;
    expect(await read()).toMatchObject({ isAvailable: false, credit: '13.5000' });
    fake.services[0]!.credit = '14.0000';
    await staff.post(`/admin/suppliers/${id}/sync`);
    expect(await read()).toMatchObject({ isAvailable: true, credit: '14.0000' });
  });

  it('tests a connection whose balance is out of range: not ok, not saved', async () => {
    const { id } = await createSupplier();
    expect((await staff.post(`/admin/suppliers/${id}/test`)).body).toMatchObject({ ok: true, balance: '1240.5000' });
    fake.credit = '100000000000000000000';
    const res = await staff.post(`/admin/suppliers/${id}/test`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: false, message: BALANCE_OUT_OF_RANGE_MESSAGE, balance: null });
    const [supplier] = await world.db.select().from(s.suppliers).where(eq(s.suppliers.id, id));
    expect(supplier!.balance).toBe('1240.5000');
    expect((await auditOfEntity('supplier', id)).at(-1)).toMatchObject({ action: 'tested connection to (failed)' });
    // The call itself worked: its log row says so.
    expect((await logsOf(world.db, id)).at(-1)).toMatchObject({ action: 'accountinfo', outcome: 'ok' });
  });

  it('keeps every text of a service list without control characters and within its length', async () => {
    const { id } = await createSupplier();
    const long = 'n'.repeat(400);
    fake.answerRaw(
      'imeiservicelist',
      JSON.stringify({
        SUCCESS: [
          {
            MESSAGE: 'IMEI Service List',
            LIST: {
              G1: {
                GROUPNAME: `Group\u0000\t${long}`,
                GROUPTYPE: `Type\u0000\t${long}`,
                SERVICES: {
                  '77': {
                    SERVICEID: '77',
                    SERVICENAME: 'Plain name',
                    CREDIT: '2',
                    TIME: `Time\u0000\t${long}`,
                    'Requires.Note\u0000': 'x\u0000y',
                  },
                },
              },
            },
          },
        ],
      }),
    );
    expect((await staff.post(`/admin/suppliers/${id}/sync`)).status).toBe(200);
    const [row] = await world.db.select().from(s.supplierServices).where(eq(s.supplierServices.supplierId, id));
    expect(row!.remoteGroup).toHaveLength(300);
    expect(row!.remoteGroup.startsWith('Group n')).toBe(true);
    expect(row!.type).toHaveLength(300);
    expect(row!.time).toHaveLength(300);
    expect(JSON.stringify(row)).not.toContain('\\u0000');
    expect(row!.raw).toMatchObject({ SERVICENAME: 'Plain name' });
  });
});

void insertCategory;
void insertUsd;
void auditOf;
