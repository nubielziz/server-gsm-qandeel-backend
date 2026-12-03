// Unit tests of what a hidden service type means for a public store read (decision 088): the types on show and the narrowing of a
// requested type filter. Written from SERVICE_TYPES, so a new service type keeps every expectation true.
import { describe, expect, it } from 'bun:test';
import { SERVICE_TYPES } from '@src/modules/catalog';
import { narrowTypes, typesOnShow } from '@src/modules/storefront/domain/hidden-types';

const [first, second] = [SERVICE_TYPES[0], SERVICE_TYPES[1]];

describe('typesOnShow', () => {
  it('is every type, in the order of the type list, when nothing is hidden', () => {
    expect(typesOnShow([])).toEqual([...SERVICE_TYPES]);
  });

  it('leaves the hidden types out and keeps the order of the type list', () => {
    expect(typesOnShow([second])).toEqual(SERVICE_TYPES.filter((type) => type !== second));
    expect(typesOnShow([second, first])).toEqual(SERVICE_TYPES.filter((type) => type !== first && type !== second));
  });
});

describe('narrowTypes', () => {
  it('keeps the request as it is when nothing is hidden, no type filter included', () => {
    expect(narrowTypes([], [])).toEqual([]);
    expect(narrowTypes([second, first], [])).toEqual([second, first]);
  });

  it('gives the types on show when none were requested and some are hidden', () => {
    expect(narrowTypes([], [second])).toEqual(SERVICE_TYPES.filter((type) => type !== second));
  });

  it('takes the hidden types out of the requested ones', () => {
    expect(narrowTypes([first, second], [second])).toEqual([first]);
  });

  it('finds nothing when only hidden types were requested', () => {
    expect(narrowTypes([second], [second])).toBeNull();
  });
});
