// Rules of the home page sections (decision 089): the limits, what a create or a change may say, and the refusals. Pure: the service
// asks the catalog whether a service or a group exists and passes the answer in; nothing here reads a database.
import { namesEveryBannerOnce } from './home-banner';

/** The most sections the home page holds. */
export const MAX_HOME_SECTIONS = 12;

/** The longest section title, in characters. */
export const SECTION_TITLE_MAX = 80;

/** The most services staff may pick for one section (the `manual` source). */
export const MAX_SECTION_SERVICES = 24;

/** The most pictures one section of kind `images` holds. */
export const MAX_SECTION_IMAGES = 6;

/** How many services a section shows when staff do not say. */
export const SECTION_LIMIT_DEFAULT = 8;

/** The fewest services a section may be limited to. */
export const SECTION_LIMIT_MIN = 1;

/** The most services a section may be limited to: the most that can be picked, so one number bounds both. */
export const SECTION_LIMIT_MAX = MAX_SECTION_SERVICES;

/**
 * What a section holds: a row of service cards, or a row of promotion pictures. Fixed when the section is created.
 *
 * Why: decision 089: the home page below the hero is built from rows staff manage; the two kinds are the two things the owner asked for.
 */
export const SECTION_KINDS = ['services', 'images'] as const;

/** One value of {@link SECTION_KINDS}. */
export type SectionKind = (typeof SECTION_KINDS)[number];

/**
 * Where the services of a `services` section come from: the staff's picks, the featured services, the best sellers, the newest pages, or
 * the services of one group.
 *
 * Why: decision 089: each automatic source is a view of the shop's own list (`GET /store/v1/services`), so a card on the home page is the
 * card of the list.
 */
export const SECTION_SOURCES = ['manual', 'featured', 'popular', 'newest', 'category'] as const;

/** One value of {@link SECTION_SOURCES}. */
export type SectionSource = (typeof SECTION_SOURCES)[number];

/** A section as stored: the columns the rules read and decide. */
export interface SectionShape {
  readonly title: string;
  readonly kind: SectionKind;
  /** `null` exactly when the kind is `images`. */
  readonly source: SectionSource | null;
  /** Set only when the source is `category`; `null` too when the group was deleted since. */
  readonly categoryId: number | null;
  /** `null` exactly when the kind is `images`. */
  readonly serviceLimit: number | null;
  readonly isActive: boolean;
}

/**
 * The keys of a create or a change request. A key the request does not carry is `undefined`; `null` is a value (only `categoryId` takes it).
 *
 * Why: the rules must tell "not sent" from "sent as null" (a `null` group is refused while the source is `category`, and clears the
 * group otherwise).
 */
export interface SectionRequest {
  readonly title?: string | undefined;
  /** Create only: a change never carries it. */
  readonly kind?: SectionKind | undefined;
  readonly source?: SectionSource | undefined;
  readonly categoryId?: number | null | undefined;
  readonly serviceLimit?: number | undefined;
  readonly serviceIds?: readonly number[] | undefined;
  readonly isActive?: boolean | undefined;
}

/** A refusal: the request field it is about, a stable code, and a short sentence a person can act on. */
export interface SectionRefusal {
  readonly field: string;
  readonly code: string;
  readonly message: string;
}

/** What {@link planSection} answers: the section as it will be, or the refusal. */
export type SectionPlan =
  | {
      readonly ok: true;
      /** The section after the request (every column the rules decide). */
      readonly section: SectionShape;
      /** The picks to store, in order; `undefined` leaves the stored picks as they are. */
      readonly serviceIds: readonly number[] | undefined;
    }
  | ({ readonly ok: false } & SectionRefusal);

const refuse = (field: string, code: string, message: string): SectionPlan => ({ ok: false, field, code, message });

// eslint-disable-next-line no-control-regex -- the point of the rule is to refuse control characters
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

