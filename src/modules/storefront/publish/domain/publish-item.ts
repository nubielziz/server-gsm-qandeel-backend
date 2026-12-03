// The pure rules of a publish row (feature 31, plan 31 sections 3.2 and 6.2; decisions 083 and 085): the state of a row, its flags and its tick
// (`evaluateItem`), the shop price a row publishes at (`decidePrice`: no rule, no write), the reason a row that is not published ends
// with (`leftOutReason`), the closed lists the schema does not hold and the constants. Exact decimals: no float.
import { Money } from '../../../../common/money';
import { pgErrorInfo } from '../../../../infra/db/pg-errors';
import { type SupplyState, dollars, shopPrice } from '../../../catalog';
import { PUBLISH_BLOCK_REASONS, type PublishBlockReason, type PublishItemState } from '../../db/schema';
import { lockOf } from '../../domain/listing-rules';
import type { NamingFlag } from './naming';

/** The most services one run takes (a scope with more takes the first ones and says so). */
export const MAX_PUBLISH_ITEMS = 5000;

/** How many rows one chunk of an apply reads; each row is its own transaction. */
export const PUBLISH_CHUNK = 50;

/** Rows that fail unexpectedly in one attempt before the run stops `failed` (the Quick add rule). */
export const MAX_ITEM_FAILURES = 20;

/**
 * How long a live run may go without a heartbeat before it reads as stalled: five minutes.
 *
 * Why: decision 083: no route resumes a run any more, so the lost-work reconcile takes a stalled run up again (`PublishReconcilePass`);
 * every chunk and page of a live worker writes the heartbeat, so a run quiet for this long has no worker.
 */
export const PUBLISH_STALE_MS = 5 * 60_000;

/** The longest error text a run keeps (`error`). */
export const MAX_RUN_ERROR_LENGTH = 500;

/** The longest `result_detail` a row keeps. */
export const MAX_RESULT_DETAIL_LENGTH = 300;

/** What a run that met {@link MAX_ITEM_FAILURES} unexpected failures says. */
export const TOO_MANY_FAILURES_ERROR = `Too many rows failed unexpectedly (${MAX_ITEM_FAILURES}). The rest was not tried.`;

/** What a run the lost-work reconcile gave up on says (decision 083: its job was lost three times). */
export const RUN_GIVEN_UP_ERROR =
  'The work of this run was lost three times and was given up. The services left were not tried.';

/**
 * The detail of a row a run never tried because the run stopped (it failed, or the lost-work reconcile gave it up): its result is
 * `skipped` with the reason `failed` (decision 083).
 */
export const RUN_STOPPED_DETAIL =
  'The automatic publish stopped before this service was tried. Make its shop page by hand.';

/**
 * The detail of a row past the most a run takes ({@link MAX_PUBLISH_ITEMS}): its result is `skipped` with the reason `over_limit`.
 *
 * Why: decision 083: a hand-over bigger than one run takes the first services; the rest still end with a reason the owner reads.
 *
 * @param limit the most services the run took
 * @returns the detail
 */
export const overLimitDetail = (limit: number): string =>
  `One automatic publish takes at most ${limit} services and this one was past them. Make its shop page by hand.`;

/**
 * The flags of a publish row, in the order a row lists them: the naming flags, then the detail flags of the price. Every flag is
 * information since decision 085 (the first five held a row in `review` before it, {@link REVIEW_FLAGS}).
 *
 * Why: plan 31 section 3.2: a closed list no CHECK holds, so it lives here and not in the schema file (fact 21). The naming half is
 * `NAMING_FLAGS`; the evaluation adds `price_kept` and `no_cost` (`price_at_floor` and `no_rule` were set by the shop price rules, gone
 * since decision 083: they stay in the list because rows of older runs hold them, and are set no more).
 */
export const PUBLISH_FLAGS = [
  'title_long',
  'duplicate_name',
  'title_taken',
  'quantity_text',
  'multi_country',
  'title_81_100',
  'title_lacks_brand',
  'brackets_repaired',
  'marketing_kept',
  'slug_suffixed',
  'price_at_floor',
  'no_brand',
  'country_from_group',
  'carrier_no_country',
  'price_kept',
  'no_rule',
  'no_cost',
] as const;

/** One value of {@link PUBLISH_FLAGS}. */
export type PublishFlag = (typeof PUBLISH_FLAGS)[number];

/** The flags the price evaluation sets; every evaluation that judges the price recomputes them. */
const PRICE_FLAGS: ReadonlySet<PublishFlag> = new Set(['price_at_floor', 'price_kept', 'no_rule', 'no_cost']);

