// Tests of the home section rules (decision 089): the limits, what a create and a change may say, every source move, the refusals and the
// small pure helpers the service uses (the first unknown service, the picture check, the order check).
import { describe, expect, it } from 'bun:test';
import {
  GROUP_MISSING,
  MAX_HOME_SECTIONS,
  MAX_SECTION_IMAGES,
  MAX_SECTION_SERVICES,
  SECTION_KINDS,
  SECTION_LIMIT_DEFAULT,
  SECTION_SOURCES,
  SECTION_TITLE_MAX,
  type SectionPlan,
  type SectionRequest,
  type SectionShape,
  firstUnknownService,
  namesEveryIdOnce,
  pictureRefusal,
  planSection,
  serviceMissing,
} from '@src/modules/storefront/domain/home-section';

const manual: SectionShape = {
  title: 'Picked for you',
  kind: 'services',
  source: 'manual',
  categoryId: null,
  serviceLimit: 8,
  isActive: true,
};
const featured: SectionShape = { ...manual, title: 'Featured', source: 'featured' };
const category: SectionShape = { ...manual, title: 'Apple', source: 'category', categoryId: 5, serviceLimit: 12 };
/** A `category` section whose group was deleted: it keeps the source and has no group. */
const groupGone: SectionShape = { ...category, categoryId: null };
const pictures: SectionShape = {
  title: 'Offers',
  kind: 'images',
  source: null,
  categoryId: null,
  serviceLimit: null,
  isActive: false,
};

/** The section a request leaves; fails the test with the refusal when there is one. */
function planned(stored: SectionShape | undefined, request: SectionRequest, count = 0): SectionShape {
  const result = planSection(stored, request, count);
  if (!result.ok) throw new Error(`refused: ${result.field} ${result.code}: ${result.message}`);
  return result.section;
}

/** The whole answer of a request that must be accepted. */
function accepted(stored: SectionShape | undefined, request: SectionRequest, count = 0) {
  const result = planSection(stored, request, count);
  if (!result.ok) throw new Error(`refused: ${result.field} ${result.code}: ${result.message}`);
  return result;
}

/** The refusal a request gets: the field and the code (and the message, to check it is a sentence); fails when the request is accepted. */
function refusal(stored: SectionShape | undefined, request: SectionRequest, count = 0) {
  const result: SectionPlan = planSection(stored, request, count);
  if (result.ok) throw new Error(`accepted: ${JSON.stringify(result.section)}`);
  return { field: result.field, code: result.code, message: result.message };
}

const mark = (stored: SectionShape | undefined, request: SectionRequest, count = 0) => {
  const { field, code } = refusal(stored, request, count);
  return `${field}:${code}`;
};

describe('the limits', () => {
  it('are the numbers of the contract', () => {
    expect(MAX_HOME_SECTIONS).toBe(12);
    expect(SECTION_TITLE_MAX).toBe(80);
    expect(MAX_SECTION_SERVICES).toBe(24);
    expect(MAX_SECTION_IMAGES).toBe(6);
    expect(SECTION_LIMIT_DEFAULT).toBe(8);
    expect([...SECTION_KINDS]).toEqual(['services', 'images']);
    expect([...SECTION_SOURCES]).toEqual(['manual', 'featured', 'popular', 'newest', 'category']);
  });
});

