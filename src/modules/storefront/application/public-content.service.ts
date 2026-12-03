// PublicContentService: the use cases of the public content routes (map domain H, stage 15): a page by slug (a live content page
// or the legal document in force), the help centre and the home page banners (decision 080). Nothing here is a decision. English only
// (decision 039).
import { Injectable } from '@nestjs/common';
import type { ParsedListQuery } from '../../../common/contract';
import { AppError } from '../../../common/errors';
import { ipRateLimitKey, parseIpAddress } from '../../../common/ip-address';
import { DbService } from '../../../infra/db';
import { RateLimitService } from '../../../infra/rate-limit';
import { PublicImages } from '../../platform';
import type { ContentPage, ContentPageKind, HelpArticle } from '../db/schema';
import { helpIdOfSlug, helpSlugOf } from '../domain/help-slug';
import { LEGAL_TYPE_LABEL, legalTypeOfSlug } from '../domain/legal';
import { type PublicPageSort, findLivePage, listLivePages } from '../infra/content-page.repository';
import { listActiveBanners } from '../infra/home-banner.repository';
import {
  addHelpVote,
  findPublishedArticle,
  isPublishedHelpArticle,
  listArticles,
} from '../infra/help-article.repository';
import { CurrentLegalDocuments } from './legal-documents';
import { StorefrontShopSettings } from './storefront-policies';

/** The version of a legal document a public page carries. */
export interface PublicPageLegal {
  readonly id: number;
  readonly type: string;
  readonly version: string;
  readonly effectiveFrom: string;
  readonly requiresReacceptance: boolean;
}

/** A public page: a live content page, or the legal document in force. */
export interface PublicPageView {
  readonly kind: ContentPageKind | 'legal';
  readonly slug: string;
  readonly title: string;
  readonly bodyMd: string;
  readonly seoTitle: string;
  readonly seoDescription: string;
  readonly canonicalUrl: string | null;
  readonly noindex: boolean;
  readonly publishedAt: string | null;
  readonly updatedAt: string;
  readonly legal: PublicPageLegal | null;
}

/** A live page in the public list: the page without its body. */
export interface PublicPageListItem {
  readonly kind: ContentPageKind;
  readonly slug: string;
  readonly title: string;
  readonly seoDescription: string;
  readonly noindex: boolean;
  readonly publishedAt: string | null;
  readonly updatedAt: string;
}

const toPageListItem = (page: ContentPage): PublicPageListItem => ({
  kind: page.kind,
  slug: page.slug,
  title: page.title,
  seoDescription: page.seoDescription,
  noindex: page.status === 'noindex',
  publishedAt: page.publishedAt?.toISOString() ?? null,
  updatedAt: page.updatedAt.toISOString(),
});

/** A published help article as the storefront reads it. */
export interface PublicArticleView {
  readonly id: number;
  readonly slug: string;
  readonly category: string;
  readonly question: string;
  readonly answerMd: string;
  readonly helpfulYes: number;
  readonly helpfulNo: number;
  readonly sort: number;
  readonly updatedAt: string;
}

/** A banner of the home page's hero slider as the shop reads it. */
export interface PublicHomeBannerView {
  readonly id: number;
  readonly title: string;
  readonly linkUrl: string | null;
  readonly imageUrl: string;
  readonly width: number;
  readonly height: number;
}

const pageNotFound = () => new AppError('NOT_FOUND', { detail: 'No page has this address.' });
const articleNotFound = () => new AppError('NOT_FOUND', { detail: 'No help article has this address.' });

function toArticleView(article: HelpArticle): PublicArticleView {
  return {
    id: article.id,
    slug: helpSlugOf(article),
    category: article.category,
    question: article.question,
    answerMd: article.answerMd,
    helpfulYes: article.helpfulYes,
    helpfulNo: article.helpfulNo,
    sort: article.sort,
    updatedAt: article.updatedAt.toISOString(),
  };
}

/**
 * Serves the public content of the storefront.
 *
 * Why: the storefront renders pages, the help centre and the home page's hero slider from these routes. Only what staff published is public: a draft page,
 * an unpublished article and a legal version that is not in force are all a plain 404. HTML in a body is returned as stored
 * and rendered only by the storefront. Decision 088: while staff keep the Help Center off (`helpCenter`), the public help routes answer
 * nothing (an empty list, `404` for an article and its vote); the staff help routes keep working so articles can be prepared.
 *
 * Side effects: none, except the help vote: it counts a point of the `help-vote` limiter on the cache Redis (a hashed key, one day)
 * and increments `help_articles.helpful_yes` / `helpful_no` (never `updated_at`).
 *
 * @see docs/contract/endpoints/storefront.md (the `/store/v1/pages` and `/store/v1/help` sections)
 */
@Injectable()
export class PublicContentService {
  constructor(
    private readonly db: DbService,
    private readonly legal: CurrentLegalDocuments,
    private readonly limits: RateLimitService,
    private readonly images: PublicImages,
    private readonly shop: StorefrontShopSettings,
  ) {}

  /** Whether the Help Center is on (decision 088): read from the cached settings snapshot. */
  private async helpCenterOn(): Promise<boolean> {
    return (await this.shop.read()).helpCenter;
  }

