// HomeBannerAdminService: the use cases of the console's home banner routes (decision 080): list, create with a picture, change, replace
// the picture, delete and order. The picture rules are PublicImages'; the link rule is domain/home-banner.ts.
import { Injectable } from '@nestjs/common';
import type { ParsedListQuery } from '../../../common/contract';
import { AppError } from '../../../common/errors';
import type { UploadedFile } from '../../../common/multipart';
import { DbService, type DbExecutor } from '../../../infra/db';
import { AuditService, PUBLIC_MEDIA_PATH, PublicImages } from '../../platform';
import type { HomeBanner } from '../db/schema';
import { BANNER_MIN_SIDE, MAX_HOME_BANNERS, namesEveryBannerOnce } from '../domain/home-banner';
import {
  type HomeBannerSort,
  countBanners,
  deleteBanner,
  findBanner,
  insertBanner,
  listBanners,
  lockAllBanners,
  lockBannerSet,
  updateBanner,
  writeBannerPositions,
} from '../infra/home-banner.repository';

/** A banner as the console reads it. */
export interface HomeBannerView {
  readonly id: number;
  readonly title: string;
  readonly linkUrl: string | null;
  readonly imageUrl: string;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly isActive: boolean;
  readonly sort: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The fields of `POST /admin/home-banners` besides the picture. */
export interface CreateHomeBannerInput {
  readonly file: UploadedFile;
  readonly title: string;
  /** Already read by the contract: a valid link, or `null`/absent for none. */
  readonly linkUrl?: string | null | undefined;
}

/** The fields `PATCH /admin/home-banners/:id` may change. */
export interface UpdateHomeBannerInput {
  readonly title?: string | undefined;
  readonly linkUrl?: string | null | undefined;
  readonly isActive?: boolean | undefined;
}

/** The most banners whose old and new positions are copied into the audit entry (the counts are always there). */
const AUDIT_DETAIL_LIMIT = 200;

const notFound = () => new AppError('NOT_FOUND', { detail: 'No banner has this id.' });

const tooMany = () => {
  const message = `The home page already has ${MAX_HOME_BANNERS} banners. Delete one first.`;
  return new AppError('VALIDATION_FAILED', { detail: message, errors: [{ field: 'file', code: 'too_many', message }] });
};

const stale = () => {
  const message = 'The banners changed meanwhile. Reload and try again.';
  return new AppError('VALIDATION_FAILED', { detail: message, errors: [{ field: 'ids', code: 'stale', message }] });
};

/**
 * Turns a banner row into what the console reads.
 *
 * @param banner the stored banner
 * @param imageUrl the public path of its picture
 * @returns the wire row
 */
export function toHomeBannerView(banner: HomeBanner, imageUrl: string): HomeBannerView {
  return {
    id: banner.id,
    title: banner.title,
    linkUrl: banner.linkUrl,
    imageUrl,
    imageWidth: banner.imageWidth,
    imageHeight: banner.imageHeight,
    isActive: banner.isActive,
    sort: banner.sort,
    createdAt: banner.createdAt.toISOString(),
    updatedAt: banner.updatedAt.toISOString(),
  };
}

const snapshot = (banner: HomeBanner) => ({ title: banner.title, linkUrl: banner.linkUrl, isActive: banner.isActive });

/**
 * Manages the banners of the home page's hero slider.
 *
 * Why: decision 080: the owner wants the pictures that slide in the shop's hero uploaded from the console. A new banner is active and
 * last; at most 12 exist. The picture is checked, cleaned and stored first, outside the transaction (`PublicImages.store`: object, then
 * the `files` row); a replaced or deleted banner leaves its file (content-addressed, it may be shared). Creating, deleting and ordering
 * take the set lock (`lockBannerSet`) so the limit, the position "last" and an order are judged on a set nobody else changes; an order
 * then locks the rows in id order.
 *
 * Side effects: writes `home_banners`, `files` and `audit_logs` (entity `home_banner`); no cache key is touched (the public route is
 * cached by the browser and the shop for 30 seconds).
 *
 * @see docs/decisions/080-home-banners.md
 */
@Injectable()
export class HomeBannerAdminService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly images: PublicImages,
  ) {}

  /**
   * Lists banners.
   *
   * @param query the parsed list request
   * @returns the page of banners and the exact total
   */
  async list(query: ParsedListQuery<HomeBannerSort>): Promise<{ rows: HomeBannerView[]; total: number }> {
    const { rows, total } = await listBanners(this.db.db, query);
    const urls = await this.images.urlsOf(
      this.db.db,
      rows.map((row) => row.imageFileId),
    );
    return { rows: rows.map((row) => toHomeBannerView(row, urls.get(row.imageFileId) ?? '')), total };
  }

  /**
   * Creates a banner at the end of the order, with its picture.
   *
   * @param input the picture, the title and the optional link
   * @param staffId the staff member who uploads it (the owner of the `files` row)
   * @returns the new banner (active, last)
   * @throws {AppError} `VALIDATION_FAILED` (422 on `file`: `too_many` with 12 banners, or `empty`, `unsupported_type`, `corrupt`, `animated`,
   *   `too_small`, `too_large_dimensions`, `rotated`); `PAYLOAD_TOO_LARGE` (413: over 2 MiB); `UNAVAILABLE` (503: storage is down)
   */
  async create(input: CreateHomeBannerInput, staffId: number): Promise<HomeBannerView> {
    // A refusal for a full home page stores no picture; the check under the lock below is the one that holds.
    if ((await countBanners(this.db.db)) >= MAX_HOME_BANNERS) throw tooMany();
    const image = await this.images.store(this.db.db, {
      bytes: input.file.data,
      filename: input.file.filename,
      staffId,
      minSide: BANNER_MIN_SIDE,
    });
    return this.db.runInTransaction(async ({ tx }) => {
      await lockBannerSet(tx);
      if ((await countBanners(tx)) >= MAX_HOME_BANNERS) throw tooMany();
      const banner = await insertBanner(tx, {
        imageFileId: image.fileId,
        imageWidth: image.width,
        imageHeight: image.height,
        title: input.title,
        linkUrl: input.linkUrl ?? null,
        isActive: true,
      });
      await this.audit.record(tx, {
        action: 'created home banner',
        entityType: 'home_banner',
        entityId: banner.id,
        entityLabel: banner.title,
        after: { ...snapshot(banner), image: image.name, width: image.width, height: image.height, size: image.size },
      });
      return toHomeBannerView(banner, PUBLIC_MEDIA_PATH + image.name);
    });
  }

  /**
   * Changes the title or link of a banner, or switches it on or off.
   *
   * @param id the banner id
   * @param changes the keys to change
   * @returns the updated banner
   * @throws {AppError} `NOT_FOUND` (404)
   */
  async update(id: number, changes: UpdateHomeBannerInput): Promise<HomeBannerView> {
    return this.db.runInTransaction(async ({ tx }) => {
      const before = await findBanner(tx, id, true);
      if (!before) throw notFound();
      const edited =
        (changes.title !== undefined && changes.title !== before.title) ||
        (changes.linkUrl !== undefined && changes.linkUrl !== before.linkUrl);
      const switched = changes.isActive !== undefined && changes.isActive !== before.isActive;
      if (!edited && !switched) {
        // Only values the banner already has were sent: nothing is written, so there is nothing to audit.
        this.audit.nothingChanged();
        return this.view(tx, before);
      }
      const banner = await updateBanner(tx, id, {
        ...(changes.title === undefined ? {} : { title: changes.title }),
        ...(changes.linkUrl === undefined ? {} : { linkUrl: changes.linkUrl }),
        ...(changes.isActive === undefined ? {} : { isActive: changes.isActive }),
      });
      if (edited) {
        await this.audit.record(tx, {
          action: 'edited home banner',
          entityType: 'home_banner',
          entityId: id,
          entityLabel: banner.title,
          before: { title: before.title, linkUrl: before.linkUrl },
          after: { title: banner.title, linkUrl: banner.linkUrl },
        });
      }
      if (switched) {
        await this.audit.record(tx, {
          action: banner.isActive ? 'turned on home banner' : 'turned off home banner',
          entityType: 'home_banner',
          entityId: id,
          entityLabel: banner.title,
          before: { isActive: before.isActive },
          after: { isActive: banner.isActive },
        });
      }
      return this.view(tx, banner);
    });
  }

  /**
   * Replaces the picture of a banner.
   *
   * @param id the banner id
   * @param file the uploaded part `file`
   * @param staffId the staff member who uploads it (the owner of the `files` row)
   * @returns the banner with its new picture
   * @throws {AppError} `NOT_FOUND` (404); `VALIDATION_FAILED` (422 on `file`: `empty`, `unsupported_type`, `corrupt`, `animated`, `too_small`,
   *   `too_large_dimensions`, `rotated`); `PAYLOAD_TOO_LARGE` (413: over 2 MiB); `UNAVAILABLE` (503: storage is down)
   */
  async replaceImage(id: number, file: UploadedFile, staffId: number): Promise<HomeBannerView> {
    // No object or file row for a banner that does not exist.
    if (!(await findBanner(this.db.db, id))) throw notFound();
    const image = await this.images.store(this.db.db, {
      bytes: file.data,
      filename: file.filename,
      staffId,
      minSide: BANNER_MIN_SIDE,
    });
    return this.db.runInTransaction(async ({ tx }) => {
      const before = await findBanner(tx, id, true);
      if (!before) throw notFound();
      const banner = await updateBanner(tx, id, {
        imageFileId: image.fileId,
        imageWidth: image.width,
        imageHeight: image.height,
      });
      await this.audit.record(tx, {
        action: 'replaced image of home banner',
        entityType: 'home_banner',
        entityId: id,
        entityLabel: banner.title,
        before: {
          image: await this.imageNameOf(tx, before.imageFileId),
          width: before.imageWidth,
          height: before.imageHeight,
        },
        after: { image: image.name, width: image.width, height: image.height, size: image.size },
      });
      return toHomeBannerView(banner, PUBLIC_MEDIA_PATH + image.name);
    });
  }

  /**
   * Deletes a banner.
   *
   * Why: the stored picture stays (content-addressed; a later purge job may remove unreferenced files). The other banners keep their
   * positions: the order is by `sort` then `id`, so a gap changes nothing.
   *
   * @param id the banner id
   * @throws {AppError} `NOT_FOUND` (404)
   */
  async remove(id: number): Promise<void> {
    await this.db.runInTransaction(async ({ tx }) => {
      await lockBannerSet(tx);
      const banner = await findBanner(tx, id, true);
      if (!banner) throw notFound();
      await deleteBanner(tx, id);
      await this.audit.record(tx, {
        action: 'deleted home banner',
        entityType: 'home_banner',
        entityId: id,
        entityLabel: banner.title,
        before: { ...snapshot(banner), image: await this.imageNameOf(tx, banner.imageFileId), sort: banner.sort },
      });
    });
  }

  /**
   * Stores the order of all banners.
   *
   * Why: the console's drag and drop saves the whole order in one call, all or none, as one audit entry. The list must be exactly the
   * banners that exist: a banner created or deleted since the console loaded makes it stale (`namesEveryBannerOnce`).
   *
   * @param ids the ids of all banners in the wanted order
   * @returns how many banners changed position (positions become 1, 2, 3...; one already there is not written)
   * @throws {AppError} `VALIDATION_FAILED` (422 on `ids`, code `stale`)
   */
  async setOrder(ids: readonly number[]): Promise<{ updated: number }> {
    return this.db.runInTransaction(async ({ tx }) => {
      // The set lock first, then every row in id order: the rows read are the ones nobody can change until this transaction ends.
      await lockBannerSet(tx);
      const current = await lockAllBanners(tx);
      if (
        !namesEveryBannerOnce(
          current.map((banner) => banner.id),
          ids,
        )
      ) {
        throw stale();
      }
      const wanted = ids.map((id, index) => ({ id, sort: index + 1 }));
      const changedIds = new Set(await writeBannerPositions(tx, wanted));
      const byId = new Map(current.map((banner) => [banner.id, banner]));
      const changed = wanted.filter((item) => changedIds.has(item.id));
      const shown = changed.slice(0, AUDIT_DETAIL_LIMIT);
      // A title is not unique, so the id goes into the key.
      const keyOf = (id: number) => `${byId.get(id)!.title} (#${id})`;
      await this.audit.record(tx, {
        action: 'changed the order of',
        entityType: 'home_banner',
        entityLabel: `${ids.length} home ${ids.length === 1 ? 'banner' : 'banners'}`,
        before: {
          banners: ids.length,
          changed: changed.length,
          sorts: Object.fromEntries(shown.map((item) => [keyOf(item.id), byId.get(item.id)!.sort])),
        },
        after: {
          banners: ids.length,
          changed: changed.length,
          sorts: Object.fromEntries(shown.map((item) => [keyOf(item.id), item.sort])),
        },
      });
      return { updated: changed.length };
    });
  }

  /** One banner row as the console reads it. */
  private async view(db: DbExecutor, banner: HomeBanner): Promise<HomeBannerView> {
    const urls = await this.images.urlsOf(db, [banner.imageFileId]);
    return toHomeBannerView(banner, urls.get(banner.imageFileId) ?? '');
  }

  /** The `<sha256>.<ext>` name of a stored picture, for the audit log; `null` when it has none. */
  private async imageNameOf(db: DbExecutor, fileId: number): Promise<string | null> {
    const url = (await this.images.urlsOf(db, [fileId])).get(fileId);
    return url === undefined ? null : url.slice(PUBLIC_MEDIA_PATH.length);
  }
}
