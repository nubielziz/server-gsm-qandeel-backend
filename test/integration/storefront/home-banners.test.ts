// Integration tests of the home page banners (decision 080): the console routes under /admin/home-banners (list, create with a picture,
// change, replace the picture, delete, order) with every refusal, the limit of 12 and the order under two simultaneous writes, the audit
// rows and the permissions, and the public GET /store/v1/home-banners (only active banners, in order, with its cache header).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { schema as s } from '@src/infra/db';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { jpegImage, pngImage, webpImage } from '../../support/images';
import { multipartRequest } from '../../support/machine-orders';
import { freshClientIp } from '../../support/pipeline-routes';
import { CONSOLE_ORIGIN } from '../../support/staff-console';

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

/** A banner picture as the console recommends it (1400 x 832). */
const picture = (width = 1400, height = 832) => jpegImage(width, height);

interface Fields {
  readonly file?: Uint8Array | null;
  readonly title?: string | null;
  readonly linkUrl?: string;
  readonly as?: AdminApi;
  readonly csrf?: boolean;
  readonly type?: string;
}

/** Posts the create form as the console does (session cookie, CSRF token, console origin), from a fresh address. */
function createForm(fields: Fields = {}) {
  const form = new FormData();
  if (fields.file !== null) {
    form.set('file', new File([fields.file ?? picture()], 'banner.jpg', { type: fields.type ?? 'image/jpeg' }));
  }
  if (fields.title !== null) form.set('title', fields.title ?? 'Unlock any iPhone');
  if (fields.linkUrl !== undefined) form.set('linkUrl', fields.linkUrl);
  const session = (fields.as ?? admin).session;
  const headers = fields.csrf === false ? { ...session.headers } : { ...session.mutationHeaders };
  return multipartRequest(t, '/admin/home-banners', form, { ...headers, origin: CONSOLE_ORIGIN });
}

/** Posts the replacement picture of a banner. */
function replaceForm(id: number, data: Uint8Array, as: AdminApi = admin) {
  const form = new FormData();
  form.set('file', new File([data], 'new.jpg', { type: 'image/jpeg' }));
  return multipartRequest(t, `/admin/home-banners/${id}/image`, form, {
    ...as.session.mutationHeaders,
    origin: CONSOLE_ORIGIN,
  });
}

/** Creates a banner and returns its row. */
async function make(title = 'Unlock any iPhone', fields: Fields = {}) {
  const res = await createForm({ ...fields, title });
  expect(res.statusCode, res.body).toBe(201);
  return json(res) as { id: number; sort: number; imageUrl: string; title: string };
}

const bannerRows = async () => (await testDb()).db.select().from(s.homeBanners).orderBy(s.homeBanners.id);
const fileRows = async () => (await testDb()).db.select().from(s.files).orderBy(s.files.id);
const auditRows = async () => (await testDb()).db.select().from(s.auditLogs).orderBy(s.auditLogs.id);
const auditActions = async () => (await auditRows()).map((row) => row.action);
const nameOf = (url: string) => url.slice('/store/v1/media/'.length);
const publicList = () => t.app.inject({ method: 'GET', url: '/store/v1/home-banners', remoteAddress: freshClientIp() });

