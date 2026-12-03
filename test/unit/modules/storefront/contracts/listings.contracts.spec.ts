// Unit tests of the title customers see on a listing (decision 085): the automatic publish puts a title over 200 characters on the shop,
// so the create and change routes take one up to LISTING_TITLE_MAX (500) and refuse a longer one.
import { describe, expect, it } from 'bun:test';
import { createListing, updateListing } from '@src/modules/storefront/contracts/listings.contracts';
import { LISTING_TITLE_MAX } from '@src/modules/storefront/contracts/shared';

/** A title of exactly `length` characters. */
const titleOf = (length: number): string => 'Unlock Samsung Galaxy S24 Ultra '.repeat(20).slice(0, length - 1) + 'X';

const messages = (result: { success: boolean; error?: { issues: Array<{ path: PropertyKey[]; message: string }> } }) =>
  result.success ? [] : result.error!.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);

describe('publicTitle of a listing (decision 085)', () => {
  it('is 500 characters at most', () => {
    expect(LISTING_TITLE_MAX).toBe(500);
  });

  it('takes a published title over 200 characters on a change and on a create', () => {
    for (const length of [201, 350, LISTING_TITLE_MAX]) {
      const title = titleOf(length);
      expect(title).toHaveLength(length);
      expect(messages(updateListing.body.safeParse({ publicTitle: title })), String(length)).toEqual([]);
      expect(messages(createListing.body.safeParse({ serviceId: 5, publicTitle: title })), String(length)).toEqual([]);
    }
  });

  it('refuses a title over 500 characters, and an empty one, on publicTitle', () => {
    expect(messages(updateListing.body.safeParse({ publicTitle: titleOf(LISTING_TITLE_MAX + 1) }))).toEqual([
      'publicTitle: Use at most 500 characters.',
    ]);
    expect(messages(updateListing.body.safeParse({ publicTitle: '   ' }))).toEqual([
      'publicTitle: Enter the title customers see.',
    ]);
  });
});
