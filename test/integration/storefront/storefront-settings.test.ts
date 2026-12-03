// Integration tests of the storefront policies route (feature 16, `PATCH /admin/storefront/settings`, ANSWERS settings Q1, B68, M169): the five keys,
// the value rules, the answer, the audit rows in the demo's words, all-or-nothing, and the policies reaching the checkout that reads them.
// Decision 088: the six shop settings (the Help Center switch, the hidden service types, the contact details) on the same route.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { type Database, schema as s } from '@src/infra/db';
import { SERVICE_TYPES } from '@src/modules/catalog';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { GatewayTestModule } from '../../support/billing';
import { B2cGateway, b2cWorld, openCheckout, pay } from '../../support/b2c';
import { TestClock } from '../../support/clock';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { freshClientIp } from '../../support/pipeline-routes';

const clock = new TestClock('2026-11-07T12:00:00.000Z');
const fake = new B2cGateway();
let t: TestApp;
let db: Database;
let staff: AdminApi;

beforeAll(async () => {
  ({ db } = await testDb());
  t = await createTestApp({ clock, imports: [GatewayTestModule] });
});
afterAll(async () => {
  await fake.stop();
  await resetDb();
  // The settings snapshot lives in the cache Redis the next test files share: a hidden service type left in it would empty their shop.
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});
beforeEach(async () => {
  clock.set('2026-11-07T12:00:00.000Z');
  fake.reset();
  await resetDb();
  await clearIdentityCaches(t);
  staff = await adminWith(t, ['settings:storefront', 'settings:read', 'risk:*'], { name: 'Layla Haddad' });
});

const patch = (body: unknown) => staff.patch('/admin/storefront/settings', body);
const audit = () => db.select().from(s.auditLogs).orderBy(s.auditLogs.id);