describe('GET /admin/home-banners', () => {
  it('lists every banner in the staff order, then by id, with the full row and the total', async () => {
    const first = await make('First');
    const second = await make('Second', { linkUrl: '/services' });
    const third = await make('Third');
    // Put the third one before the others by its position.
    const { db } = await testDb();
    await db.update(s.homeBanners).set({ sort: 0 }).where(eq(s.homeBanners.id, third.id));
    await db.update(s.homeBanners).set({ isActive: false }).where(eq(s.homeBanners.id, second.id));

    const res = await admin.get('/admin/home-banners');
    expect(res.status).toBe(200);
    expect(res.total).toBe(3);
    expect(res.body.map((row: { id: number }) => row.id)).toEqual([third.id, first.id, second.id]);
    expect(res.body[2]).toEqual({
      id: second.id,
      title: 'Second',
      linkUrl: '/services',
      imageUrl: second.imageUrl,
      imageWidth: 1400,
      imageHeight: 832,
      isActive: false,
      sort: 2,
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
      updatedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
    });
    expect(res.body[0].linkUrl).toBeNull();
  });

  it('filters by isActive, sorts, pages, and refuses an unknown filter or sort', async () => {
    const a = await make('A');
    await make('B');
    const { db } = await testDb();
    await db.update(s.homeBanners).set({ isActive: false }).where(eq(s.homeBanners.id, a.id));

    const active = await admin.get('/admin/home-banners?isActive=true');
    expect(active.total).toBe(1);
    expect(active.body.map((row: { title: string }) => row.title)).toEqual(['B']);
    expect((await admin.get('/admin/home-banners?isActive=false&_start=0&_end=1')).total).toBe(1);
    const byTitle = await admin.get('/admin/home-banners?_sort=title&_order=desc');
    expect(byTitle.body.map((row: { title: string }) => row.title)).toEqual(['B', 'A']);
    expect((await admin.get('/admin/home-banners?_start=1&_end=2')).body).toHaveLength(1);
    expect((await admin.get('/admin/home-banners?locale=en')).status).toBe(422);
    expect((await admin.get('/admin/home-banners?_sort=linkUrl')).status).toBe(422);
  });

  it('answers an empty list when there is no banner, and needs storefront:read', async () => {
    const empty = await admin.get('/admin/home-banners');
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual([]);
    expect(empty.total).toBe(0);
    const other = await adminWith(t, ['legal:*']);
    expect((await other.get('/admin/home-banners')).status).toBe(403);
    expect((await admin.anonymous('GET', '/admin/home-banners')).status).toBe(401);
  });
});

