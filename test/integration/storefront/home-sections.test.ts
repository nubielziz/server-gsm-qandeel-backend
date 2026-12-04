// Integration tests of the home page sections (decision 089): the console routes under /admin/home-sections (list, create of both kinds,
// change with every source move and the picks, delete, the order of the sections, and the four picture routes of a section of kind
// `images`) with every refusal, the limit of 12 sections and 6 pictures, the audit rows and the permissions, the three starting sections of
// the migration, and the public GET /store/v1/home-sections: every source, the limit, what is left out and when, the card of the shop's own
// service list, the currency and the cache header.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { schema as s } from '@src/infra/db';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory, insertService } from '../../support/catalog';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { jpegImage, pngImage, webpImage } from '../../support/images';
import { multipartRequest } from '../../support/machine-orders';
import { HOME_SECTIONS_SUFFIX, migrationStatements } from '../../support/migration-files';
import { freshClientIp } from '../../support/pipeline-routes';
import { CONSOLE_ORIGIN } from '../../support/staff-console';
import { insertListing, storefrontWorld } from '../../support/storefront';

let t: TestApp;
let admin: AdminApi;

beforeAll(async () => {
  t = await createTestApp();
});
beforeEach(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  admin = await adminWith(t, ['storefront:*'], { name: 'Rami K.' });
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test bodies are untyped JSON
const json = (res: LightMyRequestResponse): any => JSON.parse(res.body);
const ISO = expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);

/** A picked service as the console reads it. */
interface Pick {
  id: number;
  name: string;
  type: string;
  categoryName: string;
  onSale: boolean;
}

/** A picture of a section as the console reads it. */
interface Picture {
  id: number;
  title: string;
  linkUrl: string | null;
  imageUrl: string;
  imageWidth: number;
  imageHeight: number;
}

/** A section as every console route answers it. */
interface Section {
  id: number;
  title: string;
  kind: 'services' | 'images';
  source: string | null;
  categoryId: number | null;
  categoryName: string | null;
  serviceLimit: number | null;
  isActive: boolean;
  sort: number;
  services: Pick[];
  images: Picture[];
  createdAt: string;
  updatedAt: string;
}

/** A card as the shop reads it (the fields these tests look at). */
interface Card {
  id: number;
  slug: string;
  title: string;
  category: { id: number; slug: string; name: string };
  price: {
    currency: string;
    fxRate: string;
    net: string;
    tax: string;
    gross: string;
    taxRate: string;
    taxCountry: string | null;
  };
}

/** A section as the shop reads it. */
interface PublicSection {
  id: number;
  title: string;
  kind: 'services' | 'images';
  source: string | null;
  category: Card['category'] | null;
  services: Card[];
  images: Array<{ id: number; title: string; linkUrl: string | null; imageUrl: string; width: number; height: number }>;
}

/** A picture as the console recommends it (1400 x 832); another width gives another file. */
const picture = (width = 1400, height = 832) => jpegImage(width, height);

