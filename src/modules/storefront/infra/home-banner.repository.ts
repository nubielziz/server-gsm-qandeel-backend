// Drizzle queries on `home_banners` (the storefront module's own table): the console list and reads, the writes, the locks that keep
// the count and the order consistent, and the active banners the public route serves.
import { asc, eq, sql } from 'drizzle-orm';
import type { ParsedListQuery } from '../../../common/contract';
import { type DbExecutor, type ListColumns, listOrderBy, listWhere } from '../../../infra/db';
import { type HomeBanner, type NewHomeBanner, homeBanners } from '../db/schema';

const COLUMNS: ListColumns = {
  id: homeBanners.id,
  sort: homeBanners.sort,
  title: homeBanners.title,
  isActive: homeBanners.isActive,
  createdAt: homeBanners.createdAt,
};

/** The sorts the console list accepts. */
export type HomeBannerSort = 'sort' | 'title' | 'isActive' | 'createdAt' | 'id';

/** The name of the advisory lock that serialises the writes that change which banners exist or where they stand. */
const BANNER_SET_LOCK = 'home-banners';

/**
 * Lists banners for `GET /admin/home-banners`.
 *
 * @param db the database or a transaction
 * @param query the parsed list request
 * @returns the page of rows and the exact total
 */
export async function listBanners(
  db: DbExecutor,
  query: ParsedListQuery<string, unknown>,
): Promise<{ rows: HomeBanner[]; total: number }> {
  const where = listWhere(query, COLUMNS);
  const [rows, [count]] = await Promise.all([
    db
      .select()
      .from(homeBanners)
      .where(where)
      .orderBy(...listOrderBy(query.sort, COLUMNS, homeBanners.id))
      .limit(query.range.limit)
      .offset(query.range.start),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(homeBanners)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/**
 * Finds a banner, optionally locking it for the rest of the transaction.
 *
 * @param db the database or a transaction
 * @param id the banner id
 * @param lock `true` takes `FOR UPDATE`
 * @returns the banner, or `undefined`
 */
export async function findBanner(db: DbExecutor, id: number, lock = false): Promise<HomeBanner | undefined> {
  const query = db.select().from(homeBanners).where(eq(homeBanners.id, id)).limit(1);
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

/**
 * Counts the banners.
 *
 * @param db the database or a transaction
 * @returns how many banners exist, active or not
 */
export async function countBanners(db: DbExecutor): Promise<number> {
  const [row] = await db.select({ total: sql<number>`count(*)::int` }).from(homeBanners);
  return row?.total ?? 0;
}

/**
 * Takes the lock that serialises the creation, the deletion and the ordering of banners.
 *
 * Why: decision 080. The limit of 12 and the position "last" are judged on the set of rows, which a row lock cannot cover (two
 * creations see the same count and the same largest position). Lock order: this lock first, then the rows in id order
 * ({@link lockAllBanners}); a write of one banner (change, new picture) takes only its row.
 *
 * Side effects: `pg_advisory_xact_lock`, released at commit or rollback.
 *
 * @param db the caller's transaction
 */
export async function lockBannerSet(db: DbExecutor): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${BANNER_SET_LOCK}, 0))`);
}

/**
 * Locks every banner `FOR UPDATE`, in id order, and reads it.
 *
 * Why: decision 080: a new order is judged and written from rows nobody can change until the transaction ends; the id order keeps two
 * saves from deadlocking.
 *
 * @param db the caller's transaction (it holds {@link lockBannerSet})
 * @returns all banners by id
 */
export async function lockAllBanners(db: DbExecutor): Promise<HomeBanner[]> {
  return db.select().from(homeBanners).orderBy(asc(homeBanners.id)).for('update');
}

/**
 * Inserts a banner at the end of the order.
 *
 * Why: a new banner goes last (`sort` = the largest plus one); the caller holds {@link lockBannerSet}, so two creations never take
 * the same position.
 *
 * @param db the caller's transaction
 * @param values the new row without `sort`
 * @returns the stored row
 */
export async function insertBanner(db: DbExecutor, values: Omit<NewHomeBanner, 'sort'>): Promise<HomeBanner> {
  const [row] = await db
    .insert(homeBanners)
    .values({ ...values, sort: sql`(select coalesce(max(${homeBanners.sort}), 0) + 1 from ${homeBanners})` })
    .returning();
  return row!;
}

/**
 * Updates a banner.
 *
 * @param db the caller's transaction
 * @param id the banner id
 * @param changes the columns to set
 * @returns the updated row
 */
export async function updateBanner(db: DbExecutor, id: number, changes: Partial<NewHomeBanner>): Promise<HomeBanner> {
  const [row] = await db.update(homeBanners).set(changes).where(eq(homeBanners.id, id)).returning();
  return row!;
}

/**
 * Deletes a banner.
 *
 * @param db the caller's transaction
 * @param id the banner id
 */
export async function deleteBanner(db: DbExecutor, id: number): Promise<void> {
  await db.delete(homeBanners).where(eq(homeBanners.id, id));
}

/**
 * Writes the positions of banners that changed, in one statement.
 *
 * @param db the caller's transaction (the banners are locked)
 * @param items the banners and their new position
 * @returns the ids of the banners whose position changed (a banner already at its position is left alone), ascending
 */
export async function writeBannerPositions(
  db: DbExecutor,
  items: ReadonlyArray<{ readonly id: number; readonly sort: number }>,
): Promise<number[]> {
  if (items.length === 0) return [];
  const result = await db.execute<{ id: string }>(sql`
    update ${homeBanners} as target
    set sort = changed.sort, updated_at = now()
    from (values ${sql.join(
      items.map((item) => sql`(${item.id}::bigint, ${item.sort}::integer)`),
      sql`, `,
    )}) as changed(id, sort)
    where target.id = changed.id and target.sort is distinct from changed.sort
    returning target.id`);
  return result.rows.map((row) => Number(row.id)).sort((a, b) => a - b);
}

/**
 * Lists the active banners for the public route.
 *
 * @param db the database or a transaction
 * @returns the active banners in the staff order (`sort`, then `id`)
 */
export async function listActiveBanners(db: DbExecutor): Promise<HomeBanner[]> {
  return db
    .select()
    .from(homeBanners)
    .where(eq(homeBanners.isActive, true))
    .orderBy(asc(homeBanners.sort), asc(homeBanners.id));
}