/**
 * The flags that kept a row from being published until a person looked at it, until decision 085 removed the holds, in the order of
 * {@link PUBLISH_FLAGS}.
 *
 * Why: decision 085 (the owner's order: remove every rule that blocks a service): a row with one of these is `ready` and published, and
 * the flag stays as information. The list stays for the rows of runs prepared before: such a row is in `review`, unticked, and ends
 * `skipped` with the first of these it holds as its reason ({@link leftOutReason}), which old rows show and the one-time retry of decision
 * 085 reads ({@link REMOVED_HOLD_REASONS}).
 */
export const REVIEW_FLAGS = [
  'title_long',
  'duplicate_name',
  'title_taken',
  'quantity_text',
  'multi_country',
] as const satisfies readonly NamingFlag[];

/**
 * The reasons decision 085 removed: the five naming holds ({@link REVIEW_FLAGS}), `title_missing` (the title now falls back to the service's
 * name, then the supplier service's name) and `title_too_long` (the whole title is published).
 *
 * Why: decision 085: the one-time retry makes one automatic run of every live, active service without a listing whose latest automatic
 * attempt ended with one of these reasons; nothing else is retried.
 */
export const REMOVED_HOLD_REASONS = [...REVIEW_FLAGS, 'title_missing', 'title_too_long'] as const;

/** One value of {@link REMOVED_HOLD_REASONS}. */
export type RemovedHoldReason = (typeof REMOVED_HOLD_REASONS)[number];

/**
 * The reasons of a row's result at apply: `left_out`, the blocking reasons, the flags that held a row until decision 085, and what the re-check on the
 * locked service found.
 *
 * Why: plan 31 section 3.2 (the result table) and decisions 083 and 085: `skipped` with the row's blocking reason, or for a row of a run
 * prepared before decision 085 the first flag that held it (`left_out` only for a row of an older run that staff unticked), `skipped: already_listed`, `refused` with one of the re-check's
 * reasons or `failed` (an unexpected error), `skipped: failed` (the run stopped before it tried the row) and `skipped: over_limit` (the
 * service was past the most a run takes). `cost_moved` stays for the rows of older runs. A closed list no CHECK holds (fact 21).
 */
export const PUBLISH_RESULT_REASONS = [
  'left_out',
  'service_gone',
  ...PUBLISH_BLOCK_REASONS,
  ...REVIEW_FLAGS,
  'cost_moved',
  'over_limit',
  'failed',
] as const satisfies readonly string[];

/** One value of {@link PUBLISH_RESULT_REASONS}. */
export type PublishResultReason = (typeof PUBLISH_RESULT_REASONS)[number];

/** Orders flags as {@link PUBLISH_FLAGS} lists them, each once; a string that is not a flag is dropped. */
function ordered(flags: Iterable<string>): PublishFlag[] {
  const set = new Set<string>(flags);
  return PUBLISH_FLAGS.filter((flag) => set.has(flag));
}

/**
 * The state that follows from a blocking reason: `blocked`, else `ready`.
 *
 * Why: plan 31 section 3.2 and decision 085: only a blocking reason keeps a row off the shop; the flags are information, so no new row is
 * in `review` (rows of runs prepared before decision 085 may be).
 *
 * @param blockedReason the row's blocking reason, or `null`
 * @returns the state
 */
export function itemState(blockedReason: PublishBlockReason | null): PublishItemState {
  return blockedReason === null ? 'ready' : 'blocked';
}

/** What a publish row is judged on about its live service, read when the row is evaluated (at apply: under the service lock). */
export interface PublishFacts {
  /** The service has a listing already. */
  readonly listed: boolean;
  readonly serviceStatus: string;
  readonly serviceType: string;
  readonly fulfillment: string;
  /** `service_categories.is_active`. */
  readonly categoryActive: boolean;
  readonly categoryName: string;
  /** The merchant groups that can see the category; empty: every group. */
  readonly categoryAllowedGroupIds: readonly number[];
  /** The storefront retail group, or `null` when it does not exist. */
  readonly retailGroupId: number | null;
  /** Whether a supplier, or for a service delivered from code stock an available code, can take an order now (catalog `supplyStates`). */
  readonly supply: SupplyState;
}

/**
 * The shop price a row publishes at, or why it cannot be published (the answer of {@link decidePrice}). Decision 083: publishing
 * writes no shop price, so there is nothing to write: the shop sells at the typed price, else at the cost.
 */