/** Creates a section through the route and returns the row it answers. */
async function make(body: Record<string, unknown>): Promise<Section> {
  const res = await admin.post('/admin/home-sections', body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as Section;
}

/** Creates a section of kind `images`. */
const makeImages = (title = 'Offers') => make({ title, kind: 'images' });

interface PictureFields {
  readonly file?: Uint8Array | null;
  readonly title?: string | null;
  readonly linkUrl?: string;
  readonly as?: AdminApi;
  readonly csrf?: boolean;
  readonly type?: string;
}

/** Posts the form of a new picture as the console does (session cookie, CSRF token, console origin), from a fresh address. */
function pictureForm(sectionId: number, fields: PictureFields = {}) {
  const form = new FormData();
  if (fields.file !== null) {
    form.set('file', new File([fields.file ?? picture()], 'offer.jpg', { type: fields.type ?? 'image/jpeg' }));
  }
  if (fields.title !== null) form.set('title', fields.title ?? 'Unlock any iPhone');
  if (fields.linkUrl !== undefined) form.set('linkUrl', fields.linkUrl);
  const session = (fields.as ?? admin).session;
  const headers = fields.csrf === false ? { ...session.headers } : { ...session.mutationHeaders };
  return multipartRequest(t, `/admin/home-sections/${sectionId}/images`, form, { ...headers, origin: CONSOLE_ORIGIN });
}

/** Adds a picture and returns the whole section the route answers. */
async function addPicture(sectionId: number, fields: PictureFields = {}): Promise<Section> {
  const res = await pictureForm(sectionId, fields);
  expect(res.statusCode, res.body).toBe(201);
  return json(res) as Section;
}

/** Fills a section of kind `images` with this many different pictures; returns the section as the last upload answered it. */
async function fillPictures(sectionId: number, count: number): Promise<Section> {
  let last: Section | undefined;
  for (let index = 1; index <= count; index += 1) {
    last = await addPicture(sectionId, { file: picture(1400 + index), title: `Picture ${index}` });
  }
  return last!;
}

/** Inserts this many sections straight into the table (manual, position 1 to count) and returns their ids. */
async function fillSections(count: number): Promise<number[]> {
  const { db } = await testDb();
  const rows = await db
    .insert(s.homeSections)
    .values(
      Array.from({ length: count }, (_, index) => ({
        title: `Section ${index + 1}`,
        kind: 'services' as const,
        source: 'manual' as const,
        serviceLimit: 8,
        sort: index + 1,
      })),
    )
    .returning({ id: s.homeSections.id });
  return rows.map((row) => row.id);
}

/** Runs the statement of the migration that inserts the three starting sections (a reset empties every table, the migration ran once). */
async function seedStartingSections(): Promise<void> {
  const { pool } = await testDb();
  const inserts = migrationStatements(HOME_SECTIONS_SUFFIX).filter((statement) =>
    statement.startsWith('INSERT INTO "home_sections"'),
  );
  expect(inserts).toHaveLength(1);
  await pool.query(inserts[0]!);
}

const sectionRows = async () => (await testDb()).db.select().from(s.homeSections).orderBy(s.homeSections.id);
const pickRows = async () =>
  (await testDb()).db
    .select()
    .from(s.homeSectionServices)
    .orderBy(s.homeSectionServices.sectionId, s.homeSectionServices.sort);
const pictureRows = async () =>
  (await testDb()).db
    .select()
    .from(s.homeSectionImages)
    .orderBy(s.homeSectionImages.sectionId, s.homeSectionImages.sort, s.homeSectionImages.id);
const fileRows = async () => (await testDb()).db.select().from(s.files).orderBy(s.files.id);
const auditRows = async () => (await testDb()).db.select().from(s.auditLogs).orderBy(s.auditLogs.id);
const auditActions = async () => (await auditRows()).map((row) => row.action);
const idsOf = (rows: ReadonlyArray<{ id: number }>) => rows.map((row) => row.id);

type World = Awaited<ReturnType<typeof storefrontWorld>>;

/** What `addService` answers. */
interface Added {
  readonly serviceId: number;
  readonly listingId: number;
  readonly slug: string;
}

/** A service the shop can sell (a switched-on page and a retail price) in a group; `listing` and `service` change the rows. */
async function addService(
  world: World,
  name: string,
  categoryId: number,
  options: {
    type?: 'imei' | 'server' | 'remote' | 'file';
    listing?: Partial<typeof s.serviceListings.$inferInsert>;
    service?: Partial<typeof s.services.$inferInsert>;
  } = {},
): Promise<Added> {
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
  await db.insert(s.serviceGroupPrices).values({ serviceId, groupId: world.groups.retail, price: '5.0000' });
  const slug = name.toLowerCase().replace(/\W+/g, '-');
  const listingId = await insertListing(db, serviceId, { slug, publicTitle: name, ...options.listing });
  return { serviceId, listingId, slug };
}

/**
 * The shop of the tests: the usual storefront (iCloud check in "Apple", AT&T unlock in "Carrier unlock", USD and GBP) and two more
 * services in "Apple", Alpha and Bravo, none of them featured, sold or listed before the others.
 */
async function shopWorld() {
  const { db } = await testDb();
  const world = await storefrontWorld(db);
  const apple = world.icloud.categoryId;
  const alpha = await addService(world, 'Alpha', apple);
  const bravo = await addService(world, 'Bravo', apple);
  return { world, apple, alpha, bravo, icloud: world.icloud, att: world.att };
}

const ICLOUD = 'icloud-clean-lost-check';
const ATT = 'att-usa-premier-unlock';

/** Writes a column of a listing (sales, first publication, switch, featured). */
async function setListing(listingId: number, values: Partial<typeof s.serviceListings.$inferInsert>) {
  const { db } = await testDb();
  await db.update(s.serviceListings).set(values).where(eq(s.serviceListings.id, listingId));
}

const shopGet = (query = '') =>
  t.app.inject({ method: 'GET', url: `/store/v1/home-sections${query}`, remoteAddress: freshClientIp() });

/** The sections the shop answers (the answer must be a 200). */
async function shopSections(query = ''): Promise<PublicSection[]> {
  const res = await shopGet(query);
  expect(res.statusCode, res.body).toBe(200);
  return json(res).sections as PublicSection[];
}

/** The rows of the shop's own service list (`GET /store/v1/services`), whole, with the extra query text (`&currency=GBP`). */
async function shopList(query = ''): Promise<Card[]> {
  const res = await t.app.inject({
    method: 'GET',
    url: `/store/v1/services?_start=0&_end=100${query}`,
    remoteAddress: freshClientIp(),
  });
  expect(res.statusCode, res.body).toBe(200);
  return json(res) as Card[];
}

const slugsOf = (section: { services: Array<{ slug: string }> } | undefined) =>
  (section?.services ?? []).map((card) => card.slug);
const titlesOf = (sections: Array<{ title: string }>) => sections.map((section) => section.title);
const sectionOf = (sections: PublicSection[], title: string) => sections.find((section) => section.title === title);

/** Writes shop settings as the settings route would, then forgets the cached snapshot (the route does that after its commit). */
async function setShop(values: Record<string, unknown>) {
  const { db } = await testDb();
  for (const [key, value] of Object.entries(values)) {
    await db.insert(s.settings).values({ key, value }).onConflictDoUpdate({ target: s.settings.key, set: { value } });
  }
  await clearIdentityCaches(t);
}

describe('the three starting sections', () => {
  it('are inserted by the migration as active sections of kind services at positions 1, 2 and 3, eight services each', async () => {
    await seedStartingSections();
    const res = await admin.get('/admin/home-sections');
    expect(res.status).toBe(200);
    expect(res.total).toBe(3);
    expect(
      res.body.map((row: Section) => [row.title, row.kind, row.source, row.serviceLimit, row.isActive, row.sort]),
    ).toEqual([
      ['Featured services', 'services', 'featured', 8, true, 1],
      ['Best sellers', 'services', 'popular', 8, true, 2],
      ['New arrivals', 'services', 'newest', 8, true, 3],
    ]);
    for (const row of res.body as Section[]) {
      expect(row).toMatchObject({ categoryId: null, categoryName: null, services: [], images: [] });
    }
  });

  it('can be changed, switched off, ordered and deleted like any other section, and a new one goes after them', async () => {
    await seedStartingSections();
    const [featured, best, fresh] = await sectionRows();
    expect(
      (await admin.patch(`/admin/home-sections/${featured!.id}`, { title: 'BLACK DISCOUNT', serviceLimit: 4 })).body,
    ).toMatchObject({
      title: 'BLACK DISCOUNT',
      serviceLimit: 4,
    });
    expect((await admin.patch(`/admin/home-sections/${best!.id}`, { isActive: false })).body.isActive).toBe(false);
    expect((await admin.delete(`/admin/home-sections/${fresh!.id}`)).status).toBe(204);
    // A new section goes after the last one that is left (positions 1 and 2), so it takes position 3 again.
    expect((await make({ title: 'After the starting ones', kind: 'services' })).sort).toBe(3);
    // Reversed, the first and the last swap and the middle one does not move.
    expect(
      (await admin.post('/admin/home-sections/order', { ids: idsOf(await sectionRows()).reverse() })).body,
    ).toEqual({ updated: 2 });
  });

  it('are what the shop shows on a day with listed services: the featured ones, the best sellers and the newest pages', async () => {
    await seedStartingSections();
    const shop = await shopWorld();
    await setListing(shop.att.listingId, { sales30d: 7, listedAt: new Date('2026-10-05T00:00:00.000Z') });
    await setListing(shop.icloud.listingId, { sales30d: 3, listedAt: new Date('2026-10-01T00:00:00.000Z') });

    const sections = await shopSections();
    expect(titlesOf(sections)).toEqual(['Featured services', 'Best sellers', 'New arrivals']);
    expect(sections.map((section) => section.source)).toEqual(['featured', 'popular', 'newest']);
    expect(slugsOf(sections[0])).toEqual([ICLOUD]);
    expect(slugsOf(sections[1]).slice(0, 2)).toEqual([ATT, ICLOUD]);
    expect(slugsOf(sections[2]).slice(0, 2)).toEqual([ATT, ICLOUD]);
  });

  it('show nothing on a shop with no listed service: the answer is an empty list', async () => {
    await seedStartingSections();
    expect(await shopSections()).toEqual([]);
    await shopWorld();
    const { db } = await testDb();
    await db.update(s.serviceListings).set({ isListed: false });
    expect(await shopSections()).toEqual([]);
  });
});

describe('GET /admin/home-sections', () => {
  it('lists every section in the staff order, then by id, with the whole row, the picks and the pictures, and the total', async () => {
    const shop = await shopWorld();
    const first = await make({ title: 'First', kind: 'services', source: 'category', categoryId: shop.apple });
    const second = await make({
      title: 'Second',
      kind: 'services',
      serviceIds: [shop.att.serviceId, shop.icloud.serviceId],
    });
    const third = await makeImages('Third');
    await addPicture(third.id, {
      file: pngImage(1000, 600),
      type: 'image/png',
      title: 'Offer',
      linkUrl: '/services',
    });
    // Put the third one before the others by its position, and switch the second off.
    const { db } = await testDb();
    await db.update(s.homeSections).set({ sort: 0 }).where(eq(s.homeSections.id, third.id));
    await db.update(s.homeSections).set({ isActive: false }).where(eq(s.homeSections.id, second.id));

    const res = await admin.get('/admin/home-sections');
    expect(res.status).toBe(200);
    expect(res.total).toBe(3);
    expect(idsOf(res.body)).toEqual([third.id, first.id, second.id]);
    expect(res.body[0]).toEqual({
      id: third.id,
      title: 'Third',
      kind: 'images',
      source: null,
      categoryId: null,
      categoryName: null,
      serviceLimit: null,
      isActive: true,
      sort: 0,
      services: [],
      images: [
        {
          id: expect.any(Number),
          title: 'Offer',
          linkUrl: '/services',
          imageUrl: expect.stringMatching(/^\/store\/v1\/media\/[0-9a-f]{64}\.png$/),
          imageWidth: 1000,
          imageHeight: 600,
        },
      ],
      createdAt: ISO,
      updatedAt: ISO,
    });
    expect(res.body[1]).toEqual({
      id: first.id,
      title: 'First',
      kind: 'services',
      source: 'category',
      categoryId: shop.apple,
      categoryName: 'Apple',
      serviceLimit: 8,
      isActive: true,
      sort: 1,
      services: [],
      images: [],
      createdAt: ISO,
      updatedAt: ISO,
    });
    expect(res.body[2]).toMatchObject({ id: second.id, isActive: false, sort: 2 });
    expect(res.body[2].services).toEqual([
      {
        id: shop.att.serviceId,
        name: 'AT&T USA Premier Unlock',
        type: 'imei',
        categoryName: 'Carrier unlock',
        onSale: true,
      },
      {
        id: shop.icloud.serviceId,
        name: 'iCloud Clean / Lost Check',
        type: 'imei',
        categoryName: 'Apple',
        onSale: true,
      },
    ]);
  });

  it('marks a pick the shop cannot sell now: a page that is off or a type that is hidden', async () => {
    const shop = await shopWorld();
    const creditGroup = await insertCategory(shop.world.db, { name: 'Credit', type: 'server' });
    const credit = await addService(shop.world, 'Server credit', creditGroup, { type: 'server' });
    const quiet = await addService(shop.world, 'Quiet page', shop.apple, { listing: { isListed: false } });
    await make({
      title: 'Picks',
      kind: 'services',
      serviceIds: [shop.icloud.serviceId, quiet.serviceId, credit.serviceId],
    });
    const marks = async () =>
      ((await admin.get('/admin/home-sections')).body[0] as Section).services.map((pick) => [pick.id, pick.onSale]);
    expect(await marks()).toEqual([
      [shop.icloud.serviceId, true],
      [quiet.serviceId, false],
      [credit.serviceId, true],
    ]);
    await setShop({ hiddenServiceTypes: ['server'] });
    expect(await marks()).toEqual([
      [shop.icloud.serviceId, true],
      [quiet.serviceId, false],
      [credit.serviceId, false],
    ]);
    await setShop({ hiddenServiceTypes: [] });
    await setListing(quiet.listingId, { isListed: true });
    expect((await marks()).map(([, mark]) => mark)).toEqual([true, true, true]);
  });

  it('marks every pick as not on sale while the shop has no retail group', async () => {
    const { db } = await testDb();
    const service = await insertService(db, await insertCategory(db, { name: 'Apple' }), { name: 'Lonely' });
    const section = await make({ title: 'Picks', kind: 'services', serviceIds: [service] });
    expect(section.services).toEqual([
      { id: service, name: 'Lonely', type: 'imei', categoryName: 'Apple', onSale: false },
    ]);
  });

  it('filters by isActive, sorts, pages, and refuses an unknown filter or sort', async () => {
    const a = await make({ title: 'A', kind: 'services' });
    await make({ title: 'B', kind: 'services' });
    const { db } = await testDb();
    await db.update(s.homeSections).set({ isActive: false }).where(eq(s.homeSections.id, a.id));

    const active = await admin.get('/admin/home-sections?isActive=true');
    expect(active.total).toBe(1);
    expect(active.body.map((row: Section) => row.title)).toEqual(['B']);
    expect((await admin.get('/admin/home-sections?isActive=false&_start=0&_end=1')).total).toBe(1);
    const byId = await admin.get('/admin/home-sections?_sort=id&_order=desc');
    expect(byId.body.map((row: Section) => row.title)).toEqual(['B', 'A']);
    expect((await admin.get('/admin/home-sections?_start=1&_end=2')).body).toHaveLength(1);
    expect((await admin.get('/admin/home-sections?locale=en')).status).toBe(422);
    expect((await admin.get('/admin/home-sections?_sort=title')).status).toBe(422);
  });

  it('answers an empty list when there is no section, and needs storefront:read', async () => {
    const empty = await admin.get('/admin/home-sections');
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual([]);
    expect(empty.total).toBe(0);
    const other = await adminWith(t, ['legal:*']);
    expect((await other.get('/admin/home-sections')).status).toBe(403);
    expect((await admin.anonymous('GET', '/admin/home-sections')).status).toBe(401);
  });
});

describe('POST /admin/home-sections', () => {
  it('makes an active section last with the defaults of a services section, trims the title, and audits it', async () => {
    const res = await admin.post('/admin/home-sections', { title: '  BLACK DISCOUNT ', kind: 'services' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.any(Number),
      title: 'BLACK DISCOUNT',
      kind: 'services',
      source: 'manual',
      categoryId: null,
      categoryName: null,
      serviceLimit: 8,
      isActive: true,
      sort: 1,
      services: [],
      images: [],
      createdAt: ISO,
      updatedAt: ISO,
    });
    expect(await sectionRows()).toMatchObject([
      {
        id: res.body.id,
        title: 'BLACK DISCOUNT',
        kind: 'services',
        source: 'manual',
        serviceLimit: 8,
        isActive: true,
        sort: 1,
      },
    ]);
    const [audit] = await auditRows();
    expect(audit).toMatchObject({
      action: 'created home section',
      entityType: 'home_section',
      entityId: res.body.id,
      entityLabel: 'BLACK DISCOUNT',
      before: null,
      after: {
        title: 'BLACK DISCOUNT',
        kind: 'services',
        source: 'manual',
        categoryId: null,
        serviceLimit: 8,
        isActive: true,
      },
    });
    expect(audit!.after).not.toHaveProperty('serviceIds');
  });

  it('makes a section of every source with its limit, and a group section with its group', async () => {
    const group = await insertCategory((await testDb()).db, { name: 'Apple' });
    for (const source of ['featured', 'popular', 'newest'] as const) {
      const section = await make({ title: `Source ${source}`, kind: 'services', source, serviceLimit: 3 });
      expect(section).toMatchObject({ source, categoryId: null, categoryName: null, serviceLimit: 3, services: [] });
    }
    const byGroup = await make({
      title: 'Apple only',
      kind: 'services',
      source: 'category',
      categoryId: group,
      serviceLimit: 24,
    });
    expect(byGroup).toMatchObject({ source: 'category', categoryId: group, categoryName: 'Apple', serviceLimit: 24 });
    const manual = await make({ title: 'Picked', kind: 'services', source: 'manual', serviceLimit: 1 });
    expect(manual).toMatchObject({ source: 'manual', categoryId: null, serviceLimit: 1 });
    expect((await sectionRows()).map((row) => row.sort)).toEqual([1, 2, 3, 4, 5]);
  });

  it('makes a section of kind images with no source, group or limit', async () => {
    const section = await makeImages('Offers');
    expect(section).toMatchObject({
      title: 'Offers',
      kind: 'images',
      source: null,
      categoryId: null,
      categoryName: null,
      serviceLimit: null,
      isActive: true,
      services: [],
      images: [],
    });
    expect(await sectionRows()).toMatchObject([{ kind: 'images', source: null, categoryId: null, serviceLimit: null }]);
    expect((await auditRows())[0]).toMatchObject({
      after: { title: 'Offers', kind: 'images', source: null, categoryId: null, serviceLimit: null, isActive: true },
    });
  });

  it('stores the picked services in the order sent, names them, and audits the picks', async () => {
    const shop = await shopWorld();
    const ids = [shop.att.serviceId, shop.alpha.serviceId, shop.icloud.serviceId];
    const section = await make({
      title: 'Picks',
      kind: 'services',
      source: 'manual',
      serviceLimit: 2,
      serviceIds: ids,
    });
    expect(section.services.map((pick) => pick.id)).toEqual(ids);
    expect(section.services[1]).toEqual({
      id: shop.alpha.serviceId,
      name: 'Alpha',
      type: 'imei',
      categoryName: 'Apple',
      onSale: true,
    });
    expect(await pickRows()).toMatchObject([
      { sectionId: section.id, serviceId: ids[0], sort: 1 },
      { sectionId: section.id, serviceId: ids[1], sort: 2 },
      { sectionId: section.id, serviceId: ids[2], sort: 3 },
    ]);
    expect((await auditRows())[0]).toMatchObject({ after: { source: 'manual', serviceLimit: 2, serviceIds: ids } });
    // The limit is how many the shop shows; the picks may be more.
    expect(section.serviceLimit).toBe(2);
  });

  it('lets staff pick a service the shop cannot sell yet, and shows it as not on sale', async () => {
    const shop = await shopWorld();
    const quiet = await addService(shop.world, 'Quiet page', shop.apple, { listing: { isListed: false } });
    const plain = await insertService((await testDb()).db, shop.apple, { name: 'No page at all' });
    const section = await make({ title: 'Soon', kind: 'services', serviceIds: [quiet.serviceId, plain] });
    expect(section.services.map((pick) => [pick.id, pick.onSale])).toEqual([
      [quiet.serviceId, false],
      [plain, false],
    ]);
  });

  it('goes last, and a delete leaves the next one after the largest position', async () => {
    const one = await make({ title: 'One', kind: 'services' });
    const two = await make({ title: 'Two', kind: 'images' });
    const three = await make({ title: 'Three', kind: 'services', source: 'newest' });
    expect([one.sort, two.sort, three.sort]).toEqual([1, 2, 3]);
    expect((await admin.delete(`/admin/home-sections/${two.id}`)).status).toBe(204);
    expect((await make({ title: 'Four', kind: 'services' })).sort).toBe(4);
  });

  it('refuses a missing, blank, long or multi-line title and a missing or unknown kind with 422 on that field, storing nothing', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['no title', { kind: 'services' }, 'title'],
      ['a blank title', { title: '   ', kind: 'services' }, 'title'],
      ['an empty title', { title: '', kind: 'services' }, 'title'],
      ['a title of 81 characters', { title: 'x'.repeat(81), kind: 'services' }, 'title'],
      ['a title with a line break', { title: 'two\nlines', kind: 'services' }, 'title'],
      ['a title that is a number', { title: 5, kind: 'services' }, 'title'],
      ['no kind', { title: 'No kind' }, 'kind'],
      ['an unknown kind', { title: 'Video', kind: 'video' }, 'kind'],
    ];
    for (const [label, body, field] of cases) {
      const res = await admin.post('/admin/home-sections', body);
      expect(res.status, label).toBe(422);
      expect(res.body.code, label).toBe('VALIDATION_FAILED');
      expect(
        res.body.errors.map((error: { field: string }) => error.field),
        label,
      ).toEqual([field]);
    }
    expect((await make({ title: 'x'.repeat(80), kind: 'services' })).title).toHaveLength(80);
    expect(await sectionRows()).toHaveLength(1);
    expect(await auditActions()).toEqual(['created home section']);
  });

  it('refuses a key that a section of kind images does not have with 422 not_allowed on that key, storing nothing', async () => {
    // The shop world has its own group named Apple, and a group's name is unique.
    const group = await insertCategory((await testDb()).db, { name: 'Spare group' });
    const shop = await shopWorld();
    const bodies: Array<[string, Record<string, unknown>]> = [
      ['source', { source: 'featured' }],
      ['categoryId', { categoryId: group }],
      ['serviceLimit', { serviceLimit: 5 }],
      ['serviceIds', { serviceIds: [shop.icloud.serviceId] }],
    ];
    for (const [field, extra] of bodies) {
      const res = await admin.post('/admin/home-sections', { title: 'Offers', kind: 'images', ...extra });
      expect(res.status, field).toBe(422);
      expect(res.body.errors, field).toEqual([{ field, code: 'not_allowed', message: expect.any(String) }]);
    }
    expect(await sectionRows()).toEqual([]);
    expect(await auditRows()).toEqual([]);
  });

  it('refuses the group rules: required for a group section, not allowed otherwise, and a group that does not exist', async () => {
    const group = await insertCategory((await testDb()).db, { name: 'Apple' });
    const refusals: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['a group section with no group', { source: 'category' }, { field: 'categoryId', code: 'required' }],
      ['a group with the default source', { categoryId: group }, { field: 'categoryId', code: 'not_allowed' }],
      [
        'a group with the featured source',
        { source: 'featured', categoryId: group },
        { field: 'categoryId', code: 'not_allowed' },
      ],
      [
        'a group that does not exist',
        { source: 'category', categoryId: 999_999 },
        { field: 'categoryId', code: 'not_found', message: 'Choose a group that exists.' },
      ],
    ];
    for (const [label, extra, error] of refusals) {
      const res = await admin.post('/admin/home-sections', { title: 'Group', kind: 'services', ...extra });
      expect(res.status, label).toBe(422);
      expect(res.body.errors, label).toEqual([{ message: expect.any(String), ...error }]);
    }
    expect(await sectionRows()).toEqual([]);
  });

  it('refuses a limit that is not a whole number from 1 to 24 with 422 on serviceLimit', async () => {
    for (const serviceLimit of [0, -1, 25, 1.5, '5', null]) {
      const res = await admin.post('/admin/home-sections', { title: 'Limit', kind: 'services', serviceLimit });
      expect(res.status, String(serviceLimit)).toBe(422);
      expect(res.body.errors[0].field, String(serviceLimit)).toBe('serviceLimit');
    }
    expect((await make({ title: 'Lowest', kind: 'services', serviceLimit: 1 })).serviceLimit).toBe(1);
    expect((await make({ title: 'Highest', kind: 'services', serviceLimit: 24 })).serviceLimit).toBe(24);
    expect(await sectionRows()).toHaveLength(2);
  });

  it('refuses the picks that break a rule: a wrong source, more than 24, a repeat, an unknown service, an archived one', async () => {
    const shop = await shopWorld();
    const db = shop.world.db;
    const archived = await insertService(db, shop.apple, {
      name: 'Gone',
      status: 'disabled',
      archivedAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    const good = shop.icloud.serviceId;
    const refusals: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      [
        'picks on a featured section',
        { source: 'featured', serviceIds: [good] },
        { field: 'serviceIds', code: 'not_allowed' },
      ],
      [
        'an empty list on a newest section',
        { source: 'newest', serviceIds: [] },
        { field: 'serviceIds', code: 'not_allowed' },
      ],
      [
        'a repeated service',
        { serviceIds: [good, shop.att.serviceId, good] },
        { field: 'serviceIds', code: 'duplicate', message: 'Pick a service only once.' },
      ],
      [
        'a service that does not exist',
        { serviceIds: [999_999] },
        { field: 'serviceIds', code: 'not_found', message: 'Service 999999 does not exist.' },
      ],
      [
        'the first bad one is named',
        { serviceIds: [good, 999_998, 999_999] },
        { field: 'serviceIds', code: 'not_found', message: 'Service 999998 does not exist.' },
      ],
      [
        'an archived service',
        { serviceIds: [archived] },
        { field: 'serviceIds', code: 'not_found', message: `Service ${archived} does not exist.` },
      ],
    ];
    for (const [label, extra, error] of refusals) {
      const res = await admin.post('/admin/home-sections', { title: 'Picks', kind: 'services', ...extra });
      expect(res.status, label).toBe(422);
      expect(res.body.errors, label).toEqual([{ message: expect.any(String), ...error }]);
    }
    const tooMany = await admin.post('/admin/home-sections', {
      title: 'Picks',
      kind: 'services',
      serviceIds: Array.from({ length: 25 }, (_, index) => index + 1),
    });
    expect(tooMany.status).toBe(422);
    expect(tooMany.body.errors[0].field).toBe('serviceIds');
    expect(await sectionRows()).toEqual([]);
    expect(await pickRows()).toEqual([]);
    expect(await auditRows()).toEqual([]);
  });

  it('allows 12 sections and refuses the 13th with 422 on title (too_many), storing nothing', async () => {
    await fillSections(12);
    const res = await admin.post('/admin/home-sections', { title: 'One too many', kind: 'services' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.errors).toEqual([
      { field: 'title', code: 'too_many', message: 'The home page holds at most 12 sections. Delete one first.' },
    ]);
    expect(
      (await admin.post('/admin/home-sections', { title: 'A picture row', kind: 'images' })).body.errors[0],
    ).toMatchObject({
      field: 'title',
      code: 'too_many',
    });
    expect(await sectionRows()).toHaveLength(12);
    expect(await auditRows()).toEqual([]);
    // Deleting one makes room, and the new one goes after the largest position.
    const rows = await sectionRows();
    expect((await admin.delete(`/admin/home-sections/${rows[3]!.id}`)).status).toBe(204);
    expect((await make({ title: 'Room again', kind: 'services' })).sort).toBe(13);
  });

  it('gives two simultaneous creations two different positions', async () => {
    const [a, b] = await Promise.all([
      admin.post('/admin/home-sections', { title: 'A', kind: 'services' }),
      admin.post('/admin/home-sections', { title: 'B', kind: 'images' }),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect((await sectionRows()).map((row) => row.sort).sort()).toEqual([1, 2]);
  });

  it('lets only one of two simultaneous creations take the last place', async () => {
    await fillSections(11);
    const results = await Promise.all([
      admin.post('/admin/home-sections', { title: 'Late A', kind: 'services' }),
      admin.post('/admin/home-sections', { title: 'Late B', kind: 'services' }),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([201, 422]);
    const refused = results.find((res) => res.status === 422)!;
    expect(refused.body.errors[0]).toMatchObject({ field: 'title', code: 'too_many' });
    const rows = await sectionRows();
    expect(rows).toHaveLength(12);
    expect(new Set(rows.map((row) => row.sort)).size).toBe(12);
  });

  it('needs storefront:create, the CSRF token and a session', async () => {
    const updater = await adminWith(t, ['storefront:update', 'storefront:read']);
    const forbidden = await updater.post('/admin/home-sections', { title: 'No', kind: 'services' });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('FORBIDDEN');
    const noCsrf = await admin.withoutCsrf('POST', '/admin/home-sections', { title: 'No', kind: 'services' });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.code).toBe('CSRF_FAILED');
    expect((await admin.anonymous('POST', '/admin/home-sections', { title: 'No', kind: 'services' })).status).toBe(401);
    expect(await sectionRows()).toEqual([]);
    const creator = await adminWith(t, ['storefront:create']);
    expect((await creator.post('/admin/home-sections', { title: 'Yes', kind: 'services' })).status).toBe(201);
  });
});

describe('PATCH /admin/home-sections/:id', () => {
  it('changes the title, trims it, and audits one edit with the section before and after', async () => {
    const section = await make({ title: 'Old title', kind: 'services', source: 'featured', serviceLimit: 6 });
    const res = await admin.patch(`/admin/home-sections/${section.id}`, { title: '  BLACK DISCOUNT ' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: section.id,
      title: 'BLACK DISCOUNT',
      source: 'featured',
      serviceLimit: 6,
      isActive: true,
      sort: section.sort,
    });
    const audits = await auditRows();
    expect(audits.map((row) => row.action)).toEqual(['created home section', 'edited home section']);
    expect(audits[1]).toMatchObject({
      entityType: 'home_section',
      entityId: section.id,
      entityLabel: 'BLACK DISCOUNT',
      before: {
        title: 'Old title',
        kind: 'services',
        source: 'featured',
        categoryId: null,
        serviceLimit: 6,
        isActive: true,
      },
      after: {
        title: 'BLACK DISCOUNT',
        kind: 'services',
        source: 'featured',
        categoryId: null,
        serviceLimit: 6,
        isActive: true,
      },
    });
  });

  it('changes how many services the section shows, from 1 to 24, and refuses a number outside that', async () => {
    const section = await make({ title: 'Limit', kind: 'services', source: 'popular' });
    const url = `/admin/home-sections/${section.id}`;
    expect((await admin.patch(url, { serviceLimit: 12 })).body.serviceLimit).toBe(12);
    expect((await admin.patch(url, { serviceLimit: 1 })).body.serviceLimit).toBe(1);
    expect((await admin.patch(url, { serviceLimit: 24 })).body.serviceLimit).toBe(24);
    for (const serviceLimit of [0, 25, 1.5, '5', null]) {
      const res = await admin.patch(url, { serviceLimit });
      expect(res.status, String(serviceLimit)).toBe(422);
      expect(res.body.errors[0].field, String(serviceLimit)).toBe('serviceLimit');
    }
    expect((await sectionRows())[0]).toMatchObject({ serviceLimit: 24 });
    const audits = await auditRows();
    expect(audits).toHaveLength(4);
    expect(audits[1]).toMatchObject({ before: { serviceLimit: 8 }, after: { serviceLimit: 12 } });
  });

  it('switches a section off and on, each switch audited with its own words', async () => {
    const section = await make({ title: 'Switch me', kind: 'images' });
    const url = `/admin/home-sections/${section.id}`;
    expect((await admin.patch(url, { isActive: false })).body.isActive).toBe(false);
    expect((await admin.patch(url, { isActive: true })).body.isActive).toBe(true);
    expect(await auditActions()).toEqual(['created home section', 'turned off home section', 'turned on home section']);
    expect((await auditRows())[1]).toMatchObject({
      entityType: 'home_section',
      entityId: section.id,
      before: { isActive: true },
      after: { isActive: false },
    });
  });

  it('writes two audit rows when the text and the switch change together', async () => {
    const section = await make({ title: 'Both', kind: 'services' });
    await admin.patch(`/admin/home-sections/${section.id}`, { title: 'Both changed', isActive: false });
    expect(await auditActions()).toEqual(['created home section', 'edited home section', 'turned off home section']);
  });

  it('moves between the sources, keeps the stored picks when it leaves manual, and brings them back', async () => {
    const shop = await shopWorld();
    const picks = [shop.att.serviceId, shop.icloud.serviceId];
    const section = await make({
      title: 'Moves',
      kind: 'services',
      source: 'manual',
      serviceLimit: 5,
      serviceIds: picks,
    });
    const url = `/admin/home-sections/${section.id}`;

    for (const source of ['featured', 'popular', 'newest'] as const) {
      const res = await admin.patch(url, { source });
      expect(res.status, source).toBe(200);
      expect(res.body).toMatchObject({ source, serviceLimit: 5, categoryId: null, services: [] });
      expect(
        (await pickRows()).map((row) => row.serviceId),
        source,
      ).toEqual(picks);
    }
    const back = await admin.patch(url, { source: 'manual' });
    expect(back.body.services.map((pick: Pick) => pick.id)).toEqual(picks);
    const audits = await auditRows();
    expect(audits.at(-1)).toMatchObject({
      action: 'edited home section',
      before: { source: 'newest', serviceIds: picks },
      after: { source: 'manual', serviceIds: picks },
    });
  });

  it('moves to a group section only with a group in the same request, and clears the group when it moves away', async () => {
    const shop = await shopWorld();
    const other = await insertCategory(shop.world.db, { name: 'Samsung' });
    const section = await make({ title: 'Groups', kind: 'services', source: 'featured' });
    const url = `/admin/home-sections/${section.id}`;

    const noGroup = await admin.patch(url, { source: 'category' });
    expect(noGroup.status).toBe(422);
    expect(noGroup.body.errors).toEqual([{ field: 'categoryId', code: 'required', message: expect.any(String) }]);
    const missing = await admin.patch(url, { source: 'category', categoryId: 999_999 });
    expect(missing.status).toBe(422);
    expect(missing.body.errors).toEqual([
      { field: 'categoryId', code: 'not_found', message: 'Choose a group that exists.' },
    ]);
    expect((await sectionRows())[0]).toMatchObject({ source: 'featured', categoryId: null });

    const moved = await admin.patch(url, { source: 'category', categoryId: shop.apple });
    expect(moved.body).toMatchObject({ source: 'category', categoryId: shop.apple, categoryName: 'Apple' });
    // The group alone changes it while the source stays; null is refused while the source is a group.
    expect((await admin.patch(url, { categoryId: other })).body).toMatchObject({
      categoryId: other,
      categoryName: 'Samsung',
    });
    expect((await admin.patch(url, { categoryId: 999_999 })).body.errors[0]).toMatchObject({
      field: 'categoryId',
      code: 'not_found',
    });
    expect((await admin.patch(url, { categoryId: null })).body.errors[0]).toMatchObject({
      field: 'categoryId',
      code: 'required',
    });

    const away = await admin.patch(url, { source: 'newest' });
    expect(away.body).toMatchObject({ source: 'newest', categoryId: null, categoryName: null });
    expect((await sectionRows())[0]).toMatchObject({ source: 'newest', categoryId: null });
    const refused = await admin.patch(url, { categoryId: shop.apple });
    expect(refused.body.errors).toEqual([{ field: 'categoryId', code: 'not_allowed', message: expect.any(String) }]);
    const withSource = await admin.patch(url, { source: 'popular', categoryId: shop.apple });
    expect(withSource.body.errors[0]).toMatchObject({ field: 'categoryId', code: 'not_allowed' });

    // A null group on a section that has none is no change.
    const same = await admin.patch(url, { categoryId: null });
    expect(same.status).toBe(200);
    const edits = (await auditActions()).filter((action) => action === 'edited home section');
    expect(edits).toHaveLength(3);
  });

  it('replaces the whole list of picks in the order sent, and the same list in the same order changes nothing', async () => {
    const shop = await shopWorld();
    const { att, icloud, alpha, bravo } = shop;
    const section = await make({ title: 'Picks', kind: 'services', serviceIds: [att.serviceId, icloud.serviceId] });
    const url = `/admin/home-sections/${section.id}`;

    const replaced = await admin.patch(url, { serviceIds: [alpha.serviceId, att.serviceId, bravo.serviceId] });
    expect(replaced.status).toBe(200);
    expect(replaced.body.services.map((pick: Pick) => pick.id)).toEqual([
      alpha.serviceId,
      att.serviceId,
      bravo.serviceId,
    ]);
    expect(await pickRows()).toMatchObject([
      { serviceId: alpha.serviceId, sort: 1 },
      { serviceId: att.serviceId, sort: 2 },
      { serviceId: bravo.serviceId, sort: 3 },
    ]);
    const audits = await auditRows();
    expect(audits.at(-1)).toMatchObject({
      action: 'edited home section',
      before: { serviceIds: [att.serviceId, icloud.serviceId] },
      after: { serviceIds: [alpha.serviceId, att.serviceId, bravo.serviceId] },
    });

    // The same services in another order is an edit.
    const reordered = await admin.patch(url, { serviceIds: [bravo.serviceId, att.serviceId, alpha.serviceId] });
    expect(reordered.body.services.map((pick: Pick) => pick.id)).toEqual([
      bravo.serviceId,
      att.serviceId,
      alpha.serviceId,
    ]);
    const count = (await auditRows()).length;
    // The same list again is not.
    const again = await admin.patch(url, { serviceIds: [bravo.serviceId, att.serviceId, alpha.serviceId] });
    expect(again.status).toBe(200);
    expect((await auditRows()).length).toBe(count);

    const cleared = await admin.patch(url, { serviceIds: [] });
    expect(cleared.body.services).toEqual([]);
    expect(await pickRows()).toEqual([]);
    expect((await auditRows()).at(-1)).toMatchObject({ before: { serviceIds: expect.any(Array) } });
  });

  it('accepts picks together with a move to manual, and refuses them while the source is not manual', async () => {
    const shop = await shopWorld();
    const section = await make({ title: 'Auto', kind: 'services', source: 'popular' });
    const url = `/admin/home-sections/${section.id}`;
    const good = [shop.icloud.serviceId];

    const refused = await admin.patch(url, { serviceIds: good });
    expect(refused.status).toBe(422);
    expect(refused.body.errors).toEqual([{ field: 'serviceIds', code: 'not_allowed', message: expect.any(String) }]);
    expect((await admin.patch(url, { source: 'featured', serviceIds: good })).body.errors[0]).toMatchObject({
      field: 'serviceIds',
      code: 'not_allowed',
    });
    expect(await pickRows()).toEqual([]);

    const moved = await admin.patch(url, { source: 'manual', serviceIds: good });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ source: 'manual' });
    expect(moved.body.services.map((pick: Pick) => pick.id)).toEqual(good);
    // Moving away from manual and sending picks in the same request is refused too.
    expect((await admin.patch(url, { source: 'newest', serviceIds: good })).status).toBe(422);
  });

  it('refuses the picks that break a rule with 422 on serviceIds and keeps the stored ones', async () => {
    const shop = await shopWorld();
    const archived = await insertService(shop.world.db, shop.apple, {
      name: 'Gone',
      status: 'disabled',
      archivedAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    const stored = [shop.att.serviceId];
    const section = await make({ title: 'Picks', kind: 'services', serviceIds: stored });
    const url = `/admin/home-sections/${section.id}`;
    const good = shop.icloud.serviceId;
    const refusals: Array<[string, unknown[], Record<string, unknown>]> = [
      ['a repeat', [good, good], { code: 'duplicate', message: 'Pick a service only once.' }],
      ['an unknown service', [good, 999_999], { code: 'not_found', message: 'Service 999999 does not exist.' }],
      ['the first bad one', [999_998, 999_999], { code: 'not_found', message: 'Service 999998 does not exist.' }],
      ['an archived service', [archived], { code: 'not_found', message: `Service ${archived} does not exist.` }],
    ];
    for (const [label, serviceIds, error] of refusals) {
      const res = await admin.patch(url, { serviceIds });
      expect(res.status, label).toBe(422);
      expect(res.body.errors, label).toEqual([{ field: 'serviceIds', ...error }]);
    }
    const tooMany = await admin.patch(url, { serviceIds: Array.from({ length: 25 }, (_, index) => index + 1) });
    expect(tooMany.status).toBe(422);
    expect(tooMany.body.errors[0].field).toBe('serviceIds');
    expect((await admin.patch(url, { serviceIds: 'x' })).body.errors[0].field).toBe('serviceIds');
    expect((await pickRows()).map((row) => row.serviceId)).toEqual(stored);
    expect(await auditActions()).toEqual(['created home section']);
  });

  it('does not accept the kind: the key is refused with 422 on kind, whatever its value', async () => {
    const services = await make({ title: 'Services', kind: 'services' });
    const images = await makeImages('Images');
    for (const [id, kind] of [
      [services.id, 'images'],
      [services.id, 'services'],
      [images.id, 'services'],
    ] as const) {
      const res = await admin.patch(`/admin/home-sections/${id}`, { kind });
      expect(res.status, `${id} ${kind}`).toBe(422);
      expect(res.body.errors[0]).toMatchObject({ field: 'kind', code: 'unrecognized_keys' });
    }
    expect((await sectionRows()).map((row) => row.kind)).toEqual(['services', 'images']);
  });

  it('lets a section of kind images change only its title and its switch', async () => {
    const shop = await shopWorld();
    const group = shop.apple;
    const section = await makeImages('Offers');
    const url = `/admin/home-sections/${section.id}`;
    expect((await admin.patch(url, { title: 'New offers' })).body).toMatchObject({
      title: 'New offers',
      kind: 'images',
    });
    expect((await admin.patch(url, { isActive: false })).body.isActive).toBe(false);
    const bodies: Array<[string, Record<string, unknown>]> = [
      ['source', { source: 'manual' }],
      ['categoryId', { categoryId: group }],
      ['serviceLimit', { serviceLimit: 4 }],
      ['serviceIds', { serviceIds: [shop.icloud.serviceId] }],
    ];
    for (const [field, body] of bodies) {
      const res = await admin.patch(url, body);
      expect(res.status, field).toBe(422);
      expect(res.body.errors, field).toEqual([{ field, code: 'not_allowed', message: expect.any(String) }]);
    }
    expect((await sectionRows())[0]).toMatchObject({
      title: 'New offers',
      isActive: false,
      source: null,
      categoryId: null,
      serviceLimit: null,
    });
    expect(await pickRows()).toEqual([]);
  });

  it('writes nothing and no audit row when every key sent is what the section already has', async () => {
    const shop = await shopWorld();
    const picks = [shop.att.serviceId, shop.icloud.serviceId];
    const manual = await make({
      title: 'Same',
      kind: 'services',
      source: 'manual',
      serviceLimit: 5,
      serviceIds: picks,
    });
    const group = await make({ title: 'Same group', kind: 'services', source: 'category', categoryId: shop.apple });
    const pictures = await makeImages('Same pictures');
    const before = await sectionRows();

    const sameManual = await admin.patch(`/admin/home-sections/${manual.id}`, {
      title: 'Same',
      source: 'manual',
      serviceLimit: 5,
      serviceIds: picks,
      isActive: true,
    });
    expect(sameManual.status).toBe(200);
    expect(sameManual.body.title).toBe('Same');
    expect(
      (await admin.patch(`/admin/home-sections/${group.id}`, { source: 'category', categoryId: shop.apple })).status,
    ).toBe(200);
    expect(
      (await admin.patch(`/admin/home-sections/${pictures.id}`, { title: '  Same pictures ', isActive: true })).status,
    ).toBe(200);

    const after = await sectionRows();
    expect(after.map((row) => row.updatedAt)).toEqual(before.map((row) => row.updatedAt));
    expect(await auditActions()).toEqual(['created home section', 'created home section', 'created home section']);
  });

  it('refuses an empty body, a blank or long title, a wrong type and an unknown key with 422', async () => {
    const section = await make({ title: 'Keep', kind: 'services', serviceLimit: 5 });
    const url = `/admin/home-sections/${section.id}`;
    expect((await admin.patch(url, {})).status).toBe(422);
    expect((await admin.patch(url, { title: '  ' })).body.errors[0].field).toBe('title');
    expect((await admin.patch(url, { title: 'x'.repeat(81) })).body.errors[0].field).toBe('title');
    expect((await admin.patch(url, { title: 'two\nlines' })).body.errors[0].field).toBe('title');
    expect((await admin.patch(url, { isActive: 'yes' })).body.errors[0].field).toBe('isActive');
    expect((await admin.patch(url, { source: 'sales' })).body.errors[0].field).toBe('source');
    expect((await admin.patch(url, { sort: 5 })).status).toBe(422);
    expect((await admin.patch(url, { id: 9 })).status).toBe(422);
    expect((await sectionRows())[0]).toMatchObject({ title: 'Keep', serviceLimit: 5, isActive: true, sort: 1 });
    expect(await auditActions()).toEqual(['created home section']);
  });

  it('answers 404 for an unknown section and needs storefront:update and the CSRF token', async () => {
    const section = await make({ title: 'Mine', kind: 'services' });
    expect((await admin.patch('/admin/home-sections/999999', { isActive: false })).status).toBe(404);
    const creator = await adminWith(t, ['storefront:create', 'storefront:read']);
    expect((await creator.patch(`/admin/home-sections/${section.id}`, { isActive: false })).status).toBe(403);
    const noCsrf = await admin.withoutCsrf('PATCH', `/admin/home-sections/${section.id}`, { isActive: false });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.code).toBe('CSRF_FAILED');
    expect((await admin.anonymous('PATCH', `/admin/home-sections/${section.id}`, { isActive: false })).status).toBe(
      401,
    );
    expect((await sectionRows())[0]!.isActive).toBe(true);
  });
});

describe('DELETE /admin/home-sections/:id', () => {
  it('deletes the section with its picks, keeps the other positions, audits it, and answers 404 the second time', async () => {
    const shop = await shopWorld();
    const one = await make({ title: 'One', kind: 'services' });
    const two = await make({ title: 'Two', kind: 'services', serviceIds: [shop.att.serviceId, shop.icloud.serviceId] });
    const three = await make({ title: 'Three', kind: 'services' });
    expect(await pickRows()).toHaveLength(2);

    const res = await admin.delete(`/admin/home-sections/${two.id}`);
    expect(res.status).toBe(204);
    expect(res.body).toBeUndefined();
    expect((await sectionRows()).map((row) => [row.id, row.sort])).toEqual([
      [one.id, 1],
      [three.id, 3],
    ]);
    expect(await pickRows()).toEqual([]);
    expect((await admin.delete(`/admin/home-sections/${two.id}`)).status).toBe(404);
    const audits = await auditRows();
    expect(audits.at(-1)).toMatchObject({
      action: 'deleted home section',
      entityType: 'home_section',
      entityId: two.id,
      entityLabel: 'Two',
      before: {
        title: 'Two',
        kind: 'services',
        source: 'manual',
        serviceLimit: 8,
        isActive: true,
        serviceIds: [shop.att.serviceId, shop.icloud.serviceId],
        pictures: 0,
        sort: 2,
      },
    });
    expect(audits).toHaveLength(4);
    // The services themselves are untouched.
    expect((await (await testDb()).db.select().from(s.services)).length).toBe(4);
  });

  it('deletes the picture rows of a picture section and keeps the stored files', async () => {
    const section = await makeImages('Offers');
    const other = await makeImages('Other offers');
    await addPicture(section.id, { file: picture(1401), title: 'One' });
    await addPicture(section.id, { file: pngImage(1000, 600), type: 'image/png', title: 'Two' });
    await addPicture(other.id, { file: picture(1401), title: 'Shared file' });
    const files = await fileRows();
    expect(files).toHaveLength(2);
    expect(await pictureRows()).toHaveLength(3);

    expect((await admin.delete(`/admin/home-sections/${section.id}`)).status).toBe(204);
    expect(await pictureRows()).toMatchObject([{ sectionId: other.id, title: 'Shared file' }]);
    expect(await fileRows()).toEqual(files);
    const audit = (await auditRows()).at(-1);
    expect(audit).toMatchObject({
      action: 'deleted home section',
      entityId: section.id,
      before: { kind: 'images', pictures: 2 },
    });
  });

  it('answers 404 for an unknown id and needs storefront:update and the CSRF token', async () => {
    const section = await make({ title: 'Mine', kind: 'services' });
    expect((await admin.delete('/admin/home-sections/999999')).status).toBe(404);
    const creator = await adminWith(t, ['storefront:read', 'storefront:create']);
    expect((await creator.delete(`/admin/home-sections/${section.id}`)).status).toBe(403);
    expect((await admin.withoutCsrf('DELETE', `/admin/home-sections/${section.id}`)).status).toBe(403);
    expect((await admin.anonymous('DELETE', `/admin/home-sections/${section.id}`)).status).toBe(401);
    expect(await sectionRows()).toHaveLength(1);
  });

  it('takes the pick of a service the catalog deletes, and a service the catalog archives is not shown as a pick', async () => {
    const shop = await shopWorld();
    const catalog = await adminWith(t, ['catalog:*'], { name: 'Catalog K.' });
    const plain = await insertService(shop.world.db, shop.apple, { name: 'No page at all' });
    const section = await make({
      title: 'Picks',
      kind: 'services',
      serviceIds: [shop.icloud.serviceId, plain, shop.alpha.serviceId],
    });
    expect(await pickRows()).toHaveLength(3);

    // Nothing refers to a service without a page, so the catalog deletes it and the database takes its pick.
    expect((await catalog.delete(`/admin/services/${plain}`)).status).toBe(204);
    expect((await pickRows()).map((row) => row.serviceId)).toEqual([shop.icloud.serviceId, shop.alpha.serviceId]);
    // A service with a page is archived: its pick row stays, but staff no longer see it, and the shop does not show it.
    expect((await catalog.delete(`/admin/services/${shop.alpha.serviceId}`)).status).toBe(204);
    expect(await pickRows()).toHaveLength(2);
    const listed = (await admin.get('/admin/home-sections')).body[0] as Section;
    expect(listed.id).toBe(section.id);
    expect(listed.services.map((pick) => pick.id)).toEqual([shop.icloud.serviceId]);
    expect(slugsOf((await shopSections())[0])).toEqual([ICLOUD]);
    // An archived service cannot be picked again, and the next save of the picks drops the stored row.
    const again = await admin.patch(`/admin/home-sections/${section.id}`, { serviceIds: [shop.alpha.serviceId] });
    expect(again.body.errors).toEqual([
      { field: 'serviceIds', code: 'not_found', message: `Service ${shop.alpha.serviceId} does not exist.` },
    ]);
    const saved = await admin.patch(`/admin/home-sections/${section.id}`, { serviceIds: [shop.icloud.serviceId] });
    expect(saved.status).toBe(200);
    expect((await pickRows()).map((row) => row.serviceId)).toEqual([shop.icloud.serviceId]);
  });
});

describe('POST /admin/home-sections/order', () => {
  it('stores the order as 1, 2, 3..., counts the sections that moved and writes one audit row', async () => {
    const a = await make({ title: 'A', kind: 'services' });
    const b = await make({ title: 'B', kind: 'images' });
    const c = await make({ title: 'C', kind: 'services' });
    const res = await admin.post('/admin/home-sections/order', { ids: [c.id, a.id, b.id] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: 3 });
    expect((await admin.get('/admin/home-sections')).body.map((row: Section) => [row.id, row.sort])).toEqual([
      [c.id, 1],
      [a.id, 2],
      [b.id, 3],
    ]);
    const audits = await auditRows();
    expect(audits.map((row) => row.action)).toEqual([
      'created home section',
      'created home section',
      'created home section',
      'changed the order of',
    ]);
    expect(audits[3]).toMatchObject({
      entityType: 'home_section',
      entityLabel: '3 home sections',
      before: { sections: 3, changed: 3, sorts: { [`A (#${a.id})`]: 1, [`B (#${b.id})`]: 2, [`C (#${c.id})`]: 3 } },
      after: { sections: 3, changed: 3, sorts: { [`A (#${a.id})`]: 2, [`B (#${b.id})`]: 3, [`C (#${c.id})`]: 1 } },
    });
  });

  it('does not write or count a section that is already at its position, and still audits the call', async () => {
    const a = await make({ title: 'A', kind: 'services' });
    const b = await make({ title: 'B', kind: 'services' });
    const c = await make({ title: 'C', kind: 'services' });
    const before = await sectionRows();
    const res = await admin.post('/admin/home-sections/order', { ids: [a.id, c.id, b.id] });
    expect(res.body).toEqual({ updated: 2 });
    const after = await sectionRows();
    expect(after.find((row) => row.id === a.id)!.updatedAt).toEqual(before.find((row) => row.id === a.id)!.updatedAt);
    const same = await admin.post('/admin/home-sections/order', { ids: [a.id, c.id, b.id] });
    expect(same.body).toEqual({ updated: 0 });
    expect((await auditRows()).filter((row) => row.action === 'changed the order of')).toHaveLength(2);
  });

  it('closes the gap a delete left: the positions become 1..n', async () => {
    const a = await make({ title: 'A', kind: 'services' });
    const b = await make({ title: 'B', kind: 'services' });
    const c = await make({ title: 'C', kind: 'services' });
    await admin.delete(`/admin/home-sections/${b.id}`);
    const res = await admin.post('/admin/home-sections/order', { ids: [a.id, c.id] });
    expect(res.body).toEqual({ updated: 1 });
    expect((await sectionRows()).map((row) => [row.id, row.sort])).toEqual([
      [a.id, 1],
      [c.id, 2],
    ]);
  });

  it('orders the inactive sections too: the list is every section, not only the active ones', async () => {
    const a = await make({ title: 'A', kind: 'services' });
    const b = await make({ title: 'B', kind: 'services' });
    await admin.patch(`/admin/home-sections/${a.id}`, { isActive: false });
    expect((await admin.post('/admin/home-sections/order', { ids: [b.id] })).body.errors[0]).toMatchObject({
      code: 'stale',
    });
    expect((await admin.post('/admin/home-sections/order', { ids: [b.id, a.id] })).body).toEqual({ updated: 2 });
  });

  it('refuses a list that is not exactly the sections now with 422 on ids (stale), and changes nothing', async () => {
    const a = await make({ title: 'A', kind: 'services' });
    const b = await make({ title: 'B', kind: 'services' });
    const c = await make({ title: 'C', kind: 'images' });
    const stale = { field: 'ids', code: 'stale', message: 'The sections changed meanwhile. Reload and try again.' };
    const lists: Array<[string, number[]]> = [
      ['a section missing', [a.id, b.id]],
      ['a section too many', [a.id, b.id, c.id, c.id + 1]],
      ['an unknown id', [a.id, b.id, 999_999]],
      ['a repeated id', [a.id, b.id, b.id]],
      ['an empty list', []],
    ];
    for (const [label, ids] of lists) {
      const res = await admin.post('/admin/home-sections/order', { ids });
      expect(res.status, label).toBe(422);
      expect(res.body.code, label).toBe('VALIDATION_FAILED');
      expect(res.body.errors, label).toEqual([stale]);
    }
    // After a delete the console's old list is stale; after the reload it is not.
    await admin.delete(`/admin/home-sections/${b.id}`);
    expect((await admin.post('/admin/home-sections/order', { ids: [a.id, b.id, c.id] })).body.errors).toEqual([stale]);
    expect((await admin.post('/admin/home-sections/order', { ids: [c.id, a.id] })).status).toBe(200);
    expect(await auditActions()).toEqual([
      'created home section',
      'created home section',
      'created home section',
      'deleted home section',
      'changed the order of',
    ]);
  });

  it('refuses a malformed body with 422 and answers an empty order when there is no section', async () => {
    expect((await admin.post('/admin/home-sections/order', {})).status).toBe(422);
    expect((await admin.post('/admin/home-sections/order', { ids: 'x' })).status).toBe(422);
    expect((await admin.post('/admin/home-sections/order', { ids: [0] })).status).toBe(422);
    expect((await admin.post('/admin/home-sections/order', { ids: [1.5] })).status).toBe(422);
    expect(
      (await admin.post('/admin/home-sections/order', { ids: Array.from({ length: 13 }, (_, index) => index + 1) }))
        .status,
    ).toBe(422);
    const none = await admin.post('/admin/home-sections/order', { ids: [] });
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ updated: 0 });
  });

  it('is what the shop follows: the answer of the public route changes with the order', async () => {
    const shop = await shopWorld();
    const a = await make({ title: 'A', kind: 'services', serviceIds: [shop.icloud.serviceId] });
    const b = await make({ title: 'B', kind: 'services', serviceIds: [shop.att.serviceId] });
    expect(titlesOf(await shopSections())).toEqual(['A', 'B']);
    await admin.post('/admin/home-sections/order', { ids: [b.id, a.id] });
    expect(titlesOf(await shopSections())).toEqual(['B', 'A']);
  });

  it('leaves two simultaneous orders in one of the two orders, never a mix', async () => {
    const ids = [
      (await make({ title: 'A', kind: 'services' })).id,
      (await make({ title: 'B', kind: 'services' })).id,
      (await make({ title: 'C', kind: 'images' })).id,
      (await make({ title: 'D', kind: 'services' })).id,
    ];
    const reversed = [...ids].reverse();
    const results = await Promise.all([
      admin.post('/admin/home-sections/order', { ids }),
      admin.post('/admin/home-sections/order', { ids: reversed }),
    ]);
    expect(results.map((res) => res.status)).toEqual([200, 200]);
    const rows = await sectionRows();
    const byPosition = [...rows].sort((a, b) => a.sort - b.sort).map((row) => row.id);
    expect(rows.map((row) => row.sort).sort()).toEqual([1, 2, 3, 4]);
    expect([ids, reversed]).toContainEqual(byPosition);
  });

  it('is either saved or stale when a section is deleted at the same moment, never a server error', async () => {
    const ids = [
      (await make({ title: 'A', kind: 'services' })).id,
      (await make({ title: 'B', kind: 'services' })).id,
      (await make({ title: 'C', kind: 'services' })).id,
    ];
    const [order, removed] = await Promise.all([
      admin.post('/admin/home-sections/order', { ids: [ids[2]!, ids[1]!, ids[0]!] }),
      admin.delete(`/admin/home-sections/${ids[1]}`),
    ]);
    expect(removed.status).toBe(204);
    expect([200, 422]).toContain(order.status);
    if (order.status === 422) expect(order.body.errors[0]).toMatchObject({ field: 'ids', code: 'stale' });
    expect(idsOf(await sectionRows())).toEqual([ids[0]!, ids[2]!]);
  });

  it('needs storefront:update and the CSRF token', async () => {
    const a = await make({ title: 'A', kind: 'services' });
    const creator = await adminWith(t, ['storefront:read', 'storefront:create']);
    expect((await creator.post('/admin/home-sections/order', { ids: [a.id] })).status).toBe(403);
    expect((await admin.withoutCsrf('POST', '/admin/home-sections/order', { ids: [a.id] })).status).toBe(403);
    expect((await admin.anonymous('POST', '/admin/home-sections/order', { ids: [a.id] })).status).toBe(401);
    expect(await auditActions()).toEqual(['created home section']);
  });
});

