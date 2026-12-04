// Drizzle queries on `home_sections`, `home_section_services` and `home_section_images` (the storefront module's own tables): the console
// list and reads, the writes, the locks that keep the count, the order and the picture count consistent, and the active sections the
// public route serves.
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { ParsedListQuery } from '../../../common/contract';
import { type DbExecutor, type ListColumns, listOrderBy, listWhere } from '../../../infra/db';
import {
  type HomeSection,
  type HomeSectionImage,
  type HomeSectionService,
  type NewHomeSection,
  type NewHomeSectionImage,
  homeSectionImages,
  homeSectionServices,
  homeSections,
} from '../db/schema';
import { MAX_HOME_SECTIONS } from '../domain/home-section';

const COLUMNS: ListColumns = {
  id: homeSections.id,
  sort: homeSections.sort,
  isActive: homeSections.isActive,
};

/** The sorts the console list accepts. */
export type HomeSectionSort = 'sort' | 'id';

/** The name of the advisory lock that serialises the writes that change which sections exist or where they stand. */
const SECTION_SET_LOCK = 'home-sections';

/**
 * Lists sections for `GET /admin/home-sections`.
 *
 * @param db the database or a transaction
 * @param query the parsed list request
 * @returns the page of rows and the exact total
 */
export async function listSections(
  db: DbExecutor,
  query: ParsedListQuery<string, unknown>,
): Promise<{ rows: HomeSection[]; total: number }> {
  const where = listWhere(query, COLUMNS);
  const [rows, [count]] = await Promise.all([
    db
      .select()
      .from(homeSections)
      .where(where)
      .orderBy(...listOrderBy(query.sort, COLUMNS, homeSections.id))
      .limit(query.range.limit)
      .offset(query.range.start),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(homeSections)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/**
 * Finds a section, optionally locking it for the rest of the transaction.
 *
 * @param db the database or a transaction
 * @param id the section id
 * @param lock `true` takes `FOR UPDATE`
 * @returns the section, or `undefined`
 */
export async function findSection(db: DbExecutor, id: number, lock = false): Promise<HomeSection | undefined> {
  const query = db.select().from(homeSections).where(eq(homeSections.id, id)).limit(1);
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

/**
 * Counts the sections.
 *
 * @param db the database or a transaction
 * @returns how many sections exist, active or not
 */
export async function countSections(db: DbExecutor): Promise<number> {
  const [row] = await db.select({ total: sql<number>`count(*)::int` }).from(homeSections);
  return row?.total ?? 0;
}

/**
 * Takes the lock that serialises the creation, the deletion and the ordering of sections.
 *
 * Why: decision 089, as the banners' (decision 080). The limit of 12 and the position "last" are judged on the set of rows, which a row
 * lock cannot cover. Lock order: this lock first, then the rows in id order ({@link lockAllSections}); a write of one section (change,
 * picture) takes only its row.
 *
 * Side effects: `pg_advisory_xact_lock`, released at commit or rollback.
 *
 * @param db the caller's transaction
 */
export async function lockSectionSet(db: DbExecutor): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${SECTION_SET_LOCK}, 0))`);
}

/**
 * Locks every section `FOR UPDATE`, in id order, and reads it.
 *
 * Why: decision 089: a new order is judged and written from rows nobody can change until the transaction ends; the id order keeps two
 * saves from deadlocking.
 *
 * @param db the caller's transaction (it holds {@link lockSectionSet})
 * @returns all sections by id
 */
export async function lockAllSections(db: DbExecutor): Promise<HomeSection[]> {
  return db.select().from(homeSections).orderBy(asc(homeSections.id)).for('update');
}

/**
 * Inserts a section at the end of the order.
 *
 * Why: a new section goes last (`sort` = the largest plus one); the caller holds {@link lockSectionSet}, so two creations never take the
 * same position.
 *
 * @param db the caller's transaction
 * @param values the new row without `sort`
 * @returns the stored row
 */
export async function insertSection(db: DbExecutor, values: Omit<NewHomeSection, 'sort'>): Promise<HomeSection> {
  const [row] = await db
    .insert(homeSections)
    .values({ ...values, sort: sql`(select coalesce(max(${homeSections.sort}), 0) + 1 from ${homeSections})` })
    .returning();
  return row!;
}

/**
 * Updates a section.
 *
 * @param db the caller's transaction
 * @param id the section id
 * @param changes the columns to set
 * @returns the updated row
 */
export async function updateSection(
  db: DbExecutor,
  id: number,
  changes: Partial<NewHomeSection>,
): Promise<HomeSection> {
  const [row] = await db.update(homeSections).set(changes).where(eq(homeSections.id, id)).returning();
  return row!;
}

/**
 * Deletes a section; its picks and its picture rows go with it (`ON DELETE CASCADE`).
 *
 * @param db the caller's transaction
 * @param id the section id
 */
export async function deleteSection(db: DbExecutor, id: number): Promise<void> {
  await db.delete(homeSections).where(eq(homeSections.id, id));
}

/**
 * Writes the positions of sections that changed, in one statement.
 *
 * @param db the caller's transaction (the sections are locked)
 * @param items the sections and their new position
 * @returns the ids of the sections whose position changed (a section already at its position is left alone), ascending
 */
export async function writeSectionPositions(
  db: DbExecutor,
  items: ReadonlyArray<{ readonly id: number; readonly sort: number }>,
): Promise<number[]> {
  if (items.length === 0) return [];
  const result = await db.execute<{ id: string }>(sql`
    update ${homeSections} as target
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
 * Lists the active sections for the public route.
 *
 * @param db the database or a transaction
 * @returns the active sections in the staff order (`sort`, then `id`), at most {@link MAX_HOME_SECTIONS}
 */
export async function listActiveSections(db: DbExecutor): Promise<HomeSection[]> {
  return db
    .select()
    .from(homeSections)
    .where(eq(homeSections.isActive, true))
    .orderBy(asc(homeSections.sort), asc(homeSections.id))
    .limit(MAX_HOME_SECTIONS);
}

/**
 * Reads the picks of some sections.
 *
 * @param db the database or a transaction
 * @param sectionIds the sections
 * @returns the picks of all of them, by section, then position, then service id
 */
export async function listPicks(db: DbExecutor, sectionIds: readonly number[]): Promise<HomeSectionService[]> {
  if (sectionIds.length === 0) return [];
  return db
    .select()
    .from(homeSectionServices)
    .where(inArray(homeSectionServices.sectionId, [...sectionIds]))
    .orderBy(asc(homeSectionServices.sectionId), asc(homeSectionServices.sort), asc(homeSectionServices.serviceId));
}

/**
 * Replaces the whole list of picks of a section.
 *
 * Why: decision 089: `serviceIds` replaces the list in the order sent; the positions become 1, 2, 3.... The caller holds the section row
 * (`FOR UPDATE`), so two replacements of one section never interleave.
 *
 * @param db the caller's transaction
 * @param sectionId the section
 * @param serviceIds the picked services in the wanted order (no repeats; the caller checked they exist)
 */
export async function replacePicks(db: DbExecutor, sectionId: number, serviceIds: readonly number[]): Promise<void> {
  await db.delete(homeSectionServices).where(eq(homeSectionServices.sectionId, sectionId));
  if (serviceIds.length === 0) return;
  await db
    .insert(homeSectionServices)
    .values(serviceIds.map((serviceId, index) => ({ sectionId, serviceId, sort: index + 1 })));
}

/**
 * Reads the pictures of some sections.
 *
 * @param db the database or a transaction
 * @param sectionIds the sections
 * @returns the pictures of all of them, by section, then position, then id
 */
export async function listImages(db: DbExecutor, sectionIds: readonly number[]): Promise<HomeSectionImage[]> {
  if (sectionIds.length === 0) return [];
  return db
    .select()
    .from(homeSectionImages)
    .where(inArray(homeSectionImages.sectionId, [...sectionIds]))
    .orderBy(asc(homeSectionImages.sectionId), asc(homeSectionImages.sort), asc(homeSectionImages.id));
}

/**
 * Finds a picture of a section, optionally locking it.
 *
 * @param db the database or a transaction
 * @param sectionId the section the picture must belong to
 * @param imageId the picture id
 * @param lock `true` takes `FOR UPDATE`
 * @returns the picture, or `undefined` (also when it belongs to another section)
 */
export async function findImage(
  db: DbExecutor,
  sectionId: number,
  imageId: number,
  lock = false,
): Promise<HomeSectionImage | undefined> {
  const query = db
    .select()
    .from(homeSectionImages)
    .where(and(eq(homeSectionImages.id, imageId), eq(homeSectionImages.sectionId, sectionId)))
    .limit(1);
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

/**
 * Counts the pictures of a section.
 *
 * @param db the database or a transaction
 * @param sectionId the section
 * @returns how many pictures it holds
 */
export async function countImages(db: DbExecutor, sectionId: number): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(homeSectionImages)
    .where(eq(homeSectionImages.sectionId, sectionId));
  return row?.total ?? 0;
}

/**
 * Locks every picture of a section `FOR UPDATE`, in id order, and reads it.
 *
 * Why: decision 089: a new picture order is judged and written from rows nobody can change until the transaction ends; the caller holds
 * the section row first, then these in id order.
 *
 * @param db the caller's transaction (it holds the section row)
 * @param sectionId the section
 * @returns its pictures by id
 */
export async function lockImagesOf(db: DbExecutor, sectionId: number): Promise<HomeSectionImage[]> {
  return db
    .select()
    .from(homeSectionImages)
    .where(eq(homeSectionImages.sectionId, sectionId))
    .orderBy(asc(homeSectionImages.id))
    .for('update');
}

/**
 * Inserts a picture at the end of its section.
 *
 * Why: a new picture goes last (`sort` = the largest in the section plus one); the caller holds the section row, so two uploads to one
 * section never take the same position.
 *
 * @param db the caller's transaction
 * @param values the new row without `sort`
 * @returns the stored row
 */
export async function insertImage(
  db: DbExecutor,
  values: Omit<NewHomeSectionImage, 'sort'>,
): Promise<HomeSectionImage> {
  const [row] = await db
    .insert(homeSectionImages)
    .values({
      ...values,
      sort: sql`(select coalesce(max(${homeSectionImages.sort}), 0) + 1 from ${homeSectionImages} where ${homeSectionImages.sectionId} = ${values.sectionId})`,
    })
    .returning();
  return row!;
}

/**
 * Updates a picture.
 *
 * @param db the caller's transaction
 * @param id the picture id
 * @param changes the columns to set
 * @returns the updated row
 */
export async function updateImage(
  db: DbExecutor,
  id: number,
  changes: Partial<NewHomeSectionImage>,
): Promise<HomeSectionImage> {
  const [row] = await db.update(homeSectionImages).set(changes).where(eq(homeSectionImages.id, id)).returning();
  return row!;
}

/**
 * Deletes a picture row (its stored file stays).
 *
 * @param db the caller's transaction
 * @param id the picture id
 */
export async function deleteImage(db: DbExecutor, id: number): Promise<void> {
  await db.delete(homeSectionImages).where(eq(homeSectionImages.id, id));
}

/**
 * Writes the positions of pictures that changed, in one statement.
 *
 * @param db the caller's transaction (the pictures are locked)
 * @param items the pictures and their new position
 * @returns the ids of the pictures whose position changed (one already at its position is left alone), ascending
 */
export async function writeImagePositions(
  db: DbExecutor,
  items: ReadonlyArray<{ readonly id: number; readonly sort: number }>,
): Promise<number[]> {
  if (items.length === 0) return [];
  const result = await db.execute<{ id: string }>(sql`
    update ${homeSectionImages} as target
    set sort = changed.sort, updated_at = now()
    from (values ${sql.join(
      items.map((item) => sql`(${item.id}::bigint, ${item.sort}::integer)`),
      sql`, `,
    )}) as changed(id, sort)
    where target.id = changed.id and target.sort is distinct from changed.sort
    returning target.id`);
  return result.rows.map((row) => Number(row.id)).sort((a, b) => a - b);
}
