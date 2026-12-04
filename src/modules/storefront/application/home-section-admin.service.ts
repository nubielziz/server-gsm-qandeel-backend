// HomeSectionAdminService: the use cases of the console's home section routes (decision 089): list, create, change, delete, order, and the
// four picture routes of a section of kind `images`. The picture rules are PublicImages' and the banners' (decision 080); the rules of a
// section are domain/home-section.ts; the catalog's names and the shop's "on sale" test come through the catalog's public service.
import { Injectable } from '@nestjs/common';
import type { ParsedListQuery } from '../../../common/contract';
import { AppError } from '../../../common/errors';
import type { UploadedFile } from '../../../common/multipart';
import { DbService, type DbExecutor } from '../../../infra/db';
import { type ServiceBrief, type ServiceType, StorefrontServices } from '../../catalog';
import { AuditService, PUBLIC_MEDIA_PATH, PublicImages } from '../../platform';
import type { HomeSection, HomeSectionImage } from '../db/schema';
import { BANNER_MIN_SIDE } from '../domain/home-banner';
import {
  GROUP_MISSING,
  type SectionKind,
  type SectionRefusal,
  type SectionShape,
  type SectionSource,
  firstUnknownService,
  namesEveryIdOnce,
  pictureRefusal,
  planSection,
  serviceMissing,
} from '../domain/home-section';
import {
  type HomeSectionSort,
  countImages,
  countSections,
  deleteImage,
  deleteSection,
  findImage,
  findSection,
  insertImage,
  insertSection,
  listImages,
  listPicks,
  listSections,
  lockAllSections,
  lockImagesOf,
  lockSectionSet,
  replacePicks,
  updateImage,
  updateSection,
  writeImagePositions,
  writeSectionPositions,
} from '../infra/home-section.repository';
import { StorefrontShopSettings } from './storefront-policies';
import { StorefrontQuotes } from './storefront-quotes';

/** A picked service as the console reads it. */
export interface HomeSectionServiceView {
  readonly id: number;
  readonly name: string;
  readonly type: ServiceType;
  readonly categoryName: string;
  /** The shop can sell it now: listed, sellable, priced for the retail group, its type on show. */
  readonly onSale: boolean;
}

/** A picture of a section as the console reads it. */
export interface HomeSectionImageView {
  readonly id: number;
  readonly title: string;
  readonly linkUrl: string | null;
  readonly imageUrl: string;
  readonly imageWidth: number;
  readonly imageHeight: number;
}