describe('POST /admin/home-sections/:id/images', () => {
  it('stores a PNG once, adds it last with its size and title, and audits it', async () => {
    const section = await makeImages('Offers');
    const data = pngImage(1000, 600);
    const answered = await addPicture(section.id, {
      file: data,
      type: 'image/png',
      title: '  Unlock any iPhone  ',
      linkUrl: ' /services ',
    });
    expect(answered).toMatchObject({ id: section.id, kind: 'images', title: 'Offers' });
    expect(answered.images).toEqual([
      {
        id: expect.any(Number),
        title: 'Unlock any iPhone',
        linkUrl: '/services',
        imageUrl: `/store/v1/media/${sha256(data)}.png`,
        imageWidth: 1000,
        imageHeight: 600,
      },
    ]);
    const [file] = await fileRows();
    expect(file).toMatchObject({
      key: `media/${sha256(data)}.png`,
      mime: 'image/png',
      ownerType: 'staff',
      ownerId: admin.staffId,
    });
    expect(await pictureRows()).toMatchObject([
      {
        id: answered.images[0]!.id,
        sectionId: section.id,
        imageFileId: file!.id,
        imageWidth: 1000,
        imageHeight: 600,
        title: 'Unlock any iPhone',
        linkUrl: '/services',
        sort: 1,
      },
    ]);
    const audit = (await auditRows()).at(-1);
    expect(audit).toMatchObject({
      action: 'added picture to home section',
      entityType: 'home_section',
      entityId: section.id,
      entityLabel: 'Offers',
      after: {
        picture: answered.images[0]!.id,
        title: 'Unlock any iPhone',
        linkUrl: '/services',
        image: `${sha256(data)}.png`,
        width: 1000,
        height: 600,
        size: data.length,
      },
    });
  });

  it('takes a WebP and a JPEG too, puts each picture last, and keeps one file for the same picture', async () => {
    const one = await makeImages('One');
    const two = await makeImages('Two');
    const first = await addPicture(one.id, { file: webpImage(1200, 700), type: 'image/webp', title: 'WebP' });
    expect(first.images[0]!.imageUrl).toMatch(/^\/store\/v1\/media\/[0-9a-f]{64}\.webp$/);
    const second = await addPicture(one.id, { title: 'JPEG' });
    expect(second.images[1]!.imageUrl).toMatch(/\.jpg$/);
    await addPicture(two.id, { title: 'The same JPEG in another section' });
    expect(await fileRows()).toHaveLength(2);
    expect((await pictureRows()).map((row) => [row.sectionId, row.sort])).toEqual([
      [one.id, 1],
      [one.id, 2],
      [two.id, 1],
    ]);
    expect(second.images.map((row) => row.title)).toEqual(['WebP', 'JPEG']);
  });

  it('reads an empty or missing link as no link, and accepts a site path and an https address', async () => {
    const section = await makeImages();
    const links: Array<[string | undefined, string | null]> = [
      [undefined, null],
      ['', null],
      ['   ', null],
      ['/help?q=imei#top', '/help?q=imei#top'],
      ['https://example.com/offers?a=1', 'https://example.com/offers?a=1'],
    ];
    for (const [index, [linkUrl, stored]] of links.entries()) {
      const res = await addPicture(section.id, {
        file: picture(1400 + index),
        title: `Link ${index}`,
        ...(linkUrl === undefined ? {} : { linkUrl }),
      });
      expect(res.images.at(-1)!.linkUrl, String(linkUrl)).toBe(stored);
    }
  });

  it('refuses a link that is not a site path or an https address with 422 on linkUrl, storing nothing', async () => {
    const section = await makeImages();
    const bad = [
      'javascript:alert(1)',
      'data:text/html,hi',
      '//evil.example/a',
      '/\\evil.example',
      'http://example.com',
      'https://user:pass@example.com',
      'https://user@example.com',
      '/a b',
      '/a\nb',
      'example.com',
      `/${'a'.repeat(500)}`,
    ];
    for (const linkUrl of bad) {
      const res = await pictureForm(section.id, { linkUrl });
      expect(res.statusCode, linkUrl).toBe(422);
      expect(json(res).code, linkUrl).toBe('VALIDATION_FAILED');
      expect(json(res).errors, linkUrl).toEqual([{ field: 'linkUrl', code: 'custom', message: expect.any(String) }]);
    }
    expect(await pictureRows()).toEqual([]);
    expect(await fileRows()).toEqual([]);
    expect(await auditActions()).toEqual(['created home section']);
  });

  it('refuses a missing, blank, long or multi-line title with 422 on title', async () => {
    const section = await makeImages();
    for (const title of [null, '', '   ', 'x'.repeat(121), 'two\nlines']) {
      const res = await pictureForm(section.id, { title });
      expect(res.statusCode, String(title)).toBe(422);
      expect(
        json(res).errors.map((error: { field: string }) => error.field),
        String(title),
      ).toEqual(['title']);
    }
    expect((await addPicture(section.id, { title: 'x'.repeat(120) })).images[0]!.title).toHaveLength(120);
    expect(await pictureRows()).toHaveLength(1);
  });

  it('refuses a missing file and a JSON body with 422 on file', async () => {
    const section = await makeImages();
    const noFile = await pictureForm(section.id, { file: null });
    expect(noFile.statusCode).toBe(422);
    expect(json(noFile).errors.map((error: { field: string }) => error.field)).toEqual(['file']);
    const jsonBody = await admin.post(`/admin/home-sections/${section.id}/images`, { title: 'No picture', file: 'x' });
    expect(jsonBody.status).toBe(422);
    expect(jsonBody.body.errors[0].field).toBe('file');
    expect(await pictureRows()).toEqual([]);
  });

  it('refuses each picture that does not pass the rules (400 pixels at least) with 422 on file, storing nothing', async () => {
    const section = await makeImages();
    const cases: Array<[string, Uint8Array, string]> = [
      ['a text file', new TextEncoder().encode('hello'), 'unsupported_type'],
      ['an empty file', new Uint8Array(), 'empty'],
      ['a truncated JPEG', jpegImage(1400, 832).subarray(0, 60), 'corrupt'],
      ['an animated PNG', pngImage(1400, 832, { animated: true }), 'animated'],
      ['a picture 399 pixels wide', pngImage(399, 800), 'too_small'],
      ['a picture 399 pixels high', pngImage(800, 399), 'too_small'],
      ['a huge picture', webpImage(4097, 500), 'too_large_dimensions'],
      ['a rotated JPEG', jpegImage(1400, 832, { exifOrientation: 6 }), 'rotated'],
    ];
    for (const [label, data, code] of cases) {
      const res = await pictureForm(section.id, { file: data, type: 'image/png' });
      expect(res.statusCode, label).toBe(422);
      expect(json(res).errors, label).toEqual([{ field: 'file', code, message: expect.any(String) }]);
    }
    // 400 x 400 is the smallest that passes.
    expect((await pictureForm(section.id, { file: pngImage(400, 400), type: 'image/png' })).statusCode).toBe(201);
    expect(await pictureRows()).toHaveLength(1);
    expect(await fileRows()).toHaveLength(1);
  });

  it('answers 413 over 2 MiB', async () => {
    const section = await makeImages();
    const big = new Uint8Array(2 * 1024 * 1024 + 1);
    big.set(picture());
    const res = await pictureForm(section.id, { file: big });
    expect(res.statusCode).toBe(413);
    expect(json(res).code).toBe('PAYLOAD_TOO_LARGE');
    expect(await pictureRows()).toEqual([]);
  });

  it('refuses a picture for a section of kind services with 422 on file (wrong_kind), storing no file', async () => {
    const section = await make({ title: 'Cards', kind: 'services' });
    const res = await pictureForm(section.id);
    expect(res.statusCode).toBe(422);
    expect(json(res).code).toBe('VALIDATION_FAILED');
    expect(json(res).errors).toEqual([
      {
        field: 'file',
        code: 'wrong_kind',
        message: 'Pictures belong to a picture section. This section shows services.',
      },
    ]);
    expect(await pictureRows()).toEqual([]);
    expect(await fileRows()).toEqual([]);
    expect(await auditActions()).toEqual(['created home section']);
  });

  it('holds 6 pictures and refuses the 7th with 422 on file (too_many), storing no new picture', async () => {
    const section = await makeImages();
    await fillPictures(section.id, 6);
    const filesBefore = await fileRows();
    const res = await pictureForm(section.id, { file: picture(1500, 900), title: 'One too many' });
    expect(res.statusCode).toBe(422);
    expect(json(res).code).toBe('VALIDATION_FAILED');
    expect(json(res).errors).toEqual([
      { field: 'file', code: 'too_many', message: 'A section holds at most 6 pictures. Delete one first.' },
    ]);
    expect(await pictureRows()).toHaveLength(6);
    expect(await fileRows()).toEqual(filesBefore);
    expect(await auditRows()).toHaveLength(7);
    // Another section has its own six, and a delete makes room here.
    const other = await makeImages('Other');
    expect((await addPicture(other.id, { file: picture(1500, 900) })).images).toHaveLength(1);
    const rows = await pictureRows();
    expect((await admin.delete(`/admin/home-sections/${section.id}/images/${rows[2]!.id}`)).status).toBe(204);
    const room = await addPicture(section.id, { file: picture(1500, 900), title: 'Room again' });
    expect(room.images).toHaveLength(6);
    expect(room.images.at(-1)!.title).toBe('Room again');
  });

  it('lets only one of two simultaneous uploads take the last place', async () => {
    const section = await makeImages();
    await fillPictures(section.id, 5);
    const results = await Promise.all([
      pictureForm(section.id, { file: picture(1600, 900), title: 'Late A' }),
      pictureForm(section.id, { file: picture(1700, 900), title: 'Late B' }),
    ]);
    expect(results.map((res) => res.statusCode).sort()).toEqual([201, 422]);
    const refused = results.find((res) => res.statusCode === 422)!;
    expect(json(refused).errors[0]).toMatchObject({ field: 'file', code: 'too_many' });
    const rows = await pictureRows();
    expect(rows).toHaveLength(6);
    expect(new Set(rows.map((row) => row.sort)).size).toBe(6);
  });

  it('answers 404 for an unknown section and needs storefront:update, the CSRF token and a session before the body is read', async () => {
    const section = await makeImages();
    expect((await pictureForm(999_999)).statusCode).toBe(404);
    const reader = await adminWith(t, ['storefront:read', 'storefront:create']);
    const forbidden = await pictureForm(section.id, { as: reader });
    expect(forbidden.statusCode).toBe(403);
    expect(json(forbidden).code).toBe('FORBIDDEN');
    const noCsrf = await pictureForm(section.id, { csrf: false });
    expect(noCsrf.statusCode).toBe(403);
    expect(json(noCsrf).code).toBe('CSRF_FAILED');

    // No cookie at all: the upload-session stage answers 401 before the body is buffered.
    const form = new FormData();
    form.set('file', new File([picture()], 'offer.jpg', { type: 'image/jpeg' }));
    form.set('title', 'Anonymous');
    const anonymous = await multipartRequest(t, `/admin/home-sections/${section.id}/images`, form, {
      origin: CONSOLE_ORIGIN,
    });
    expect(anonymous.statusCode).toBe(401);
    expect(await pictureRows()).toEqual([]);
    expect(await fileRows()).toEqual([]);

    const updater = await adminWith(t, ['storefront:update']);
    expect((await pictureForm(section.id, { as: updater })).statusCode).toBe(201);
  });
});