  /**
   * Finds a page by slug.
   *
   * @param slug the slug; `terms`, `privacy`, `refund` and `cookies` name the legal document in force
   * @returns the live content page, or the legal document in force
   * @throws {AppError} `NOT_FOUND` (404: unknown, a draft, or no legal version in force)
   */
  async page(slug: string): Promise<PublicPageView> {
    const type = legalTypeOfSlug(slug);
    if (type !== undefined) {
      const document = await this.legal.currentWithBody(this.db.db, type);
      if (!document?.effectiveFrom) throw pageNotFound();
      const title = LEGAL_TYPE_LABEL[type];
      return {
        kind: 'legal',
        slug: type,
        title,
        bodyMd: document.bodyMd,
        seoTitle: title,
        seoDescription: '',
        canonicalUrl: null,
        noindex: false,
        publishedAt: document.effectiveFrom.toISOString(),
        updatedAt: document.updatedAt.toISOString(),
        legal: {
          id: document.id,
          type: document.type,
          version: document.version,
          effectiveFrom: document.effectiveFrom.toISOString(),
          requiresReacceptance: document.requiresReacceptance,
        },
      };
    }
    const page = await findLivePage(this.db.db, slug);
    if (!page) throw pageNotFound();
    return {
      kind: page.kind,
      slug: page.slug,
      title: page.title,
      bodyMd: page.bodyMd,
      seoTitle: page.seoTitle,
      seoDescription: page.seoDescription,
      canonicalUrl: page.canonicalUrl,
      noindex: page.status === 'noindex',
      publishedAt: page.publishedAt?.toISOString() ?? null,
      updatedAt: page.updatedAt.toISOString(),
      legal: null,
    };
  }

  /**
   * Lists the published help articles.
   *
   * @param query the parsed list request (`q`, `category`, paging, `sort`)
   * @returns the page of articles and the exact total; no article and a total of 0 while the Help Center is off (decision 088)
   */
  async helpList(
    query: ParsedListQuery<'sort' | 'question' | 'id', unknown>,
  ): Promise<{ rows: PublicArticleView[]; total: number }> {
    if (!(await this.helpCenterOn())) return { rows: [], total: 0 };
    const { rows, total } = await listArticles(this.db.db, query, true);
    return { rows: rows.map(toArticleView), total };
  }

  /**
   * Finds one published help article by its slug.
   *
   * @param slug `<id>-<words>`; only the id counts
   * @returns the article
   * @throws {AppError} `NOT_FOUND` (404: no such id, the article is not published, or the Help Center is off, decision 088)
   */
  async help(slug: string): Promise<PublicArticleView> {
    if (!(await this.helpCenterOn())) throw articleNotFound();
    const id = helpIdOfSlug(slug);
    if (id === undefined) throw articleNotFound();
    const article = await findPublishedArticle(this.db.db, id);
    if (!article) throw articleNotFound();
    return toArticleView(article);
  }

  /**
   * Lists the live pages (no bodies).
   *
   * Why: feature 22 (D-15a): the blog index and the sitemap. Drafts and legal documents are never listed.
   *
   * @param query the parsed list request (`kind`, `q`, sort, paging)
   * @returns the page of rows and the exact total
   */
  async pageList(
    query: ParsedListQuery<PublicPageSort, unknown>,
  ): Promise<{ rows: PublicPageListItem[]; total: number }> {
    const { rows, total } = await listLivePages(this.db.db, query);
    return { rows: rows.map(toPageListItem), total };
  }

  /**
   * Counts a visitor's "was this helpful?" vote.
   *
   * Why: feature 22 (D-15c). The first vote of a visitor address on an article in a day counts; later ones are accepted and ignored,
   * and the answer is the same, so it is not an oracle for "did my vote count". Decision 053: the article is read first, so an unknown or
   * unpublished id is `404` and leaves no counter key behind (a caller cannot make the cache grow with made-up ids), and the visitor key is
   * the address key (the IPv4 address, or the /64 network of an IPv6 address) so rotating addresses inside one network does not give
   * more votes.
   *
   * Side effects: a point of the `help-vote` limiter (cache Redis); `help_articles.helpful_yes` or `helpful_no` + 1 (not `updated_at`).
   *
   * @param slug `<id>-<words>`; only the id counts
   * @param helpful true for a "yes", false for a "no"
   * @param ip the visitor's address (`request.ip`)
   * @throws {AppError} `NOT_FOUND` (404: no such id, the article is not published, or the Help Center is off, decision 088: checked
   *   first, so no limiter point is spent)
   */
  async vote(slug: string, helpful: boolean, ip: string): Promise<void> {
    if (!(await this.helpCenterOn())) throw articleNotFound();
    const id = helpIdOfSlug(slug);
    if (id === undefined) throw articleNotFound();
    if (!(await isPublishedHelpArticle(this.db.db, id))) throw articleNotFound();
    const point = await this.limits.consume(
      'help-vote',
      RateLimitService.compositeKey(ipRateLimitKey(parseIpAddress(ip)), String(id)),
    );
    if (!point.allowed) return;
    if (!(await addHelpVote(this.db.db, id, helpful))) throw articleNotFound();
  }

  /**
   * Lists the banners of the home page's hero slider.
   *
   * Why: decision 080. Only active banners are public, in the staff order; a banner whose file is not a public picture (it cannot
   * happen: every banner picture is stored by `PublicImages`) is left out rather than shown broken.
   *
   * @returns the active banners, at most 12
   */
  async homeBanners(): Promise<{ banners: PublicHomeBannerView[] }> {
    const rows = await listActiveBanners(this.db.db);
    const urls = await this.images.urlsOf(
      this.db.db,
      rows.map((row) => row.imageFileId),
    );
    return {
      banners: rows.flatMap((row): PublicHomeBannerView[] => {
        const imageUrl = urls.get(row.imageFileId);
        if (imageUrl === undefined) return [];
        return [
          {
            id: row.id,
            title: row.title,
            linkUrl: row.linkUrl,
            imageUrl,
            width: row.imageWidth,
            height: row.imageHeight,
          },
        ];
      }),
    };
  }
}