/** A section as the console reads it. */
export interface HomeSectionView {
  readonly id: number;
  readonly title: string;
  readonly kind: SectionKind;
  readonly source: SectionSource | null;
  readonly categoryId: number | null;
  readonly categoryName: string | null;
  readonly serviceLimit: number | null;
  readonly isActive: boolean;
  readonly sort: number;
  /** The picks in the staff order; `[]` unless the source is `manual`. */
  readonly services: HomeSectionServiceView[];
  /** The pictures in the staff order; `[]` unless the kind is `images`. */
  readonly images: HomeSectionImageView[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The fields of `POST /admin/home-sections`. */
export interface CreateHomeSectionInput {
  readonly title: string;
  readonly kind: SectionKind;
  readonly source?: SectionSource | undefined;
  readonly categoryId?: number | undefined;
  readonly serviceLimit?: number | undefined;
  readonly serviceIds?: readonly number[] | undefined;
}

/** The fields `PATCH /admin/home-sections/:id` may change. */
export interface UpdateHomeSectionInput {
  readonly title?: string | undefined;
  readonly source?: SectionSource | undefined;
  readonly categoryId?: number | null | undefined;
  readonly serviceLimit?: number | undefined;
  readonly serviceIds?: readonly number[] | undefined;
  readonly isActive?: boolean | undefined;
}

/** The fields of `POST /admin/home-sections/:id/images`. */
export interface AddHomeSectionImageInput {
  readonly file: UploadedFile;
  readonly title: string;
  /** Already read by the contract: a valid link, or `null`/absent for none. */
  readonly linkUrl?: string | null | undefined;
}

/** The fields `PATCH /admin/home-sections/:id/images/:imageId` may change. */
export interface UpdateHomeSectionImageInput {
  readonly title?: string | undefined;
  readonly linkUrl?: string | null | undefined;
}

/** The most rows whose old and new positions are copied into an order's audit entry (the counts are always there). */
const AUDIT_DETAIL_LIMIT = 200;

const notFound = () => new AppError('NOT_FOUND', { detail: 'No section has this id.' });

const noPicture = () => new AppError('NOT_FOUND', { detail: 'No picture of this section has this id.' });

const refused = (refusal: SectionRefusal) =>
  new AppError('VALIDATION_FAILED', {
    detail: refusal.message,
    errors: [{ field: refusal.field, code: refusal.code, message: refusal.message }],
  });

const stale = (what: 'sections' | 'pictures') => {
  const message = `The ${what} changed meanwhile. Reload and try again.`;
  return new AppError('VALIDATION_FAILED', { detail: message, errors: [{ field: 'ids', code: 'stale', message }] });
};

const shapeOf = (section: HomeSection): SectionShape => ({
  title: section.title,
  kind: section.kind,
  source: section.source,
  categoryId: section.categoryId,
  serviceLimit: section.serviceLimit,
  isActive: section.isActive,
});

const sameIds = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/** What an audit entry says of a section: its columns, and its picks when there are some. */
const snapshot = (section: SectionShape, picks: readonly number[]) => ({
  title: section.title,
  kind: section.kind,
  source: section.source,
  categoryId: section.categoryId,
  serviceLimit: section.serviceLimit,
  isActive: section.isActive,
  ...(picks.length > 0 ? { serviceIds: [...picks] } : {}),
});

/**
 * Manages the sections of the shop's home page.
 *
 * Why: decision 089: staff build the part of the home page below the hero and the brand tiles from sections: a row of service cards
 * (picked, featured, best sellers, newest, or one group) or a row of promotion pictures. A new section is active and last; at most 12
 * exist. Creating, deleting and ordering take the set lock (`lockSectionSet`) so the limit, the position "last" and an order are judged on
 * a set nobody else changes; an order then locks the rows in id order. A section of kind `images` holds at most 6 pictures: a picture
 * write locks the section row first (the pictures' order then locks the pictures in id order). The picture is checked, cleaned and stored
 * first, outside the transaction (`PublicImages.store`); a removed picture or section leaves its file (content-addressed, it may be
 * shared). The names, types, groups and the "on sale" mark of the picked services come from the catalog's public service and the shop's own
 * quotes, so the console says exactly what the shop will show.
 *
 * Side effects: writes `home_sections`, `home_section_services`, `home_section_images`, `files` and `audit_logs` (entity `home_section`);
 * no cache key is touched (the public route is cached by the browser and the shop for 30 seconds).
 *
 * @see docs/decisions/089-home-sections.md
 */
@Injectable()
export class HomeSectionAdminService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly images: PublicImages,
    private readonly catalog: StorefrontServices,
    private readonly quotes: StorefrontQuotes,
    private readonly shop: StorefrontShopSettings,
  ) {}

  /**
   * Lists sections.
   *
   * @param query the parsed list request
   * @returns the page of sections and the exact total
   */
  async list(query: ParsedListQuery<HomeSectionSort>): Promise<{ rows: HomeSectionView[]; total: number }> {
    const { rows, total } = await listSections(this.db.db, query);
    return { rows: await this.views(this.db.db, rows), total };
  }

  /**
   * Creates a section at the end of the order.
   *
   * @param input the title, the kind and, for a `services` section, the source, group, limit and picks
   * @returns the new section (active, last)
   * @throws {AppError} `VALIDATION_FAILED` (422 on `title`: `too_many` with 12 sections; on `kind`, `source`, `categoryId`, `serviceLimit` or
   *   `serviceIds` for each rule of `planSection`, `not_found` when a group or a picked service does not exist)
   */
  async create(input: CreateHomeSectionInput): Promise<HomeSectionView> {
    return this.db.runInTransaction(async ({ tx }) => {
      await lockSectionSet(tx);
      const plan = planSection(undefined, input, await countSections(tx));
      if (!plan.ok) throw refused(plan);
      await this.checkReferences(tx, plan.section, input.categoryId, plan.serviceIds);
      const section = await insertSection(tx, { ...plan.section });
      const picks = plan.serviceIds ?? [];
      if (picks.length > 0) await replacePicks(tx, section.id, picks);
      await this.audit.record(tx, {
        action: 'created home section',
        entityType: 'home_section',
        entityId: section.id,
        entityLabel: section.title,
        after: snapshot(plan.section, picks),
      });
      return this.view(tx, section);
    });
  }

