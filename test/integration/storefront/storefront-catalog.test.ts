// Integration tests of the public storefront catalog (feature 14a): GET /store/v1/config, /store/v1/services and
// /store/v1/services/:slug against the real API: visibility, the retail price, tax, the exchange rate, filters, paging. Decision 049: a
// currency whose rate is too old or held by a refresh is not on offer. Decision 088: the shop settings of the config and the hidden
// service types.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import { schema as s } from '@src/infra/db';
import { SERVICE_TYPES } from '@src/modules/catalog';
import { type TestApp, createTestApp } from '../../support/app';
import { HOUR, TestClock } from '../../support/clock';
import { clearIdentityCaches } from '../../support/auth';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { insertCurrency, insertListing, insertTaxWindow, storefrontWorld } from '../../support/storefront';
import { insertCategory, insertInventoryCodes, insertService } from '../../support/catalog';

const clock = new TestClock('2026-11-07T12:00:00.000Z');
let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ clock });
});
beforeEach(async () => {
  clock.set('2026-11-07T12:00:00.000Z');
  await resetDb();
});
afterAll(async () => {
  await resetDb();
  await t.close();
  await closeTestDb();
});

const get = (url: string) => t.app.inject({ method: 'GET', url });
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test bodies are untyped JSON
const body = (res: { json: () => any }): any => res.json();

describe('GET /store/v1/config', () => {
  it('lists the offered currencies with the locked rate, the tax windows in force, the policies and the legal documents', async () => {
    const { db } = await testDb();
    await storefrontWorld(db);
    await insertCurrency(db, {
      code: 'SEK',
      name: 'Swedish krona',
      rateToBase: '10.6',
      markupPercent: '1.5',
      isStorefront: false,
    });
    await insertTaxWindow(db, { country: 'DE', ratePercent: '19', label: 'German VAT' });
    await insertTaxWindow(db, { country: 'FR', ratePercent: '20', validTo: new Date('2026-01-01T00:00:00.000Z') });
    await insertTaxWindow(db, { country: 'IT', ratePercent: '22', validFrom: new Date('2027-01-01T00:00:00.000Z') });

    const res = await get('/store/v1/config');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    const config = body(res);
    expect(config.baseCurrency).toBe('USD');
    expect(config.currencies).toEqual([
      { code: 'GBP', name: 'British pound', decimals: 2, fxRate: '0.80185000' },
      { code: 'USD', name: 'US dollar', decimals: 2, fxRate: '1.00000000' },
    ]);
    // Tax windows in force today: GB and DE; FR ended, IT has not started.
    expect(config.taxRates.map((rate: { country: string }) => rate.country)).toEqual(['DE', 'GB']);
    expect(config.taxRates[1]).toEqual({
      country: 'GB',
      region: '',
      ratePercent: '20.0000',
      taxType: 'vat',
      label: 'UK VAT',
    });
    expect(config.policies).toEqual({ guestCheckout: true, withdrawalWaiver: true });
    expect(config.paymentMethods).toEqual([]);
    expect(config.legalDocuments.map((doc: { type: string; version: string }) => `${doc.type} ${doc.version}`)).toEqual(
      ['privacy 2.1', 'refund 1.4', 'terms 3.2'],
    );
  });

  it('reads the policy switches from the settings and the B2C payment gateways that are on', async () => {
    const { db } = await testDb();
    await storefrontWorld(db);
    await db.insert(s.settings).values([
      { key: 'guestCheckout', value: false },
      { key: 'withdrawalWaiver', value: 'nope' },
    ]);
    await db.insert(s.paymentGateways).values([
      { code: 'card', driver: 'stripe', name: 'Card gateway', audience: 'b2c', supports3ds: true },
      // Feature 21 (D6): a gateway is listed only when `/pay` can use it, so it needs a known driver (`nowpayments` is none).
      { code: 'crypto', driver: 'crypto', name: 'Crypto gateway', audience: 'both' },
      { code: 'bank', driver: 'manual', name: 'Bank transfer', audience: 'b2b', isManual: true },
      { code: 'off', driver: 'stripe', name: 'Switched off', audience: 'b2c', isActive: false },
      // Feature 21 (D6): a manual B2C gateway (store balance top-ups) and one without a driver cannot pay a checkout: not listed.
      { code: 'cliq', driver: 'manual', name: 'CliQ transfer', audience: 'b2c', isManual: true },
      { code: 'mystery', driver: 'nobody', name: 'No driver', audience: 'b2c' },
    ]);
    const config = body(await get('/store/v1/config'));
    expect(config.policies).toEqual({ guestCheckout: false, withdrawalWaiver: true });
    // Feature 32: each method also says the ready-made method it was made from and its uploaded logo (both null for these rows).
    expect(config.paymentMethods).toEqual([
      { code: 'card', name: 'Card gateway', supports3ds: true, preset: null, logoUrl: null },
      { code: 'crypto', name: 'Crypto gateway', supports3ds: false, preset: null, logoUrl: null },
    ]);
  });

  it('works on an empty database', async () => {
    const res = await get('/store/v1/config');
    expect(res.statusCode).toBe(200);
    expect(body(res).currencies).toEqual([]);
  });

  it('does not offer a currency whose rate is too old or held; the base currency always is (decision 049)', async () => {
    const { db } = await testDb();
    await storefrontWorld(db);
    const codes = async () => body(await get('/store/v1/config')).currencies.map((row: { code: string }) => row.code);
    const old = new Date(clock.nowMs() - 49 * HOUR);
    await db.update(s.currencies).set({ rateUpdatedAt: old });
    expect(await codes()).toEqual(['USD']);
    const list = await get('/store/v1/services?currency=GBP');
    expect(list.statusCode).toBe(422);
    expect(body(list).errors[0]).toMatchObject({ field: 'currency', code: 'not_offered' });
    // The bound is a setting.
    await db.insert(s.settings).values({ key: 'fx.max_rate_age_hours', value: 72 });
    await clearIdentityCaches(t);
    expect(await codes()).toEqual(['GBP', 'USD']);
    expect((await get('/store/v1/services?currency=GBP')).statusCode).toBe(200);
    // A fresh rate that a refresh held is not offered either.
    await db
      .update(s.currencies)
      .set({ rateUpdatedAt: clock.now(), rateHeldAt: clock.now() })
      .where(eq(s.currencies.code, 'GBP'));
    expect(await codes()).toEqual(['USD']);
    expect((await get('/store/v1/services?currency=GBP')).statusCode).toBe(422);
  });
});

