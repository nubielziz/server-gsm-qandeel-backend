// Unit tests of the group of a live service (decision 082): a live service always has one; only an archived service may have none.
import { describe, expect, it } from 'bun:test';
import { liveCategoryId } from '@src/modules/catalog/domain/live-category';

describe('liveCategoryId', () => {
  it('answers the group of a service that has one', () => {
    expect(liveCategoryId({ id: 7, categoryId: 12 })).toBe(12);
  });

  it('fails loudly, naming the service, when a service has no group', () => {
    expect(() => liveCategoryId({ id: 7, categoryId: null })).toThrow('Service 7 has no group');
  });
});