  /**
   * Changes a section, or switches it on or off.
   *
   * @param id the section id
   * @param changes the keys to change
   * @returns the updated section
   * @throws {AppError} `NOT_FOUND` (404); `VALIDATION_FAILED` (422) on the field `planSection` names, or `not_found` on `categoryId` or
   *   `serviceIds` for a group or a picked service that does not exist
   */
  async update(id: number, changes: UpdateHomeSectionInput): Promise<HomeSectionView> {
    return this.db.runInTransaction(async ({ tx }) => {
      const before = await findSection(tx, id, true);
      if (!before) throw notFound();
      const stored = shapeOf(before);
      const plan = planSection(stored, changes, 0);
      if (!plan.ok) throw refused(plan);
      const picksBefore = (await listPicks(tx, [id])).map((pick) => pick.serviceId);
      await this.checkReferences(tx, plan.section, changes.categoryId, plan.serviceIds);
      const next = plan.section;
      const picksChanged = plan.serviceIds !== undefined && !sameIds(plan.serviceIds, picksBefore);
      const edited =
        next.title !== stored.title ||
        next.source !== stored.source ||
        next.categoryId !== stored.categoryId ||
        next.serviceLimit !== stored.serviceLimit ||
        picksChanged;
      const switched = next.isActive !== stored.isActive;
      if (!edited && !switched) {
        // Only values the section already has were sent: nothing is written, so there is nothing to audit.
        this.audit.nothingChanged();
        return this.view(tx, before);
      }
      const section = await updateSection(tx, id, {
        title: next.title,
        source: next.source,
        categoryId: next.categoryId,
        serviceLimit: next.serviceLimit,
        isActive: next.isActive,
      });
      const picksAfter = picksChanged ? plan.serviceIds : picksBefore;
      if (picksChanged) await replacePicks(tx, id, picksAfter);
      if (edited) {
        await this.audit.record(tx, {
          action: 'edited home section',
          entityType: 'home_section',
          entityId: id,
          entityLabel: section.title,
          before: snapshot(stored, picksBefore),
          after: snapshot(next, picksAfter),
        });
      }
      if (switched) {
        await this.audit.record(tx, {
          action: section.isActive ? 'turned on home section' : 'turned off home section',
          entityType: 'home_section',
          entityId: id,
          entityLabel: section.title,
          before: { isActive: stored.isActive },
          after: { isActive: section.isActive },
        });
      }
      return this.view(tx, section);
    });
  }

  /**
   * Deletes a section with its picks and its picture rows.
   *
   * Why: the stored picture files stay (content-addressed; a later purge job may remove unreferenced files). The other sections keep their
   * positions: the order is by `sort` then `id`, so a gap changes nothing.
   *
   * @param id the section id
   * @throws {AppError} `NOT_FOUND` (404)
   */
  async remove(id: number): Promise<void> {
    await this.db.runInTransaction(async ({ tx }) => {
      await lockSectionSet(tx);
      const section = await findSection(tx, id, true);
      if (!section) throw notFound();
      const picks = (await listPicks(tx, [id])).map((pick) => pick.serviceId);
      const pictures = await countImages(tx, id);
      await deleteSection(tx, id);
      await this.audit.record(tx, {
        action: 'deleted home section',
        entityType: 'home_section',
        entityId: id,
        entityLabel: section.title,
        before: { ...snapshot(shapeOf(section), picks), pictures, sort: section.sort },
      });
    });
  }

