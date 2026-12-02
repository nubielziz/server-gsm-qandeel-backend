// Unit tests of the clearance rules (decision 083): the words of the refusal and of the audit rows, and what turning the switch off raises.
import { describe, expect, it } from 'bun:test';
import { Money } from '@src/common/money';
import { BELOW_COST_OWNER_DETAIL, clearanceAuditAction, raisedPrice } from '@src/modules/catalog/domain/clearance';
import { floorPrice } from '@src/modules/catalog/domain/service-figures';

describe('clearanceAuditAction', () => {
  it('names the change of the switch with its own words', () => {
    expect(clearanceAuditAction(true)).toBe('allowed selling below cost for');
    expect(clearanceAuditAction(false)).toBe('stopped selling below cost for');
  });
});

describe('BELOW_COST_OWNER_DETAIL', () => {
  it('is the sentence of the 403 a non-Owner gets', () => {
    expect(BELOW_COST_OWNER_DETAIL).toBe('Only an Owner can allow selling below the cost.');
  });
});

describe('raisedPrice', () => {
  const floor = floorPrice(Money.of('10'), false);

  it('raises a price under the floor of the switch off to that floor, exactly', () => {
    expect(raisedPrice(Money.of('9.9999'), floor)?.toWire()).toBe('10.0000');
    expect(raisedPrice(Money.of('0.0001'), floor)?.toWire()).toBe('10.0000');
  });

  it('leaves a price at or above the floor alone', () => {
    expect(raisedPrice(Money.of('10'), floor)).toBeNull();
    expect(raisedPrice(Money.of('25.99'), floor)).toBeNull();
  });

  it('raises nothing for a service that costs nothing: every price is at least the least amount', () => {
    expect(raisedPrice(Money.of('0.0001'), floorPrice(Money.zero(), false))).toBeNull();
  });
});