describe('PATCH /admin/home-sections/:id/images/:imageId', () => {
  /** A picture section with two pictures. */
  async function twoPictures() {
    const section = await makeImages('Offers');
    await addPicture(section.id, { file: picture(1401), title: 'First', linkUrl: '/first' });
    const full = await addPicture(section.id, { file: picture(1402), title: 'Second' });
    return { section, first: full.images[0]!, second: full.images[1]! };
  }

  it('changes the title and the link, trims them, answers the whole section, and audits one edit', async () => {
    const { section, first } = await twoPictures();
    const res = await admin.patch(`/admin/home-sections/${section.id}/images/${first.id}`, {
      title: '  New title ',
      linkUrl: 'https://example.com/new',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: section.id, kind: 'images', title: 'Offers' });
    expect(res.body.images[0]).toEqual({ ...first, title: 'New title', linkUrl: 'https://example.com/new' });
    expect(res.body.images[1].title).toBe('Second');
    const audit = (await auditRows()).at(-1);
    expect(audit).toMatchObject({
      action: 'edited picture of home section',
      entityType: 'home_section',
      entityId: section.id,
      entityLabel: 'Offers',
      before: { picture: first.id, title: 'First', linkUrl: '/first' },
      after: { picture: first.id, title: 'New title', linkUrl: 'https://example.com/new' },
    });
  });

  it('accepts a site path and an https address, and removes the link with null or an empty text', async () => {
    const { section, first } = await twoPictures();
    const url = `/admin/home-sections/${section.id}/images/${first.id}`;
    expect((await admin.patch(url, { linkUrl: '/services?x=1#top' })).body.images[0].linkUrl).toBe('/services?x=1#top');
    expect((await admin.patch(url, { linkUrl: 'https://example.com/a' })).body.images[0].linkUrl).toBe(
      'https://example.com/a',
    );
    const none = await admin.patch(url, { linkUrl: null });
    expect(none.body.images[0]).toMatchObject({ title: 'First', linkUrl: null });
    await admin.patch(url, { linkUrl: '/again' });
    expect((await admin.patch(url, { linkUrl: '' })).body.images[0].linkUrl).toBeNull();
    expect((await pictureRows())[0]).toMatchObject({ title: 'First', linkUrl: null });
  });

  it('refuses a link that is not a site path or an https address, a blank title and an empty body with 422', async () => {
    const { section, first } = await twoPictures();
    const url = `/admin/home-sections/${section.id}/images/${first.id}`;
    for (const linkUrl of [
      'javascript:alert(1)',
      'data:text/plain,x',
      '//evil.example',
      '/\\evil.example',
      'http://example.com',
      'https://a:b@example.com',
      '/a b',
    ]) {
      const res = await admin.patch(url, { linkUrl });
      expect(res.status, linkUrl).toBe(422);
      expect(res.body.errors[0].field, linkUrl).toBe('linkUrl');
    }
    expect((await admin.patch(url, { title: '  ' })).body.errors[0].field).toBe('title');
    expect((await admin.patch(url, { title: 'x'.repeat(121) })).body.errors[0].field).toBe('title');
    expect((await admin.patch(url, {})).status).toBe(422);
    expect((await pictureRows())[0]).toMatchObject({ title: 'First', linkUrl: '/first' });
    expect(await auditActions()).toEqual([
      'created home section',
      'added picture to home section',
      'added picture to home section',
    ]);
  });

  it('writes nothing and no audit row when every key sent is what the picture already has', async () => {
    const { section, first } = await twoPictures();
    const before = (await pictureRows())[0]!;
    const res = await admin.patch(`/admin/home-sections/${section.id}/images/${first.id}`, {
      title: 'First',
      linkUrl: '/first',
    });
    expect(res.status).toBe(200);
    expect(res.body.images[0].title).toBe('First');
    expect((await pictureRows())[0]!.updatedAt).toEqual(before.updatedAt);
    expect(await auditActions()).toEqual([
      'created home section',
      'added picture to home section',
      'added picture to home section',
    ]);
  });

  it('answers 404 for an unknown picture, a picture of another section, an unknown section and a section of kind services', async () => {
    const { section, first } = await twoPictures();
    const other = await makeImages('Other');
    const cards = await make({ title: 'Cards', kind: 'services' });
    expect((await admin.patch(`/admin/home-sections/${section.id}/images/999999`, { title: 'x' })).status).toBe(404);
    expect((await admin.patch(`/admin/home-sections/${other.id}/images/${first.id}`, { title: 'x' })).status).toBe(404);
    expect((await admin.patch(`/admin/home-sections/999999/images/${first.id}`, { title: 'x' })).status).toBe(404);
    expect((await admin.patch(`/admin/home-sections/${cards.id}/images/${first.id}`, { title: 'x' })).status).toBe(404);
    expect((await pictureRows())[0]).toMatchObject({ title: 'First' });
  });

  it('needs storefront:update and the CSRF token', async () => {
    const { section, first } = await twoPictures();
    const url = `/admin/home-sections/${section.id}/images/${first.id}`;
    const creator = await adminWith(t, ['storefront:read', 'storefront:create']);
    expect((await creator.patch(url, { title: 'x' })).status).toBe(403);
    expect((await admin.withoutCsrf('PATCH', url, { title: 'x' })).status).toBe(403);
    expect((await admin.anonymous('PATCH', url, { title: 'x' })).status).toBe(401);
    expect((await pictureRows())[0]).toMatchObject({ title: 'First' });
  });
});

