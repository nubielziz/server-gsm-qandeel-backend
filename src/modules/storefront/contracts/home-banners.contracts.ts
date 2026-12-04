// Route contracts of the home page banners (decision 080, stage 80): the console's "Home banners" tab of Shop content, and the public
// read the shop's hero slider uses. Routes beyond the map (decision 035). English only (decision 039).
import { z } from 'zod';
import { defineRoute, listQuery, zId, zIdParam, zIsoDateTime, zUploadedFile } from '../../../common/contract';
import { BANNER_MIN_SIDE, BANNER_TITLE_MAX, MAX_HOME_BANNERS, parseBannerLink } from '../domain/home-banner';
import { oneLine } from './shared';

/** A banner as the console reads it. */
const BannerRow = z.object({
  id: zId,
  title: z.string().describe('The heading and the alt text of the picture.'),
  linkUrl: z
    .string()
    .nullable()
    .describe('A path on the site or an `https` address; `null` when the banner has no link.'),
  imageUrl: z
    .string()
    .describe('A root-relative path `/store/v1/media/<sha256>.<jpg|png|webp>` (immutable, cached for a year).'),
  imageWidth: z.number().int().positive().describe('Pixels of the stored picture.'),
  imageHeight: z.number().int().positive().describe('Pixels of the stored picture.'),
  isActive: z.boolean().describe('Only active banners are on the shop.'),
  sort: z.number().int().describe('The position: the shop shows banners in this order, then by id.'),
  createdAt: zIsoDateTime,
  updatedAt: zIsoDateTime,
});

const BANNER_EXAMPLE = {
  id: 3,
  title: 'Unlock any iPhone',
  linkUrl: '/services',
  imageUrl: '/store/v1/media/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.webp',
  imageWidth: 1400,
  imageHeight: 832,
  isActive: true,
  sort: 1,
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
} as const;

/** The title: trimmed, one line, 1 to 120 characters. */
const Title = oneLine(BANNER_TITLE_MAX).min(1, 'Enter a title.');

/**
 * The link as typed: empty means none, anything else must be a site path or an https address (domain/home-banner.ts).
 *
 * Why: a multipart text field and a JSON string both send an empty text for "no link"; it is stored as `null`.
 */
const Link = z.string().transform((text, ctx) => {
  const link = parseBannerLink(text);
  if (link.ok) return link.link;
  ctx.addIssue({ code: 'custom', message: link.message });
  return z.NEVER;
});

const IMAGE_RULES =
  'a JPEG, PNG or WebP picture, at most 2 MiB, ' +
  String(BANNER_MIN_SIDE) +
  ' to 4096 pixels on each side (1400 x 832 is the size the shop is designed for). ' +
  'The type is read from the content (the declared type and the file name are ignored). The picture is cleaned before it is stored ' +
  '(EXIF, XMP, IPTC, comments and text chunks are removed) and stored once under the SHA-256 of the cleaned bytes. Refusals are `422` on ' +
  '`file` with the code: `empty`, `unsupported_type`, `corrupt`, `animated`, `too_small`, `too_large_dimensions`, `rotated`; more than ' +
  '2 MiB is `413`. A JSON body has no file part, so it is `422` on `file`. A multipart body is read only with a live staff session.';

/** `GET /admin/home-banners`: the banners, with the active filter. */
export const listHomeBanners = defineRoute({
  key: 'GET /admin/home-banners',
  summary: 'List home banners',
  description:
    'Every banner, active or not (at most ' +
    String(MAX_HOME_BANNERS) +
    '). Filter: `isActive`. Default order: `sort` ascending, then `id`.',
  tags: ['home-banners'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:read',
  query: listQuery({
    sorts: ['sort', 'title', 'isActive', 'createdAt', 'id'],
    defaultSort: { field: 'sort', order: 'asc' },
    filters: { isActive: { type: 'boolean' } },
  }),
  success: { status: 200, schema: BannerRow },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'VALIDATION_FAILED'],
  examples: { response: [BANNER_EXAMPLE] },
});

