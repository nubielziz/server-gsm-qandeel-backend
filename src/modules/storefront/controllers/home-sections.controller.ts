// HTTP controller of the console's home section routes (decision 089, /admin/home-sections). Thin: the rules live in
// HomeSectionAdminService and domain/home-section.ts.
import { Body, Controller, Param, Query } from '@nestjs/common';
import { type BodyOf, type ParamsOf, type QueryOf, type ResultOf, Route } from '../../../common/contract';
import { CurrentStaff, type StaffPrincipal } from '../../identity';
import { HomeSectionAdminService } from '../application/home-section-admin.service';
import {
  addHomeSectionImage,
  createHomeSection,
  deleteHomeSection,
  listHomeSections,
  orderHomeSectionImages,
  orderHomeSections,
  removeHomeSectionImage,
  updateHomeSection,
  updateHomeSectionImage,
} from '../contracts/home-sections.contracts';

/**
 * The home section routes.
 *
 * Why: staff build the part of the shop's home page below the hero and the brand tiles from sections (a row of service cards or a row of
 * promotion pictures) and decide their order, content and visibility.
 *
 * @route GET /admin/home-sections
 * @route POST /admin/home-sections
 * @route PATCH /admin/home-sections/:id
 * @route DELETE /admin/home-sections/:id
 * @route POST /admin/home-sections/order
 * @route POST /admin/home-sections/:id/images
 * @route PATCH /admin/home-sections/:id/images/:imageId
 * @route DELETE /admin/home-sections/:id/images/:imageId
 * @route POST /admin/home-sections/:id/images/order
 */
@Controller()
export class HomeSectionsController {
  constructor(private readonly sections: HomeSectionAdminService) {}

  /**
   * Lists sections.
   *
   * @param query the parsed list request
   * @returns the rows and the total
   * @route GET /admin/home-sections
   */
  @Route(listHomeSections)
  list(@Query() query: QueryOf<typeof listHomeSections>): Promise<ResultOf<typeof listHomeSections>> {
    return this.sections.list(query);
  }

  /**
   * Creates a section.
   *
   * @param body the title, the kind and the kind's own keys
   * @returns the new section
   * @route POST /admin/home-sections
   */
  @Route(createHomeSection)
  create(@Body() body: BodyOf<typeof createHomeSection>): Promise<ResultOf<typeof createHomeSection>> {
    return this.sections.create(body);
  }

  /**
   * Changes a section, or switches it on or off.
   *
   * @param params the section id
   * @param body the keys to change
   * @returns the updated section
   * @route PATCH /admin/home-sections/:id
   */
  @Route(updateHomeSection)
  update(
    @Param() params: ParamsOf<typeof updateHomeSection>,
    @Body() body: BodyOf<typeof updateHomeSection>,
  ): Promise<ResultOf<typeof updateHomeSection>> {
    return this.sections.update(params.id, body);
  }

  /**
   * Deletes a section.
   *
   * @param params the section id
   * @returns nothing: the route answers 204
   * @route DELETE /admin/home-sections/:id
   */
  @Route(deleteHomeSection)
  remove(@Param() params: ParamsOf<typeof deleteHomeSection>): Promise<void> {
    return this.sections.remove(params.id);
  }

  /**
   * Stores the order of all sections.
   *
   * @param body the ids of all sections in the wanted order
   * @returns how many sections changed position
   * @route POST /admin/home-sections/order
   */
  @Route(orderHomeSections)
  setOrder(@Body() body: BodyOf<typeof orderHomeSections>): Promise<ResultOf<typeof orderHomeSections>> {
    return this.sections.setOrder(body.ids);
  }

  /**
   * Adds a picture to a section of kind `images`.
   *
   * @param params the section id
   * @param body the multipart parts `file`, `title` and `linkUrl`
   * @param staff the signed-in staff member (the owner of the stored file)
   * @returns the whole section
   * @route POST /admin/home-sections/:id/images
   */
  @Route(addHomeSectionImage)
  addImage(
    @Param() params: ParamsOf<typeof addHomeSectionImage>,
    @Body() body: BodyOf<typeof addHomeSectionImage>,
    @CurrentStaff() staff: StaffPrincipal,
  ): Promise<ResultOf<typeof addHomeSectionImage>> {
    return this.sections.addImage(params.id, body, staff.staffId);
  }

  /**
   * Changes the title or link of a picture.
   *
   * @param params the section id and the picture id
   * @param body the keys to change
   * @returns the whole section
   * @route PATCH /admin/home-sections/:id/images/:imageId
   */
  @Route(updateHomeSectionImage)
  updateImage(
    @Param() params: ParamsOf<typeof updateHomeSectionImage>,
    @Body() body: BodyOf<typeof updateHomeSectionImage>,
  ): Promise<ResultOf<typeof updateHomeSectionImage>> {
    return this.sections.updateImage(params.id, params.imageId, body);
  }

  /**
   * Removes a picture from a section.
   *
   * @param params the section id and the picture id
   * @returns nothing: the route answers 204
   * @route DELETE /admin/home-sections/:id/images/:imageId
   */
  @Route(removeHomeSectionImage)
  removeImage(@Param() params: ParamsOf<typeof removeHomeSectionImage>): Promise<void> {
    return this.sections.removeImage(params.id, params.imageId);
  }

  /**
   * Stores the order of all pictures of a section.
   *
   * @param params the section id
   * @param body the ids of all its pictures in the wanted order
   * @returns how many pictures changed position
   * @route POST /admin/home-sections/:id/images/order
   */
  @Route(orderHomeSectionImages)
  setImageOrder(
    @Param() params: ParamsOf<typeof orderHomeSectionImages>,
    @Body() body: BodyOf<typeof orderHomeSectionImages>,
  ): Promise<ResultOf<typeof orderHomeSectionImages>> {
    return this.sections.setImageOrder(params.id, body.ids);
  }
}