describe('DELETE /admin/home-sections/:id/images/:imageId', () => {
  it('deletes the picture row, keeps the file and the other positions, audits it, and answers 404 the second time', async () => {
    const section = await makeImages('Offers');
    await fillPictures(section.id, 3);
    const rows = await pictureRows();
    const files = await fileRows();
    const res = await admin.delete(`/admin/home-sections/${section.id}/images/${rows[1]!.id}`);
    expect(res.status).toBe(204);
    expect(res.body).toBeUndefined();
    expect((await pictureRows()).map((row) => [row.id, row.sort])).toEqual([
      [rows[0]!.id, 1],
      [rows[2]!.id, 3],
    ]);
    expect(await fileRows()).toEqual(files);
    expect((await admin.delete(`/admin/home-sections/${section.id}/images/${rows[1]!.id}`)).status).toBe(404);
    const [file] = files.filter((row) => row.id === rows[1]!.imageFileId);
    expect((await auditRows()).at(-1)).toMatchObject({
      action: 'removed picture from home section',
      entityType: 'home_section',
      entityId: section.id,
      entityLabel: 'Offers',
      before: {
        picture: rows[1]!.id,
        title: 'Picture 2',
        linkUrl: null,
        image: file!.key.slice('media/'.length),
        sort: 2,
      },
    });
  });

  it('answers 404 for a picture of another section, an unknown section and a section of kind services', async () => {
    const section = await makeImages('Offers');
    const other = await makeImages('Other');
    const cards = await make({ title: 'Cards', kind: 'services' });
    await fillPictures(section.id, 1);
    const [row] = await pictureRows();
    expect((await admin.delete(`/admin/home-sections/${other.id}/images/${row!.id}`)).status).toBe(404);
    expect((await admin.delete(`/admin/home-sections/999999/images/${row!.id}`)).status).toBe(404);
    expect((await admin.delete(`/admin/home-sections/${cards.id}/images/${row!.id}`)).status).toBe(404);
    expect(await pictureRows()).toHaveLength(1);
  });

  it('needs storefront:update and the CSRF token', async () => {
    const section = await makeImages('Offers');
    await fillPictures(section.id, 1);
    const [row] = await pictureRows();
    const url = `/admin/home-sections/${section.id}/images/${row!.id}`;
    const creator = await adminWith(t, ['storefront:read', 'storefront:create']);
    expect((await creator.delete(url)).status).toBe(403);
    expect((await admin.withoutCsrf('DELETE', url)).status).toBe(403);
    expect((await admin.anonymous('DELETE', url)).status).toBe(401);
    expect(await pictureRows()).toHaveLength(1);
  });
});

