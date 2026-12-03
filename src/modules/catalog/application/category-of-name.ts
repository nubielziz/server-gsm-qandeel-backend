// The category of a type and a name (catalog module): found ignoring case, or made. The supplier import (plan 31 section 3.5) and the move of
// services back to their supplier's kind (decision 085) both look categories up this way.
import { sql } from 'drizzle-orm';
import type { DbExecutor } from '../../../infra/db';
import { type ServiceType, serviceCategories } from '../db/schema';
import { insertCategoryRow, nextCategorySort } from '../infra/category.repository';

/** Who sees a category made by {@link categoryOfName}, and whether it is switched on. */
export interface CategoryVisibility {
  /** The merchant groups that see it; empty: every group. */
  readonly allowedGroupIds: number[];
  readonly isActive: boolean;
}

/** A new category is seen by every group and switched on, unless the caller says otherwise. */
const OPEN: CategoryVisibility = { allowedGroupIds: [], isActive: true };

/**
 * Finds the category of a type with a name, ignoring letter case.
 *
 * Why: `service_categories_name_uq` makes a name unique within its type ignoring case, so at most one row answers.
 *
 * @param tx the database or a transaction
 * @param type the service type
 * @param name the name
 * @returns the category id, or `undefined` when none has the name
 */
export async function findCategoryOfName(tx: DbExecutor, type: ServiceType, name: string): Promise<number | undefined> {
  const [found] = await tx
    .select({ id: serviceCategories.id })
    .from(serviceCategories)
    .where(sql`${serviceCategories.type} = ${type} and lower(${serviceCategories.name}) = lower(${name})`)
    .limit(1);
  return found?.id;
}

/**
 * The category of a type with a name (ignoring case), made when it does not exist, last in the order of categories.
 *
 * Why: plan 31 section 3.5 (the import makes a supplier's group when no category has its name) and decision 085 (the move back to the
 * supplier's kind makes the `imei` group of the same name, with the old group's switch and allowed ranks, so the merchants who see a
 * moved service stay the same).
 *
 * Side effects: may insert one `service_categories` row.
 *
 * @param tx the transaction
 * @param type the service type
 * @param name the name
 * @param visibility who sees a new category and whether it is on (default: everyone, on)
 * @returns the category id and whether it was made
 */
export async function categoryOfName(
  tx: DbExecutor,
  type: ServiceType,
  name: string,
  visibility: CategoryVisibility = OPEN,
): Promise<{ id: number; created: boolean }> {
  const found = await findCategoryOfName(tx, type, name);
  if (found !== undefined) return { id: found, created: false };
  const created = await insertCategoryRow(tx, {
    name,
    type,
    allowedGroupIds: [...visibility.allowedGroupIds],
    sort: await nextCategorySort(tx),
    isActive: visibility.isActive,
  });
  return { id: created.id, created: true };
}
