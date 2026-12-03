// What "a hidden service type" means for a public store read (decision 088): which types a read may show. Pure.
import { SERVICE_TYPES, type ServiceType } from '../../catalog';

/**
 * The service types on show, in the order of `SERVICE_TYPES`.
 *
 * Why: decision 088: `GET /store/v1/config` lists them (the shop's menu draws one entry per type) and every public read that hides a type
 * keeps to them.
 *
 * @param hidden the hidden types
 * @returns every type that is not hidden (all of them when nothing is hidden)
 */
export function typesOnShow(hidden: readonly ServiceType[]): ServiceType[] {
  return SERVICE_TYPES.filter((type) => !hidden.includes(type));
}

/**
 * Narrows the types a public read asked for by the hidden ones.
 *
 * Why: decision 088: a hidden type is not on show to shop visitors. The read keeps the requested types minus the hidden ones; when none
 * were requested and some are hidden, the types on show. When nothing is hidden the request's own types stand unchanged, so the query is
 * exactly the one of before (no extra predicate). A request that names only hidden types simply finds nothing, never an error.
 *
 * @param requested the types the request filters by (empty: no type filter)
 * @param hidden the hidden types
 * @returns the types to filter by (empty: no restriction, only when nothing is hidden and none were requested), or `null` when nothing can
 *   match
 */
export function narrowTypes(requested: readonly ServiceType[], hidden: readonly ServiceType[]): ServiceType[] | null {
  if (hidden.length === 0) return [...requested];
  const types = requested.length === 0 ? typesOnShow(hidden) : requested.filter((type) => !hidden.includes(type));
  return types.length === 0 ? null : types;
}