  /**
   * Stores the order of all sections.
   *
   * Why: the console's drag and drop saves the whole order in one call, all or none, as one audit entry. The list must be exactly the
   * sections that exist: a section created or deleted since the console loaded makes it stale (`namesEveryIdOnce`).
   *
   * @param ids the ids of all sections in the wanted order
   * @returns how many sections changed position (positions become 1, 2, 3...; one already there is not written)
   * @throws {AppError} `VALIDATION_FAILED` (422 on `ids`, code `stale`)
   */
  async setOrder(ids: readonly number[]): Promise<{ updated: number }> {
    return this.db.runInTransaction(async ({ tx }) => {
      // The set lock first, then every row in id order: the rows read are the ones nobody can change until this transaction ends.
      await lockSectionSet(tx);
      const current = await lockAllSections(tx);
      if (
        !namesEveryIdOnce(
          current.map((section) => section.id),
          ids,
        )
      ) {
        throw stale('sections');
      }
      const wanted = ids.map((id, index) => ({ id, sort: index + 1 }));
      const changedIds = new Set(await writeSectionPositions(tx, wanted));
      const byId = new Map(current.map((section) => [section.id, section]));
      const changed = wanted.filter((item) => changedIds.has(item.id));
      const shown = changed.slice(0, AUDIT_DETAIL_LIMIT);
      // A title is not unique, so the id goes into the key.
      const keyOf = (id: number) => `${byId.get(id)!.title} (#${id})`;
      await this.audit.record(tx, {
        action: 'changed the order of',
        entityType: 'home_section',
        entityLabel: `${ids.length} home ${ids.length === 1 ? 'section' : 'sections'}`,
        before: {
          sections: ids.length,
          changed: changed.length,
          sorts: Object.fromEntries(shown.map((item) => [keyOf(item.id), byId.get(item.id)!.sort])),
        },
        after: {
          sections: ids.length,
          changed: changed.length,
          sorts: Object.fromEntries(shown.map((item) => [keyOf(item.id), item.sort])),
        },
      });
      return { updated: changed.length };
    });
  }

  /**
   * Adds a picture at the end of a section of kind `images`.
   *
   * @param id the section id
   * @param input the picture, its title and the optional link
   * @param staffId the staff member who uploads it (the owner of the `files` row)
   * @returns the whole section with its new picture
   * @throws {AppError} `NOT_FOUND` (404); `VALIDATION_FAILED` (422 on `file`: `wrong_kind` on a `services` section, `too_many` with 6
   *   pictures, or `empty`, `unsupported_type`, `corrupt`, `animated`, `too_small`, `too_large_dimensions`, `rotated`); `PAYLOAD_TOO_LARGE`
   *   (413: over 2 MiB); `UNAVAILABLE` (503: storage is down)
   */
  async addImage(id: number, input: AddHomeSectionImageInput, staffId: number): Promise<HomeSectionView> {
    // A refusal for a section that cannot take the picture stores no file; the check under the section's lock below is the one that holds.
    const known = await findSection(this.db.db, id);
    if (!known) throw notFound();
    const early = pictureRefusal(known.kind, await countImages(this.db.db, id));
    if (early) throw refused(early);
    const image = await this.images.store(this.db.db, {
      bytes: input.file.data,
      filename: input.file.filename,
      staffId,
      minSide: BANNER_MIN_SIDE,
    });
    return this.db.runInTransaction(async ({ tx }) => {
      const section = await findSection(tx, id, true);
      if (!section) throw notFound();
      const late = pictureRefusal(section.kind, await countImages(tx, id));
      if (late) throw refused(late);
      const picture = await insertImage(tx, {
        sectionId: id,
        imageFileId: image.fileId,
        imageWidth: image.width,
        imageHeight: image.height,
        title: input.title,
        linkUrl: input.linkUrl ?? null,
      });
      await this.audit.record(tx, {
        action: 'added picture to home section',
        entityType: 'home_section',
        entityId: id,
        entityLabel: section.title,
        after: {
          picture: picture.id,
          title: picture.title,
          linkUrl: picture.linkUrl,
          image: image.name,
          width: image.width,
          height: image.height,
          size: image.size,
        },
      });
      return this.view(tx, section);
    });
  }

  /**
   * Changes the title or link of a picture of a section.
   *
   * @param id the section id
   * @param imageId the picture id
   * @param changes the keys to change
   * @returns the whole section
   * @throws {AppError} `NOT_FOUND` (404: no such section, not of kind `images`, or no such picture in it)
   */
  async updateImage(id: number, imageId: number, changes: UpdateHomeSectionImageInput): Promise<HomeSectionView> {
    return this.db.runInTransaction(async ({ tx }) => {
      const section = await this.lockPictureSection(tx, id);
      const before = await findImage(tx, id, imageId, true);
      if (!before) throw noPicture();
      const edited =
        (changes.title !== undefined && changes.title !== before.title) ||
        (changes.linkUrl !== undefined && changes.linkUrl !== before.linkUrl);
      if (!edited) {
        // Only values the picture already has were sent: nothing is written, so there is nothing to audit.
        this.audit.nothingChanged();
        return this.view(tx, section);
      }
      const picture = await updateImage(tx, imageId, {
        ...(changes.title === undefined ? {} : { title: changes.title }),
        ...(changes.linkUrl === undefined ? {} : { linkUrl: changes.linkUrl }),
      });
      await this.audit.record(tx, {
        action: 'edited picture of home section',
        entityType: 'home_section',
        entityId: id,
        entityLabel: section.title,
        before: { picture: imageId, title: before.title, linkUrl: before.linkUrl },
        after: { picture: imageId, title: picture.title, linkUrl: picture.linkUrl },
      });
      return this.view(tx, section);
    });
  }