describe('PATCH /admin/storefront/settings', () => {
  it('writes one switch and answers the policies that have a value, the same ones GET /admin/settings shows', async () => {
    const res = await patch({ guestCheckout: false });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ guestCheckout: false });
    expect((await staff.get('/admin/settings')).body).toMatchObject({ guestCheckout: false });

    // One key per call, like the Policies tab: the answer grows with what has a value.
    const second = await patch({ refundHoursBeforeDispatch: 24 });
    expect(second.body).toEqual({ guestCheckout: false, refundHoursBeforeDispatch: 24 });
    const all = await patch({
      require3ds: true,
      withdrawalWaiver: true,
      autoRefundFailed: false,
    });
    expect(all.body).toEqual({
      guestCheckout: false,
      require3ds: true,
      withdrawalWaiver: true,
      autoRefundFailed: false,
      refundHoursBeforeDispatch: 24,
    });
    expect((await staff.get('/admin/settings')).body).toMatchObject(all.body);
  });

  it('accepts the edges of each number and refuses a value outside them, naming the key', async () => {
    for (const [key, ok, bad] of [['refundHoursBeforeDispatch', [0, 72], [-1, 73]]] as const) {
      for (const value of ok) expect((await patch({ [key]: value })).body[key]).toBe(value);
      for (const value of bad) {
        const res = await patch({ [key]: value });
        expect(res.status, `${key} ${value}`).toBe(422);
        expect(res.body.errors[0]).toMatchObject({ field: key });
      }
      for (const value of [1.5, '24', null, true, [1]]) {
        const res = await patch({ [key]: value });
        expect(res.status, `${key} ${JSON.stringify(value)}`).toBe(422);
        expect(res.body.errors[0]).toMatchObject({ field: key });
      }
    }
    const range = await patch({ refundHoursBeforeDispatch: 100 });
    expect(range.body.errors[0].message).toBe('Use a number from 0 to 72.');
    const whole = await patch({ refundHoursBeforeDispatch: 1.5 });
    expect(whole.body.errors[0].message).toBe('Use a whole number.');
  });

  it('wants a JSON boolean for each switch and refuses any other key', async () => {
    for (const key of ['guestCheckout', 'require3ds', 'withdrawalWaiver', 'autoRefundFailed']) {
      for (const value of ['true', 1, 0, null, 'on', {}]) {
        const res = await patch({ [key]: value });
        expect(res.status, `${key} ${JSON.stringify(value)}`).toBe(422);
        expect(res.body.errors[0]).toMatchObject({ field: key, message: 'Use true or false.' });
      }
    }
    const unknown = await patch({ maintenance: true });
    expect(unknown.status).toBe(422);
    expect(unknown.body.errors[0]).toMatchObject({
      field: 'maintenance',
      message: 'This is not a storefront setting.',
    });
    // The delay of the retired checkout reminder is no policy any more.
    const retired = await patch({ abandonedMinutes: 60 });
    expect(retired.status).toBe(422);
    expect(retired.body.errors[0]).toMatchObject({
      field: 'abandonedMinutes',
      message: 'This is not a storefront setting.',
    });
    expect((await patch({ 'payments.auto_credit_delay_minutes': 5 })).status).toBe(422);
    // The two policies of the retired IMEI check are not storefront settings any more.
    for (const [key, value] of [
      ['imeiPrecheck', true],
      ['imeiRetentionDays', 90],
    ] as const) {
      const retired = await patch({ [key]: value });
      expect(retired.status, key).toBe(422);
      expect(retired.body.errors[0], key).toMatchObject({ field: key, message: 'This is not a storefront setting.' });
    }
    expect((await patch({})).status).toBe(422);
    expect((await patch({})).body.errors[0]).toMatchObject({ field: 'body' });
    expect((await patch([])).status).toBe(422);
    expect(await db.select().from(s.settings)).toHaveLength(0);
  });

  it('is all or nothing: a call with one bad key writes none of its keys', async () => {
    const res = await patch({ guestCheckout: false, refundHoursBeforeDispatch: 100, maintenance: true });
    expect(res.status).toBe(422);
    expect(res.body.errors.map((error: { field: string }) => error.field).sort()).toEqual([
      'maintenance',
      'refundHoursBeforeDispatch',
    ]);
    expect(await db.select().from(s.settings)).toHaveLength(0);
    expect(await audit()).toHaveLength(0);
  });

  it('writes one audit row per changed key in the demo words, and one with the same before and after when nothing changed', async () => {
    await patch({ guestCheckout: false });
    // The same save twice answers 200 (the audit enforcement needs a row for every staff write): one row, before equal to after.
    expect((await patch({ guestCheckout: false })).status).toBe(200);
    await patch({ require3ds: true, refundHoursBeforeDispatch: 24 });
    await patch({ require3ds: false });
    await patch({ refundHoursBeforeDispatch: 12 });
    const rows = (await audit()).filter((row) => row.entityType === 'setting');
    expect(rows.map((row) => [row.action, row.entityLabel, row.before, row.after])).toEqual([
      ['turned off policy', 'Guest checkout', { guestCheckout: null }, { guestCheckout: false }],
      ['turned off policy', 'Guest checkout', { guestCheckout: false }, { guestCheckout: false }],
      ['turned on policy', 'Require 3D Secure', { require3ds: null }, { require3ds: true }],
      [
        'changed policy',
        'Free cancellation window',
        { refundHoursBeforeDispatch: null },
        { refundHoursBeforeDispatch: 24 },
      ],
      ['turned off policy', 'Require 3D Secure', { require3ds: true }, { require3ds: false }],
      [
        'changed policy',
        'Free cancellation window',
        { refundHoursBeforeDispatch: 24 },
        { refundHoursBeforeDispatch: 12 },
      ],
    ]);
    expect(rows.every((row) => row.actorId === staff.staffId)).toBe(true);
  });

  it('needs settings:storefront, a signed-in session and the CSRF token', async () => {
    const reader = await adminWith(t, ['settings:read']);
    expect((await reader.patch('/admin/storefront/settings', { guestCheckout: false })).status).toBe(403);
    const other = await adminWith(t, ['payments:gateways']);
    expect((await other.patch('/admin/storefront/settings', { guestCheckout: false })).status).toBe(403);
    expect((await staff.anonymous('PATCH', '/admin/storefront/settings', { guestCheckout: false })).status).toBe(401);
    expect((await staff.withoutCsrf('PATCH', '/admin/storefront/settings', { guestCheckout: false })).status).toBe(403);
    expect(await db.select().from(s.settings)).toHaveLength(0);
  });

  it('require3ds also needs risk:*; the other policies do not (decision 046)', async () => {
    const editor = await adminWith(t, ['settings:storefront', 'settings:read'], { name: 'Editor' });
    const refused = await editor.patch('/admin/storefront/settings', { require3ds: false });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('FORBIDDEN');
    expect(refused.body.detail).toBe('You need the risk:* permission to do this.');
    expect(await db.select().from(s.settings)).toHaveLength(0);
    expect((await editor.patch('/admin/storefront/settings', { guestCheckout: false })).status).toBe(200);
    expect((await staff.patch('/admin/storefront/settings', { require3ds: false })).status).toBe(200);
  });

  it('reaches the checkout at once: the withdrawal waiver off drops its consent, 3-D Secure off drops the gateway request', async () => {
    const world = await b2cWorld(t, db, fake);
    const shown = async (token: string) =>
      (
        await t.app.inject({
          method: 'GET',
          url: `/store/v1/checkout-sessions/${token}`,
          remoteAddress: freshClientIp(),
        })
      ).json();
    const before = await openCheckout(t, world, { email: 'a@mail.example', consent: false });
    expect((await shown(before.token)).consent.required).toContain('withdrawal_waiver');

    expect((await patch({ withdrawalWaiver: false })).status).toBe(200);
    const after = await openCheckout(t, world, { email: 'b@mail.example', consent: false });
    expect((await shown(after.token)).consent.required).not.toContain('withdrawal_waiver');

    // 3-D Secure is on by default: the card gateway is asked for it; switched off, it is not.
    const ready = await openCheckout(t, world, { email: 'c@mail.example' });
    expect((await pay(t, ready.token, undefined)).statusCode).toBe(201);
    expect(
      new URLSearchParams(fake.calls('/v1/checkout/sessions')[0]!.body).get(
        'payment_method_options[card][request_three_d_secure]',
      ),
    ).toBe('any');
    expect((await patch({ require3ds: false })).status).toBe(200);
    const later = await openCheckout(t, world, { email: 'd@mail.example' });
    expect((await pay(t, later.token, undefined)).statusCode).toBe(201);
    expect(
      new URLSearchParams(fake.calls('/v1/checkout/sessions')[1]!.body).has(
        'payment_method_options[card][request_three_d_secure]',
      ),
    ).toBe(false);
  });
});

