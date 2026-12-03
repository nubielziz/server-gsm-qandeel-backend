// The publish engine, without any route (feature 31, plan 31 section 6; decision 083): the publisher, the preparer, the runner, the Quick
// add hand-over, the hand-over of imported and switched-on services, the outbox events and their routes. Loaded by the API (the hand-overs
// write the events in the writers' transactions) and by the worker (its relay and its jobs need them).
import { Module } from '@nestjs/common';
import { CatalogModule, CatalogPricesModule } from '../../catalog';
import { AuditService } from '../../platform';
import { ListingPublisher } from '../application/listing-publisher';
import { SearchIndexModule } from '../search/search-index.module';
import { AutomaticPublish } from './application/automatic-publish';
import { PublishDraftFacts } from './application/publish-draft-facts';
import { PublishFromQuickAdd } from './application/publish-from-quick-add';
import { PublishOutbox } from './application/publish-outbox';
import { PublishPreparer } from './application/publish-preparer';
import { PublishRunner } from './application/publish-runner';
import { PublishOutboxRoutes } from './jobs/publish-outbox-routes';

/**
 * Provides {@link ListingPublisher}, {@link PublishPreparer}, {@link PublishRunner}, {@link PublishFromQuickAdd}, {@link AutomaticPublish},
 * {@link PublishDraftFacts} and {@link PublishOutbox}, and registers the outbox routes of a publish run (and the route of the Quick add
 * hand-over event).
 *
 * Why: decisions 016, 020 and 083: both processes run the same engine, so it lives in one module without controllers, and each relay only
 * knows the routes of its own process. `AutomaticPublish` fills the catalog's `ShopHandOver` slot at boot, so the service switch and
 * the supplier import (API) put their services on the shop. The publisher needs no upload path, so the worker loads it without the HTTP
 * modules. The module brings the catalog's price providers and the search signals itself; the audit writer is a plain service of the
 * database, and the worker has no global audit module, so the module provides its own, like the other worker modules.
 *
 * @see docs/decisions/083-automatic-shop-publish-and-cost-prices.md (point 4)
 */
@Module({
  imports: [CatalogModule, CatalogPricesModule, SearchIndexModule],
  providers: [
    AuditService,
    AutomaticPublish,
    ListingPublisher,
    PublishDraftFacts,
    PublishFromQuickAdd,
    PublishOutbox,
    PublishOutboxRoutes,
    PublishPreparer,
    PublishRunner,
  ],
  exports: [
    AutomaticPublish,
    ListingPublisher,
    PublishDraftFacts,
    PublishFromQuickAdd,
    PublishOutbox,
    PublishPreparer,
    PublishRunner,
  ],
})
export class PublishEngineModule {}