describe('POST /admin/home-banners', () => {
  it('stores the picture once, makes an active banner last with its size, and audits it', async () => {
    const input = jpegImage(1400, 832, { exifOrientation: 1, comment: 'shot by Rami' });
    const clean = jpegImage(1400, 832);
    const name = `${sha256(clean)}.jpg`;

    const res = await createForm({ file: input, title: '  Unlock any iPhone  ', linkUrl: ' /services/12-apple ' });
    expect(res.statusCode).toBe(201);
    const banner = json(res);
    expect(banner).toMatchObject({
      title: 'Unlock any iPhone',
      linkUrl: '/services/12-apple',
      imageUrl: `/store/v1/media/${name}`,
      imageWidth: 1400,
      imageHeight: 832,
      isActive: true,
      sort: 1,
    });

    const [file] = await fileRows();
    expect(file).toMatchObject({
      key: `media/${name}`,
      mime: 'image/jpeg',
      ownerType: 'staff',
      ownerId: admin.staffId,
    });
    expect(await bannerRows()).toMatchObject([
      { id: banner.id, imageFileId: file!.id, imageWidth: 1400, imageHeight: 832, isActive: true, sort: 1 },
    ]);
    const [audit] = await auditRows();
    expect(audit).toMatchObject({
      action: 'created home banner',
      entityType: 'home_banner',
      entityId: banner.id,
      entityLabel: 'Unlock any iPhone',
      before: null,
      after: {
        title: 'Unlock any iPhone',
        linkUrl: '/services/12-apple',
        isActive: true,
        image: name,
        width: 1400,
        height: 832,
        size: clean.length,
      },
    });
  });

  it('goes last, and the same picture is one file for every banner that uses it', async () => {
    const one = await make('One');
    const two = await make('Two', { file: pngImage(900, 500), type: 'image/png' });
    const three = await make('Three');
    expect([one.sort, two.sort, three.sort]).toEqual([1, 2, 3]);
    expect(three.imageUrl).toBe(one.imageUrl);
    expect(two.imageUrl).toMatch(/\.png$/);
    expect(await fileRows()).toHaveLength(2);
    // After a delete the next one still goes after the largest position.
    expect((await admin.delete(`/admin/home-banners/${two.id}`)).status).toBe(204);
    expect((await make('Four')).sort).toBe(4);
  });

  it('reads an empty or missing link as no link', async () => {
    const empty = await make('Empty link', { linkUrl: '' });
    const blank = await make('Blank link', { linkUrl: '   ' });
    const none = await make('No link');
    const rows = await bannerRows();
    expect(rows.map((row) => row.linkUrl)).toEqual([null, null, null]);
    expect([empty, blank, none].every((banner) => (banner as unknown as { linkUrl: null }).linkUrl === null)).toBe(
      true,
    );
  });

  it('accepts a site path and an https address', async () => {
    expect(json(await createForm({ linkUrl: '/help?q=imei#top' })).linkUrl).toBe('/help?q=imei#top');
    expect(json(await createForm({ linkUrl: 'https://example.com/offers?a=1' })).linkUrl).toBe(
      'https://example.com/offers?a=1',
    );
  });

  it('refuses a link that is not a site path or an https address with 422 on linkUrl, storing nothing', async () => {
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
      const res = await createForm({ linkUrl });
      expect(res.statusCode, linkUrl).toBe(422);
      expect(json(res).code, linkUrl).toBe('VALIDATION_FAILED');
      expect(json(res).errors, linkUrl).toEqual([{ field: 'linkUrl', code: 'custom', message: expect.any(String) }]);
    }
    expect(await bannerRows()).toEqual([]);
    expect(await fileRows()).toEqual([]);
    expect(await auditRows()).toEqual([]);
  });

  it('refuses a missing, blank or long title and a title with a line break with 422 on title', async () => {
    for (const title of [null, '', '   ', 'x'.repeat(121), 'two\nlines']) {
      const res = await createForm({ title });
      expect(res.statusCode, String(title)).toBe(422);
      expect(
        json(res).errors.map((error: { field: string }) => error.field),
        String(title),
      ).toEqual(['title']);
    }
    expect((await make('x'.repeat(120))).title).toHaveLength(120);
    expect(await bannerRows()).toHaveLength(1);
  });

  it('refuses a missing file and a JSON body with 422 on file', async () => {
    const noFile = await createForm({ file: null });
    expect(noFile.statusCode).toBe(422);
    expect(json(noFile).errors.map((error: { field: string }) => error.field)).toEqual(['file']);
    const jsonBody = await admin.post('/admin/home-banners', { title: 'No picture', file: 'x' });
    expect(jsonBody.status).toBe(422);
    expect(jsonBody.body.errors[0].field).toBe('file');
    expect(await bannerRows()).toEqual([]);
  });

  it('refuses each picture that does not pass the rules (400 pixels at least) with 422 on file, storing nothing', async () => {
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
      const res = await createForm({ file: data, type: 'image/png' });
      expect(res.statusCode, label).toBe(422);
      expect(json(res).errors, label).toEqual([{ field: 'file', code, message: expect.any(String) }]);
    }
    // 400 x 400 is the smallest that passes.
    expect((await createForm({ file: pngImage(400, 400), type: 'image/png' })).statusCode).toBe(201);
    expect(await bannerRows()).toHaveLength(1);
    expect(await fileRows()).toHaveLength(1);
  });

  it('answers 413 over 2 MiB', async () => {
    const big = new Uint8Array(2 * 1024 * 1024 + 1);
    big.set(picture());
    const res = await createForm({ file: big });
    expect(res.statusCode).toBe(413);
    expect(json(res).code).toBe('PAYLOAD_TOO_LARGE');
    expect(await bannerRows()).toEqual([]);
  });

  it('allows 12 banners and refuses the 13th with 422 on file (too_many), storing no new picture', async () => {
    for (let index = 1; index <= 12; index += 1) await make(`Banner ${index}`);
    const filesBefore = await fileRows();
    const res = await createForm({ title: 'One too many', file: picture(1200, 700) });
    expect(res.statusCode).toBe(422);
    expect(json(res).code).toBe('VALIDATION_FAILED');
    expect(json(res).errors).toEqual([
      { field: 'file', code: 'too_many', message: 'The home page already has 12 banners. Delete one first.' },
    ]);
    expect(await bannerRows()).toHaveLength(12);
    expect(await fileRows()).toEqual(filesBefore);
    expect(await auditRows()).toHaveLength(12);
    // Deleting one makes room, and the new one goes after the largest position.
    const rows = await bannerRows();
    expect((await admin.delete(`/admin/home-banners/${rows[3]!.id}`)).status).toBe(204);
    expect((await make('Room again')).sort).toBe(13);
  });

  it('gives two simultaneous creations two different positions', async () => {
    const [a, b] = await Promise.all([createForm({ title: 'A' }), createForm({ title: 'B' })]);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect((await bannerRows()).map((row) => row.sort).sort()).toEqual([1, 2]);
  });

  it('lets only one of two simultaneous creations take the last place', async () => {
    for (let index = 1; index <= 11; index += 1) await make(`Banner ${index}`);
    const results = await Promise.all([createForm({ title: 'Late A' }), createForm({ title: 'Late B' })]);
    expect(results.map((res) => res.statusCode).sort()).toEqual([201, 422]);
    const refused = results.find((res) => res.statusCode === 422)!;
    expect(json(refused).errors[0]).toMatchObject({ field: 'file', code: 'too_many' });
    const rows = await bannerRows();
    expect(rows).toHaveLength(12);
    expect(new Set(rows.map((row) => row.sort)).size).toBe(12);
  });

  it('needs storefront:create, the CSRF token and a session before the body is read', async () => {
    const updater = await adminWith(t, ['storefront:update']);
    const forbidden = await createForm({ as: updater });
    expect(forbidden.statusCode).toBe(403);
    expect(json(forbidden).code).toBe('FORBIDDEN');
    const noCsrf = await createForm({ csrf: false });
    expect(noCsrf.statusCode).toBe(403);
    expect(json(noCsrf).code).toBe('CSRF_FAILED');

    // No cookie at all: the upload-session stage answers 401 before the body is buffered.
    const form = new FormData();
    form.set('file', new File([picture()], 'banner.jpg', { type: 'image/jpeg' }));
    form.set('title', 'Anonymous');
    const anonymous = await multipartRequest(t, '/admin/home-banners', form, { origin: CONSOLE_ORIGIN });
    expect(anonymous.statusCode).toBe(401);
    expect(await bannerRows()).toEqual([]);
    expect(await fileRows()).toEqual([]);

    const creator = await adminWith(t, ['storefront:create']);
    expect((await createForm({ as: creator })).statusCode).toBe(201);
  });
});

