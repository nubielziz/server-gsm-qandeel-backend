// HTTP controller of the console's home banner routes (decision 080, /admin/home-banners). Thin: the rules live in
// HomeBannerAdminService.
import { Body, Controller, Param, Query } from '@nestjs/common';
import { type BodyOf, type ParamsOf, type QueryOf, type ResultOf, Route } from '../../../common/contract';
import { CurrentStaff, type StaffPrincipal } from '../../identity';
import { HomeBannerAdminService } from '../application/home-banner-admin.service';
import {
  createHomeBanner,
  deleteHomeBanner,
  listHomeBanners,
  orderHomeBanners,
  replaceHomeBannerImage,
  updateHomeBanner,
} from '../contracts/home-banners.contracts';

/**
 * The home banner routes.
 *
 * Why: staff upload the pictures that slide in the hero of the shop's home page and decide their order, link and visibility.
 *
 * @route GET /admin/home-banners
 * @route POST /admin/home-banners
 * @route PATCH /admin/home-banners/:id
 * @route POST /admin/home-banners/:id/image
 * @route DELETE /admin/home-banners/:id
 * @route POST /admin/home-banners/order
 */
@Controller()
export class HomeBannersController {
  constructor(private readonly banners: HomeBannerAdminService) {}

  /**
   * Lists banners.
   *
   * @param query the parsed list request
   * @returns the rows and the total
   * @route GET /admin/home-banners
   */
  @Route(listHomeBanners)
  list(@Query() query: QueryOf<typeof listHomeBanners>): Promise<ResultOf<typeof listHomeBanners>> {
    return this.banners.list(query);
  }

  /**
   * Creates a banner from a picture, a title and an optional link.
   *
   * @param body the multipart parts `file`, `title` and `linkUrl`
   * @param staff the signed-in staff member (the owner of the stored file)
   * @returns the new banner
   * @route POST /admin/home-banners
   */
  @Route(createHomeBanner)
  create(
    @Body() body: BodyOf<typeof createHomeBanner>,
    @CurrentStaff() staff: StaffPrincipal,
  ): Promise<ResultOf<typeof createHomeBanner>> {
    return this.banners.create(body, staff.staffId);
  }

  /**
   * Changes a banner's title or link, or switches it on or off.
   *
   * @param params the banner id
   * @param body the keys to change
   * @returns the updated banner
   * @route PATCH /admin/home-banners/:id
   */
  @Route(updateHomeBanner)
  update(
    @Param() params: ParamsOf<typeof updateHomeBanner>,
    @Body() body: BodyOf<typeof updateHomeBanner>,
  ): Promise<ResultOf<typeof updateHomeBanner>> {
    return this.banners.update(params.id, body);
  }

  /**
   * Replaces the picture of a banner.
   *
   * @param params the banner id
   * @param body the multipart part `file`
   * @param staff the signed-in staff member (the owner of the stored file)
   * @returns the banner with its new picture
   * @route POST /admin/home-banners/:id/image
   */
  @Route(replaceHomeBannerImage)
  replaceImage(
    @Param() params: ParamsOf<typeof replaceHomeBannerImage>,
    @Body() body: BodyOf<typeof replaceHomeBannerImage>,
    @CurrentStaff() staff: StaffPrincipal,
  ): Promise<ResultOf<typeof replaceHomeBannerImage>> {
    return this.banners.replaceImage(params.id, body.file, staff.staffId);
  }

  /**
   * Deletes a banner.
   *
   * @param params the banner id
   * @returns nothing: the route answers 204
   * @route DELETE /admin/home-banners/:id
   */
  @Route(deleteHomeBanner)
  remove(@Param() params: ParamsOf<typeof deleteHomeBanner>): Promise<void> {
    return this.banners.remove(params.id);
  }

  /**
   * Stores the order of all banners.
   *
   * @param body the ids of all banners in the wanted order
   * @returns how many banners changed position
   * @route POST /admin/home-banners/order
   */
  @Route(orderHomeBanners)
  setOrder(@Body() body: BodyOf<typeof orderHomeBanners>): Promise<ResultOf<typeof orderHomeBanners>> {
    return this.banners.setOrder(body.ids);
  }
}