export type PriceDecision =
  | {
      readonly kind: 'keep';
      /** The shop price of now (catalog's `shopPrice`): the typed shop price, else the effective cost. Nothing is written. */
      readonly price: Money;
      /** `typed` (a shop price staff typed stays), `cost` (nothing typed: the shop sells at the cost). */
      readonly why: 'typed' | 'cost';
      readonly detail: string | null;
    }
  | {
      readonly kind: 'refuse';
      readonly reason: 'price_missing';
      /** Nothing typed and an effective cost of 0: the service has no shop price. */
      readonly missing: 'no_cost';
      readonly detail: null;
    };

/** What {@link evaluateItem} judges (decision 085: not the title, which blocks nothing). */
export interface EvaluateInput {
  readonly facts: PublishFacts;
  /** The row's flags (the naming flags are kept as given; the price flags are recomputed when `price` is given). */
  readonly flags: readonly string[];
  /** The price decision of the row ({@link decidePrice} with the row's own cost as the cost of now); left out: the facts alone. */
  readonly price?: PriceDecision;
}

/** The answer of {@link evaluateItem}. */
export interface ItemEvaluation {
  readonly state: PublishItemState;
  /** The first blocking reason that applies, or `null`. */
  readonly blockedReason: PublishBlockReason | null;
  readonly flags: PublishFlag[];
  /** The tick after the evaluation: only a `ready` row is published (decision 083: nothing is fixed automatically). */
  readonly included: boolean;
}

/**
 * The first blocking reason the facts give, in the order of `PUBLISH_BLOCK_REASONS` (up to `out_of_stock`). Decision 085: the title blocks
 * nothing any more (`title_missing` and `title_too_long` stay in the list for the rows of older runs).
 */
function factBlock(facts: PublishFacts): PublishBlockReason | null {
  if (facts.listed) return 'already_listed';
  if (facts.serviceStatus !== 'active') return 'service_disabled';
  if (!facts.categoryActive) return 'category_inactive';
  // The service is active here, so the listing route's lock rule can only refuse the category (B2B only).
  const lock = lockOf({
    serviceStatus: facts.serviceStatus,
    categoryName: facts.categoryName,
    categoryAllowedGroupIds: facts.categoryAllowedGroupIds,
    retailGroupId: facts.retailGroupId ?? undefined,
  });
  if (lock.locked) return 'b2b_only';
  if (facts.serviceType === 'file') return 'not_orderable';
  // Decision 069: a service delivered from code stock is supplied by an available code too; with neither it is `out_of_stock`.
  if (facts.fulfillment === 'auto' && facts.supply !== 'ok') {
    return facts.supply === 'out_of_stock' ? 'out_of_stock' : 'supplier_unavailable';
  }
  return null;
}

/** The flags a price decision sets: `price_kept` for a typed price that stays, `no_cost` for a service with no shop price. */
function priceFlags(price: PriceDecision): PublishFlag[] {
  if (price.kind === 'keep') return price.why === 'typed' ? ['price_kept'] : [];
  return [price.missing];
}

/**
 * Gives a publish row its state, at most one blocking reason, its flags and its tick.
 *
 * Why: plan 31 sections 3.2 and 6.2: one function judges a row at prepare and again at apply on the locked service (the stored state is
 * never trusted for a write). The blocking reasons are judged in their order: the facts (`already_listed` to `supplier_unavailable` and
 * `out_of_stock`, decision 069) and the price (`price_missing` only, from `price`: decision 083). Decision 085: the title and the flags
 * block nothing (a long title is published whole, an empty one falls back before the evaluation). At apply the publisher passes the facts
 * alone (step 6) and judges the price and the address itself (steps 7 and 8). The tick (decision 083): only a `ready` row is ticked; a
 * `blocked` row ends with its reason ({@link leftOutReason}).
 *
 * @param input the facts, the flags and the price decision
 * @returns the state, the blocking reason, the flags (in the order of {@link PUBLISH_FLAGS}) and the tick
 */
export function evaluateItem(input: EvaluateInput): ItemEvaluation {
  const { facts, price } = input;
  const kept = input.flags.filter((flag) => price === undefined || !PRICE_FLAGS.has(flag as PublishFlag));
  const flags = ordered(price === undefined ? kept : [...kept, ...priceFlags(price)]);
  let blockedReason = factBlock(facts);
  if (blockedReason === null && price?.kind === 'refuse') blockedReason = price.reason;
  const state = itemState(blockedReason);
  return { state, blockedReason, flags, included: state === 'ready' };
}