describe('GET /store/v1/services', () => {
  it('lists the switched-on pages at the retail price in the buyer currency with tax, featured first, without any staff-only field', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const res = await get('/store/v1/services?buyerCountry=gb&currency=gbp');
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-total-count']).toBe('2');
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    const rows = body(res);
    expect(rows.map((row: { slug: string }) => row.slug)).toEqual([world.icloud.slug, world.att.slug]);
    expect(rows[0]).toEqual({
      id: world.icloud.serviceId,
      slug: world.icloud.slug,
      title: 'iCloud Clean / Lost Check',
      summary: 'Find out if the phone is clean before you buy.',
      brand: 'Apple',
      network: '',
      country: '',
      isFeatured: true,
      type: 'imei',
      deliveryTime: '2 minutes',
      category: { id: world.icloud.categoryId, slug: `${world.icloud.categoryId}-apple`, name: 'Apple' },
      availability: 'on_request',
      deliveryMinutes: 2,
      etaText: '',
      listedAt: null,
      imageUrl: null,
      // 3.99 net + 0.80 VAT = 4.79 USD; x 0.80185 = 3.84 GBP gross, 0.64 tax, 3.20 net.
      price: {
        currency: 'GBP',
        fxRate: '0.80185000',
        net: '3.2000',
        tax: '0.6400',
        gross: '3.8400',
        taxRate: '20.0000',
        taxCountry: 'GB',
      },
    });
    const text = JSON.stringify(rows);
    for (const secret of ['cost', 'floor', 'supplier', 'locked', 'basePrice', 'effectiveCost', 'minProfit']) {
      expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  });

  it('prices in USD with no tax when the buyer gives neither country nor currency', async () => {
    const { db } = await testDb();
    await storefrontWorld(db);
    const [first] = body(await get('/store/v1/services'));
    expect(first.price).toEqual({
      currency: 'USD',
      fxRate: '1.00000000',
      net: '3.9900',
      tax: '0.0000',
      gross: '3.9900',
      taxRate: '0.0000',
      taxCountry: null,
    });
  });

  it('never lists a service the shop cannot sell: archived, disabled, B2B-only, unpriced, or a page that is switched off', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const category = world.icloud.categoryId;
    const mk = async (
      name: string,
      values: Partial<typeof s.services.$inferInsert> = {},
      price: string | null = '5.0000',
    ) => {
      const id = await insertService(db, category, {
        name,
        basePrice: '1.0000',
        cost: '0.1000',
        effectiveCost: '0.1000',
        ...values,
      });
      if (price !== null)
        await db.insert(s.serviceGroupPrices).values({ serviceId: id, groupId: world.groups.retail, price });
      await insertListing(db, id, { slug: name.toLowerCase().replace(/\W+/g, '-'), publicTitle: name });
      return id;
    };
    await mk('Disabled one', { status: 'disabled' });
    await mk('Archived one', { status: 'disabled', archivedAt: new Date('2026-01-01T00:00:00.000Z') });
    // Decision 083: unpriced is no typed price and no cost (with a cost the shop sells at it).
    await mk('Unpriced one', { cost: '0', effectiveCost: '0' }, null);
    const hidden = await mk('Switched off');
    await db.update(s.serviceListings).set({ isListed: false }).where(eq(s.serviceListings.serviceId, hidden));
    const b2bCategory = await db
      .insert(s.serviceCategories)
      .values({ name: 'B2B only', type: 'imei', allowedGroupIds: [world.groups.vip] })
      .returning({ id: s.serviceCategories.id });
    const b2b = await insertService(db, b2bCategory[0]!.id, {
      name: 'B2B only service',
      basePrice: '1.0000',
      cost: '0.1000',
      effectiveCost: '0.1000',
    });
    await db.insert(s.serviceGroupPrices).values({ serviceId: b2b, groupId: world.groups.retail, price: '5.0000' });
    await insertListing(db, b2b, { slug: 'b2b-only', publicTitle: 'B2B only service' });
    const off = await db
      .insert(s.serviceCategories)
      .values({ name: 'Category off', type: 'imei', isActive: false })
      .returning({ id: s.serviceCategories.id });
    const inactive = await insertService(db, off[0]!.id, {
      name: 'In an inactive category',
      basePrice: '1.0000',
      cost: '0.1000',
      effectiveCost: '0.1000',
    });
    await db
      .insert(s.serviceGroupPrices)
      .values({ serviceId: inactive, groupId: world.groups.retail, price: '5.0000' });
    await insertListing(db, inactive, { slug: 'inactive-category', publicTitle: 'In an inactive category' });

    const res = await get('/store/v1/services');
    expect(res.headers['x-total-count']).toBe('2');
    expect(body(res).map((row: { slug: string }) => row.slug)).toEqual([world.icloud.slug, world.att.slug]);
  });

  it('never sells under the storefront floor: a retail price below the cost is lifted to it, one at or above it is kept', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    // cost 13.50: the floor is 13.50 whatever the stored retail price says (no 1.10 x base price, decision 081).
    const setPrice = (price: string) =>
      db.update(s.serviceGroupPrices).set({ price }).where(eq(s.serviceGroupPrices.serviceId, world.att.serviceId));
    await setPrice('13.0000');
    expect(body(await get('/store/v1/services?q=AT%26T'))[0].price.net).toBe('13.5000');
    await setPrice('13.5000');
    expect(body(await get('/store/v1/services?q=AT%26T'))[0].price.net).toBe('13.5000');
    await setPrice('18.0000');
    expect(body(await get('/store/v1/services?q=AT%26T'))[0].price.net).toBe('18.0000');
  });

  it('filters by brand, network and country case-insensitively, by featured and by search, and counts exactly', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const slugs = async (query: string) =>
      body(await get(`/store/v1/services?${query}`)).map((row: { slug: string }) => row.slug);
    expect(await slugs('brand=apple')).toEqual([world.icloud.slug, world.att.slug]);
    expect(await slugs('brand=samsung')).toEqual([]);
    expect(await slugs('network=at%26t')).toEqual([world.att.slug]);
    expect(await slugs('country=us')).toEqual([world.att.slug]);
    expect(await slugs('featured=true')).toEqual([world.icloud.slug]);
    expect(await slugs('q=unlock')).toEqual([world.att.slug]);
    expect(await slugs('brand=apple&_sort=sort&_order=desc')).toEqual([world.att.slug, world.icloud.slug]);
    const paged = await get('/store/v1/services?_start=1&_end=2');
    expect(paged.headers['x-total-count']).toBe('2');
    expect(body(paged).map((row: { slug: string }) => row.slug)).toEqual([world.att.slug]);
  });

  it('takes no language: `locale` is an unknown parameter of the list (422), and a card carries none', async () => {
    const { db } = await testDb();
    await storefrontWorld(db);
    // English only (decision 039): the website stops sending `locale` before this strict list refuses it.
    for (const query of ['locale=en', 'locale=tr']) {
      const res = await get(`/store/v1/services?${query}`);
      expect(res.statusCode, query).toBe(422);
      expect(body(res).code, query).toBe('VALIDATION_FAILED');
    }
    const res = await get('/store/v1/services');
    expect(res.headers['x-total-count']).toBe('2');
    expect(body(res).filter((row: object) => 'locale' in row)).toEqual([]);
  });

  it('answers 422 for a currency that is not offered or malformed and for a filter it does not know', async () => {
    const { db } = await testDb();
    await storefrontWorld(db);
    const sek = await get('/store/v1/services?currency=SEK');
    expect(sek.statusCode).toBe(422);
    expect(body(sek).errors[0].field).toBe('currency');
    expect((await get('/store/v1/services?currency=EURO')).statusCode).toBe(422);
    expect((await get('/store/v1/services?buyerCountry=GBR')).statusCode).toBe(422);
    expect((await get('/store/v1/services?cost=1')).statusCode).toBe(422);
    expect((await get('/store/v1/services?_end=500')).statusCode).toBe(422);
  });

  it('is empty without a retail group', async () => {
    const res = await get('/store/v1/services');
    expect(res.statusCode).toBe(200);
    expect(body(res)).toEqual([]);
    expect(res.headers['x-total-count']).toBe('0');
  });

  it('prices at the moment of the request: a tax window that ends stops being added', async () => {
    const { db } = await testDb();
    await storefrontWorld(db);
    await db.update(s.taxRates).set({ validTo: new Date('2026-12-31T00:00:00.000Z') });
    expect(body(await get('/store/v1/services?buyerCountry=GB'))[0].price.taxRate).toBe('20.0000');
    clock.set('2027-01-02T00:00:00.000Z');
    expect(body(await get('/store/v1/services?buyerCountry=GB'))[0].price.taxRate).toBe('0.0000');
  });
});