/** `POST /admin/home-banners`: a new banner, active and last. */
export const createHomeBanner = defineRoute({
  key: 'POST /admin/home-banners',
  summary: 'Create a home banner',
  description:
    '`multipart/form-data` with the part `file` and the text fields `title` (1 to ' +
    String(BANNER_TITLE_MAX) +
    ' characters, also the alt text) and ' +
    '`linkUrl` (optional). The banner is active and goes last (`sort` is the largest plus one). `linkUrl` is a path on the site that starts ' +
    'with one `/` (`/services`) or a full `https://` address without a user name, at most 500 characters, no spaces or control ' +
    'characters; an empty text means no link; `javascript:`, `data:`, `http:` and `//host` are `422` on `linkUrl`. The shop holds at ' +
    'most ' +
    String(MAX_HOME_BANNERS) +
    ' banners: with that many, the answer is `422` on `file` with the code `too_many` and nothing is stored. The file: ' +
    IMAGE_RULES +
    ' Audited (`created home banner`).',
  tags: ['home-banners'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:create',
  bodyType: 'multipart',
  body: z.object({ file: zUploadedFile, title: Title, linkUrl: Link.optional() }),
  success: { status: 201, schema: BannerRow },
  errors: [
    'UNAUTHORIZED',
    'FORBIDDEN',
    'CSRF_FAILED',
    'VALIDATION_FAILED',
    'PAYLOAD_TOO_LARGE',
    'UNSUPPORTED_MEDIA_TYPE',
    'RATE_LIMITED',
    'UNAVAILABLE',
  ],
  examples: { response: BANNER_EXAMPLE },
});

/** `PATCH /admin/home-banners/:id`: edit the title or link, or switch the banner on or off. */
export const updateHomeBanner = defineRoute({
  key: 'PATCH /admin/home-banners/:id',
  summary: 'Change a home banner',
  description:
    'Only the keys sent change; at least one is required. `linkUrl` follows the rule of the create route; `null` or an empty text removes ' +
    'the link. A key sent with the value the banner already has changes nothing; a request that changes nothing writes no audit row. ' +
    'Audited as `edited home banner` (title or link) and `turned on home banner` or `turned off home banner` (the switch).',
  tags: ['home-banners'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:update',
  params: z.object({ id: zIdParam }),
  body: z
    .object({ title: Title.optional(), linkUrl: Link.nullable().optional(), isActive: z.boolean().optional() })
    .refine((body) => Object.values(body).some((value) => value !== undefined), 'Send at least one field to change.'),
  success: { status: 200, schema: BannerRow },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'NOT_FOUND', 'VALIDATION_FAILED'],
  examples: { request: { isActive: false }, response: { ...BANNER_EXAMPLE, isActive: false } },
});

/** `POST /admin/home-banners/:id/image`: replace the picture of a banner. */
export const replaceHomeBannerImage = defineRoute({
  key: 'POST /admin/home-banners/:id/image',
  summary: 'Replace the picture of a home banner',
  description:
    '`multipart/form-data` with one part named `file`: ' +
    IMAGE_RULES +
    ' The previous file stays (it is content-addressed). Audited ' +
    '(`replaced image of home banner`).',
  tags: ['home-banners'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:update',
  params: z.object({ id: zIdParam }),
  bodyType: 'multipart',
  body: z.object({ file: zUploadedFile }),
  success: { status: 200, schema: BannerRow },
  errors: [
    'UNAUTHORIZED',
    'FORBIDDEN',
    'CSRF_FAILED',
    'NOT_FOUND',
    'VALIDATION_FAILED',
    'PAYLOAD_TOO_LARGE',
    'UNSUPPORTED_MEDIA_TYPE',
    'RATE_LIMITED',
    'UNAVAILABLE',
  ],
  examples: { response: BANNER_EXAMPLE },
});

/** `DELETE /admin/home-banners/:id`: delete a banner. */
export const deleteHomeBanner = defineRoute({
  key: 'DELETE /admin/home-banners/:id',
  summary: 'Delete a home banner',
  description:
    'The banner is gone at once; the other banners keep their positions. The stored picture is kept (it is content-addressed and may ' +
    'be shared). Needs `storefront:update`, like the other writes of the tab. Audited (`deleted home banner`).',
  tags: ['home-banners'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:update',
  params: z.object({ id: zIdParam }),
  success: { status: 204 },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'NOT_FOUND'],
});

/** `POST /admin/home-banners/order`: store the order of all banners. */
export const orderHomeBanners = defineRoute({
  key: 'POST /admin/home-banners/order',
  summary: 'Set the order of the home banners',
  description:
    '`ids` must be the ids of all banners, each once, in the wanted order (the positions become 1, 2, 3...). A list that is not exactly ' +
    'that set (a banner added or deleted since the console loaded) is `422` on `ids` with the code `stale`: reload and try again. ' +
    'It is all or none: the banners are locked in id order, so two saves never interleave, and a create waits for it. The answer ' +
    'says how many banners changed position (one already at its position is not written). One audit entry (`changed the order of`, ' +
    'entity `home_banner`) for the call.',
  tags: ['home-banners'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:update',
  body: z.object({ ids: z.array(zId).max(MAX_HOME_BANNERS, `Send at most ${MAX_HOME_BANNERS} banners.`) }),
  success: {
    status: 200,
    schema: z.object({ updated: z.number().int().min(0).describe('How many banners changed position.') }),
  },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'VALIDATION_FAILED'],
  examples: { request: { ids: [3, 1, 2] }, response: { updated: 3 } },
});

/** A banner as the shop reads it. */
const PublicBanner = z.object({
  id: zId,
  title: z.string().describe('The heading and the alt text of the picture.'),
  linkUrl: z
    .string()
    .nullable()
    .describe('A path on the site or an `https` address; `null` when the banner has no link.'),
  imageUrl: z.string().describe('A root-relative path `/store/v1/media/<sha256>.<jpg|png|webp>`.'),
  width: z.number().int().positive().describe('Pixels of the picture.'),
  height: z.number().int().positive().describe('Pixels of the picture.'),
});

/** `GET /store/v1/home-banners`: the banners of the home page's hero slider. */
export const listPublicHomeBanners = defineRoute({
  key: 'GET /store/v1/home-banners',
  summary: 'List the home page banners',
  description:
    'The active banners in the staff order (`sort`, then `id`), at most ' +
    String(MAX_HOME_BANNERS) +
    '. Public; cacheable for 30 seconds ' +
    '(`Cache-Control: public, max-age=30`). An empty list is a valid answer: the shop then shows no slider.',
  tags: ['storefront-public'],
  surface: 'store',
  access: 'public',
  success: { status: 200, schema: z.object({ banners: z.array(PublicBanner) }) },
  errors: [],
  examples: {
    response: {
      banners: [
        {
          id: 3,
          title: 'Unlock any iPhone',
          linkUrl: '/services',
          imageUrl: BANNER_EXAMPLE.imageUrl,
          width: 1400,
          height: 832,
        },
      ],
    },
  },
});

// The title and link fields are shared with the pictures of the home sections (decision 089), which follow the banners' rules.
export { Title as BannerTitleField, Link as BannerLinkField };