  /**
   * Removes a picture from a section.
   *
   * Why: the stored file stays (content-addressed, it may be shared). The other pictures keep their positions: the order is by `sort`
   * then `id`, so a gap changes nothing.
   *
   * @param id the section id
   * @param imageId the picture id
   * @throws {AppError} `NOT_FOUND` (404: no such section, not of kind `images`, or no such picture in it)
   */
  async removeImage(id: number, imageId: number): Promise<void> {
    await this.db.runInTransaction(async ({ tx }) => {
      const section = await this.lockPictureSection(tx, id);
      const picture = await findImage(tx, id, imageId, true);
      if (!picture) throw noPicture();
      await deleteImage(tx, imageId);
      await this.audit.record(tx, {
        action: 'removed picture from home section',
        entityType: 'home_section',
        entityId: id,
        entityLabel: section.title,
        before: {
          picture: imageId,
          title: picture.title,
          linkUrl: picture.linkUrl,
          image: await this.imageNameOf(tx, picture.imageFileId),
          sort: picture.sort,
        },
      });
    });
  }

  /**
   * Stores the order of all pictures of a section.
   *
   * Why: as the sections' order (all or none, one audit entry, `stale` when the set changed meanwhile). The section row is locked first,
   * then its pictures in id order, so two saves never interleave and an upload to the section waits for it.
   *
   * @param id the section id
   * @param ids the ids of all its pictures in the wanted order
   * @returns how many pictures changed position
   * @throws {AppError} `NOT_FOUND` (404: no such section, or not of kind `images`); `VALIDATION_FAILED` (422 on `ids`, code `stale`)
   */
  async setImageOrder(id: number, ids: readonly number[]): Promise<{ updated: number }> {
    return this.db.runInTransaction(async ({ tx }) => {
      const section = await this.lockPictureSection(tx, id);
      const current = await lockImagesOf(tx, id);
      if (
        !namesEveryIdOnce(
          current.map((picture) => picture.id),
          ids,
        )
      ) {
        throw stale('pictures');
      }
      const wanted = ids.map((pictureId, index) => ({ id: pictureId, sort: index + 1 }));
      const changedIds = new Set(await writeImagePositions(tx, wanted));
      const byId = new Map(current.map((picture) => [picture.id, picture]));
      const changed = wanted.filter((item) => changedIds.has(item.id));
      const shown = changed.slice(0, AUDIT_DETAIL_LIMIT);
      const keyOf = (pictureId: number) => `${byId.get(pictureId)!.title} (#${pictureId})`;
      await this.audit.record(tx, {
        action: 'changed the order of the pictures of home section',
        entityType: 'home_section',
        entityId: id,
        entityLabel: section.title,
        before: {
          pictures: ids.length,
          changed: changed.length,
          sorts: Object.fromEntries(shown.map((item) => [keyOf(item.id), byId.get(item.id)!.sort])),
        },
        after: {
          pictures: ids.length,
          changed: changed.length,
          sorts: Object.fromEntries(shown.map((item) => [keyOf(item.id), item.sort])),
        },
      });
      return { updated: changed.length };
    });
  }

  /** Locks a section row and requires it to be of kind `images`: the picture routes answer `404` on any other section. */
  private async lockPictureSection(tx: DbExecutor, id: number): Promise<HomeSection> {
    const section = await findSection(tx, id, true);
    if (section?.kind !== 'images') throw notFound();
    return section;
  }