describe('GET /store/v1/services/:slug', () => {
  it('shows the page with its fields, quantities, published FAQs and price', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    await db
      .update(s.serviceListings)
      .set({
        descriptionMd: 'We check **iCloud**.',
        etaText: 'Usually 2 minutes',
        requirementsMd: 'Dial *#06#.',
        seoTitle: 'T',
        seoDescription: 'D',
      })
      .where(eq(s.serviceListings.id, world.icloud.listingId));
    await db.insert(s.serviceFields).values([
      // Decision 070: the main input of an IMEI service is the field the order form takes the IMEI in; it is listed with its flag.
      {
        serviceId: world.icloud.serviceId,
        key: 'imei',
        label: 'IMEI',
        required: true,
        sort: 0,
        supplierKey: 'secret_main_input_name',
        isMainInput: true,
      },
      {
        serviceId: world.icloud.serviceId,
        key: 'note',
        label: 'Note',
        required: false,
        sort: 1,
        supplierKey: 'secret_supplier_key',
      },
    ]);
    await db.insert(s.helpArticles).values([
      {
        category: 'Orders',
        question: 'How fast?',
        answerMd: 'Two minutes.',
        serviceId: world.icloud.serviceId,
        isPublished: true,
        sort: 2,
      },
      { category: 'Orders', question: 'Draft', answerMd: 'x', serviceId: world.icloud.serviceId, isPublished: false },
      {
        category: 'Orders',
        question: 'Other service',
        answerMd: 'x',
        serviceId: world.att.serviceId,
        isPublished: true,
      },
    ]);
    const res = await get(`/store/v1/services/${world.icloud.slug}?buyerCountry=GB&currency=GBP`);
    expect(res.statusCode).toBe(200);
    const page = body(res);
    expect(page.descriptionMd).toBe('We check **iCloud**.');
    expect(page.etaText).toBe('Usually 2 minutes');
    expect(page.quantity).toEqual({ min: 1, max: 1, options: [] });
    expect(page.fields).toEqual([
      { key: 'imei', label: 'IMEI', fieldType: 'text', options: [], required: true, isMainInput: true },
      { key: 'note', label: 'Note', fieldType: 'text', options: [], required: false, isMainInput: false },
    ]);
    expect(page.faqs).toEqual([{ question: 'How fast?', answerMd: 'Two minutes.' }]);
    expect(page.price.gross).toBe('3.8400');
    expect(JSON.stringify(page)).not.toContain('secret_supplier_key');
    expect(JSON.stringify(page)).not.toContain('secret_main_input_name');
  });

  it('lists the main-input field with its flag on every service page, IMEI services included (decision 070)', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const credits = await insertCategory(db, { name: 'Credits', type: 'server' });
    const serverId = await insertService(db, credits, { type: 'server', name: 'Server credit', slaMinutes: 30 });
    await db
      .insert(s.serviceGroupPrices)
      .values({ serviceId: serverId, groupId: world.groups.retail, price: '4.0000' });
    const server = { serviceId: serverId, slug: 'server-credit' };
    await insertListing(db, serverId, { slug: server.slug, publicTitle: 'Server credit' });
    await db.insert(s.serviceFields).values([
      { serviceId: world.icloud.serviceId, key: 'serial', label: 'Serial', supplierKey: 'Serial', isMainInput: true },
      { serviceId: world.icloud.serviceId, key: 'imei', label: 'IMEI', supplierKey: 'IMEI', sort: 1 },
      { serviceId: server.serviceId, key: 'device', label: 'Device', supplierKey: 'Device', isMainInput: true },
    ]);
    // The flag decides, not the key or the text of the Name: the field named IMEI that is not the main input is an ordinary field.
    const flags = (page: { fields: Array<{ key: string; isMainInput: boolean }> }) =>
      page.fields.map((field) => [field.key, field.isMainInput]);
    const imei = body(await get(`/store/v1/services/${world.icloud.slug}`));
    expect(flags(imei)).toEqual([
      ['serial', true],
      ['imei', false],
    ]);
    const serverPage = body(await get(`/store/v1/services/${server.slug}`));
    expect(flags(serverPage)).toEqual([['device', true]]);
  });

  it('answers 404 for an unknown slug, a page that is off and a service that cannot be sold', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    expect((await get('/store/v1/services/nope')).statusCode).toBe(404);
    // The page takes no language: a `locale` an old client still sends is ignored (plain query, decision 039).
    const old = await get(`/store/v1/services/${world.icloud.slug}?locale=tr`);
    expect(old.statusCode).toBe(200);
    expect(body(old)).not.toHaveProperty('locale');
    expect(body(old)).not.toHaveProperty('alternates');
    await db.update(s.serviceListings).set({ isListed: false }).where(eq(s.serviceListings.id, world.icloud.listingId));
    expect((await get(`/store/v1/services/${world.icloud.slug}`)).statusCode).toBe(404);
    await db.update(s.services).set({ status: 'disabled' }).where(eq(s.services.id, world.att.serviceId));
    const res = await get(`/store/v1/services/${world.att.slug}`);
    expect(res.statusCode).toBe(404);
    expect(body(res).code).toBe('NOT_FOUND');
  });

  it('answers 422 for a currency that is not offered', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const res = await get(`/store/v1/services/${world.icloud.slug}?currency=JPY`);
    expect(res.statusCode).toBe(422);
    expect(body(res).errors[0].field).toBe('currency');
  });
});

