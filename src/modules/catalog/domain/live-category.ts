// The group of a live service (decision 082). Only an archived service may have no group (its group was deleted), so every reader of live
// services takes the group from here, and a broken invariant fails loudly instead of reading as "no group".

/**
 * The group (category) id of a live service.
 *
 * Why: decision 082: `services.category_id` is null only on an archived service whose group was deleted (`services_category_check`). Every
 * reader of live services needs the group (pricing rules, views, imports), so a null there is a bug to report, never a state to show.
 *
 * @param service a live service (its id names it in the error)
 * @returns the id of its group
 * @throws {Error} when the service has no group: an archived service was read as a live one
 */
export function liveCategoryId(service: { readonly id: number; readonly categoryId: number | null }): number {
  if (service.categoryId === null) {
    throw new Error(`Service ${service.id} has no group: only an archived service may lose its group (decision 082).`);
  }
  return service.categoryId;
}