/** The refusal for a title, or `undefined` when it is a good one (the title is judged after trimming). */
function titleRefusal(title: string): SectionRefusal | undefined {
  const text = title.trim();
  if (text === '') return { field: 'title', code: 'required', message: 'Enter a title.' };
  if (text.length > SECTION_TITLE_MAX) {
    return { field: 'title', code: 'too_long', message: `Use at most ${SECTION_TITLE_MAX} characters.` };
  }
  if (CONTROL_CHARACTER.test(text)) {
    return { field: 'title', code: 'one_line', message: 'Use one line, without line breaks or tabs.' };
  }
  return undefined;
}

/**
 * Works out the section a create or a change request leaves, or refuses it.
 *
 * Why: decision 089 and the contract of the home sections. Every rule of the create and of the change routes is here, so the service is
 * thin and the rules are tested without a database. A change is judged on the section as it will be after it: `source` moves to
 * `category` only with a `categoryId` in the same request; moving away from `category` clears the stored group; `serviceIds` is allowed
 * only while the source is `manual`; moving away from `manual` keeps the stored picks (they come back when staff choose `manual` again);
 * a section of kind `images` takes only `title` and `isActive`. A section whose group was deleted (`source` `category`, `categoryId`
 * `null`) can still be renamed or switched: the group is asked for only when the request names the source or the group. The first
 * problem found is the one answered, in the order: the limit of sections, the title, the kind, then the other fields.
 *
 * @param stored the section as stored, or `undefined` for a create
 * @param request the keys of the request (a title is trimmed here)
 * @param sectionCount how many sections exist now (counted under the set lock); only a create reads it
 * @returns the section as it will be and the picks to store, or the refusal (`field`, `code`, `message`; a `422` on that field)
 */
export function planSection(
  stored: SectionShape | undefined,
  request: SectionRequest,
  sectionCount: number,
): SectionPlan {
  const creating = stored === undefined;
  if (creating && sectionCount >= MAX_HOME_SECTIONS) {
    return refuse('title', 'too_many', `The home page holds at most ${MAX_HOME_SECTIONS} sections. Delete one first.`);
  }
  const titleText = request.title ?? stored?.title ?? '';
  const badTitle = request.title !== undefined || creating ? titleRefusal(titleText) : undefined;
  if (badTitle) return refuse(badTitle.field, badTitle.code, badTitle.message);
  const title = titleText.trim();

  if (!creating && request.kind !== undefined) {
    return refuse('kind', 'not_allowed', 'The kind of a section cannot be changed.');
  }
  const kind = stored?.kind ?? request.kind;
  if (kind === undefined) return refuse('kind', 'required', 'Choose what the section shows.');
  if (!SECTION_KINDS.includes(kind)) return refuse('kind', 'invalid', 'Choose services or images.');
  const isActive = request.isActive ?? stored?.isActive ?? true;

  if (kind === 'images') {
    const taken: ReadonlyArray<readonly [string, boolean, string]> = [
      ['source', request.source !== undefined, 'A picture section has no source.'],
      ['categoryId', request.categoryId !== undefined, 'A picture section has no group.'],
      ['serviceLimit', request.serviceLimit !== undefined, 'A picture section has no service limit.'],
      ['serviceIds', request.serviceIds !== undefined, 'A picture section has no services.'],
    ];
    const named = taken.find(([, present]) => present);
    if (named) return refuse(named[0], 'not_allowed', named[2]);
    return {
      ok: true,
      section: { title, kind, source: null, categoryId: null, serviceLimit: null, isActive },
      serviceIds: undefined,
    };
  }

  if (request.source !== undefined && !SECTION_SOURCES.includes(request.source)) {
    return refuse('source', 'invalid', `Choose one of: ${SECTION_SOURCES.join(', ')}.`);
  }
  const source = request.source ?? stored?.source ?? 'manual';

  if (request.serviceLimit !== undefined && !isLimit(request.serviceLimit)) {
    return refuse(
      'serviceLimit',
      'out_of_range',
      `Use a whole number from ${SECTION_LIMIT_MIN} to ${SECTION_LIMIT_MAX}.`,
    );
  }
  const serviceLimit = request.serviceLimit ?? stored?.serviceLimit ?? SECTION_LIMIT_DEFAULT;

  let categoryId: number | null = null;
  if (source === 'category') {
    categoryId =
      request.categoryId !== undefined ? request.categoryId : stored?.source === 'category' ? stored.categoryId : null;
    // A stored section may hold no group (it was deleted): only a request that names the source or the group must give one.
    const touched = creating || request.source !== undefined || request.categoryId !== undefined;
    if (categoryId === null && touched) return refuse('categoryId', 'required', 'Choose a group for this section.');
  } else if (request.categoryId !== undefined && request.categoryId !== null) {
    return refuse('categoryId', 'not_allowed', 'Only a section that shows a group takes a group.');
  }

  const ids = request.serviceIds;
  if (ids !== undefined) {
    if (source !== 'manual') {
      return refuse('serviceIds', 'not_allowed', 'Only a section of picked services takes a list of services.');
    }
    if (ids.length > MAX_SECTION_SERVICES) {
      return refuse('serviceIds', 'too_many', `Pick at most ${MAX_SECTION_SERVICES} services.`);
    }
    if (new Set(ids).size !== ids.length) return refuse('serviceIds', 'duplicate', 'Pick a service only once.');
  }
  return { ok: true, section: { title, kind, source, categoryId, serviceLimit, isActive }, serviceIds: ids };
}