describe('PATCH /admin/storefront/settings: the shop settings (decision 088)', () => {
  // Written from SERVICE_TYPES, so a new service type keeps every expectation true.
  const [first, second] = [SERVICE_TYPES[0], SERVICE_TYPES[1]];
  const config = async () =>
    (await t.app.inject({ method: 'GET', url: '/store/v1/config', remoteAddress: freshClientIp() })).json();

  it('writes the six keys, trimmed and in the order of the type list, answers them, and GET /admin/settings shows them', async () => {
    const res = await patch({
      helpCenter: false,
      hiddenServiceTypes: [second, first],
      contactTelegram: '  https://t.me/example_shop ',
      contactFacebook: 'https://www.facebook.com/example',
      contactEmail: ' support@shop.example',
      contactPhone: '+44 20 7946 0000 ',
    });
    expect(res.status).toBe(200);
    const stored = {
      helpCenter: false,
      hiddenServiceTypes: [first, second],
      contactTelegram: 'https://t.me/example_shop',
      contactFacebook: 'https://www.facebook.com/example',
      contactEmail: 'support@shop.example',
      contactPhone: '+44 20 7946 0000',
    };
    expect(res.body).toEqual(stored);
    expect((await staff.get('/admin/settings')).body).toMatchObject(stored);

    // An empty text clears a detail: the key keeps the value '' and the shop shows nothing for it.
    const cleared = await patch({ contactFacebook: '', helpCenter: true });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ ...stored, contactFacebook: '', helpCenter: true });
    // The policies and the shop settings share the answer.
    expect((await patch({ guestCheckout: false })).body).toEqual({
      guestCheckout: false,
      ...stored,
      contactFacebook: '',
      helpCenter: true,
    });
  });

  it('refuses a wrong value of each key with a sentence on that key, and writes nothing', async () => {
    const cases: Array<[string, unknown, string]> = [
      ['helpCenter', 'off', 'Use true or false.'],
      ['helpCenter', null, 'Use true or false.'],
      ['hiddenServiceTypes', first, 'Send a list of service types.'],
      ['hiddenServiceTypes', ['sms'], `Use only these service types: ${SERVICE_TYPES.join(', ')}.`],
      ['hiddenServiceTypes', [first, first], 'Name each service type once.'],
      ['hiddenServiceTypes', [...SERVICE_TYPES], 'Keep at least one service type on show.'],
      ['contactTelegram', 'http://t.me/example_shop', 'Use a Telegram link such as https://t.me/yourname.'],
      ['contactTelegram', 'https://evil.example/t.me', 'Use a Telegram link such as https://t.me/yourname.'],
      ['contactTelegram', 5, 'Use text, or an empty text to clear it.'],
      ['contactFacebook', 'https://example.com/page', 'Use a Facebook link such as https://facebook.com/yourpage.'],
      ['contactFacebook', `https://facebook.com/${'a'.repeat(200)}`, 'Use at most 200 characters.'],
      ['contactEmail', 'support', 'Enter a valid email address.'],
      ['contactEmail', null, 'Use text, or an empty text to clear it.'],
      [
        'contactPhone',
        '12345',
        'Use 6 to 20 digits, with an optional + at the start and single spaces or hyphens between them.',
      ],
    ];
    for (const [key, value, message] of cases) {
      const res = await patch({ [key]: value });
      expect(res.status, `${key} ${JSON.stringify(value)}`).toBe(422);
      expect(res.body.errors[0], `${key} ${JSON.stringify(value)}`).toMatchObject({ field: key, message });
    }
    // All or nothing: one bad key keeps the good ones out too.
    const mixed = await patch({ helpCenter: false, contactEmail: 'support' });
    expect(mixed.status).toBe(422);
    expect(mixed.body.errors.map((error: { field: string }) => error.field)).toEqual(['contactEmail']);
    expect(await db.select().from(s.settings)).toHaveLength(0);
    expect(await audit()).toHaveLength(0);
  });

  it('writes one audit row per changed key with the labels of decision 088, and one when nothing changed', async () => {
    await patch({ helpCenter: false });
    await patch({ hiddenServiceTypes: [second] });
    await patch({ contactTelegram: 'https://t.me/example_shop', contactEmail: 'support@shop.example' });
    await patch({ contactPhone: '+44 20 7946 0000', contactFacebook: 'https://fb.me/example' });
    // The same list again: nothing changed, so one row with the same before and after.
    expect((await patch({ hiddenServiceTypes: [second] })).status).toBe(200);
    await patch({ helpCenter: true });
    const rows = (await audit()).filter((row) => row.entityType === 'setting');
    expect(rows.map((row) => [row.action, row.entityLabel, row.before, row.after])).toEqual([
      ['turned off setting', 'Help Center', { helpCenter: null }, { helpCenter: false }],
      ['changed setting', 'Hidden service types', { hiddenServiceTypes: null }, { hiddenServiceTypes: [second] }],
      [
        'changed setting',
        'Contact: Telegram',
        { contactTelegram: null },
        { contactTelegram: 'https://t.me/example_shop' },
      ],
      ['changed setting', 'Contact: email', { contactEmail: null }, { contactEmail: 'support@shop.example' }],
      ['changed setting', 'Contact: phone', { contactPhone: null }, { contactPhone: '+44 20 7946 0000' }],
      ['changed setting', 'Contact: Facebook', { contactFacebook: null }, { contactFacebook: 'https://fb.me/example' }],
      ['changed setting', 'Hidden service types', { hiddenServiceTypes: [second] }, { hiddenServiceTypes: [second] }],
      ['turned on setting', 'Help Center', { helpCenter: false }, { helpCenter: true }],
    ]);
    expect(rows.every((row) => row.actorId === staff.staffId)).toBe(true);
  });

  it('needs settings:storefront for the shop settings too', async () => {
    const reader = await adminWith(t, ['settings:read']);
    for (const body of [
      { helpCenter: false },
      { hiddenServiceTypes: [second] },
      { contactEmail: 'support@shop.example' },
    ]) {
      expect((await reader.patch('/admin/storefront/settings', body)).status).toBe(403);
    }
    expect((await staff.anonymous('PATCH', '/admin/storefront/settings', { helpCenter: false })).status).toBe(401);
    expect(await db.select().from(s.settings)).toHaveLength(0);
  });

  it('reaches the shop at once: GET /store/v1/config shows the new values right after the change', async () => {
    expect(await config()).toMatchObject({
      helpCenter: true,
      serviceTypes: [...SERVICE_TYPES],
      contact: { telegram: null, email: null, phone: null, facebook: null },
    });
    expect(
      (
        await patch({
          helpCenter: false,
          hiddenServiceTypes: [second],
          contactEmail: 'support@shop.example',
          contactPhone: '',
        })
      ).status,
    ).toBe(200);
    expect(await config()).toMatchObject({
      helpCenter: false,
      serviceTypes: SERVICE_TYPES.filter((type) => type !== second),
      contact: { telegram: null, email: 'support@shop.example', phone: null, facebook: null },
    });
    expect((await patch({ hiddenServiceTypes: [], helpCenter: true })).status).toBe(200);
    expect(await config()).toMatchObject({ helpCenter: true, serviceTypes: [...SERVICE_TYPES] });
  });
});