describe('POST /admin/home-sections/:id/images/order', () => {
  it('stores the order as 1, 2, 3..., counts the pictures that moved and writes one audit row', async () => {
    const section = await makeImages('Offers');
    await fillPictures(section.id, 3);
    const [a, b, c] = await pictureRows();
    const res = await admin.post(`/admin/home-sections/${section.id}/images/order`, { ids: [c!.id, a!.id, b!.id] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: 3 });
    expect((await pictureRows()).map((row) => [row.id, row.sort])).toEqual([
      [c!.id, 1],
      [a!.id, 2],
      [b!.id, 3],
    ]);
    expect((await admin.get('/admin/home-sections')).body[0].images.map((row: Picture) => row.id)).toEqual([
      c!.id,
      a!.id,
      b!.id,
    ]);
    const audits = await auditRows();
    expect(audits.at(-1)).toMatchObject({
      action: 'changed the order of the pictures of home section',
      entityType: 'home_section',
      entityId: section.id,
      entityLabel: 'Offers',
      before: {
        pictures: 3,
        changed: 3,
        sorts: { [`Picture 1 (#${a!.id})`]: 1, [`Picture 2 (#${b!.id})`]: 2, [`Picture 3 (#${c!.id})`]: 3 },
      },
      after: {
        pictures: 3,
        changed: 3,
        sorts: { [`Picture 1 (#${a!.id})`]: 2, [`Picture 2 (#${b!.id})`]: 3, [`Picture 3 (#${c!.id})`]: 1 },
      },
    });
  });

  it('does not count a picture that is already at its position, and closes the gap a delete left', async () => {
    const section = await makeImages('Offers');
    await fillPictures(section.id, 3);
    const [a, b, c] = await pictureRows();
    const url = `/admin/home-sections/${section.id}/images`;
    expect((await admin.post(`${url}/order`, { ids: [a!.id, c!.id, b!.id] })).body).toEqual({ updated: 2 });
    expect((await admin.post(`${url}/order`, { ids: [a!.id, c!.id, b!.id] })).body).toEqual({ updated: 0 });
    await admin.delete(`${url}/${c!.id}`);
    expect((await admin.post(`${url}/order`, { ids: [a!.id, b!.id] })).body).toEqual({ updated: 1 });
    expect((await pictureRows()).map((row) => [row.id, row.sort])).toEqual([
      [a!.id, 1],
      [b!.id, 2],
    ]);
  });

  it('refuses a list that is not exactly the pictures of the section with 422 on ids (stale), and changes nothing', async () => {
    const section = await makeImages('Offers');
    const other = await makeImages('Other');
    await fillPictures(section.id, 2);
    await addPicture(other.id, { file: picture(1500, 900) });
    const [a, b, foreign] = await pictureRows();
    const url = `/admin/home-sections/${section.id}/images/order`;
    const stale = { field: 'ids', code: 'stale', message: 'The pictures changed meanwhile. Reload and try again.' };
    const lists: Array<[string, number[]]> = [
      ['a picture missing', [a!.id]],
      ['a picture of another section', [a!.id, b!.id, foreign!.id]],
      ['an unknown id', [a!.id, 999_999]],
      ['a repeated id', [a!.id, a!.id]],
      ['an empty list', []],
    ];
    for (const [label, ids] of lists) {
      const res = await admin.post(url, { ids });
      expect(res.status, label).toBe(422);
      expect(res.body.errors, label).toEqual([stale]);
    }
    expect((await admin.post(url, { ids: Array.from({ length: 7 }, (_, index) => index + 1) })).status).toBe(422);
    expect((await admin.post(url, {})).status).toBe(422);
    expect((await pictureRows()).map((row) => row.id)).toEqual([a!.id, b!.id, foreign!.id]);
    expect((await auditActions()).filter((action) => action.startsWith('changed the order'))).toEqual([]);
  });

  it('answers an empty order for a section with no picture, and 404 for an unknown section or one of kind services', async () => {
    const section = await makeImages('Offers');
    const cards = await make({ title: 'Cards', kind: 'services' });
    const empty = await admin.post(`/admin/home-sections/${section.id}/images/order`, { ids: [] });
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ updated: 0 });
    expect((await admin.post('/admin/home-sections/999999/images/order', { ids: [] })).status).toBe(404);
    expect((await admin.post(`/admin/home-sections/${cards.id}/images/order`, { ids: [] })).status).toBe(404);
  });

  it('leaves two simultaneous orders in one of the two orders, never a mix', async () => {
    const section = await makeImages('Offers');
    await fillPictures(section.id, 4);
    const ids = idsOf(await pictureRows());
    const reversed = [...ids].reverse();
    const url = `/admin/home-sections/${section.id}/images/order`;
    const results = await Promise.all([admin.post(url, { ids }), admin.post(url, { ids: reversed })]);
    expect(results.map((res) => res.status)).toEqual([200, 200]);
    const rows = await pictureRows();
    expect(rows.map((row) => row.sort).sort()).toEqual([1, 2, 3, 4]);
    expect([ids, reversed]).toContainEqual([...rows].sort((a, b) => a.sort - b.sort).map((row) => row.id));
  });

  it('needs storefront:update and the CSRF token', async () => {
    const section = await makeImages('Offers');
    await fillPictures(section.id, 1);
    const [row] = await pictureRows();
    const url = `/admin/home-sections/${section.id}/images/order`;
    const creator = await adminWith(t, ['storefront:read', 'storefront:create']);
    expect((await creator.post(url, { ids: [row!.id] })).status).toBe(403);
    expect((await admin.withoutCsrf('POST', url, { ids: [row!.id] })).status).toBe(403);
    expect((await admin.anonymous('POST', url, { ids: [row!.id] })).status).toBe(401);
  });
});