describe('the catalog filters, sorts and categories of feature 22', () => {
  /** Adds a priced, listed service in a category: one more row for the sorts and filters to tell apart. */
  async function addService(
    world: Awaited<ReturnType<typeof storefrontWorld>>,
    name: string,
    price: string,
    categoryId: number,
    options: {
      type?: 'imei' | 'server' | 'remote' | 'file';
      listing?: Partial<typeof s.serviceListings.$inferInsert>;
      service?: Partial<typeof s.services.$inferInsert>;
    } = {},
  ) {
    const { db } = world;
    const serviceId = await insertService(db, categoryId, {
      name,
      type: options.type ?? 'imei',
      basePrice: '1.0000',
      cost: '0.1000',
      effectiveCost: '0.1000',
      slaMinutes: 30,
      ...options.service,
    });
    await db.insert(s.serviceGroupPrices).values({ serviceId, groupId: world.groups.retail, price });
    const slug = name.toLowerCase().replace(/\W+/g, '-');
    const listingId = await insertListing(db, serviceId, { slug, publicTitle: name, ...options.listing });
    return { serviceId, listingId, slug };
  }
  const slugs = async (query: string) =>
    body(await get(`/store/v1/services?${query}`)).map((row: { slug: string }) => row.slug);

  it('shows the category, the delivery minutes, the delivery note and the first publication on every card', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    await db
      .update(s.serviceListings)
      .set({ etaText: 'About 2 minutes', listedAt: new Date('2026-10-01T09:00:00.000Z') })
      .where(eq(s.serviceListings.id, world.icloud.listingId));
    await db.update(s.services).set({ slaMinutes: 1440 }).where(eq(s.services.id, world.att.serviceId));
    const rows = body(await get('/store/v1/services'));
    expect(rows[0]).toMatchObject({
      category: { id: world.icloud.categoryId, slug: `${world.icloud.categoryId}-apple`, name: 'Apple' },
      deliveryMinutes: 2,
      deliveryTime: '2 minutes',
      etaText: 'About 2 minutes',
      listedAt: '2026-10-01T09:00:00.000Z',
    });
    expect(rows[1]).toMatchObject({ deliveryMinutes: 1440, etaText: '', listedAt: null });
  });

  it('says in_stock only when the available codes cover the smallest order, and never gives a count', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const packs = await addService(world, 'Packs', '9.0000', world.icloud.categoryId, {
      service: { minQty: 1, maxQty: 50, qtyOptions: [5, 10] },
    });
    await insertInventoryCodes(db, world.icloud.serviceId, 1);
    await insertInventoryCodes(db, world.att.serviceId, 2, { status: 'sold' });
    await insertInventoryCodes(db, packs.serviceId, 4);
    const availability = async () =>
      Object.fromEntries(
        body(await get('/store/v1/services')).map((row: { slug: string; availability: string }) => [
          row.slug,
          row.availability,
        ]),
      );
    expect(await availability()).toEqual({
      [world.icloud.slug]: 'in_stock',
      [world.att.slug]: 'on_request',
      [packs.slug]: 'on_request',
    });
    await insertInventoryCodes(db, packs.serviceId, 1);
    expect((await availability())[packs.slug]).toBe('in_stock');
    expect(JSON.stringify(body(await get('/store/v1/services')))).not.toMatch(/stock"?:\s*\d/i);
  });

  it('filters by type (repeatable), category (repeatable) and availability, with exact totals', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const credits = await insertCategory(db, { name: 'Credits', type: 'server' });
    const server = await addService(world, 'Server credit', '4.0000', credits, { type: 'server' });
    await insertInventoryCodes(db, world.icloud.serviceId, 1);

    expect(await slugs('type=server')).toEqual([server.slug]);
    expect(await slugs('type=imei')).toEqual([world.icloud.slug, world.att.slug]);
    expect(new Set(await slugs('type=imei&type=server'))).toEqual(
      new Set([world.icloud.slug, world.att.slug, server.slug]),
    );
    expect(await slugs(`categoryId=${credits}`)).toEqual([server.slug]);
    expect(new Set(await slugs(`categoryId=${credits}&categoryId=${world.icloud.categoryId}`))).toEqual(
      new Set([server.slug, world.icloud.slug]),
    );
    expect(await slugs('availability=in_stock')).toEqual([world.icloud.slug]);
    expect(new Set(await slugs('availability=on_request'))).toEqual(new Set([world.att.slug, server.slug]));
    // Both values, or filters that agree, change nothing / combine.
    expect(await slugs('availability=in_stock&availability=on_request')).toHaveLength(3);
    expect(await slugs(`type=imei&categoryId=${credits}`)).toEqual([]);
    const res = await get('/store/v1/services?type=imei&_start=0&_end=1');
    expect(res.headers['x-total-count']).toBe('2');
    expect(body(res)).toHaveLength(1);
    // Unknown values are refused, not ignored.
    expect((await get('/store/v1/services?type=sms')).statusCode).toBe(422);
    expect((await get('/store/v1/services?availability=low')).statusCode).toBe(422);
    expect((await get('/store/v1/services?categoryId=abc')).statusCode).toBe(422);
  });

  it('bounds the price the visitor sees, inclusive, in the chosen currency with the buyer country tax', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const buyer = 'buyerCountry=GB&currency=GBP';
    const priced = body(await get(`/store/v1/services?${buyer}`)) as Array<{ slug: string; price: { gross: string } }>;
    const cheap = priced.find((row) => row.slug === world.icloud.slug)!.price.gross;
    const dear = priced.find((row) => row.slug === world.att.slug)!.price.gross;
    expect(cheap).toBe('3.8400');
    expect(Number(dear)).toBeGreaterThan(Number(cheap));

    expect(await slugs(`${buyer}&minPrice=${cheap}&maxPrice=${cheap}`)).toEqual([world.icloud.slug]);
    expect(await slugs(`${buyer}&minPrice=${dear}`)).toEqual([world.att.slug]);
    expect(await slugs(`${buyer}&maxPrice=${cheap}`)).toEqual([world.icloud.slug]);
    expect(await slugs(`${buyer}&minPrice=3.8401&maxPrice=${dear}`)).toEqual([world.att.slug]);
    expect(await slugs(`${buyer}&minPrice=3.85&maxPrice=3.99`)).toEqual([]);
    // The bound is read in the chosen currency: 3.84 GBP is not 3.84 USD.
    expect(await slugs('minPrice=3.84&maxPrice=3.90')).toEqual([]);
    const counted = await get(`/store/v1/services?${buyer}&maxPrice=${cheap}&_start=0&_end=1`);
    expect(counted.headers['x-total-count']).toBe('1');
    // It combines with a filter and a page.
    expect(await slugs(`${buyer}&maxPrice=${dear}&brand=apple&_sort=price&_order=desc&_start=1&_end=2`)).toEqual([
      world.icloud.slug,
    ]);
  });

  it('refuses a lowest price above the highest, and a malformed bound, with 422 on the field', async () => {
    const { db } = await testDb();
    await storefrontWorld(db);
    const inverted = await get('/store/v1/services?minPrice=10&maxPrice=5');
    expect(inverted.statusCode).toBe(422);
    expect(body(inverted).errors[0].field).toBe('maxPrice');
    expect((await get('/store/v1/services?minPrice=abc')).statusCode).toBe(422);
    expect((await get('/store/v1/services?minPrice=-1')).statusCode).toBe(422);
    expect((await get('/store/v1/services?maxPrice=1.23456')).statusCode).toBe(422);
    expect((await get('/store/v1/services?minPrice=5&maxPrice=5')).statusCode).toBe(200);
  });

  it('sorts by price in both directions with stable ties and exact paging', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    // Two more services at the same price as the cheap one: ties keep the listing order (featured, position, title).
    const twinA = await addService(world, 'Twin A', '3.9900', world.icloud.categoryId, { listing: { sort: 5 } });
    const twinB = await addService(world, 'Twin B', '3.9900', world.icloud.categoryId, { listing: { sort: 6 } });
    expect(await slugs('_sort=price&_order=asc')).toEqual([world.icloud.slug, twinA.slug, twinB.slug, world.att.slug]);
    expect(await slugs('_sort=price&_order=desc')).toEqual([world.att.slug, world.icloud.slug, twinA.slug, twinB.slug]);
    // Pages never repeat or skip a row.
    const first = await slugs('_sort=price&_order=asc&_start=0&_end=2');
    const second = await slugs('_sort=price&_order=asc&_start=2&_end=4');
    expect([...first, ...second]).toEqual([world.icloud.slug, twinA.slug, twinB.slug, world.att.slug]);
    const paged = await get('/store/v1/services?_sort=price&_order=asc&_start=2&_end=4');
    expect(paged.headers['x-total-count']).toBe('4');
    // Price after another key sorts inside the tie of the key before it; the id (descending, like the first key) breaks the rest.
    expect(await slugs('_sort=featured,price&_order=desc,desc')).toEqual([
      world.icloud.slug,
      world.att.slug,
      twinB.slug,
      twinA.slug,
    ]);
  });

  it('sorts by popularity and by first publication, nulls last', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const third = await addService(world, 'Third', '5.0000', world.icloud.categoryId);
    await db
      .update(s.serviceListings)
      .set({ sales30d: 5, listedAt: new Date('2026-10-01T00:00:00Z') })
      .where(eq(s.serviceListings.id, world.att.listingId));
    await db
      .update(s.serviceListings)
      .set({ sales30d: 9, listedAt: new Date('2026-10-09T00:00:00Z') })
      .where(eq(s.serviceListings.id, third.listingId));
    expect(await slugs('_sort=popular&_order=desc')).toEqual([third.slug, world.att.slug, world.icloud.slug]);
    expect(await slugs('_sort=popular&_order=asc')).toEqual([world.icloud.slug, world.att.slug, third.slug]);
    expect(await slugs('_sort=listedAt&_order=desc')).toEqual([third.slug, world.att.slug, world.icloud.slug]);
    expect(await slugs('_sort=listedAt&_order=asc')).toEqual([world.att.slug, third.slug, world.icloud.slug]);
    // No number leaks through the popularity sort.
    expect(JSON.stringify(body(await get('/store/v1/services?_sort=popular')))).not.toContain('sales');
  });

  describe('the list in group order (decision 090)', () => {
    /**
     * A shop of three groups whose `sort` differs from their id order (Carrier unlock, then Apple, then Credits) and whose services
     * have positions that differ from their id order, so neither the ids nor the titles tell the order of the groups or of a group.
     * `everything` is the order `_sort=group` must give.
     */
    async function groupedShop() {
      const { db } = await testDb();
      const world = await storefrontWorld(db);
      const apple = world.icloud.categoryId;
      const carrier = (await db.select().from(s.services).where(eq(s.services.id, world.att.serviceId)))[0]!
        .categoryId!;
      await db.update(s.serviceCategories).set({ sort: 2 }).where(eq(s.serviceCategories.id, apple));
      await db.update(s.serviceCategories).set({ sort: 1 }).where(eq(s.serviceCategories.id, carrier));
      const credits = await insertCategory(db, { name: 'Credits', type: 'server', sort: 3 });
      await db.update(s.services).set({ sort: 30 }).where(eq(s.services.id, world.icloud.serviceId));
      await db.update(s.services).set({ sort: 5 }).where(eq(s.services.id, world.att.serviceId));
      const appleTwo = await addService(world, 'Apple two', '4.0000', apple, { service: { sort: 10 } });
      const appleThree = await addService(world, 'Apple three', '5.0000', apple, { service: { sort: 20 } });
      const carrierTwo = await addService(world, 'Carrier two', '6.0000', carrier, { service: { sort: 1 } });
      const server = await addService(world, 'Server credit', '7.0000', credits, { type: 'server' });
      const everything = [
        carrierTwo.slug,
        world.att.slug,
        appleTwo.slug,
        appleThree.slug,
        world.icloud.slug,
        server.slug,
      ];
      return { world, apple, carrier, credits, appleTwo, appleThree, carrierTwo, server, everything };
    }
    /** The slugs of a list request and its `x-total-count`. */
    const listed = async (query: string) => {
      const res = await get(`/store/v1/services?${query}`);
      return { slugs: body(res).map((row: { slug: string }) => row.slug), total: res.headers['x-total-count'] };
    };

    it('lists every service group by group: the groups in menu order, the services of a group in the staff order', async () => {
      const shop = await groupedShop();
      expect((await listed('_sort=group')).slugs).toEqual(shop.everything);
      expect((await listed('_sort=group&_order=asc')).slugs).toEqual(shop.everything);
      // Descending reverses the whole sequence: the last group first, and inside a group the last service first.
      const reversed = await listed('_sort=group&_order=desc');
      expect(reversed.slugs).toEqual([...shop.everything].reverse());
      expect(reversed.total).toBe('6');
      // A key before `group` still counts (the featured service leads); keys after it only break ties that cannot happen.
      expect((await listed('_sort=featured,group&_order=desc,asc')).slugs).toEqual([
        shop.world.icloud.slug,
        ...shop.everything.filter((slug) => slug !== shop.world.icloud.slug),
      ]);
      expect((await listed('_sort=group,title&_order=asc,desc')).slugs).toEqual(shop.everything);
    });

    it('composes with the category and the type filters, and counts exactly', async () => {
      const shop = await groupedShop();
      const appleOnly = [shop.appleTwo.slug, shop.appleThree.slug, shop.world.icloud.slug];
      expect((await listed(`_sort=group&categoryId=${shop.apple}`)).slugs).toEqual(appleOnly);
      expect((await listed(`_sort=group&_order=desc&categoryId=${shop.apple}`)).slugs).toEqual(
        [...appleOnly].reverse(),
      );
      // Two groups given in the opposite order still come in the order of the menu.
      expect((await listed(`_sort=group&categoryId=${shop.apple}&categoryId=${shop.carrier}`)).slugs).toEqual([
        shop.carrierTwo.slug,
        shop.world.att.slug,
        ...appleOnly,
      ]);
      expect(await listed('_sort=group&type=server')).toEqual({ slugs: [shop.server.slug], total: '1' });
      const imei = await listed('_sort=group&type=imei');
      expect(imei.slugs).toEqual(shop.everything.filter((slug) => slug !== shop.server.slug));
      expect(imei.total).toBe('5');
      expect((await listed('_sort=group&brand=apple')).slugs).toEqual([shop.world.att.slug, shop.world.icloud.slug]);
    });

    it('composes with the price bounds (the priced path) and with a price sort named before or after it', async () => {
      const shop = await groupedShop();
      // 4.5 and up leaves out the iCloud check (3.99) and Apple two (4.00).
      const dear = [shop.carrierTwo.slug, shop.world.att.slug, shop.appleThree.slug, shop.server.slug];
      expect(await listed('_sort=group&minPrice=4.5')).toEqual({ slugs: dear, total: '4' });
      expect((await listed('_sort=group&_order=desc&minPrice=4.5')).slugs).toEqual([...dear].reverse());
      expect((await listed('_sort=group&minPrice=4.5&maxPrice=6.5')).slugs).toEqual([
        shop.carrierTwo.slug,
        shop.appleThree.slug,
      ]);
      // The page is cut after the order and the filter: the second service of the filtered sequence, and the exact total.
      expect(await listed('_sort=group&minPrice=4.5&_start=1&_end=2')).toEqual({
        slugs: [shop.world.att.slug],
        total: '4',
      });
      // `group` first: a place is unique, so a price after it changes nothing. `price` first: it wins, and ties would keep the group order.
      expect((await listed('_sort=group,price&_order=asc,asc')).slugs).toEqual(shop.everything);
      expect((await listed('_sort=price,group&_order=asc,asc')).slugs).toEqual([
        shop.world.icloud.slug,
        shop.appleTwo.slug,
        shop.appleThree.slug,
        shop.carrierTwo.slug,
        shop.server.slug,
        shop.world.att.slug,
      ]);
    });

    it('pages in group order without repeating or skipping a service, with the exact total', async () => {
      const shop = await groupedShop();
      const first = await listed('_sort=group&_start=0&_end=3');
      const second = await listed('_sort=group&_start=3&_end=6');
      expect(first).toEqual({ slugs: shop.everything.slice(0, 3), total: '6' });
      expect(second).toEqual({ slugs: shop.everything.slice(3), total: '6' });
      const lastFirst = await listed('_sort=group&_order=desc&_start=0&_end=4');
      const lastSecond = await listed('_sort=group&_order=desc&_start=4&_end=8');
      expect([...lastFirst.slugs, ...lastSecond.slugs]).toEqual([...shop.everything].reverse());
      expect(lastSecond.total).toBe('6');
    });

    it('leaves the default order as it was', async () => {
      const shop = await groupedShop();
      const plain = (await listed('')).slugs;
      // The staff order of the list: featured first, then the listing position, then the title.
      expect(plain).toEqual((await listed('_sort=featured,sort,title&_order=desc,asc,asc')).slugs);
      expect(plain[0]).toBe(shop.world.icloud.slug);
      expect(plain.at(-1)).toBe(shop.world.att.slug);
      expect(plain).not.toEqual(shop.everything);
      expect(new Set(plain)).toEqual(new Set(shop.everything));
    });

    it('orders the matches of the database search by group like any other sort', async () => {
      const shop = await groupedShop();
      // "two" is in the titles of Apple two and Carrier two: Carrier unlock comes before Apple in the menu.
      expect((await listed('q=two&_sort=group')).slugs).toEqual([shop.carrierTwo.slug, shop.appleTwo.slug]);
      expect(await listed('q=two&_sort=group&_order=desc')).toEqual({
        slugs: [shop.appleTwo.slug, shop.carrierTwo.slug],
        total: '2',
      });
    });

    it('draws the groups in the order of the menu: the first appearance of each group in the list is the order of the categories route', async () => {
      await groupedShop();
      const rows = body(await get('/store/v1/services?_sort=group')) as Array<{ category: { id: number } }>;
      const appearances = [...new Set(rows.map((row) => row.category.id))];
      const menu = (body(await get('/store/v1/categories')).categories as Array<{ id: number }>).map((row) => row.id);
      expect(appearances).toEqual(menu);
      expect(menu).toHaveLength(3);
      // Each group's services stay together: no group appears twice in a row of headers.
      const changes = rows.filter((row, i) => i > 0 && row.category.id !== rows[i - 1]!.category.id);
      expect(changes).toHaveLength(2);
    });
  });
});

