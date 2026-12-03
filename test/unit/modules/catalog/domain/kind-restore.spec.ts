// Unit tests of the pure rules of the move back to the supplier's kind (decision 085): what the move does with the two groups' category
// rules so that no merchant price changes, and when two groups show their services to the same merchants.
import { describe, expect, it } from 'bun:test';
import { categoryRuleMove, sameVisibility } from '@src/modules/catalog/domain/kind-restore';

const AT = new Date('2026-12-03T00:00:00.000Z');
const on = { isActive: true, endsAt: null };
const off = { isActive: false, endsAt: null };
const ended = { isActive: true, endsAt: new Date('2026-12-02T00:00:00.000Z') };
const later = { isActive: true, endsAt: new Date('2027-01-01T00:00:00.000Z') };

describe('categoryRuleMove', () => {
  it('moves without touching rules when neither group has one', () => {
    expect(categoryRuleMove([], [], 0, AT)).toBe('none');
    expect(categoryRuleMove([], [], 4, AT)).toBe('none');
  });

  it("carries the old group's rules, the dead ones too, onto an imei group with no live service and no rule that can apply", () => {
    expect(categoryRuleMove([on], [], 0, AT)).toBe('carry');
    expect(categoryRuleMove([off], [], 0, AT)).toBe('carry');
    expect(categoryRuleMove([on, ended], [off, ended], 0, AT)).toBe('carry');
  });

  it("is a conflict when the imei group's own rule can apply: it would price the moved services", () => {
    expect(categoryRuleMove([on], [on], 0, AT)).toBe('conflict');
    expect(categoryRuleMove([], [on], 0, AT)).toBe('conflict');
    expect(categoryRuleMove([], [later], 3, AT)).toBe('conflict');
  });

  it("is a conflict when the old group's rule can apply and the imei group holds live services of its own", () => {
    expect(categoryRuleMove([on], [], 1, AT)).toBe('conflict');
    expect(categoryRuleMove([off, later], [off], 2, AT)).toBe('conflict');
  });

  it('moves into an imei group with live services when no rule can apply on either side', () => {
    expect(categoryRuleMove([off, ended], [off], 2, AT)).toBe('none');
  });

  it('counts a rule that ends exactly now as ended, like the resolver', () => {
    expect(categoryRuleMove([{ isActive: true, endsAt: AT }], [], 1, AT)).toBe('none');
  });
});

describe('sameVisibility', () => {
  it('compares the switch and the set of allowed ranks, in any order and with repeats', () => {
    expect(sameVisibility({ isActive: true, allowedGroupIds: [] }, { isActive: true, allowedGroupIds: [] })).toBe(true);
    expect(
      sameVisibility({ isActive: true, allowedGroupIds: [3, 1] }, { isActive: true, allowedGroupIds: [1, 3, 3] }),
    ).toBe(true);
    expect(sameVisibility({ isActive: false, allowedGroupIds: [] }, { isActive: true, allowedGroupIds: [] })).toBe(
      false,
    );
    expect(sameVisibility({ isActive: true, allowedGroupIds: [1] }, { isActive: true, allowedGroupIds: [] })).toBe(
      false,
    );
    expect(
      sameVisibility({ isActive: true, allowedGroupIds: [1, 2] }, { isActive: true, allowedGroupIds: [1, 3] }),
    ).toBe(false);
  });
});