/** Whether a number is a good `serviceLimit`: a whole number from {@link SECTION_LIMIT_MIN} to {@link SECTION_LIMIT_MAX}. */
function isLimit(value: number): boolean {
  return Number.isInteger(value) && value >= SECTION_LIMIT_MIN && value <= SECTION_LIMIT_MAX;
}

/**
 * Finds the first picked service the catalog does not know.
 *
 * Why: the contract names the first bad id ("Service 31 does not exist."), in the order staff sent them.
 *
 * @param ids the picked service ids, in the order sent
 * @param known the ids among them that exist and are not archived
 * @returns the first id that is not in `known`, or `undefined` when all are
 */
export function firstUnknownService(ids: readonly number[], known: ReadonlySet<number>): number | undefined {
  return ids.find((id) => !known.has(id));
}

/**
 * The refusal for a picked service that does not exist (or is archived).
 *
 * @param id the first bad service id
 * @returns the refusal, on `serviceIds`
 */
export function serviceMissing(id: number): SectionRefusal {
  return { field: 'serviceIds', code: 'not_found', message: `Service ${id} does not exist.` };
}

/** The refusal for a group (`categoryId`) that does not exist. */
export const GROUP_MISSING: SectionRefusal = {
  field: 'categoryId',
  code: 'not_found',
  message: 'Choose a group that exists.',
};

/**
 * Judges a new picture for a section.
 *
 * Why: the contract: pictures belong to a section of kind `images` and a section holds at most 6; both are `422` on `file` for the upload
 * (the other picture routes answer `404` on another kind, which the service decides).
 *
 * @param kind the kind of the section
 * @param pictureCount how many pictures the section holds now
 * @returns the refusal, on `file`, or `undefined` when one more picture fits
 */
export function pictureRefusal(kind: SectionKind, pictureCount: number): SectionRefusal | undefined {
  if (kind !== 'images') {
    return {
      field: 'file',
      code: 'wrong_kind',
      message: 'Pictures belong to a picture section. This section shows services.',
    };
  }
  if (pictureCount >= MAX_SECTION_IMAGES) {
    return {
      field: 'file',
      code: 'too_many',
      message: `A section holds at most ${MAX_SECTION_IMAGES} pictures. Delete one first.`,
    };
  }
  return undefined;
}

/**
 * Tells whether an order names exactly the sections (or pictures) that exist, each once.
 *
 * Why: the same rule as the home banners' order (decision 080): the console sends the order it saw, and a row added or deleted since makes
 * it stale. One function serves the banners, the sections and the pictures of a section.
 *
 * @param existing the ids of every row now
 * @param sent the ids in the wanted order
 * @returns true when `sent` holds each existing id once and nothing else
 */
export const namesEveryIdOnce: (existing: readonly number[], sent: readonly number[]) => boolean = namesEveryBannerOnce;