describe('planSection: create', () => {
  it('makes a services section whose source is manual and limit 8 when only the title and kind are sent', () => {
    expect(planned(undefined, { title: 'New row', kind: 'services' })).toEqual({
      title: 'New row',
      kind: 'services',
      source: 'manual',
      categoryId: null,
      serviceLimit: 8,
      isActive: true,
    });
    // No `serviceIds` key: the picks stay empty (nothing to store).
    expect(accepted(undefined, { title: 'New row', kind: 'services' }).serviceIds).toBeUndefined();
  });

  it.each(['featured', 'popular', 'newest'] as const)('makes a %s section with the limit sent', (source) => {
    expect(planned(undefined, { title: 'Row', kind: 'services', source, serviceLimit: 24 })).toEqual({
      title: 'Row',
      kind: 'services',
      source,
      categoryId: null,
      serviceLimit: 24,
      isActive: true,
    });
  });

  it('makes a category section with its group', () => {
    expect(planned(undefined, { title: 'Apple', kind: 'services', source: 'category', categoryId: 7 })).toMatchObject({
      source: 'category',
      categoryId: 7,
      serviceLimit: 8,
    });
  });

  it('makes a manual section with its picks, in the order sent', () => {
    const result = accepted(undefined, { title: 'Picked', kind: 'services', serviceIds: [9, 3, 5] });
    expect(result.serviceIds).toEqual([9, 3, 5]);
    expect(result.section.source).toBe('manual');
    expect(accepted(undefined, { title: 'Picked', kind: 'services', serviceIds: [] }).serviceIds).toEqual([]);
  });

  it('makes an images section with no source, group or limit, active', () => {
    expect(planned(undefined, { title: 'Offers', kind: 'images' })).toEqual({
      title: 'Offers',
      kind: 'images',
      source: null,
      categoryId: null,
      serviceLimit: null,
      isActive: true,
    });
  });

  it('trims the title', () => {
    expect(planned(undefined, { title: '  Best sellers \n', kind: 'services' }).title).toBe('Best sellers');
  });

  it('needs a kind, and a kind that exists', () => {
    expect(mark(undefined, { title: 'Row' })).toBe('kind:required');
    expect(mark(undefined, { title: 'Row', kind: 'banner' as never })).toBe('kind:invalid');
  });

  it('refuses a source that does not exist', () => {
    expect(mark(undefined, { title: 'Row', kind: 'services', source: 'random' as never })).toBe('source:invalid');
  });
});

describe('planSection: the title', () => {
  it('takes 1 to 80 characters, after trimming', () => {
    expect(planned(undefined, { title: 'x', kind: 'images' }).title).toBe('x');
    expect(planned(undefined, { title: 'x'.repeat(80), kind: 'images' }).title).toHaveLength(80);
    expect(planned(undefined, { title: ` ${'x'.repeat(80)} `, kind: 'images' }).title).toHaveLength(80);
    expect(refusal(undefined, { title: 'x'.repeat(81), kind: 'images' })).toMatchObject({
      field: 'title',
      code: 'too_long',
      message: 'Use at most 80 characters.',
    });
  });

  it.each(['', '   ', '\n\t '])('refuses the blank title %p', (title) => {
    expect(refusal(undefined, { title, kind: 'images' })).toEqual({
      field: 'title',
      code: 'required',
      message: 'Enter a title.',
    });
  });

  it('refuses a title with a line break, a tab or a control character inside', () => {
    for (const title of ['two\nlines', 'tab\there', 'bell\u0007', 'null\u007f']) {
      expect(mark(undefined, { title, kind: 'images' }), JSON.stringify(title)).toBe('title:one_line');
    }
  });

  it('is judged on a change only when the request carries it', () => {
    // A stored title is never judged again: a request without `title` leaves it alone.
    expect(planned({ ...manual, title: 'x'.repeat(200) }, { isActive: false }).title).toHaveLength(200);
    expect(mark(manual, { title: '   ' })).toBe('title:required');
    expect(mark(manual, { title: 'x'.repeat(81) })).toBe('title:too_long');
    expect(planned(manual, { title: ' New name ' }).title).toBe('New name');
  });
});

describe('planSection: how many sections', () => {
  it('lets the 12th section in and refuses the 13th on title with the code too_many', () => {
    expect(planned(undefined, { title: 'Row', kind: 'services' }, 11).title).toBe('Row');
    expect(refusal(undefined, { title: 'Row', kind: 'services' }, 12)).toEqual({
      field: 'title',
      code: 'too_many',
      message: 'The home page holds at most 12 sections. Delete one first.',
    });
    expect(mark(undefined, { title: 'Row', kind: 'images' }, 40)).toBe('title:too_many');
  });

  it('is asked of a create only: a change never reads the count', () => {
    expect(planned(manual, { isActive: false }, 12).isActive).toBe(false);
    expect(planned(manual, { title: 'Renamed' }, 99).title).toBe('Renamed');
  });
});

describe('planSection: the limit of services', () => {
  it.each([1, 2, 8, 23, 24])('takes %p', (serviceLimit) => {
    expect(planned(undefined, { title: 'Row', kind: 'services', source: 'newest', serviceLimit }).serviceLimit).toBe(
      serviceLimit,
    );
  });

  it.each([0, -1, 25, 100, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses %p', (serviceLimit) => {
    expect(refusal(undefined, { title: 'Row', kind: 'services', serviceLimit })).toMatchObject({
      field: 'serviceLimit',
      code: 'out_of_range',
      message: 'Use a whole number from 1 to 24.',
    });
    expect(mark(featured, { serviceLimit })).toBe('serviceLimit:out_of_range');
  });

  it('keeps the stored limit when the request does not carry one, and changes it when it does', () => {
    expect(planned(category, { title: 'Apple phones' }).serviceLimit).toBe(12);
    expect(planned(category, { serviceLimit: 3 })).toMatchObject({
      source: 'category',
      categoryId: 5,
      serviceLimit: 3,
    });
  });
});