describe('PATCH /admin/home-banners/:id', () => {
  it('changes the title and the link, trims them, and audits one edit with before and after', async () => {
    const banner = await make('Old title', { linkUrl: '/old' });
    const res = await admin.patch(`/admin/home-banners/${banner.id}`, {
      title: '  New title ',
      linkUrl: 'https://example.com/new',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: banner.id,
      title: 'New title',
      linkUrl: 'https://example.com/new',
      isActive: true,
      imageUrl: banner.imageUrl,
    });
    const audits = await auditRows();
    expect(audits.map((row) => row.action)).toEqual(['created home banner', 'edited home banner']);
    expect(audits[1]).toMatchObject({
      entityType: 'home_banner',
      entityId: banner.id,
      entityLabel: 'New title',
      before: { title: 'Old title', linkUrl: '/old' },
      after: { title: 'New title', linkUrl: 'https://example.com/new' },
    });
  });

  it('removes the link with null or an empty text, and leaves the other keys alone', async () => {
    const banner = await make('Linked', { linkUrl: '/services' });
    expect((await admin.patch(`/admin/home-banners/${banner.id}`, { linkUrl: null })).body).toMatchObject({
      title: 'Linked',
      linkUrl: null,
    });
    await admin.patch(`/admin/home-banners/${banner.id}`, { linkUrl: '/again' });
    expect((await admin.patch(`/admin/home-banners/${banner.id}`, { linkUrl: '' })).body.linkUrl).toBeNull();
    expect((await bannerRows())[0]).toMatchObject({ title: 'Linked', linkUrl: null, isActive: true });
  });

  it('switches a banner off and on, each switch audited with its own words', async () => {
    const banner = await make('Switch me');
    expect((await admin.patch(`/admin/home-banners/${banner.id}`, { isActive: false })).body.isActive).toBe(false);
    expect((await admin.patch(`/admin/home-banners/${banner.id}`, { isActive: true })).body.isActive).toBe(true);
    expect(await auditActions()).toEqual(['created home banner', 'turned off home banner', 'turned on home banner']);
    expect((await auditRows())[1]).toMatchObject({ before: { isActive: true }, after: { isActive: false } });
  });

  it('writes two audit rows when the text and the switch change together', async () => {
    const banner = await make('Both');
    await admin.patch(`/admin/home-banners/${banner.id}`, { title: 'Both changed', isActive: false });
    expect(await auditActions()).toEqual(['created home banner', 'edited home banner', 'turned off home banner']);
  });

  it('writes nothing and no audit row when every key sent is what the banner already has', async () => {
    const banner = await make('Same', { linkUrl: '/same' });
    const before = (await bannerRows())[0]!;
    const res = await admin.patch(`/admin/home-banners/${banner.id}`, {
      title: 'Same',
      linkUrl: '/same',
      isActive: true,
    });
    expect(res.status).toBe(200);
    expect(res.body.title).toBe('Same');
    expect((await bannerRows())[0]!.updatedAt).toEqual(before.updatedAt);
    expect(await auditActions()).toEqual(['created home banner']);
  });

  it('refuses an empty body, a blank title, a bad link, an unknown key and a wrong type with 422', async () => {
    const banner = await make('Keep');
    const url = `/admin/home-banners/${banner.id}`;
    expect((await admin.patch(url, {})).status).toBe(422);
    expect((await admin.patch(url, { title: '  ' })).body.errors[0].field).toBe('title');
    expect((await admin.patch(url, { title: 'x'.repeat(121) })).body.errors[0].field).toBe('title');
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
    expect((await admin.patch(url, { isActive: 'yes' })).body.errors[0].field).toBe('isActive');
    expect((await admin.patch(url, { sort: 5 })).status).toBe(422);
    expect((await bannerRows())[0]).toMatchObject({ title: 'Keep', linkUrl: null, isActive: true, sort: 1 });
    expect(await auditActions()).toEqual(['created home banner']);
  });

  it('answers 404 for an unknown banner and needs storefront:update', async () => {
    const banner = await make('Mine');
    expect((await admin.patch('/admin/home-banners/999999', { isActive: false })).status).toBe(404);
    const creator = await adminWith(t, ['storefront:create', 'storefront:read']);
    expect((await creator.patch(`/admin/home-banners/${banner.id}`, { isActive: false })).status).toBe(403);
    expect((await admin.withoutCsrf('PATCH', `/admin/home-banners/${banner.id}`, { isActive: false })).status).toBe(
      403,
    );
    expect((await bannerRows())[0]!.isActive).toBe(true);
  });
});