describe('permissions of the console routes', () => {
  /** The write routes, each with the permission it needs. */
  async function writes() {
    const cards = await make({ title: 'Cards', kind: 'services' });
    const offers = await makeImages('Offers');
    await addPicture(offers.id, { title: 'Offer' });
    const [row] = await pictureRows();
    const base = `/admin/home-sections/${offers.id}/images`;
    const calls: Array<{
      method: 'POST' | 'PATCH' | 'DELETE';
      url: string;
      body?: unknown;
      needs: 'create' | 'update';
    }> = [
      { method: 'POST', url: '/admin/home-sections', body: { title: 'New', kind: 'services' }, needs: 'create' },
      { method: 'PATCH', url: `/admin/home-sections/${cards.id}`, body: { isActive: false }, needs: 'update' },
      { method: 'DELETE', url: `/admin/home-sections/${cards.id}`, needs: 'update' },
      { method: 'POST', url: '/admin/home-sections/order', body: { ids: [cards.id, offers.id] }, needs: 'update' },
      { method: 'PATCH', url: `${base}/${row!.id}`, body: { title: 'Changed' }, needs: 'update' },
      { method: 'POST', url: `${base}/order`, body: { ids: [row!.id] }, needs: 'update' },
      { method: 'DELETE', url: `${base}/${row!.id}`, needs: 'update' },
    ];
    return calls;
  }

  it('answers 403 to a member without the permission, 403 CSRF_FAILED without the token and 401 signed out, changing nothing', async () => {
    const calls = await writes();
    const sections = await sectionRows();
    const pictures = await pictureRows();
    const audits = (await auditRows()).length;
    const reader = await adminWith(t, ['storefront:read']);
    const creator = await adminWith(t, ['storefront:create']);
    const updater = await adminWith(t, ['storefront:update']);
    for (const call of calls) {
      const label = `${call.method} ${call.url}`;
      const wrong = call.needs === 'create' ? updater : creator;
      for (const member of [reader, wrong]) {
        const res = await member.call(call.method, call.url, call.body);
        expect(res.status, label).toBe(403);
        expect(res.body.code, label).toBe('FORBIDDEN');
      }
      const noCsrf = await admin.withoutCsrf(call.method, call.url, call.body);
      expect(noCsrf.status, label).toBe(403);
      expect(noCsrf.body.code, label).toBe('CSRF_FAILED');
      expect((await admin.anonymous(call.method, call.url, call.body)).status, label).toBe(401);
    }
    expect(await sectionRows()).toEqual(sections);
    expect(await pictureRows()).toEqual(pictures);
    expect((await auditRows()).length).toBe(audits);
  });

  it('lets the member who has the permission through: create alone creates, update alone changes, deletes, orders and edits pictures', async () => {
    const calls = await writes();
    const creator = await adminWith(t, ['storefront:create']);
    const updater = await adminWith(t, ['storefront:update']);
    // The orders come before the create (a new section would make the list of the order stale) and the delete of a section comes last.
    const order = [1, 3, 4, 5, 6, 0, 2].map((index) => calls[index]!);
    for (const call of order) {
      const res = await (call.needs === 'create' ? creator : updater).call(call.method, call.url, call.body);
      expect(res.status, `${call.method} ${call.url}`).toBeLessThan(300);
    }
  });

  it('lets only storefront:read list the sections', async () => {
    const reader = await adminWith(t, ['storefront:read']);
    expect((await reader.get('/admin/home-sections')).status).toBe(200);
    for (const permissions of [['storefront:create'], ['storefront:update'], ['legal:*'], ['catalog:*']]) {
      expect((await (await adminWith(t, permissions)).get('/admin/home-sections')).status, permissions.join()).toBe(
        403,
      );
    }
    expect((await admin.anonymous('GET', '/admin/home-sections')).status).toBe(401);
  });
});

describe('the audit entries of the sections', () => {
  it('use the words of each write and the entity type home_section', async () => {
    const one = await makeImages('Offers');
    await admin.patch(`/admin/home-sections/${one.id}`, { title: 'Bigger offers' });
    await admin.patch(`/admin/home-sections/${one.id}`, { isActive: false });
    await admin.patch(`/admin/home-sections/${one.id}`, { isActive: true });
    await addPicture(one.id, { file: picture(1401), title: 'A' });
    await addPicture(one.id, { file: picture(1402), title: 'B' });
    const [a, b] = await pictureRows();
    await admin.patch(`/admin/home-sections/${one.id}/images/${a!.id}`, { title: 'A changed' });
    await admin.post(`/admin/home-sections/${one.id}/images/order`, { ids: [b!.id, a!.id] });
    await admin.delete(`/admin/home-sections/${one.id}/images/${a!.id}`);
    const two = await make({ title: 'Cards', kind: 'services' });
    await admin.post('/admin/home-sections/order', { ids: [two.id, one.id] });
    await admin.delete(`/admin/home-sections/${two.id}`);

    const audits = await auditRows();
    expect(audits.map((row) => row.action)).toEqual([
      'created home section',
      'edited home section',
      'turned off home section',
      'turned on home section',
      'added picture to home section',
      'added picture to home section',
      'edited picture of home section',
      'changed the order of the pictures of home section',
      'removed picture from home section',
      'created home section',
      'changed the order of',
      'deleted home section',
    ]);
    expect(new Set(audits.map((row) => row.entityType))).toEqual(new Set(['home_section']));
    expect(new Set(audits.map((row) => row.actorId))).toEqual(new Set([admin.staffId]));
  });

  it('are written for no read, and none for a refused write', async () => {
    await admin.get('/admin/home-sections');
    await admin.post('/admin/home-sections', { title: '', kind: 'services' });
    await admin.patch('/admin/home-sections/999999', { isActive: false });
    await admin.delete('/admin/home-sections/999999');
    expect(await auditRows()).toEqual([]);
  });
});

