// Route contracts of the home page sections (decision 089, stage 89): the console's "Home sections" tab of Shop content, and the public read
// the shop's home page uses. Routes beyond the map (decision 035). English only (decision 039).
import { z } from 'zod';
import { defineRoute, listQuery, zId, zIdParam, zIsoDateTime, zUploadedFile } from '../../../common/contract';
import { SERVICE_TYPES } from '../../catalog';
import { BANNER_MIN_SIDE, BANNER_TITLE_MAX } from '../domain/home-banner';
import {
  MAX_HOME_SECTIONS,
  MAX_SECTION_IMAGES,
  MAX_SECTION_SERVICES,
  SECTION_KINDS,
  SECTION_LIMIT_DEFAULT,
  SECTION_LIMIT_MAX,
  SECTION_LIMIT_MIN,
  SECTION_SOURCES,
  SECTION_TITLE_MAX,
} from '../domain/home-section';
import { BannerLinkField, BannerTitleField } from './home-banners.contracts';
import { BUYER_QUERY, ServiceCardSchema } from './storefront-public.contracts';
import { oneLine } from './shared';

/** A picked service as the console reads it. */
const SectionServiceRow = z.object({
  id: zId.describe('The service id.'),
  name: z.string().describe("The service's name in the catalog."),
  type: z.enum(SERVICE_TYPES),
  categoryName: z.string().describe("The name of the service's group (empty when it has none)."),
  onSale: z
    .boolean()
    .describe(
      'True when the shop can sell it now: its page is switched on, the catalog may sell it to the retail group, it has a shop price and its ' +
        'type is on show. A pick that is not on sale is left out of the shop until it is.',
    ),
});

/** A picture of a section as the console reads it. */
const SectionImageRow = z.object({
  id: zId,
  title: z.string().describe('The alt text of the picture.'),
  linkUrl: z
    .string()
    .nullable()
    .describe('A path on the site or an `https` address; `null` when the picture has no link.'),
  imageUrl: z
    .string()
    .describe('A root-relative path `/store/v1/media/<sha256>.<jpg|png|webp>` (immutable, cached for a year).'),
  imageWidth: z.number().int().positive().describe('Pixels of the stored picture.'),
  imageHeight: z.number().int().positive().describe('Pixels of the stored picture.'),
});

/** A section as the console reads it: the row every route answers with. */
const SectionRow = z.object({
  id: zId,
  title: z.string().describe('The heading shown above the row.'),
  kind: z
    .enum(SECTION_KINDS)
    .describe('`services`: a row of service cards. `images`: a row of promotion pictures. Fixed when created.'),
  source: z
    .enum(SECTION_SOURCES)
    .nullable()
    .describe(
      'Where the services come from: `manual` (the picks), `featured`, `popular` (best sellers), `newest` or `category` (one group). `null` when ' +
        'the kind is `images`.',
    ),
  categoryId: zId
    .nullable()
    .describe('The group of a `category` source; `null` for every other source, and after the group is deleted.'),
  categoryName: z.string().nullable().describe('The name of that group; `null` when there is none.'),
  serviceLimit: z
    .number()
    .int()
    .min(SECTION_LIMIT_MIN)
    .max(SECTION_LIMIT_MAX)
    .nullable()
    .describe('How many services the shop shows at most; `null` when the kind is `images`.'),
  isActive: z.boolean().describe('Only active sections are on the shop.'),
  sort: z.number().int().describe('The position: the shop shows sections in this order, then by id.'),
  services: z
    .array(SectionServiceRow)
    .describe('The picked services in the staff order; `[]` unless the source is `manual`.'),
  images: z.array(SectionImageRow).describe('The pictures in the staff order; `[]` when the kind is `services`.'),
  createdAt: zIsoDateTime,
  updatedAt: zIsoDateTime,
});

const IMAGE_URL = '/store/v1/media/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.webp';

const SERVICES_SECTION_EXAMPLE = {
  id: 4,
  title: 'Popular unlocks',
  kind: 'services',
  source: 'manual',
  categoryId: null,
  categoryName: null,
  serviceLimit: 8,
  isActive: true,
  sort: 1,
  services: [{ id: 31, name: 'iCloud Clean / Lost Check', type: 'imei', categoryName: 'Apple', onSale: true }],
  images: [],
  createdAt: '2026-12-04T09:00:00.000Z',
  updatedAt: '2026-12-04T09:00:00.000Z',
} as const;