describe('planSection: the group', () => {
  it('is required when the source is category (create)', () => {
    expect(refusal(undefined, { title: 'Apple', kind: 'services', source: 'category' })).toEqual({
      field: 'categoryId',
      code: 'required',
      message: 'Choose a group for this section.',
    });
  });

  it.each(['manual', 'featured', 'popular', 'newest'] as const)(
    'is refused when the source is %p (create)',
    (source) => {
      expect(refusal(undefined, { title: 'Row', kind: 'services', source, categoryId: 3 })).toEqual({
        field: 'categoryId',
        code: 'not_allowed',
        message: 'Only a section that shows a group takes a group.',
      });
    },
  );

  it('is refused on a create whose source is left to default to manual', () => {
    expect(mark(undefined, { title: 'Row', kind: 'services', categoryId: 3 })).toBe('categoryId:not_allowed');
  });

  it('is required when a change moves the source to category, in the same request', () => {
    expect(mark(featured, { source: 'category' })).toBe('categoryId:required');
    expect(mark(manual, { source: 'category' })).toBe('categoryId:required');
    expect(planned(featured, { source: 'category', categoryId: 9 })).toMatchObject({
      source: 'category',
      categoryId: 9,
    });
  });

  it('is cleared when a change moves the source away from category', () => {
    expect(planned(category, { source: 'featured' })).toMatchObject({ source: 'featured', categoryId: null });
    expect(planned(category, { source: 'manual' })).toMatchObject({ source: 'manual', categoryId: null });
    // `null` says the same thing out loud, and is accepted once the source is not category.
    expect(planned(category, { source: 'popular', categoryId: null })).toMatchObject({
      source: 'popular',
      categoryId: null,
    });
    expect(planned(featured, { categoryId: null })).toMatchObject({ source: 'featured', categoryId: null });
  });

  it('is refused with a group when the source after the change is not category', () => {
    expect(mark(category, { source: 'newest', categoryId: 5 })).toBe('categoryId:not_allowed');
    expect(mark(featured, { categoryId: 5 })).toBe('categoryId:not_allowed');
    expect(mark(manual, { categoryId: 5 })).toBe('categoryId:not_allowed');
  });

  it('is refused as null while the source is category', () => {
    expect(mark(category, { categoryId: null })).toBe('categoryId:required');
    expect(mark(featured, { source: 'category', categoryId: null })).toBe('categoryId:required');
  });

  it('can be changed to another group, and kept when the request names the same source', () => {
    expect(planned(category, { categoryId: 8 })).toMatchObject({ source: 'category', categoryId: 8 });
    expect(planned(category, { source: 'category' })).toMatchObject({ source: 'category', categoryId: 5 });
    expect(planned(category, { source: 'category', categoryId: 5 })).toMatchObject({
      source: 'category',
      categoryId: 5,
    });
  });

  it('lets a section whose group was deleted be renamed, limited or switched, but asks for a group when the source or the group is named', () => {
    expect(planned(groupGone, { title: 'Renamed' })).toMatchObject({
      source: 'category',
      categoryId: null,
      title: 'Renamed',
    });
    expect(planned(groupGone, { isActive: false })).toMatchObject({
      source: 'category',
      categoryId: null,
      isActive: false,
    });
    expect(planned(groupGone, { serviceLimit: 4 })).toMatchObject({
      source: 'category',
      categoryId: null,
      serviceLimit: 4,
    });
    expect(mark(groupGone, { source: 'category' })).toBe('categoryId:required');
    expect(planned(groupGone, { source: 'category', categoryId: 6 })).toMatchObject({ categoryId: 6 });
    expect(planned(groupGone, { source: 'featured' })).toMatchObject({ source: 'featured', categoryId: null });
  });
});