describe('GET /store/v1/categories', () => {
  it('lists the categories with a sellable listed service, their counts and names, in category order', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    await db.update(s.serviceCategories).set({ sort: 2 }).where(eq(s.serviceCategories.id, world.icloud.categoryId));
    const carrierId = (await db.select().from(s.services).where(eq(s.services.id, world.att.serviceId)))[0]!
      .categoryId!;
    await db.update(s.serviceCategories).set({ sort: 1 }).where(eq(s.serviceCategories.id, carrierId));

    const res = await get('/store/v1/categories');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    expect(body(res)).toEqual({
      categories: [
        { id: carrierId, slug: `${carrierId}-carrier-unlock`, name: 'Carrier unlock', type: 'imei', serviceCount: 1 },
        {
          id: world.icloud.categoryId,
          slug: `${world.icloud.categoryId}-apple`,
          name: 'Apple',
          type: 'imei',
          serviceCount: 1,
        },
      ],
    });
    // The menu takes no language: a `locale` an old client still sends is ignored (plain query, decision 039).
    expect(body(await get('/store/v1/categories?locale=tr'))).toEqual(body(res));
  });

  it('never counts what the shop cannot sell: B2B-only or inactive categories, unlisted, unpriced or disabled services', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const b2b = await insertCategory(db, { name: 'B2B only', allowedGroupIds: [world.groups.vip] });
    const off = await insertCategory(db, { name: 'Switched off', isActive: false });
    const open = await insertCategory(db, { name: 'Open' });
    const make = async (
      categoryId: number,
      name: string,
      extra: Partial<typeof s.services.$inferInsert> = {},
      price = true,
    ) => {
      const id = await insertService(db, categoryId, {
        name,
        basePrice: '1.0000',
        cost: '0.1000',
        effectiveCost: '0.1000',
        ...extra,
      });
      if (price)
        await db.insert(s.serviceGroupPrices).values({ serviceId: id, groupId: world.groups.retail, price: '5.0000' });
      return id;
    };
    await insertListing(db, await make(b2b, 'a'), { slug: 'a' });
    await insertListing(db, await make(off, 'b'), { slug: 'b' });
    await insertListing(db, await make(open, 'c', { status: 'disabled' }), { slug: 'c' });
    // Decision 083: unpriced is no typed price and no cost (with a cost the shop sells at it).
    await insertListing(db, await make(open, 'd', { cost: '0', effectiveCost: '0' }, false), { slug: 'd' });
    await insertListing(db, await make(open, 'e'), { slug: 'e', isListed: false });
    const ok = await make(open, 'f');
    await insertListing(db, ok, { slug: 'f' });
    const names = body(await get('/store/v1/categories')).categories.map(
      (c: { name: string; serviceCount: number }) => [c.name, c.serviceCount],
    );
    expect(names).toContainEqual(['Open', 1]);
    expect(names.map(([name]: [string]) => name)).not.toContain('B2B only');
    expect(names.map(([name]: [string]) => name)).not.toContain('Switched off');
  });

  it('gives each category a count equal to the list total filtered by it', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const extra = await insertCategory(db, { name: 'Extra' });
    for (const name of ['One', 'Two', 'Three']) {
      const id = await insertService(db, extra, { name, basePrice: '1.0000', cost: '0.1000', effectiveCost: '0.1000' });
      await db.insert(s.serviceGroupPrices).values({ serviceId: id, groupId: world.groups.retail, price: '5.0000' });
      await insertListing(db, id, { slug: name.toLowerCase(), publicTitle: name });
    }
    const { categories } = body(await get('/store/v1/categories'));
    expect(categories.length).toBe(3);
    for (const category of categories as Array<{ id: number; serviceCount: number }>) {
      const res = await get(`/store/v1/services?categoryId=${category.id}&_start=0&_end=1`);
      expect(res.headers['x-total-count']).toBe(String(category.serviceCount));
    }
  });

  it('lists more than 500 categories: the menu holds up to 2000 (decision 090)', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const created = await db
      .insert(s.serviceCategories)
      .values(Array.from({ length: 499 }, (_, i) => ({ name: `Group ${i}`, type: 'imei' as const })))
      .returning({ id: s.serviceCategories.id });
    const serviceIds: number[] = [];
    for (const { id } of created) {
      serviceIds.push(await insertService(db, id, { basePrice: '1.0000', cost: '0.1000', effectiveCost: '0.1000' }));
    }
    await db
      .insert(s.serviceGroupPrices)
      .values(serviceIds.map((serviceId) => ({ serviceId, groupId: world.groups.retail, price: '5.0000' })));
    await db.insert(s.serviceListings).values(
      serviceIds.map((serviceId) => ({
        serviceId,
        slug: `group-${serviceId}`,
        publicTitle: `Group ${serviceId}`,
        isListed: true,
      })),
    );
    const { categories } = body(await get('/store/v1/categories'));
    // The two groups of the world and the 499 made here: the old ceiling of 500 would have cut the last one.
    expect(categories).toHaveLength(501);
    expect(categories.at(-1).id).toBe(Math.max(...created.map((row) => row.id)));
  });

  it('is empty without a retail group', async () => {
    expect(body(await get('/store/v1/categories'))).toEqual({ categories: [] });
  });
});