const IMAGES_SECTION_EXAMPLE = {
  id: 5,
  title: 'Offers',
  kind: 'images',
  source: null,
  categoryId: null,
  categoryName: null,
  serviceLimit: null,
  isActive: true,
  sort: 2,
  services: [],
  images: [
    {
      id: 9,
      title: 'Unlock any iPhone',
      linkUrl: '/services',
      imageUrl: IMAGE_URL,
      imageWidth: 1400,
      imageHeight: 832,
    },
  ],
  createdAt: '2026-12-04T09:00:00.000Z',
  updatedAt: '2026-12-04T09:00:00.000Z',
} as const;

/** The title: trimmed, one line, 1 to 80 characters. */
const Title = oneLine(SECTION_TITLE_MAX).min(1, 'Enter a title.');

/** The number of services a section shows: a whole number from 1 to 24. */
const ServiceLimit = z
  .number()
  .int('Enter a whole number.')
  .min(SECTION_LIMIT_MIN, `Use a number from ${SECTION_LIMIT_MIN} to ${SECTION_LIMIT_MAX}.`)
  .max(SECTION_LIMIT_MAX, `Use a number from ${SECTION_LIMIT_MIN} to ${SECTION_LIMIT_MAX}.`);

/** The picks: at most 24 ids; the rest of the rule (no repeats, each an existing service) is judged by the use case. */
const ServiceIds = z.array(zId).max(MAX_SECTION_SERVICES, `Pick at most ${MAX_SECTION_SERVICES} services.`);

const SOURCE_RULES =
  '`serviceIds` is allowed only when `source` is `manual`; `categoryId` is required when `source` is `category` and refused otherwise; ' +
  '`serviceLimit` is a whole number from 1 to 24. `serviceIds` replaces the whole list of picks, in the order sent: at most 24 ids, no ' +
  'repeats (`422` on `serviceIds`, "Pick a service only once."), each an existing service that is not archived (`422` on `serviceIds`, ' +
  '"Service 31 does not exist." naming the first bad id). A service that is not on sale may be picked: the shop leaves it out until it is. ' +
  '`categoryId` must be an existing group (`422` on `categoryId`, "Choose a group that exists."). A key that a section of kind `images` ' +
  'does not have is `422` on that key.';

const IMAGE_RULES =
  'a JPEG, PNG or WebP picture, at most 2 MiB, ' +
  String(BANNER_MIN_SIDE) +
  ' to 4096 pixels on each side, the rules of a home banner picture. The type is read from the content (the declared type and the file name are ' +
  'ignored). The picture is cleaned before it is stored (EXIF, XMP, IPTC, comments and text chunks are removed) and stored once under the ' +
  'SHA-256 of the cleaned bytes. Refusals are `422` on `file` with the code: `empty`, `unsupported_type`, `corrupt`, `animated`, `too_small`, ' +
  '`too_large_dimensions`, `rotated`; more than 2 MiB is `413`. A JSON body has no file part, so it is `422` on `file`. A multipart body is ' +
  'read only with a live staff session.';

const STALE =
  'A list that is not exactly that set (a row added or deleted since the console loaded) is `422` on `ids` with the code `stale`: reload and try again. ';

const MULTIPART_ERRORS = [
  'UNAUTHORIZED',
  'FORBIDDEN',
  'CSRF_FAILED',
  'NOT_FOUND',
  'VALIDATION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'UNAVAILABLE',
] as const;

/** `GET /admin/home-sections`: the sections, with the active filter. */
export const listHomeSections = defineRoute({
  key: 'GET /admin/home-sections',
  summary: 'List home sections',
  description:
    'Every section of the home page, active or not (at most ' +
    String(MAX_HOME_SECTIONS) +
    '), each with its picked services (`services`: name, type, group, `onSale`) or its pictures (`images`). Filter: `isActive`. ' +
    'Sorts: `sort`, `id`. Default order: `sort` ascending, then `id`.',
  tags: ['home-sections'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:read',
  query: listQuery({
    sorts: ['sort', 'id'],
    defaultSort: { field: 'sort', order: 'asc' },
    filters: { isActive: { type: 'boolean' } },
  }),
  success: { status: 200, schema: SectionRow },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'VALIDATION_FAILED'],
  examples: { response: [SERVICES_SECTION_EXAMPLE, IMAGES_SECTION_EXAMPLE] },
});