  /**
   * Checks what the pure rules cannot: that the group and every picked service exist (and no picked service is archived).
   *
   * Side effects: reads the catalog.
   */
  private async checkReferences(
    db: DbExecutor,
    section: SectionShape,
    sentCategoryId: number | null | undefined,
    serviceIds: readonly number[] | undefined,
  ): Promise<void> {
    if (sentCategoryId !== undefined && sentCategoryId !== null && section.source === 'category') {
      if (!(await this.catalog.categoryNames(db, [sentCategoryId])).has(sentCategoryId)) throw refused(GROUP_MISSING);
    }
    if (serviceIds !== undefined && serviceIds.length > 0) {
      const briefs = await this.catalog.briefs(db, serviceIds);
      const known = new Set([...briefs.values()].filter((brief) => !brief.archived).map((brief) => brief.id));
      const missing = firstUnknownService(serviceIds, known);
      if (missing !== undefined) throw refused(serviceMissing(missing));
    }
  }

  /** One section as the console reads it. */
  private async view(db: DbExecutor, section: HomeSection): Promise<HomeSectionView> {
    return (await this.views(db, [section]))[0]!;
  }

  /**
   * Turns section rows into what the console reads, with a fixed number of queries whatever the number of sections: the picks, the
   * pictures and their paths, the services' catalog names, the groups' names and the services that are on sale.
   */
  private async views(db: DbExecutor, sections: readonly HomeSection[]): Promise<HomeSectionView[]> {
    if (sections.length === 0) return [];
    const ids = sections.map((section) => section.id);
    const manualIds = sections.filter((section) => section.source === 'manual').map((section) => section.id);
    const [picks, pictures, retailGroupId, settings] = await Promise.all([
      listPicks(db, manualIds),
      listImages(db, ids),
      this.quotes.retailGroupId(db),
      this.shop.read(),
    ]);
    const pickedIds = [...new Set(picks.map((pick) => pick.serviceId))];
    const categoryIds = sections.flatMap((section) => (section.categoryId === null ? [] : [section.categoryId]));
    const [briefs, categories, urls, onSale] = await Promise.all([
      this.catalog.briefs(db, pickedIds),
      this.catalog.categoryNames(db, categoryIds),
      this.images.urlsOf(
        db,
        pictures.map((picture) => picture.imageFileId),
      ),
      retailGroupId === undefined || pickedIds.length === 0
        ? Promise.resolve(new Set<number>())
        : this.quotes.onSale(db, pickedIds, retailGroupId),
    ]);
    const serviceView = (brief: ServiceBrief): HomeSectionServiceView => ({
      id: brief.id,
      name: brief.name,
      type: brief.type,
      categoryName: brief.categoryName,
      onSale: onSale.has(brief.id) && !settings.hiddenServiceTypes.includes(brief.type),
    });
    const imageView = (picture: HomeSectionImage): HomeSectionImageView => ({
      id: picture.id,
      title: picture.title,
      linkUrl: picture.linkUrl,
      imageUrl: urls.get(picture.imageFileId) ?? '',
      imageWidth: picture.imageWidth,
      imageHeight: picture.imageHeight,
    });
    return sections.map((section) => ({
      id: section.id,
      title: section.title,
      kind: section.kind,
      source: section.source,
      categoryId: section.categoryId,
      categoryName: section.categoryId === null ? null : (categories.get(section.categoryId) ?? null),
      serviceLimit: section.serviceLimit,
      isActive: section.isActive,
      sort: section.sort,
      // A service the catalog archived is a deleted one for staff (decision 082: delete archives it when anything refers to it, a shop page
      // always does), so its pick is not shown; the next save of the picks drops the stored row (`update` compares with every stored pick).
      services: picks
        .filter((pick) => pick.sectionId === section.id && briefs.get(pick.serviceId)?.archived === false)
        .map((pick) => serviceView(briefs.get(pick.serviceId)!)),
      images: pictures.filter((picture) => picture.sectionId === section.id).map(imageView),
      createdAt: section.createdAt.toISOString(),
      updatedAt: section.updatedAt.toISOString(),
    }));
  }

  /** The `<sha256>.<ext>` name of a stored picture, for the audit log; `null` when it has none. */
  private async imageNameOf(db: DbExecutor, fileId: number): Promise<string | null> {
    const url = (await this.images.urlsOf(db, [fileId])).get(fileId);
    return url === undefined ? null : url.slice(PUBLIC_MEDIA_PATH.length);
  }
}