describe('POST /admin/home-banners/:id/image', () => {
  it('replaces the picture and its size, keeps the old file, and audits the old and the new name', async () => {
    const banner = await make('Replace me');
    const next = pngImage(1000, 600);
    const res = await replaceForm(banner.id, next);
    expect(res.statusCode).toBe(200);
    const updated = json(res);
    expect(updated).toMatchObject({
      id: banner.id,
      title: 'Replace me',
      imageWidth: 1000,
      imageHeight: 600,
      sort: banner.sort,
    });
    expect(updated.imageUrl).toBe(`/store/v1/media/${sha256(next)}.png`);
    expect(await fileRows()).toHaveLength(2);
    expect((await bannerRows())[0]).toMatchObject({ imageWidth: 1000, imageHeight: 600 });
    const audits = await auditRows();
    expect(audits.map((row) => row.action)).toEqual(['created home banner', 'replaced image of home banner']);
    expect(audits[1]).toMatchObject({
      entityType: 'home_banner',
      entityId: banner.id,
      entityLabel: 'Replace me',
      before: { image: nameOf(banner.imageUrl), width: 1400, height: 832 },
      after: { image: `${sha256(next)}.png`, width: 1000, height: 600, size: next.length },
    });
  });

  it('refuses a picture that does not pass the rules, answers 404 for an unknown banner and stores nothing', async () => {
    const banner = await make('Keep my picture');
    const small = await replaceForm(banner.id, pngImage(399, 800));
    expect(small.statusCode).toBe(422);
    expect(json(small).errors).toEqual([{ field: 'file', code: 'too_small', message: expect.any(String) }]);
    expect((await replaceForm(banner.id, new TextEncoder().encode('not a picture'))).statusCode).toBe(422);
    const missing = await replaceForm(999_999, webpImage(1400, 832));
    expect(missing.statusCode).toBe(404);
    const jsonBody = await admin.post(`/admin/home-banners/${banner.id}/image`, { file: 'x' });
    expect(jsonBody.status).toBe(422);
    expect(jsonBody.body.errors[0].field).toBe('file');
    expect(await fileRows()).toHaveLength(1);
    expect((await bannerRows())[0]).toMatchObject({ imageWidth: 1400, imageHeight: 832 });
    expect(await auditActions()).toEqual(['created home banner']);
  });

  it('needs storefront:update and the CSRF token', async () => {
    const banner = await make('Guarded');
    const reader = await adminWith(t, ['storefront:read', 'storefront:create']);
    expect((await replaceForm(banner.id, picture(), reader)).statusCode).toBe(403);
    const form = new FormData();
    form.set('file', new File([picture(1200, 700)], 'a.jpg', { type: 'image/jpeg' }));
    const noCsrf = await multipartRequest(t, `/admin/home-banners/${banner.id}/image`, form, {
      ...admin.session.headers,
      origin: CONSOLE_ORIGIN,
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(await fileRows()).toHaveLength(1);
  });
});

describe('DELETE /admin/home-banners/:id', () => {
  it('deletes the banner, keeps its file and the other positions, audits it, and answers 404 the second time', async () => {
    const one = await make('One');
    const two = await make('Two', { linkUrl: '/two' });
    const three = await make('Three');
    const res = await admin.delete(`/admin/home-banners/${two.id}`);
    expect(res.status).toBe(204);
    expect(res.body).toBeUndefined();
    expect((await bannerRows()).map((row) => [row.id, row.sort])).toEqual([
      [one.id, 1],
      [three.id, 3],
    ]);
    expect(await fileRows()).toHaveLength(1);
    expect((await admin.delete(`/admin/home-banners/${two.id}`)).status).toBe(404);
    const audits = await auditRows();
    expect(audits.at(-1)).toMatchObject({
      action: 'deleted home banner',
      entityType: 'home_banner',
      entityId: two.id,
      entityLabel: 'Two',
      before: { title: 'Two', linkUrl: '/two', isActive: true, image: nameOf(two.imageUrl), sort: 2 },
      after: null,
    });
    expect(audits).toHaveLength(4);
  });

  it('answers 404 for an unknown id and needs storefront:update', async () => {
    const banner = await make('Mine');
    expect((await admin.delete('/admin/home-banners/999999')).status).toBe(404);
    const creator = await adminWith(t, ['storefront:read', 'storefront:create']);
    expect((await creator.delete(`/admin/home-banners/${banner.id}`)).status).toBe(403);
    expect((await admin.withoutCsrf('DELETE', `/admin/home-banners/${banner.id}`)).status).toBe(403);
    expect(await bannerRows()).toHaveLength(1);
  });
});

describe('POST /admin/home-banners/order', () => {
  it('stores the order as 1, 2, 3..., counts the banners that moved and writes one audit row', async () => {
    const a = await make('A');
    const b = await make('B');
    const c = await make('C');
    const res = await admin.post('/admin/home-banners/order', { ids: [c.id, a.id, b.id] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: 3 });
    expect(
      (await admin.get('/admin/home-banners')).body.map((row: { id: number; sort: number }) => [row.id, row.sort]),
    ).toEqual([
      [c.id, 1],
      [a.id, 2],
      [b.id, 3],
    ]);
    const audits = await auditRows();
    expect(audits.map((row) => row.action)).toEqual([
      'created home banner',
      'created home banner',
      'created home banner',
      'changed the order of',
    ]);
    expect(audits[3]).toMatchObject({
      entityType: 'home_banner',
      entityLabel: '3 home banners',
      before: { banners: 3, changed: 3, sorts: { [`A (#${a.id})`]: 1, [`B (#${b.id})`]: 2, [`C (#${c.id})`]: 3 } },
      after: { banners: 3, changed: 3, sorts: { [`A (#${a.id})`]: 2, [`B (#${b.id})`]: 3, [`C (#${c.id})`]: 1 } },
    });
  });

  it('does not write or count a banner that is already at its position, and still audits the call', async () => {
    const a = await make('A');
    const b = await make('B');
    const c = await make('C');
    const before = await bannerRows();
    const res = await admin.post('/admin/home-banners/order', { ids: [a.id, c.id, b.id] });
    expect(res.body).toEqual({ updated: 2 });
    const after = await bannerRows();
    expect(after.find((row) => row.id === a.id)!.updatedAt).toEqual(before.find((row) => row.id === a.id)!.updatedAt);
    const same = await admin.post('/admin/home-banners/order', { ids: [a.id, c.id, b.id] });
    expect(same.body).toEqual({ updated: 0 });
    expect((await auditRows()).filter((row) => row.action === 'changed the order of')).toHaveLength(2);
  });

  it('closes the gap a delete left: the positions become 1..n', async () => {
    const a = await make('A');
    const b = await make('B');
    const c = await make('C');
    await admin.delete(`/admin/home-banners/${b.id}`);
    const res = await admin.post('/admin/home-banners/order', { ids: [a.id, c.id] });
    expect(res.body).toEqual({ updated: 1 });
    expect((await bannerRows()).map((row) => [row.id, row.sort])).toEqual([
      [a.id, 1],
      [c.id, 2],
    ]);
  });

  it('refuses a list that is not exactly the banners now with 422 on ids (stale), and changes nothing', async () => {
    const a = await make('A');
    const b = await make('B');
    const c = await make('C');
    const stale = { field: 'ids', code: 'stale', message: 'The banners changed meanwhile. Reload and try again.' };
    const lists: Array<[string, number[]]> = [
      ['a banner missing', [a.id, b.id]],
      ['a banner too many', [a.id, b.id, c.id, c.id + 1]],
      ['an unknown id', [a.id, b.id, 999_999]],
      ['a repeated id', [a.id, b.id, b.id]],
      ['an empty list', []],
    ];
    for (const [label, ids] of lists) {
      const res = await admin.post('/admin/home-banners/order', { ids });
      expect(res.status, label).toBe(422);
      expect(res.body.code, label).toBe('VALIDATION_FAILED');
      expect(res.body.errors, label).toEqual([stale]);
    }
    // After a delete the console's old list is stale; after the reload it is not.
    await admin.delete(`/admin/home-banners/${b.id}`);
    expect((await admin.post('/admin/home-banners/order', { ids: [a.id, b.id, c.id] })).body.errors).toEqual([stale]);
    expect((await admin.post('/admin/home-banners/order', { ids: [c.id, a.id] })).status).toBe(200);
    expect(await auditActions()).toEqual([
      'created home banner',
      'created home banner',
      'created home banner',
      'deleted home banner',
      'changed the order of',
    ]);
  });

  it('refuses a malformed body with 422 and answers an empty order when there is no banner', async () => {
    expect((await admin.post('/admin/home-banners/order', {})).status).toBe(422);
    expect((await admin.post('/admin/home-banners/order', { ids: 'x' })).status).toBe(422);
    expect((await admin.post('/admin/home-banners/order', { ids: [0] })).status).toBe(422);
    expect((await admin.post('/admin/home-banners/order', { ids: [1.5] })).status).toBe(422);
    expect(
      (await admin.post('/admin/home-banners/order', { ids: Array.from({ length: 13 }, (_, index) => index + 1) }))
        .status,
    ).toBe(422);
    const none = await admin.post('/admin/home-banners/order', { ids: [] });
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ updated: 0 });
  });

  it('leaves two simultaneous orders in one of the two orders, never a mix', async () => {
    const ids = [(await make('A')).id, (await make('B')).id, (await make('C')).id, (await make('D')).id];
    const reversed = [...ids].reverse();
    const results = await Promise.all([
      admin.post('/admin/home-banners/order', { ids }),
      admin.post('/admin/home-banners/order', { ids: reversed }),
    ]);
    expect(results.map((res) => res.status)).toEqual([200, 200]);
    const rows = await bannerRows();
    const byPosition = rows.sort((a, b) => a.sort - b.sort).map((row) => row.id);
    expect(rows.map((row) => row.sort)).toEqual([1, 2, 3, 4]);
    expect([ids, reversed]).toContainEqual(byPosition);
  });

  it('is either saved or stale when a banner is deleted at the same moment, never a server error', async () => {
    const ids = [(await make('A')).id, (await make('B')).id, (await make('C')).id];
    const [order, removed] = await Promise.all([
      admin.post('/admin/home-banners/order', { ids: [ids[2]!, ids[1]!, ids[0]!] }),
      admin.delete(`/admin/home-banners/${ids[1]}`),
    ]);
    expect(removed.status).toBe(204);
    expect([200, 422]).toContain(order.status);
    if (order.status === 422) expect(order.body.errors[0]).toMatchObject({ field: 'ids', code: 'stale' });
    expect((await bannerRows()).map((row) => row.id)).toEqual([ids[0]!, ids[2]!]);
  });

  it('needs storefront:update', async () => {
    const a = await make('A');
    const creator = await adminWith(t, ['storefront:read', 'storefront:create']);
    expect((await creator.post('/admin/home-banners/order', { ids: [a.id] })).status).toBe(403);
    expect((await admin.withoutCsrf('POST', '/admin/home-banners/order', { ids: [a.id] })).status).toBe(403);
    expect((await admin.anonymous('POST', '/admin/home-banners/order', { ids: [a.id] })).status).toBe(401);
    expect(await auditActions()).toEqual(['created home banner']);
  });
});