/** `POST /admin/home-sections`: a new section, active and last. */
export const createHomeSection = defineRoute({
  key: 'POST /admin/home-sections',
  summary: 'Create a home section',
  description:
    'JSON `{ title, kind, source?, categoryId?, serviceLimit?, serviceIds? }`. `title` is 1 to ' +
    String(SECTION_TITLE_MAX) +
    ' characters on one line. `kind` is `services` (a row of service cards) or `images` (a row of promotion pictures, added with ' +
    '`POST /admin/home-sections/:id/images`); it never changes afterwards. The section is active and goes last (`sort` is the largest plus ' +
    'one). Kind `services`: `source` defaults to `manual` and `serviceLimit` to ' +
    String(SECTION_LIMIT_DEFAULT) +
    '. ' +
    SOURCE_RULES +
    ' Kind `images`: `source`, `categoryId`, `serviceLimit` and `serviceIds` are refused. The home page holds at most ' +
    String(MAX_HOME_SECTIONS) +
    ' sections: with that many, the answer is `422` on `title` with the code `too_many` ("The home page holds at most 12 sections. Delete ' +
    'one first."). Audited (`created home section`).',
  tags: ['home-sections'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:create',
  body: z.object({
    title: Title,
    kind: z.enum(SECTION_KINDS),
    source: z.enum(SECTION_SOURCES).optional(),
    categoryId: zId.optional(),
    serviceLimit: ServiceLimit.optional(),
    serviceIds: ServiceIds.optional(),
  }),
  success: { status: 201, schema: SectionRow },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'VALIDATION_FAILED'],
  examples: {
    request: { title: 'Popular unlocks', kind: 'services', source: 'manual', serviceLimit: 8, serviceIds: [31] },
    response: SERVICES_SECTION_EXAMPLE,
  },
});

/** `PATCH /admin/home-sections/:id`: edit a section, or switch it on or off. */
export const updateHomeSection = defineRoute({
  key: 'PATCH /admin/home-sections/:id',
  summary: 'Change a home section',
  description:
    'JSON `{ title?, source?, categoryId?, serviceLimit?, serviceIds?, isActive? }`; only the keys sent change and at least one is required. ' +
    '`kind` never changes: the key is not accepted (`422` on `kind`). A section of kind `images` accepts only `title` and `isActive`. The rules of ' +
    'the create route hold for the section as it will be after the change: moving `source` to `category` needs a `categoryId` in the same ' +
    'request; moving away from `category` clears the stored `categoryId`; `categoryId` with a `null` value is refused while the source is ' +
    '`category`; `serviceIds` is refused unless the source after the change is `manual`; moving away from `manual` keeps the stored picks (they ' +
    'come back when staff choose `manual` again). ' +
    SOURCE_RULES +
    ' A key sent with the value the section already has changes nothing; a request that changes nothing writes no audit row. Audited as ' +
    '`edited home section` (title, source, group, limit or picks) and `turned on home section` or `turned off home section` (the switch).',
  tags: ['home-sections'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:update',
  params: z.object({ id: zIdParam }),
  body: z
    .object({
      title: Title.optional(),
      source: z.enum(SECTION_SOURCES).optional(),
      categoryId: zId.nullable().optional(),
      serviceLimit: ServiceLimit.optional(),
      serviceIds: ServiceIds.optional(),
      isActive: z.boolean().optional(),
    })
    .strict()
    .refine((body) => Object.values(body).some((value) => value !== undefined), 'Send at least one field to change.'),
  success: { status: 200, schema: SectionRow },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'NOT_FOUND', 'VALIDATION_FAILED'],
  examples: { request: { isActive: false }, response: { ...SERVICES_SECTION_EXAMPLE, isActive: false } },
});

/** `DELETE /admin/home-sections/:id`: delete a section. */
export const deleteHomeSection = defineRoute({
  key: 'DELETE /admin/home-sections/:id',
  summary: 'Delete a home section',
  description:
    'The section is gone at once, with its picked services and its picture rows; the stored picture files are kept (they are content-addressed ' +
    'and may be shared). The other sections keep their positions. Needs `storefront:update`, like the other writes of the tab. Audited ' +
    '(`deleted home section`).',
  tags: ['home-sections'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:update',
  params: z.object({ id: zIdParam }),
  success: { status: 204 },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'NOT_FOUND'],
});

