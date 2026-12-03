// Integration tests of the fifth service type, `rent` (decision 087): staff make a rent category and a rent service through the admin
// routes, the server makes the code `RENT-<id>`, a rent service starts with no field (as a server one does), a merchant's Dhru list shows it
// in the SERVER group, and an order for it stores the type `rent` and its main input exactly as a server service does.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import { schema as s } from '@src/infra/db';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { clearApiKeyCaches, credentialsFor, dhruClient } from '../../support/machine-orders';
import { type OrdersWorld, orderRow, ordersWorld } from '../../support/orders';

let t: TestApp;
let world: OrdersWorld;
let admin: AdminApi;
let dhru: ReturnType<typeof dhruClient>;

beforeAll(async () => {
  t = await createTestApp();
});
beforeEach(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await clearApiKeyCaches(t);
  const { db } = await testDb();
  world = await ordersWorld(db);
  dhru = dhruClient(t, await credentialsFor(t, db, world.merchant.id));
  admin = await adminWith(t, ['catalog:*', 'pricing:update']);
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

const serviceRow = async (id: number) =>
  (await (await testDb()).db.select().from(s.services).where(eq(s.services.id, id)))[0];

/** Makes the rent category "Tool rental" and a manual rent service in it through the admin routes, as staff do in the console. */
async function makeRentService(): Promise<{ categoryId: number; serviceId: number }> {
  const category = await admin.post('/admin/service-categories', { name: 'Tool rental', type: 'rent' });
  expect(category.status).toBe(201);
  const created = await admin.post('/admin/services', {
    name: 'UnlockTool 6 hours',
    categoryId: category.body.id,
    type: 'rent',
    slaMinutes: 30,
    basePrice: '8.0000',
  });
  expect(created.status).toBe(201);
  // A new service starts automatic (the create body has no execution mode): staff switch it to manual afterwards.
  const manual = await admin.patch(`/admin/services/${created.body.id}`, { executionMode: 'manual' });
  expect(manual.status).toBe(200);
  return { categoryId: category.body.id, serviceId: created.body.id };
}

describe('staff make rent services (decision 087)', () => {
  it('creates a rent category and a rent service, makes the code RENT-<id> and gives the service no field', async () => {
    const category = await admin.post('/admin/service-categories', { name: 'Tool rental', type: 'rent' });
    expect(category.status).toBe(201);
    expect(category.body).toMatchObject({ name: 'Tool rental', type: 'rent', isActive: true });

    const created = await admin.post('/admin/services', {
      name: 'UnlockTool 6 hours',
      categoryId: category.body.id,
      type: 'rent',
      slaMinutes: 30,
      basePrice: '8.0000',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: 'UnlockTool 6 hours',
      type: 'rent',
      code: `RENT-${created.body.id}`,
      categoryId: category.body.id,
    });
    expect(await serviceRow(created.body.id)).toMatchObject({ type: 'rent', code: `RENT-${created.body.id}` });
    // Only an IMEI service starts with a field: a rent service is a server service in this (decision 073).
    expect((await admin.get(`/admin/services/${created.body.id}`)).body.fields).toEqual([]);
    // The type filter of the list knows the new word.
    const listed = await admin.get('/admin/services?type=rent');
    expect(listed.status).toBe(200);
    expect(listed.body.map((row: { id: number }) => row.id)).toEqual([created.body.id]);
  });

  it('keeps the rule of one type per category: a server service does not go into a rent category', async () => {
    const category = await admin.post('/admin/service-categories', { name: 'Tool rental', type: 'rent' });
    const refused = await admin.post('/admin/services', {
      name: 'Server credits',
      categoryId: category.body.id,
      type: 'server',
      slaMinutes: 30,
      basePrice: '8.0000',
    });
    expect(refused.status).toBe(422);
    expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'categoryId' })]);
  });
});

describe('a merchant orders a rent service (decision 087)', () => {
  it('lists it in the SERVER group of the Dhru list, with its field read as a server service field', async () => {
    const { serviceId } = await makeRentService();
    const fields = await admin.put(`/admin/services/${serviceId}/fields`, {
      fields: [
        {
          key: 'username',
          name: 'Username',
          label: 'Username',
          fieldType: 'text',
          required: true,
          options: [],
          regex: '',
          isMainInput: false,
        },
      ],
    });
    expect(fields.status).toBe(200);

    const list = (await dhru.call('imeiservicelist')).SUCCESS[0].LIST;
    const group = list['Tool rental'];
    expect(group).toMatchObject({ GROUPNAME: 'Tool rental', GROUPTYPE: 'SERVER' });
    const listed = group.SERVICES[String(serviceId)];
    expect(listed).toMatchObject({
      SERVICEID: String(serviceId),
      SERVICETYPE: 'SERVER',
      SERVICENAME: 'UnlockTool 6 hours',
      CREDIT: '8.0000',
    });
    // A Dhru client reads a rent service as a server one, down to the type of its custom fields.
    expect(listed['Requires.Custom']).toEqual([
      {
        type: 'serviceserver',
        fieldname: 'Username',
        fieldtype: 'text',
        description: 'Username',
        fieldoptions: '',
        required: 1,
      },
    ]);
  });

  it('stores the order with the type rent and the first required field as its main input, as a server order does', async () => {
    const { db } = await testDb();
    const { serviceId } = await makeRentService();
    await admin.put(`/admin/services/${serviceId}/fields`, {
      fields: [
        {
          key: 'username',
          name: 'Username',
          label: 'Username',
          fieldType: 'text',
          required: true,
          options: [],
          regex: '',
          isMainInput: false,
        },
      ],
    });

    const placed = await dhru.call('placeimeiorder', { ID: serviceId, CUSTOMFIELD: { username: 'ahmad77' } });
    expect(placed.SUCCESS).toBeDefined();
    expect(await orderRow(db, Number(placed.SUCCESS[0].REFERENCEID))).toMatchObject({
      serviceId,
      type: 'rent',
      imei: 'ahmad77',
      inputs: { username: 'ahmad77' },
    });

    // The same refusal as a server service: the required field is missing.
    const missing = await dhru.call('placeimeiorder', { ID: serviceId });
    expect(missing.ERROR?.[0]?.MESSAGE).toBe('Username is required.');
    // A rent service takes no file: placefileorder is for a File service only.
    const file = await dhru.call('placefileorder', { ID: serviceId, FILENAME: 'a.bin', FILEDATA: 'AAEC' });
    expect(file.ERROR?.[0]?.MESSAGE).toBe('This service does not take a file: place it with placeimeiorder.');
  });
});