describe('GET /store/v1/home-sections', () => {
  it('answers an empty list with a short public cache header when there is no section', async () => {
    const res = await shopGet();
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    expect(json(res)).toEqual({ sections: [] });
  });

  it('answers a section of services with the very row of the shop list, and a section of pictures with its pictures', async () => {
    const shop = await shopWorld();
    const manual = await make({
      title: 'BLACK DISCOUNT',
      kind: 'services',
      serviceIds: [shop.att.serviceId, shop.icloud.serviceId],
      serviceLimit: 5,
    });
    const offers = await makeImages('Offers');
    const filled = await addPicture(offers.id, {
      file: pngImage(1000, 600),
      type: 'image/png',
      title: 'Unlock any iPhone',
      linkUrl: '/services',
    });
    await addPicture(offers.id, { file: picture(1401), title: 'Second', linkUrl: 'https://example.com/x' });

    const res = await shopGet();
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    const { sections } = json(res) as { sections: PublicSection[] };
    expect(sections).toHaveLength(2);
    const rows = await shopList();
    expect(sections[0]).toEqual({
      id: manual.id,
      title: 'BLACK DISCOUNT',
      kind: 'services',
      source: 'manual',
      category: null,
      services: [rows.find((row) => row.slug === ATT)!, rows.find((row) => row.slug === ICLOUD)!],
      images: [],
    });
    // No tax and no country: the card is priced in USD at the retail price.
    expect(sections[0]!.services[1]!.price).toEqual({
      currency: 'USD',
      fxRate: '1.00000000',
      net: '3.9900',
      tax: '0.0000',
      gross: '3.9900',
      taxRate: '0.0000',
      taxCountry: null,
    });
    expect(sections[1]).toEqual({
      id: offers.id,
      title: 'Offers',
      kind: 'images',
      source: null,
      category: null,
      services: [],
      images: [
        {
          id: filled.images[0]!.id,
          title: 'Unlock any iPhone',
          linkUrl: '/services',
          imageUrl: filled.images[0]!.imageUrl,
          width: 1000,
          height: 600,
        },
        {
          id: expect.any(Number),
          title: 'Second',
          linkUrl: 'https://example.com/x',
          imageUrl: expect.stringMatching(/^\/store\/v1\/media\/[0-9a-f]{64}\.jpg$/),
          width: 1401,
          height: 832,
        },
      ],
    });
    // The picture it names is served by the public media route.
    const media = await t.app.inject({
      method: 'GET',
      url: filled.images[0]!.imageUrl,
      remoteAddress: freshClientIp(),
    });
    expect(media.statusCode).toBe(200);
    expect(media.headers['content-type']).toBe('image/png');
  });

  it('shows the pictures in the staff order, and follows an edit, a new order, a removal and a switch', async () => {
    const offers = await makeImages('Offers');
    await fillPictures(offers.id, 3);
    const [a, b, c] = await pictureRows();
    const titles = async () => sectionOf(await shopSections(), 'Offers')?.images.map((image) => image.title);
    expect(await titles()).toEqual(['Picture 1', 'Picture 2', 'Picture 3']);
    await admin.post(`/admin/home-sections/${offers.id}/images/order`, { ids: [c!.id, a!.id, b!.id] });
    expect(await titles()).toEqual(['Picture 3', 'Picture 1', 'Picture 2']);
    await admin.patch(`/admin/home-sections/${offers.id}/images/${a!.id}`, { title: 'Renamed', linkUrl: '/services' });
    expect(await titles()).toEqual(['Picture 3', 'Renamed', 'Picture 2']);
    await admin.delete(`/admin/home-sections/${offers.id}/images/${c!.id}`);
    expect(await titles()).toEqual(['Renamed', 'Picture 2']);
    await admin.patch(`/admin/home-sections/${offers.id}`, { isActive: false });
    expect(await titles()).toBeUndefined();
  });

  it('shows the popular source by the stored sales, the best seller first, and reads a new number at once', async () => {
    const shop = await shopWorld();
    await setListing(shop.icloud.listingId, { sales30d: 3 });
    await setListing(shop.att.listingId, { sales30d: 7 });
    await setListing(shop.alpha.listingId, { sales30d: 11 });
    await setListing(shop.bravo.listingId, { sales30d: 5 });
    await make({ title: 'Best sellers', kind: 'services', source: 'popular', serviceLimit: 3 });
    const read = async () => slugsOf(sectionOf(await shopSections(), 'Best sellers'));
    expect(await read()).toEqual(['alpha', ATT, 'bravo']);
    await setListing(shop.icloud.listingId, { sales30d: 20 });
    expect(await read()).toEqual([ICLOUD, 'alpha', ATT]);
    // The same order as the shop's own list.
    expect(await read()).toEqual((await shopList('&_sort=popular&_order=desc')).slice(0, 3).map((card) => card.slug));
  });

  it('shows the newest source by the first publication, the newest first, and the pages with no date last', async () => {
    const shop = await shopWorld();
    await setListing(shop.icloud.listingId, { listedAt: new Date('2026-10-01T00:00:00.000Z') });
    await setListing(shop.att.listingId, { listedAt: new Date('2026-10-05T00:00:00.000Z') });
    await setListing(shop.alpha.listingId, { listedAt: new Date('2026-10-09T00:00:00.000Z') });
    await make({ title: 'New arrivals', kind: 'services', source: 'newest', serviceLimit: 4 });
    const read = async () => slugsOf(sectionOf(await shopSections(), 'New arrivals'));
    expect(await read()).toEqual(['alpha', ATT, ICLOUD, 'bravo']);
    await setListing(shop.bravo.listingId, { listedAt: new Date('2026-11-01T00:00:00.000Z') });
    expect(await read()).toEqual(['bravo', 'alpha', ATT, ICLOUD]);
    expect(await read()).toEqual((await shopList('&_sort=listedAt&_order=desc')).map((card) => card.slug));
  });

  it('shows the featured source as the featured services in the order of the shop list', async () => {
    const shop = await shopWorld();
    await setListing(shop.alpha.listingId, { isFeatured: true, sort: 5 });
    await setListing(shop.bravo.listingId, { isFeatured: true, sort: 3 });
    await make({ title: 'Featured services', kind: 'services', source: 'featured', serviceLimit: 8 });
    const read = async () => slugsOf(sectionOf(await shopSections(), 'Featured services'));
    const featured = (await shopList('&featured=true')).map((card) => card.slug);
    expect(new Set(featured)).toEqual(new Set([ICLOUD, 'alpha', 'bravo']));
    expect(await read()).toEqual(featured);
    await admin.patch(`/admin/home-sections/${(await sectionRows())[0]!.id}`, { serviceLimit: 1 });
    expect(await read()).toEqual(featured.slice(0, 1));
  });

  it('shows the category source as the services of its group, names the group, and takes the limit', async () => {
    const shop = await shopWorld();
    await addService(shop.world, 'Charlie', shop.apple, { listing: { isListed: false } });
    const section = await make({
      title: 'Apple only',
      kind: 'services',
      source: 'category',
      categoryId: shop.apple,
      serviceLimit: 24,
    });
    const group = { id: shop.apple, slug: `${shop.apple}-apple`, name: 'Apple' };
    const read = async () => sectionOf(await shopSections(), 'Apple only');
    const shown = await read();
    expect(shown).toMatchObject({ id: section.id, kind: 'services', source: 'category', category: group, images: [] });
    // The group's own services that the shop sells: Charlie has no page on the shop.
    const apple = new Set([ICLOUD, 'alpha', 'bravo']);
    expect(new Set(slugsOf(shown))).toEqual(apple);
    expect(new Set((await shopList(`&categoryId=${shop.apple}`)).map((card) => card.slug))).toEqual(apple);
    for (const card of shown!.services) expect(card.category).toEqual(group);
    await admin.patch(`/admin/home-sections/${section.id}`, { serviceLimit: 2 });
    const limited = await read();
    expect(limited!.services).toHaveLength(2);
    for (const slug of slugsOf(limited)) expect(apple.has(slug)).toBe(true);
    expect(limited!.category).toEqual(group);
  });

  it('shows the manual source in the staff order, follows a new order of the picks, and counts only the cards shown against the limit', async () => {
    const shop = await shopWorld();
    const { att, icloud, alpha, bravo } = shop;
    const section = await make({
      title: 'Picks',
      kind: 'services',
      serviceLimit: 3,
      serviceIds: [bravo.serviceId, att.serviceId, alpha.serviceId, icloud.serviceId],
    });
    const read = async () => slugsOf(sectionOf(await shopSections(), 'Picks'));
    expect(await read()).toEqual(['bravo', ATT, 'alpha']);
    await admin.patch(`/admin/home-sections/${section.id}`, {
      serviceIds: [icloud.serviceId, alpha.serviceId, att.serviceId, bravo.serviceId],
    });
    expect(await read()).toEqual([ICLOUD, 'alpha', ATT]);

    // A pick that is not on sale is skipped, the next one takes its place, and it comes back in its place when it is on sale again.
    await setListing(att.listingId, { isListed: false });
    expect(await read()).toEqual([ICLOUD, 'alpha', 'bravo']);
    expect((await admin.get('/admin/home-sections')).body[0].services.map((pick: Pick) => pick.onSale)).toEqual([
      true,
      true,
      false,
      true,
    ]);
    await setListing(att.listingId, { isListed: true });
    expect(await read()).toEqual([ICLOUD, 'alpha', ATT]);

    // The catalog may stop selling a service too.
    const { db } = await testDb();
    await db.update(s.services).set({ status: 'disabled' }).where(eq(s.services.id, alpha.serviceId));
    expect(await read()).toEqual([ICLOUD, ATT, 'bravo']);
    await db.update(s.services).set({ status: 'active' }).where(eq(s.services.id, alpha.serviceId));
    expect(await read()).toEqual([ICLOUD, 'alpha', ATT]);
  });

  it('takes the limit of an automatic source from the section', async () => {
    await shopWorld();
    const section = await make({ title: 'Newest two', kind: 'services', source: 'newest', serviceLimit: 2 });
    const read = async () => (sectionOf(await shopSections(), 'Newest two')?.services ?? []).length;
    expect(await read()).toBe(2);
    await admin.patch(`/admin/home-sections/${section.id}`, { serviceLimit: 24 });
    expect(await read()).toBe(4);
    await admin.patch(`/admin/home-sections/${section.id}`, { serviceLimit: 1 });
    expect(await read()).toBe(1);
  });

  it('leaves out the picks and the cards of a type staff hid, and brings them back when the type is shown again', async () => {
    const shop = await shopWorld();
    const creditGroup = await insertCategory(shop.world.db, { name: 'Credit', type: 'server' });
    const credit = await addService(shop.world, 'Server credit', creditGroup, { type: 'server' });
    await setListing(credit.listingId, { listedAt: new Date('2026-12-01T00:00:00.000Z') });
    await make({ title: 'Picks', kind: 'services', serviceIds: [credit.serviceId, shop.icloud.serviceId] });
    await make({ title: 'Fresh', kind: 'services', source: 'newest', serviceLimit: 1 });
    await make({ title: 'Credit group', kind: 'services', source: 'category', categoryId: creditGroup });
    const read = async () => {
      const sections = await shopSections();
      return [
        slugsOf(sectionOf(sections, 'Picks')),
        slugsOf(sectionOf(sections, 'Fresh')),
        titlesOf(sections),
      ] as const;
    };
    expect(await read()).toEqual([['server-credit', ICLOUD], ['server-credit'], ['Picks', 'Fresh', 'Credit group']]);

    await setShop({ hiddenServiceTypes: ['server'] });
    const hidden = await read();
    expect(hidden[0]).toEqual([ICLOUD]);
    expect(hidden[1]).not.toContain('server-credit');
    expect(hidden[1]).toHaveLength(1);
    // A section whose only cards are of the hidden type is left out.
    expect(hidden[2]).toEqual(['Picks', 'Fresh']);

    await setShop({ hiddenServiceTypes: [] });
    expect(await read()).toEqual([['server-credit', ICLOUD], ['server-credit'], ['Picks', 'Fresh', 'Credit group']]);
  });

  it('leaves out a section that is switched off, and shows it again in its place when it is switched on', async () => {
    const shop = await shopWorld();
    const a = await make({ title: 'A', kind: 'services', serviceIds: [shop.icloud.serviceId] });
    const b = await make({ title: 'B', kind: 'services', serviceIds: [shop.att.serviceId] });
    await make({ title: 'C', kind: 'services', serviceIds: [shop.alpha.serviceId] });
    expect(titlesOf(await shopSections())).toEqual(['A', 'B', 'C']);
    await admin.patch(`/admin/home-sections/${b.id}`, { isActive: false });
    expect(titlesOf(await shopSections())).toEqual(['A', 'C']);
    await admin.patch(`/admin/home-sections/${b.id}`, { isActive: true });
    expect(titlesOf(await shopSections())).toEqual(['A', 'B', 'C']);
    // Positions decide, then the id.
    const { db } = await testDb();
    await db.update(s.homeSections).set({ sort: 1 }).where(eq(s.homeSections.id, b.id));
    await db.update(s.homeSections).set({ sort: 1 }).where(eq(s.homeSections.id, a.id));
    expect(titlesOf(await shopSections())).toEqual(['A', 'B', 'C']);
  });

  it('leaves out a section with no card to show and a section of pictures with no picture, and keeps the others', async () => {
    const shop = await shopWorld();
    const quiet = await addService(shop.world, 'Quiet page', shop.apple, { listing: { isListed: false } });
    const emptyGroup = await insertCategory(shop.world.db, { name: 'Nothing here' });
    await make({ title: 'No picks', kind: 'services' });
    await make({ title: 'Only a quiet pick', kind: 'services', serviceIds: [quiet.serviceId] });
    await make({ title: 'Empty group', kind: 'services', source: 'category', categoryId: emptyGroup });
    await make({ title: 'Nothing featured', kind: 'services', source: 'featured' });
    await makeImages('No pictures');
    await make({ title: 'Shown cards', kind: 'services', serviceIds: [shop.icloud.serviceId] });
    const withPicture = await makeImages('Shown pictures');
    await addPicture(withPicture.id);
    await setListing(shop.icloud.listingId, { isFeatured: false });

    expect(titlesOf(await shopSections())).toEqual(['Shown cards', 'Shown pictures']);
    // They are still in the console, and show as soon as they have something.
    expect(titlesOf((await admin.get('/admin/home-sections')).body)).toHaveLength(7);
    await setListing(shop.icloud.listingId, { isFeatured: true });
    expect(titlesOf(await shopSections())).toEqual(['Nothing featured', 'Shown cards', 'Shown pictures']);
    await setListing(quiet.listingId, { isListed: true });
    expect(titlesOf(await shopSections())).toEqual([
      'Only a quiet pick',
      'Nothing featured',
      'Shown cards',
      'Shown pictures',
    ]);
  });

  it('leaves out the section of a group that was deleted, which stays in the console with no group', async () => {
    const shop = await shopWorld();
    const catalog = await adminWith(t, ['catalog:*'], { name: 'Catalog K.' });
    const doomed = await insertCategory(shop.world.db, { name: 'Doomed group' });
    await addService(shop.world, 'Doomed service', doomed);
    const section = await make({
      title: 'Doomed only',
      kind: 'services',
      source: 'category',
      categoryId: doomed,
      serviceLimit: 6,
    });
    await make({ title: 'Safe picks', kind: 'services', serviceIds: [shop.icloud.serviceId] });
    expect(titlesOf(await shopSections())).toEqual(['Doomed only', 'Safe picks']);

    expect((await catalog.delete(`/admin/service-categories/${doomed}`)).status).toBe(204);
    expect(titlesOf(await shopSections())).toEqual(['Safe picks']);
    const listed = (await admin.get('/admin/home-sections')).body as Section[];
    expect(listed.find((row) => row.id === section.id)).toMatchObject({
      title: 'Doomed only',
      kind: 'services',
      source: 'category',
      categoryId: null,
      categoryName: null,
      serviceLimit: 6,
      isActive: true,
    });
    expect((await sectionRows()).find((row) => row.id === section.id)).toMatchObject({
      source: 'category',
      categoryId: null,
    });

    // It can still be renamed or switched, it needs a group when staff name the source or the group, and it can move to another source.
    const url = `/admin/home-sections/${section.id}`;
    expect((await admin.patch(url, { title: 'Renamed' })).body).toMatchObject({ title: 'Renamed', categoryId: null });
    expect((await admin.patch(url, { isActive: false })).status).toBe(200);
    expect((await admin.patch(url, { isActive: true })).status).toBe(200);
    expect((await admin.patch(url, { source: 'category' })).body.errors[0]).toMatchObject({
      field: 'categoryId',
      code: 'required',
    });
    expect((await admin.patch(url, { categoryId: null })).body.errors[0]).toMatchObject({
      field: 'categoryId',
      code: 'required',
    });
    expect((await admin.patch(url, { source: 'category', categoryId: shop.apple })).body).toMatchObject({
      categoryId: shop.apple,
      categoryName: 'Apple',
    });
    expect(titlesOf(await shopSections())).toEqual(['Renamed', 'Safe picks']);
  });

  it('leaves out the pick of a service that was deleted', async () => {
    const shop = await shopWorld();
    const catalog = await adminWith(t, ['catalog:*'], { name: 'Catalog K.' });
    await make({
      title: 'Picks',
      kind: 'services',
      serviceIds: [shop.alpha.serviceId, shop.icloud.serviceId, shop.bravo.serviceId],
    });
    expect(slugsOf(sectionOf(await shopSections(), 'Picks'))).toEqual(['alpha', ICLOUD, 'bravo']);
    expect((await catalog.delete(`/admin/services/${shop.alpha.serviceId}`)).status).toBe(204);
    expect(slugsOf(sectionOf(await shopSections(), 'Picks'))).toEqual([ICLOUD, 'bravo']);
    expect((await admin.get('/admin/home-sections')).body[0].services.map((pick: Pick) => pick.id)).toEqual([
      shop.icloud.serviceId,
      shop.bravo.serviceId,
    ]);
  });

  it('prices the cards in another offered currency, as the shop list does, and answers 422 for a currency that is not offered', async () => {
    const shop = await shopWorld();
    await make({ title: 'Picks', kind: 'services', serviceIds: [shop.icloud.serviceId, shop.att.serviceId] });
    await make({ title: 'Fresh', kind: 'services', source: 'newest', serviceLimit: 2 });

    for (const query of ['?currency=GBP', '?currency=gbp']) {
      const sections = await shopSections(query);
      const rows = await shopList('&currency=GBP');
      expect(sections).toHaveLength(2);
      for (const section of sections) {
        expect(section.services.length).toBeGreaterThan(0);
        for (const card of section.services) {
          expect(card.price.currency, query).toBe('GBP');
          expect(card.price.fxRate, query).toBe('0.80185000');
          expect(card, query).toEqual(rows.find((row) => row.slug === card.slug)!);
        }
      }
    }
    const usd = await shopSections('?currency=USD');
    expect(usd[0]!.services[0]!.price.currency).toBe('USD');
    expect(usd[0]!.services[0]).toEqual((await shopList('&currency=USD')).find((row) => row.slug === ICLOUD));
    expect((await shopSections())[0]!.services[0]!.price).toEqual(usd[0]!.services[0]!.price);

    const bad = await shopGet('?currency=SEK');
    expect(bad.statusCode).toBe(422);
    expect(json(bad).code).toBe('VALIDATION_FAILED');
    expect(json(bad).errors).toEqual([{ field: 'currency', code: 'not_offered', message: expect.any(String) }]);
    expect((await shopGet('?currency=EURO')).statusCode).toBe(422);
  });

  it('shows the pictures of a section even when the shop has no retail group, and no section of services', async () => {
    await make({ title: 'Picks', kind: 'services' });
    const offers = await makeImages('Offers');
    await addPicture(offers.id);
    expect(titlesOf(await shopSections())).toEqual(['Offers']);
  });

  it('needs no session, and one answer is the same for every visitor', async () => {
    const shop = await shopWorld();
    await make({ title: 'Picks', kind: 'services', serviceIds: [shop.icloud.serviceId] });
    const first = await shopGet();
    const second = await t.app.inject({
      method: 'GET',
      url: '/store/v1/home-sections',
      remoteAddress: freshClientIp(),
      headers: { origin: 'https://shop.example.com' },
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(json(second)).toEqual(json(first));
  });
});
