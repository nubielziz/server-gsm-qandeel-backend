// The pure side of preparing a publish run (feature 31, plan 31 sections 3.2, 3.5 and 6.1; decision 083): which naming rules a service
// gets, and the row a run stores after naming and evaluation. No database, no clock, no Nest.
import type { PublishItemState, PublishSlugSource } from '../../db/schema';
import type { AssignedSlug, BrandKind, NamedService, PublishServiceType } from './naming';
import { type PriceNow, type PublishFacts, type PublishFlag, decidePrice, evaluateItem } from './publish-item';

/** What the rules detected for a row, as stored in `listing_publish_items.detected`. */
export interface DraftDetected {
  readonly title: string;
  readonly slug: string;
  readonly brand: string;
  readonly brandKind: BrandKind | null;
  readonly carrier: string;
  readonly country: string;
}

/**
 * Which naming rules a service gets: `imei` when its type is `imei` or it has a field flagged as the main input, else its type.
 *
 * Why: plan 31, correction 1 after the merge: decision 042 makes an IMEI supplier service whose main box is not an IMEI a catalog
 * `server` service (352 of the owner's 880), and such a service must keep its carrier and device brand, so it is named by the IMEI
 * rules. The naming code does not change; only the type it is given does.
 *
 * @param type the catalog service type
 * @param hasMainInput the service has a field flagged as the main input (`service_fields.is_main_input`, decision 065)
 * @returns the type the naming reads
 */
export function namingTypeOf(type: string, hasMainInput: boolean): PublishServiceType {
  if (type === 'imei' || hasMainInput) return 'imei';
  return type === 'server' || type === 'remote' || type === 'file' ? type : 'server';
}

/** What {@link buildDraftRow} judges. */
export interface DraftRowInput {
  readonly serviceId: number;
  /** The naming of the row. */
  readonly named: NamedService;
  /** The slug `assignSlugs` gave the row. */
  readonly assigned: AssignedSlug;
  /** The facts of the live service now. */
  readonly facts: PublishFacts;
  /** The cost, floor and typed shop price now. */
  readonly price: PriceNow;
}

/** One row of a run as stored: the fields of `listing_publish_items` that the preparation writes. */
export interface DraftRow {
  readonly serviceId: number;
  readonly detected: DraftDetected;
  readonly title: string;
  readonly slug: string;
  readonly slugSource: PublishSlugSource;
  readonly brand: string;
  readonly carrier: string;
  readonly country: string;
  /** The typed shop price at the preparation, or `null` (display only: the published detail compares with it). */
  readonly existingPrice: string | null;
  readonly cost: string;
  readonly floorPrice: string;
  readonly state: PublishItemState;
  readonly blockedReason: ReturnType<typeof evaluateItem>['blockedReason'];
  readonly flags: PublishFlag[];
  readonly included: boolean;
}

/**
 * Builds the row a run stores for one service: its detection and its evaluation.
 *
 * Why: plan 31 sections 3.2 and 6.1 (steps 4 and 5) and decision 083: a row takes what the naming found and is evaluated on the facts of
 * now (`evaluateItem`, with `decidePrice` on the row's own cost as the cost of now). Nobody edits a row any more, so the detection is what
 * will be published, and only a `ready` row is ticked.
 *
 * @param input the naming, the slug, the facts and the price figures
 * @returns the row to store
 */
export function buildDraftRow(input: DraftRowInput): DraftRow {
  const { named, assigned, facts, price } = input;
  const detected: DraftDetected = {
    title: named.title,
    slug: assigned.slug,
    brand: named.brand,
    brandKind: named.brandKind,
    carrier: named.carrier,
    country: named.country,
  };
  const flags: string[] = [...named.flags];
  if (assigned.suffixed) flags.push('slug_suffixed');
  const decision = decidePrice({ cost: price.cost, existingPrice: price.typed }, price);
  const evaluation = evaluateItem({ facts, title: named.title, flags, price: decision });
  return {
    serviceId: input.serviceId,
    detected,
    title: named.title,
    slug: assigned.slug,
    slugSource: 'auto',
    brand: named.brand,
    carrier: named.carrier,
    country: named.country,
    existingPrice: price.typed?.toWire() ?? null,
    cost: price.cost.toWire(),
    floorPrice: price.floor.toWire(),
    state: evaluation.state,
    blockedReason: evaluation.blockedReason,
    flags: evaluation.flags,
    included: evaluation.included,
  };
}