describe('the shop settings of decision 088: the config and the hidden service types', () => {
  /** Writes settings rows as the route would, then forgets the cached snapshot (the route does that after its commit). */
  async function setShop(values: Record<string, unknown>) {
    const { db } = await testDb();
    for (const [key, value] of Object.entries(values)) {
      await db.insert(s.settings).values({ key, value }).onConflictDoUpdate({ target: s.settings.key, set: { value } });
    }
    await clearIdentityCaches(t);
  }
  /** A priced, listed service of a type in its own category of that type. */
  async function addTyped(world: Awaited<ReturnType<typeof storefrontWorld>>, name: string, type: 'server' | 'imei') {
    const { db } = world;
    const categoryId = await insertCategory(db, { name: `${name} group`, type });
    const serviceId = await insertService(db, categoryId, {
      name,
      type,
      basePrice: '1.0000',
      cost: '0.1000',
      effectiveCost: '0.1000',
      slaMinutes: 30,
    });
    await db.insert(s.serviceGroupPrices).values({ serviceId, groupId: world.groups.retail, price: '4.0000' });
    const slug = name.toLowerCase().replace(/\W+/g, '-');
    await insertListing(db, serviceId, { slug, publicTitle: name });
    return { serviceId, categoryId, slug };
  }
  const slugs = async (query: string) =>
    body(await get(query === '' ? '/store/v1/services' : `/store/v1/services?${query}`)).map(
      (row: { slug: string }) => row.slug,
    );

  // The snapshot of the settings lives in the cache Redis: a stale one must neither reach these tests nor leave them.
  beforeEach(async () => {
    await clearIdentityCaches(t);
  });
  afterEach(async () => {
    const { db } = await testDb();
    await db.delete(s.settings);
    await clearIdentityCaches(t);
  });

  it('GET /store/v1/config shows the Help Center switch, the types on show and the contact details, defaults first', async () => {
    const before = body(await get('/store/v1/config'));
    expect(before.helpCenter).toBe(true);
    expect(before.serviceTypes).toEqual([...SERVICE_TYPES]);
    expect(before.contact).toEqual({ telegram: null, email: null, phone: null, facebook: null });
    expect(before.policies).toEqual({ guestCheckout: true, withdrawalWaiver: true });

    await setShop({
      helpCenter: false,
      hiddenServiceTypes: ['server'],
      contactTelegram: 'https://t.me/example_shop',
      contactFacebook: '',
      contactEmail: 'support@shop.example',
      contactPhone: '+44 20 7946 0000',
    });
    const after = body(await get('/store/v1/config'));
    expect(after.helpCenter).toBe(false);
    expect(after.serviceTypes).toEqual(SERVICE_TYPES.filter((type) => type !== 'server'));
    expect(after.contact).toEqual({
      telegram: 'https://t.me/example_shop',
      email: 'support@shop.example',
      phone: '+44 20 7946 0000',
      facebook: null,
    });
    // The policies stay the two switches.
    expect(after.policies).toEqual({ guestCheckout: true, withdrawalWaiver: true });

    // A damaged row reads as the default: the shop keeps working.
    await setShop({ helpCenter: 'no', hiddenServiceTypes: 'server', contactEmail: 7 });
    const damaged = body(await get('/store/v1/config'));
    expect(damaged.helpCenter).toBe(true);
    expect(damaged.serviceTypes).toEqual([...SERVICE_TYPES]);
    expect(damaged.contact.email).toBeNull();
    // A list that would hide every type hides none (the route refuses it: "Keep at least one service type on show.").
    await setShop({ hiddenServiceTypes: [...SERVICE_TYPES] });
    expect(body(await get('/store/v1/config')).serviceTypes).toEqual([...SERVICE_TYPES]);
  });

  it('leaves a hidden type out of the list and its total, with or without a filter, and brings it back when shown again', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const credit = await addTyped(world, 'Server credit', 'server');
    const shown = [world.icloud.slug, world.att.slug];
    expect(new Set(await slugs(''))).toEqual(new Set([...shown, credit.slug]));

    await setShop({ hiddenServiceTypes: ['server'] });
    const list = await get('/store/v1/services');
    expect(list.statusCode).toBe(200);
    expect(list.headers['x-total-count']).toBe('2');
    expect(body(list).map((row: { slug: string }) => row.slug)).toEqual(shown);
    // A type filter on a hidden type finds nothing (never an error); with a type on show it keeps that type only.
    const onHidden = await get('/store/v1/services?type=server');
    expect(onHidden.statusCode).toBe(200);
    expect(body(onHidden)).toEqual([]);
    expect(onHidden.headers['x-total-count']).toBe('0');
    expect(await slugs('type=server&type=imei')).toEqual(shown);
    expect(await slugs(`categoryId=${credit.categoryId}`)).toEqual([]);
    // The price path (every match priced in code) and the search keep it out too.
    expect(new Set(await slugs('_sort=price&_order=asc'))).toEqual(new Set(shown));
    expect(await slugs('maxPrice=1000&type=server')).toEqual([]);
    expect(await slugs('q=credit')).toEqual([]);

    await setShop({ hiddenServiceTypes: [] });
    expect(new Set(await slugs(''))).toEqual(new Set([...shown, credit.slug]));
    expect(await slugs('type=server')).toEqual([credit.slug]);
    expect(await slugs('q=credit')).toEqual([credit.slug]);
  });

  it('answers 404 for the page of a hidden type, and the page again once the type is on show', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const credit = await addTyped(world, 'Server credit', 'server');
    expect((await get(`/store/v1/services/${credit.slug}`)).statusCode).toBe(200);
    await setShop({ hiddenServiceTypes: ['server'] });
    const hidden = await get(`/store/v1/services/${credit.slug}`);
    expect(hidden.statusCode).toBe(404);
    expect(body(hidden).code).toBe('NOT_FOUND');
    // A page of a type on show is not touched.
    expect((await get(`/store/v1/services/${world.icloud.slug}`)).statusCode).toBe(200);
    await setShop({ hiddenServiceTypes: [] });
    expect((await get(`/store/v1/services/${credit.slug}`)).statusCode).toBe(200);
  });

  it('leaves the categories of a hidden type out of the menu and never counts a hidden service', async () => {
    const { db } = await testDb();
    const world = await storefrontWorld(db);
    const credit = await addTyped(world, 'Server credit', 'server');
    // A category holds services of its own type only (`services_category_type_fk`), so hiding a type takes whole categories away.
    const menu = async (): Promise<[number, number][]> =>
      body(await get('/store/v1/categories')).categories.map((row: { id: number; serviceCount: number }) => [
        row.id,
        row.serviceCount,
      ]);
    const before = await menu();
    expect(before).toContainEqual([credit.categoryId, 1]);

    await setShop({ hiddenServiceTypes: ['server'] });
    const hidden = await menu();
    expect(hidden.map(([id]) => id)).not.toContain(credit.categoryId);
    // The categories of the types on show keep their counts.
    expect(hidden).toEqual(before.filter(([id]) => id !== credit.categoryId));
    // The count still equals the list total filtered by the category: nothing of the hidden one.
    const res = await get(`/store/v1/services?categoryId=${credit.categoryId}&_start=0&_end=1`);
    expect(res.headers['x-total-count']).toBe('0');

    await setShop({ hiddenServiceTypes: [] });
    expect(await menu()).toContainEqual([credit.categoryId, 1]);
  });
});