describe('GET /store/v1/home-banners', () => {
  it('answers an empty list with a short public cache header when there is no banner', async () => {
    const res = await publicList();
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    expect(json(res)).toEqual({ banners: [] });
  });

  it('lists only the active banners, in the staff order then by id, with the public fields only', async () => {
    const one = await make('One', { linkUrl: '/services' });
    const two = await make('Two', { file: pngImage(1000, 600), type: 'image/png' });
    const three = await make('Three', { linkUrl: 'https://example.com/x' });
    const four = await make('Four');
    await admin.patch(`/admin/home-banners/${two.id}`, { isActive: false });
    await admin.post('/admin/home-banners/order', { ids: [four.id, three.id, two.id, one.id] });

    const res = await publicList();
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    expect(json(res)).toEqual({
      banners: [
        { id: four.id, title: 'Four', linkUrl: null, imageUrl: four.imageUrl, width: 1400, height: 832 },
        {
          id: three.id,
          title: 'Three',
          linkUrl: 'https://example.com/x',
          imageUrl: three.imageUrl,
          width: 1400,
          height: 832,
        },
        { id: one.id, title: 'One', linkUrl: '/services', imageUrl: one.imageUrl, width: 1400, height: 832 },
      ],
    });

    // Switching it on again, replacing a picture and deleting show on the next read.
    await admin.patch(`/admin/home-banners/${two.id}`, { isActive: true });
    await replaceForm(one.id, pngImage(1000, 600));
    await admin.delete(`/admin/home-banners/${four.id}`);
    const after = json(await publicList()).banners as Array<{ id: number; imageUrl: string; width: number }>;
    expect(after.map((banner) => banner.id)).toEqual([three.id, two.id, one.id]);
    expect(after[2]).toMatchObject({ width: 1000 });
    expect(after[2]!.imageUrl).toMatch(/\.png$/);
  });

  it('needs no session, and the picture it names is served by the public media route', async () => {
    const banner = await make('Public');
    const res = await publicList();
    const url = json(res).banners[0].imageUrl as string;
    expect(url).toBe(banner.imageUrl);
    const media = await t.app.inject({ method: 'GET', url, remoteAddress: freshClientIp() });
    expect(media.statusCode).toBe(200);
    expect(media.headers['content-type']).toBe('image/jpeg');
  });
});
