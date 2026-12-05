// PublicHomeSectionsService: the public read of the home page sections (decision 089, `GET /store/v1/home-sections`). The cards are built
// by StorefrontCatalogService, so a card on the home page is the card of the service list, byte for byte.
import { Injectable } from '@nestjs/common';
import type { ResultOf } from '../../../common/contract';
import { DbService } from '../../../infra/db';
import type { ServiceType } from '../../catalog';
import { PublicImages } from '../../platform';
import { listStoreServices } from '../contracts/storefront-public.contracts';
import type { listPublicHomeSections } from '../contracts/home-sections.contracts';
import type { HomeSection, HomeSectionImage } from '../db/schema';
import { SECTION_LIMIT_DEFAULT } from '../domain/home-section';
import { listActiveSections, listImages, listPicks } from '../infra/home-section.repository';
import { StorefrontCatalogService } from './storefront-catalog.service';
import { StorefrontShopSettings } from './storefront-policies';
import { type QuoteContext, StorefrontQuotes } from './storefront-quotes';

type Body = ResultOf<typeof listPublicHomeSections>;
type SectionBody = Body['sections'][number];
type CardBody = SectionBody['services'][number];

/**
 * Reads the active home sections the way the shop shows them.
 *
 * Why: decision 089. The home page below the hero is built from sections. Every card must be the card the service list shows for that
 * service, priced the same way and only when the service is on sale and its type is on show (decision 088), so the cards come from
 * `StorefrontCatalogService`: the automatic sources call its `list` with the query the shop's own list would get (`featured=true`;
 * `_sort=popular`; `_sort=listedAt`; `categoryId`), as an internal caller (no visitor: nothing is counted); `manual` calls its `cardsOf`.
 * The retail group, the pricing context (which also judges the currency) and the hidden types are read once for the request, not once per
 * section. The sections are read in parallel. A `services` section with no card and an `images` section with no picture are left out.
 *
 * Side effects: none (reads only; nothing is cached here, the route sends `Cache-Control` for the browser).
 */
@Injectable()
export class PublicHomeSectionsService {
  constructor(
    private readonly db: DbService,
    private readonly images: PublicImages,
    private readonly quotes: StorefrontQuotes,
    private readonly shop: StorefrontShopSettings,
    private readonly catalog: StorefrontCatalogService,
  ) {}

  /**
   * Lists the active sections with their cards or pictures.
   *
   * @param currency the currency to price in (one the shop offers); the shop's default when absent
   * @returns the sections in the staff order (`sort`, then `id`), at most 12, the empty ones left out
   * @throws {AppError} `VALIDATION_FAILED` on `currency` when it is not offered (or the shop offers none)
   */
  async read(currency: string | undefined): Promise<Body> {
    const db = this.db.db;
    const [sections, retailGroupId, settings] = await Promise.all([
      listActiveSections(db),
      this.quotes.retailGroupId(db),
      this.shop.read(),
    ]);
    // One pricing context for every section; it also judges the currency, as the service list does. With no retail group nothing can be priced.
    const context =
      retailGroupId === undefined
        ? undefined
        : await this.quotes.context(db, retailGroupId, { country: null, currency });
    const manualIds = sections.filter((section) => section.source === 'manual').map((section) => section.id);
    const pictureIds = sections.filter((section) => section.kind === 'images').map((section) => section.id);
    const [picks, pictures] = await Promise.all([listPicks(db, manualIds), listImages(db, pictureIds)]);
    const urls = await this.images.urlsOf(
      db,
      pictures.map((picture) => picture.imageFileId),
    );
    // One section after another, never all at once: an automatic section runs the shop list's whole read (several queries side by
    // side), and up to 12 of them together would take most of the connection pool for one request of a public route.
    const built: SectionBody[] = [];
    for (const section of sections) {
      if (section.kind === 'images') {
        const shown = pictures.filter((picture) => picture.sectionId === section.id);
        const body = picturesSection(section, shown, urls);
        if (body !== undefined) built.push(body);
        continue;
      }
      if (context === undefined) continue;
      const picked = picks.filter((pick) => pick.sectionId === section.id).map((pick) => pick.serviceId);
      const cards = await this.cardsOf(section, picked, context, settings.hiddenServiceTypes);
      const body = servicesSection(section, cards);
      if (body !== undefined) built.push(body);
    }
    return { sections: built };
  }

  /** The cards of a `services` section, at most its limit, in the order its source means. */
  private async cardsOf(
    section: HomeSection,
    picked: readonly number[],
    context: QuoteContext,
    hidden: readonly ServiceType[],
  ): Promise<CardBody[]> {
    if (section.source === 'manual') {
      return (await this.catalog.cardsOf(picked, context, hidden)).slice(
        0,
        section.serviceLimit ?? SECTION_LIMIT_DEFAULT,
      );
    }
    const raw = listQueryOf(section);
    if (raw === undefined) return [];
    // The shop list's own query, read through its contract, so the dialect and the defaults are the list's.
    const page = await this.catalog.list(listStoreServices.query.parse(raw), undefined, {
      hiddenTypes: hidden,
      context,
    });
    return page.rows;
  }
}

/** The query of the shop list that an automatic source means, as the text pairs of a query string; `undefined` when there is nothing to list. */
function listQueryOf(section: HomeSection): Record<string, string> | undefined {
  const range = { _start: '0', _end: String(section.serviceLimit ?? SECTION_LIMIT_DEFAULT) };
  switch (section.source) {
    case 'featured':
      return { featured: 'true', ...range };
    case 'popular':
      return { _sort: 'popular', _order: 'desc', ...range };
    case 'newest':
      return { _sort: 'listedAt', _order: 'desc', ...range };
    case 'category':
      // A group that was deleted leaves `category_id` null: the section shows nothing. The services come in the staff's order inside the
      // group, the order of the services page (the sort `group`, decision 090).
      return section.categoryId === null
        ? undefined
        : { categoryId: String(section.categoryId), _sort: 'group', _order: 'asc', ...range };
    case 'manual':
    case null:
      return undefined;
  }
}

/** A `services` section as the shop reads it, or `undefined` when it has no card to show. */
function servicesSection(section: HomeSection, cards: readonly CardBody[]): SectionBody | undefined {
  const first = cards[0];
  if (first === undefined || section.source === null) return undefined;
  return {
    id: section.id,
    title: section.title,
    kind: 'services',
    source: section.source,
    // Every card of a group section is of that group: the first card names it, in the shape of a card's `category`.
    category: section.source === 'category' ? first.category : null,
    services: [...cards],
    images: [],
  };
}

/** An `images` section as the shop reads it, or `undefined` when it has no picture to show. */
function picturesSection(
  section: HomeSection,
  pictures: readonly HomeSectionImage[],
  urls: ReadonlyMap<number, string>,
): SectionBody | undefined {
  const images = pictures.flatMap((picture): SectionBody['images'] => {
    const imageUrl = urls.get(picture.imageFileId);
    if (imageUrl === undefined) return [];
    return [
      {
        id: picture.id,
        title: picture.title,
        linkUrl: picture.linkUrl,
        imageUrl,
        width: picture.imageWidth,
        height: picture.imageHeight,
      },
    ];
  });
  if (images.length === 0) return undefined;
  return { id: section.id, title: section.title, kind: 'images', source: null, category: null, services: [], images };
}