/** `POST /admin/home-sections/order`: store the order of all sections. */
export const orderHomeSections = defineRoute({
  key: 'POST /admin/home-sections/order',
  summary: 'Set the order of the home sections',
  description:
    '`ids` must be the ids of all sections, each once, in the wanted order (the positions become 1, 2, 3...). ' +
    STALE +
    'It is all or none: the sections are locked in id order, so two saves never interleave, and a create waits for it. The answer says how ' +
    'many sections changed position (one already at its position is not written). One audit entry (`changed the order of`, entity ' +
    '`home_section`) for the call.',
  tags: ['home-sections'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:update',
  body: z.object({ ids: z.array(zId).max(MAX_HOME_SECTIONS, `Send at most ${MAX_HOME_SECTIONS} sections.`) }),
  success: {
    status: 200,
    schema: z.object({ updated: z.number().int().min(0).describe('How many sections changed position.') }),
  },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'VALIDATION_FAILED'],
  examples: { request: { ids: [5, 4] }, response: { updated: 2 } },
});

/** `POST /admin/home-sections/:id/images`: a new picture at the end of a picture section. */
export const addHomeSectionImage = defineRoute({
  key: 'POST /admin/home-sections/:id/images',
  summary: 'Add a picture to a home section',
  description:
    '`multipart/form-data` with the part `file` and the text fields `title` (1 to ' +
    String(BANNER_TITLE_MAX) +
    ' characters, also the alt text) and `linkUrl` (optional). Only a section of kind `images` takes pictures: on another kind the answer is ' +
    '`422` on `file`. The picture goes last. `linkUrl` is a path on the site that starts with one `/` (`/services`) or a full `https://` address ' +
    'without a user name, at most 500 characters, no spaces or control characters; an empty text means no link; `javascript:`, `data:`, ' +
    '`http:` and `//host` are `422` on `linkUrl`. A section holds at most ' +
    String(MAX_SECTION_IMAGES) +
    ' pictures: with that many, the answer is `422` on `file` with the code `too_many` and nothing is stored. The file: ' +
    IMAGE_RULES +
    ' The answer is the whole section. Audited (`added picture to home section`).',
  tags: ['home-sections'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:update',
  params: z.object({ id: zIdParam }),
  bodyType: 'multipart',
  body: z.object({ file: zUploadedFile, title: BannerTitleField, linkUrl: BannerLinkField.optional() }),
  success: { status: 201, schema: SectionRow },
  errors: MULTIPART_ERRORS,
  examples: { response: IMAGES_SECTION_EXAMPLE },
});

/** `PATCH /admin/home-sections/:id/images/:imageId`: edit the title or link of a picture. */
export const updateHomeSectionImage = defineRoute({
  key: 'PATCH /admin/home-sections/:id/images/:imageId',
  summary: 'Change a picture of a home section',
  description:
    '`{ title?, linkUrl? }`; only the keys sent change and at least one is required. `linkUrl` follows the rule of the upload route; `null` ' +
    'or an empty text removes the link. A key sent with the value the picture already has changes nothing; a request that changes nothing ' +
    'writes no audit row. `404` when the section or the picture does not exist, the picture belongs to another section, or the section is ' +
    'not of kind `images`. Audited (`edited picture of home section`).',
  tags: ['home-sections'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:update',
  params: z.object({ id: zIdParam, imageId: zIdParam }),
  body: z
    .object({ title: BannerTitleField.optional(), linkUrl: BannerLinkField.nullable().optional() })
    .refine((body) => Object.values(body).some((value) => value !== undefined), 'Send at least one field to change.'),
  success: { status: 200, schema: SectionRow },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'NOT_FOUND', 'VALIDATION_FAILED'],
  examples: { request: { title: 'Unlock any iPhone today' }, response: IMAGES_SECTION_EXAMPLE },
});

/** `DELETE /admin/home-sections/:id/images/:imageId`: remove a picture from a section. */
export const removeHomeSectionImage = defineRoute({
  key: 'DELETE /admin/home-sections/:id/images/:imageId',
  summary: 'Remove a picture from a home section',
  description:
    'The picture row is gone at once; the stored file is kept (it is content-addressed and may be shared). The other pictures keep their ' +
    'positions. `404` when the section or the picture does not exist, the picture belongs to another section, or the section is not of ' +
    'kind `images`. Needs `storefront:update`. Audited (`removed picture from home section`).',
  tags: ['home-sections'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:update',
  params: z.object({ id: zIdParam, imageId: zIdParam }),
  success: { status: 204 },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'NOT_FOUND'],
});

/** `POST /admin/home-sections/:id/images/order`: store the order of all pictures of a section. */
export const orderHomeSectionImages = defineRoute({
  key: 'POST /admin/home-sections/:id/images/order',
  summary: 'Set the order of the pictures of a home section',
  description:
    '`ids` must be the ids of all pictures of the section, each once, in the wanted order (the positions become 1, 2, 3...). ' +
    STALE +
    'It is all or none: the section and its pictures are locked, so two saves never interleave. The answer says how many pictures changed ' +
    'position. `404` when the section does not exist or is not of kind `images`. One audit entry (`changed the order of the pictures of home ' +
    'section`) for the call.',
  tags: ['home-sections'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'storefront:update',
  params: z.object({ id: zIdParam }),
  body: z.object({ ids: z.array(zId).max(MAX_SECTION_IMAGES, `Send at most ${MAX_SECTION_IMAGES} pictures.`) }),
  success: {
    status: 200,
    schema: z.object({ updated: z.number().int().min(0).describe('How many pictures changed position.') }),
  },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'NOT_FOUND', 'VALIDATION_FAILED'],
  examples: { request: { ids: [9] }, response: { updated: 0 } },
});

/** A picture of a section as the shop reads it. */
const PublicSectionImage = z.object({
  id: zId,
  title: z.string().describe('The alt text of the picture.'),
  linkUrl: z
    .string()
    .nullable()
    .describe('A path on the site or an `https` address; `null` when the picture has no link.'),
  imageUrl: z.string().describe('A root-relative path `/store/v1/media/<sha256>.<jpg|png|webp>`.'),
  width: z.number().int().positive().describe('Pixels of the picture.'),
  height: z.number().int().positive().describe('Pixels of the picture.'),
});

/** A section as the shop reads it. */
const PublicSection = z.object({
  id: zId,
  title: z.string(),
  kind: z.enum(SECTION_KINDS),
  source: z.enum(SECTION_SOURCES).nullable().describe('`null` when the kind is `images`.'),
  category: z
    .object({
      id: zId,
      slug: z.string().describe('`<id>-<words>`: only the number before the first hyphen counts.'),
      name: z.string().describe('The category name.'),
    })
    .nullable()
    .describe(
      "The group of a `category` section, in the shape of a service card's `category`; `null` for every other section.",
    ),
  // The same schema object the rows of `GET /store/v1/services` use: a card here is the card of the list.
  services: z
    .array(ServiceCardSchema)
    .describe('The row shape of `GET /store/v1/services`, exactly; `[]` when the kind is `images`.'),
  images: z.array(PublicSectionImage).describe('`[]` when the kind is `services`.'),
});

/** `GET /store/v1/home-sections`: the sections of the shop's home page. */
export const listPublicHomeSections = defineRoute({
  key: 'GET /store/v1/home-sections',
  summary: 'List the home page sections',
  description:
    'The active sections in the staff order (`sort`, then `id`), at most ' +
    String(MAX_HOME_SECTIONS) +
    '. A `services` section holds at most `serviceLimit` cards; every card is a service the shop can sell now and whose type is on show ' +
    '(decision 088), priced exactly as `GET /store/v1/services` prices it, in `currency`, with no tax added (there is no buyer country). ' +
    '`manual`: the picks in the staff order, the ones not on sale skipped (the limit counts the cards shown). `featured`: the featured ' +
    'services in the default order of the list. `popular`: the best sellers (`_sort=popular&_order=desc`). `newest`: the newest pages ' +
    '(`_sort=listedAt&_order=desc`). `category`: the services of one group. A `services` section with no card to show and an `images` section ' +
    'with no picture are left out. The one query parameter is `currency` (optional, default USD; one `GET /store/v1/config` lists, else `422` ' +
    'on `currency`). Public; cacheable for 30 seconds (`Cache-Control: public, max-age=30`). An empty `sections` list is a valid answer.',
  tags: ['storefront-public'],
  surface: 'store',
  access: 'public',
  query: z.object({ currency: BUYER_QUERY.currency }),
  success: { status: 200, schema: z.object({ sections: z.array(PublicSection) }) },
  errors: ['VALIDATION_FAILED'],
  examples: {
    response: {
      sections: [
        {
          id: 5,
          title: 'Offers',
          kind: 'images',
          source: null,
          category: null,
          services: [],
          images: [
            {
              id: 9,
              title: 'Unlock any iPhone',
              linkUrl: '/services',
              imageUrl: IMAGE_URL,
              width: 1400,
              height: 832,
            },
          ],
        },
      ],
    },
  },
});