/**
 * The reason a row that is not published ends with: its blocking reason, else the first flag that held it (a row of a run prepared
 * before decision 085), else `left_out`.
 *
 * Why: decision 083 ("publish what you can and let the owner fix the error"): every row of an automatic run ends with a result and a
 * reason, which the service's `publishFailure` and the attention reason `publish_failed` show. The runner's statement
 * (`skipLeftOutItems`) applies the same rule in SQL to the rows of a run; this is its pure form.
 *
 * @param row the row's blocking reason and flags
 * @returns the reason the row is skipped with
 */
export function leftOutReason(row: {
  readonly blockedReason: PublishBlockReason | null;
  readonly flags: readonly string[];
}): PublishResultReason {
  if (row.blockedReason !== null) return row.blockedReason;
  return REVIEW_FLAGS.find((flag) => row.flags.includes(flag)) ?? 'left_out';
}

/** What {@link decidePrice} reads of a row: the figures its preview was evaluated with (display only). */
export interface PriceShown {
  /** The effective cost the row was evaluated with (the published detail compares with it). */
  readonly cost: Money;
  /** The typed shop price the service had at the preview, or `null` (no write is decided from it). */
  readonly existingPrice: Money | null;
}

/** What {@link decidePrice} reads of the service now: the quote, read under the service lock at apply. */
export interface PriceNow {
  /** The effective cost of now. */
  readonly cost: Money;
  /** The storefront floor of now: the effective cost (decision 081), or the least amount on clearance (decision 083). */
  readonly floor: Money;
  /** The typed shop price of now, or `null` (the shop sells at the cost). */
  readonly typed: Money | null;
}

/** The sentence of a published price that differs from the figure the preview showed, or `null`. */
function differsDetail(price: Money, shown: Money | null): string | null {
  if (shown === null || shown.eq(price)) return null;
  return `The price is ${dollars(price)}, not the ${dollars(shown)} of the preview.`;
}

/**
 * Decides the shop price a row publishes at: the typed shop price, else the cost; or the refusal of a service that has neither.
 *
 * Why: decision 083 ("same price api base and let the owner set prices"): the shop sells at the API cost unless staff typed a price, and
 * publishing writes no shop price. The price is catalog's `shopPrice` (the one function the shop's readers use); a service with no typed
 * price and an effective cost of 0 has none and is refused `price_missing` (`no_cost`), the only price block. A price that differs from
 * the preview's figure (the typed price it showed, else its cost) says so in its detail.
 *
 * @param row the figures of the row's preview
 * @param now the cost, floor and typed shop price of now, read under the service lock at apply
 * @returns the decision
 */
export function decidePrice(row: PriceShown, now: PriceNow): PriceDecision {
  const typed = now.typed;
  const price = shopPrice(typed, now.cost);
  if (price === null) return { kind: 'refuse', reason: 'price_missing', missing: 'no_cost', detail: null };
  const why = typed === null ? 'cost' : 'typed';
  return { kind: 'keep', price, why, detail: differsDetail(price, row.existingPrice ?? row.cost) };
}

/**
 * What a run covers, as stored on it: the services an import or a switch-on handed over, or the services a Quick add run created.
 *
 * Why: decision 083: every run is automatic. Its scope is stored in `listing_publish_runs.scope`; rows of older runs may hold the
 * scopes staff used to send (`category`, `supplier`, `run`, `all`), which no code walks any more.
 */
export type PublishScope =
  | { readonly kind: 'services'; readonly serviceIds: number[] }
  | { readonly kind: 'quickAddRun'; readonly runId: number };

/**
 * The reason a row that failed unexpectedly reports in `result_detail`.
 *
 * Why: plan 31 section 6.2 step 4: the console shows it to staff, so it never carries SQL, values or stack traces: the violated
 * constraint's name, else `unexpected error` (the full error goes to the log only).
 *
 * @param error whatever the row's transaction threw
 * @returns the constraint name, or `unexpected error`
 */
export function failureReason(error: unknown): string {
  return pgErrorInfo(error)?.constraint ?? 'unexpected error';
}

/**
 * Joins the sentences of a row's result and cuts them to {@link MAX_RESULT_DETAIL_LENGTH} characters.
 *
 * @param parts the sentences (`null` and empty ones are left out)
 * @returns the detail, or `null` when there is none
 */
export function resultDetail(parts: readonly (string | null | undefined)[]): string | null {
  const text = parts.filter((part): part is string => typeof part === 'string' && part !== '').join(' ');
  return text === '' ? null : text.slice(0, MAX_RESULT_DETAIL_LENGTH);
}
