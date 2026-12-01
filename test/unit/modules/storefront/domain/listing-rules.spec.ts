// Tests of the listing rules: the lock reasons of B53 and the retail price against its floor, the effective cost (decision 081).
import { describe, expect, it } from 'bun:test';
import { Money } from '@src/common/money';
import { dollars } from '@src/modules/catalog';
import {
  belowStorefrontFloorMessage,
  lockOf,
  lockedDetail,
  retailPriceProblem,
} from '@src/modules/storefront/domain/listing-rules';

const open = { serviceStatus: 'active', categoryName: 'Apple', categoryAllowedGroupIds: [], retailGroupId: 2 };

describe('lockOf', () => {
  it('leaves an active service in a category open to every group unlocked', () => {
    expect(lockOf(open)).toEqual({ locked: false, reason: null });
  });

  it('leaves a category that lists the retail group unlocked', () => {
    expect(lockOf({ ...open, categoryAllowedGroupIds: [1, 2] }).locked).toBe(false);
  });

  it('locks a category that excludes the retail group as B2B only', () => {
    expect(lockOf({ ...open, categoryAllowedGroupIds: [1, 3] })).toEqual({
      locked: true,
      reason: 'B2B only: the category Apple is not offered to storefront customers',
    });
  });

  it('locks a category with a group list when there is no retail group at all', () => {
    expect(lockOf({ ...open, categoryAllowedGroupIds: [1], retailGroupId: undefined }).locked).toBe(true);
  });

  it('locks a service that is not active', () => {
    expect(lockOf({ ...open, serviceStatus: 'disabled' })).toEqual({ locked: true, reason: 'Service disabled' });
  });

  it('reports the category before the status when both apply', () => {
    expect(lockOf({ ...open, serviceStatus: 'disabled', categoryAllowedGroupIds: [1] }).reason).toMatch(/^B2B only/);
  });
});

describe('lockedDetail', () => {
  it('adds the refusal sentence the console shows', () => {
    expect(lockedDetail('Service disabled')).toBe('Service disabled. This service cannot be listed publicly.');
  });
});

describe('retailPriceProblem', () => {
  // The floor is the effective cost (decision 081): the demo's AT&T unlock costs 13.50.
  const floor = Money.of('13.5000');

  it('accepts a price at or above the floor, the cost itself included', () => {
    expect(retailPriceProblem(Money.of('13.5000'), floor)).toBeNull();
    expect(retailPriceProblem(Money.of('13.5100'), floor)).toBeNull();
    expect(retailPriceProblem(Money.of('25.9900'), floor)).toBeNull();
  });

  it('refuses a price under the cost and names it', () => {
    expect(retailPriceProblem(Money.of('13.4999'), floor)).toBe('Below the cost of $13.50. Enter the cost or more.');
    expect(retailPriceProblem(Money.of('12.9900'), floor)).toBe('Below the cost of $13.50. Enter the cost or more.');
  });

  it('refuses a price that is not above zero before looking at the floor', () => {
    expect(retailPriceProblem(Money.of('0.0000'), floor)).toBe('Enter a price greater than zero.');
  });

  it('writes the floor with at least two and at most four decimals', () => {
    expect(belowStorefrontFloorMessage(Money.of('2.5000'))).toBe('Below the cost of $2.50. Enter the cost or more.');
    expect(belowStorefrontFloorMessage(Money.of('0.1425'))).toBe('Below the cost of $0.1425. Enter the cost or more.');
  });

  it("uses catalog's dollars() for the amount, as the group-prices route does", () => {
    for (const text of ['13.5000', '0.1400', '1234.5000', '0.0825']) {
      const floor = Money.of(text);
      expect(belowStorefrontFloorMessage(floor)).toBe(`Below the cost of ${dollars(floor)}. Enter the cost or more.`);
    }
  });
});