describe('planSection: the picks', () => {
  it('are allowed only while the source is manual', () => {
    for (const source of ['featured', 'popular', 'newest'] as const) {
      expect(refusal(undefined, { title: 'Row', kind: 'services', source, serviceIds: [1] })).toEqual({
        field: 'serviceIds',
        code: 'not_allowed',
        message: 'Only a section of picked services takes a list of services.',
      });
    }
    expect(
      mark(undefined, { title: 'Row', kind: 'services', source: 'category', categoryId: 2, serviceIds: [1] }),
    ).toBe('serviceIds:not_allowed');
    // An empty list is a key too: the source says whether the section takes picks at all.
    expect(mark(undefined, { title: 'Row', kind: 'services', source: 'popular', serviceIds: [] })).toBe(
      'serviceIds:not_allowed',
    );
  });

  it('are judged against the source after the change', () => {
    expect(mark(featured, { serviceIds: [1] })).toBe('serviceIds:not_allowed');
    expect(mark(manual, { source: 'popular', serviceIds: [1] })).toBe('serviceIds:not_allowed');
    expect(accepted(featured, { source: 'manual', serviceIds: [4, 2] }).serviceIds).toEqual([4, 2]);
    expect(accepted(manual, { serviceIds: [4, 2] }).serviceIds).toEqual([4, 2]);
    expect(accepted(manual, { serviceIds: [] }).serviceIds).toEqual([]);
  });

  it('are at most 24, and 24 is allowed', () => {
    const ids = (count: number) => Array.from({ length: count }, (_, index) => index + 1);
    expect(accepted(undefined, { title: 'Row', kind: 'services', serviceIds: ids(24) }).serviceIds).toHaveLength(24);
    expect(refusal(undefined, { title: 'Row', kind: 'services', serviceIds: ids(25) })).toEqual({
      field: 'serviceIds',
      code: 'too_many',
      message: 'Pick at most 24 services.',
    });
    expect(mark(manual, { serviceIds: ids(25) })).toBe('serviceIds:too_many');
  });

  it('name a service once', () => {
    expect(refusal(undefined, { title: 'Row', kind: 'services', serviceIds: [1, 2, 1] })).toEqual({
      field: 'serviceIds',
      code: 'duplicate',
      message: 'Pick a service only once.',
    });
    expect(mark(manual, { serviceIds: [7, 7] })).toBe('serviceIds:duplicate');
  });

  it('are left alone (not in the answer) when the request carries none, also when the source moves away from manual and back', () => {
    expect(accepted(manual, { source: 'featured' }).serviceIds).toBeUndefined();
    expect(accepted(featured, { source: 'manual' }).serviceIds).toBeUndefined();
    expect(accepted(manual, { title: 'Renamed', serviceLimit: 6 }).serviceIds).toBeUndefined();
  });
});

describe('planSection: a picture section', () => {
  it.each([
    ['source', { source: 'manual' as const }, 'A picture section has no source.'],
    ['categoryId', { categoryId: 4 }, 'A picture section has no group.'],
    ['categoryId', { categoryId: null }, 'A picture section has no group.'],
    ['serviceLimit', { serviceLimit: 8 }, 'A picture section has no service limit.'],
    ['serviceIds', { serviceIds: [1] }, 'A picture section has no services.'],
    ['serviceIds', { serviceIds: [] }, 'A picture section has no services.'],
  ])('refuses %s on a create', (field, extra, message) => {
    expect(refusal(undefined, { title: 'Offers', kind: 'images', ...extra })).toEqual({
      field,
      code: 'not_allowed',
      message,
    });
  });

  it('accepts only the title and the switch on a change', () => {
    expect(planned(pictures, { title: 'Winter offers' })).toEqual({ ...pictures, title: 'Winter offers' });
    expect(planned(pictures, { isActive: true })).toEqual({ ...pictures, isActive: true });
    expect(planned(pictures, { title: 'Winter offers', isActive: true })).toEqual({
      ...pictures,
      title: 'Winter offers',
      isActive: true,
    });
    expect(mark(pictures, { source: 'featured' })).toBe('source:not_allowed');
    expect(mark(pictures, { categoryId: 3 })).toBe('categoryId:not_allowed');
    expect(mark(pictures, { serviceLimit: 5 })).toBe('serviceLimit:not_allowed');
    expect(mark(pictures, { serviceIds: [1] })).toBe('serviceIds:not_allowed');
    expect(accepted(pictures, { title: 'Winter offers' }).serviceIds).toBeUndefined();
  });
});

describe('planSection: the kind of a stored section never changes', () => {
  it('refuses the key kind on a change, whatever it says', () => {
    expect(refusal(manual, { kind: 'images' })).toEqual({
      field: 'kind',
      code: 'not_allowed',
      message: 'The kind of a section cannot be changed.',
    });
    expect(mark(manual, { kind: 'services', title: 'Same' })).toBe('kind:not_allowed');
    expect(mark(pictures, { kind: 'images' })).toBe('kind:not_allowed');
  });
});

