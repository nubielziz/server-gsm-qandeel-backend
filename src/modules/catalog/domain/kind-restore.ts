// The pure rules of the move back to the supplier's kind (decision 085): what the move does with the category pricing rules of the two
// groups so that no merchant price changes, and whether two groups show their services to the same merchants. No database.

/** A category-scope pricing rule as the move weighs it: whether it can price anything, now or later. */
export interface WeighedRule {
  /** The rule's switch. */
  readonly isActive: boolean;
  /** The end of its window, or `null` for no end. */
  readonly endsAt: Date | null;
}

/**
 * What the move does with the category pricing rules ({@link categoryRuleMove}): `none` (no rule prices anything on either side, the
 * services just move), `carry` (the old group's rules go with the services) or `conflict` (the move would change a merchant price, so the
 * group is left as it is).
 */
export type RuleMove = 'none' | 'carry' | 'conflict';

/** A rule that is switched on and has not ended can price a service, now or once its window opens. */
const canApply = (rule: WeighedRule, at: Date): boolean =>
  rule.isActive && (rule.endsAt === null || rule.endsAt.getTime() > at.getTime());

/**
 * Decides what the move of a `server` group's services into an `imei` group does with the category pricing rules, so that no merchant
 * price changes.
 *
 * Why: decision 085 (second review): the resolver takes the first matching rule of a scope across every kind (priority, then one rank
 * before every rank, then id; `orderedRules`), so the rules of two groups cannot be merged on one group without changing a price: a
 * carried discount can come before the `imei` group's own margin for its live services, and the `imei` group's own rule can come before
 * a carried one for the moved services. The move therefore keeps the two rule sets apart:
 * - the `imei` group has a rule that can apply: `conflict` (it would price the moved services);
 * - else the `imei` group holds no live service: `carry` when the old group has any rule (all of them go along, switched off or ended
 *   ones included, and price the moved services alone, as before), `none` when it has none;
 * - else (live services, no rule that can apply): `conflict` when a rule of the old group can apply (carried, it would price the `imei`
 *   group's own services; left behind, the moved services would lose it), `none` when none can.
 * A rule whose window has not opened yet counts as one that can apply.
 *
 * @param from the old `server` group's category rules
 * @param target the `imei` group's own category rules
 * @param targetLive how many live services the `imei` group held before the move
 * @param at the moment the rule windows are judged at
 * @returns what the move does with the rules
 */
export function categoryRuleMove(
  from: readonly WeighedRule[],
  target: readonly WeighedRule[],
  targetLive: number,
  at: Date,
): RuleMove {
  if (target.some((rule) => canApply(rule, at))) return 'conflict';
  if (targetLive === 0) return from.length > 0 ? 'carry' : 'none';
  return from.some((rule) => canApply(rule, at)) ? 'conflict' : 'none';
}

/** Who sees a group's services, and whether the group is switched on. */
export interface GroupVisibility {
  readonly isActive: boolean;
  /** The merchant ranks that see the group; empty: every rank. */
  readonly allowedGroupIds: readonly number[];
}

/**
 * Tells whether two groups show their services to the same merchants: the same switch and the same allowed ranks (in any order).
 *
 * Why: decision 085 (review): the move puts services into an `imei` group of the same name; when that group differs from the old one, the
 * move either copies the old group's switch and ranks onto it (it holds no live service) or keeps it and records the difference.
 *
 * @param a one group
 * @param b the other group
 * @returns true when the switch and the set of allowed ranks are equal
 */
export function sameVisibility(a: GroupVisibility, b: GroupVisibility): boolean {
  if (a.isActive !== b.isActive) return false;
  const left = [...new Set(a.allowedGroupIds)].sort((x, y) => x - y);
  const right = [...new Set(b.allowedGroupIds)].sort((x, y) => x - y);
  return left.length === right.length && left.every((id, index) => id === right[index]);
}