describe('planSection: the switch', () => {
  it('turns a section on or off without touching the rest', () => {
    expect(planned(manual, { isActive: false })).toEqual({ ...manual, isActive: false });
    expect(planned({ ...manual, isActive: false }, { isActive: true })).toEqual(manual);
    expect(planned(category, { isActive: false })).toEqual({ ...category, isActive: false });
  });

  it('returns the stored section when the request carries no key it knows', () => {
    expect(planned(manual, {})).toEqual(manual);
    expect(planned(pictures, {})).toEqual(pictures);
  });
});

describe('planSection: every source move of a services section', () => {
  const sources = SECTION_SOURCES.filter((source) => source !== 'category');
  const stored = (source: (typeof SECTION_SOURCES)[number]): SectionShape =>
    source === 'category' ? category : { ...manual, source };

  it.each(sources.flatMap((from) => sources.map((to) => [from, to] as const)))('moves %s to %s', (from, to) => {
    const next = planned(stored(from), { source: to });
    expect(next).toMatchObject({ source: to, categoryId: null, serviceLimit: 8 });
    // The picks are never part of a move: they stay stored whatever the source says.
    expect(accepted(stored(from), { source: to }).serviceIds).toBeUndefined();
  });

  it.each(sources)('moves category to %s and clears the group', (to) => {
    expect(planned(category, { source: to })).toMatchObject({ source: to, categoryId: null, serviceLimit: 12 });
  });

  it.each(sources)('moves %s to category only with a group', (from) => {
    expect(mark(stored(from), { source: 'category' })).toBe('categoryId:required');
    expect(planned(stored(from), { source: 'category', categoryId: 2 })).toMatchObject({
      source: 'category',
      categoryId: 2,
    });
  });
});

describe('firstUnknownService', () => {
  it('names the first id, in the order sent, that is not known', () => {
    expect(firstUnknownService([3, 31, 99, 40], new Set([3, 40]))).toBe(31);
    expect(firstUnknownService([5, 6], new Set([6, 5]))).toBeUndefined();
    expect(firstUnknownService([], new Set())).toBeUndefined();
    expect(firstUnknownService([1], new Set())).toBe(1);
  });

  it('has a sentence a person can act on', () => {
    expect(serviceMissing(31)).toEqual({
      field: 'serviceIds',
      code: 'not_found',
      message: 'Service 31 does not exist.',
    });
    expect(GROUP_MISSING).toEqual({ field: 'categoryId', code: 'not_found', message: 'Choose a group that exists.' });
  });
});

describe('pictureRefusal', () => {
  it('lets a picture section take pictures up to 6', () => {
    for (const count of [0, 1, 5]) expect(pictureRefusal('images', count), String(count)).toBeUndefined();
  });

  it('refuses the 7th picture on file with the code too_many', () => {
    for (const count of [6, 7]) {
      expect(pictureRefusal('images', count), String(count)).toEqual({
        field: 'file',
        code: 'too_many',
        message: 'A section holds at most 6 pictures. Delete one first.',
      });
    }
  });

  it('refuses a picture for a services section on file, whatever the count', () => {
    for (const count of [0, 6]) {
      expect(pictureRefusal('services', count), String(count)).toEqual({
        field: 'file',
        code: 'wrong_kind',
        message: 'Pictures belong to a picture section. This section shows services.',
      });
    }
  });
});

describe('namesEveryIdOnce', () => {
  it('accepts the same ids in any order', () => {
    expect(namesEveryIdOnce([1, 2, 3], [3, 1, 2])).toBe(true);
    expect(namesEveryIdOnce([], [])).toBe(true);
    expect(namesEveryIdOnce([7], [7])).toBe(true);
  });

  it('refuses a missing, an extra, a repeated or an unknown id', () => {
    expect(namesEveryIdOnce([1, 2, 3], [1, 2])).toBe(false);
    expect(namesEveryIdOnce([1, 2], [1, 2, 3])).toBe(false);
    expect(namesEveryIdOnce([1, 2, 3], [1, 1, 2])).toBe(false);
    expect(namesEveryIdOnce([1, 2, 3], [1, 2, 4])).toBe(false);
    expect(namesEveryIdOnce([1, 2], [])).toBe(false);
  });
});
