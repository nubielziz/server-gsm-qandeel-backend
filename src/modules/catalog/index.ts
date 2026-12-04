// Public API of the catalog module: the module, the read-only directory of merchant groups (identity uses it), the effective
// cost function (suppliers use it), the price resolver, the listed-price memory, the merchant catalog and the price guard
// (orders, Dhru and the storefront use them), the storefront's service view and the TAC directory (feature 14a), the price version and the service figure rules,
// the shop price reader and writer (decision 083: no shop price rules) and the pass that cleans category names (feature 31), then the admin
// routes module. Other modules import only this file.
// Order matters: `CatalogModule` and the leaves other modules use come first, ahead of `CatalogAdminModule`, whose controllers
// lead into identity (decision 032).
// The read of the ranks other modules use (an abstract class with no dependencies, so it loads first; decision 064).
export { RankGroupReads } from './ports/rank-group-reads';
export type { ClientGroupKind } from './ports/rank-group-reads';
// The hand-over of services to the shop (decision 083): the catalog and the suppliers call it, the storefront implements it.
export { ShopHandOver } from './ports/shop-hand-over';
export type { ShopHandOverChange, ShopHandOverPort } from './ports/shop-hand-over';
export {
  CATALOG_CATEGORY_CHANGED_EVENT,
  CATALOG_SERVICES_CHANGED_EVENT,
  CatalogSignals,
  MAX_IDS_PER_EVENT,
  SERVICE_CHANGE_REASONS,
  idChunks,
} from './application/catalog-signals';
export type { ServiceChangeReason } from './application/catalog-signals';
export { ClientGroupDirectory, RETAIL_GROUP_KIND } from './application/client-group-directory';
export type { ClientGroupRef, FindGroupOptions } from './application/client-group-directory';
export { recomputeEffectiveCost } from './application/effective-cost';
export { belowFloorSql } from './infra/service-figures.sql';
export { ServiceImporter } from './application/service-importer';
export type {
  AdoptedField,
  AdoptedService,
  GroupCategory,
  GroupOfService,
  ImportedServiceInput,
} from './application/service-importer';
export { PriceResolver, PricingContext } from './application/price-resolver';
export type { ContextOptions, FloorQuote, PriceRequest } from './application/price-resolver';
export { RetailFloorError, RetailPrices } from './application/retail-prices';
export type { LockedService, RetailPriceSource, RetailQuote } from './application/retail-prices';
export {
  SCOPE_PAGE_SIZE,
  serviceIdsOfImportRun,
  supplierServiceNamesOf,
  supplyStates,
} from './application/publish-sources';
export type { SupplyState } from './domain/code-stock';
export { ListedPrices } from './application/listed-prices';
export type { ListedPrice, ListedPriceEntry } from './application/listed-prices';
export { MerchantCatalog } from './application/merchant-catalog';
export type { CatalogEntry, CatalogMerchant, CatalogSort } from './application/merchant-catalog';
export { CATALOG_VERSION_NAME, CatalogPriceVersion } from './application/catalog-price-version';
export type { AfterCommitHook } from './application/catalog-price-version';
export {
  applyRounding,
  belowCostMessage,
  orderedRules,
  resolveServicePrice,
  ruleMatches,
} from './domain/price-resolution';
export type {
  PriceResolution,
  PriceSource,
  PriceStep,
  PricedGroup,
  PricedService,
  PricingRuleInput,
  ResolveInput,
} from './domain/price-resolution';
export {
  DEFAULT_PRICE_CHANGE_TOLERANCE_PERCENT,
  PRICE_CHANGE_TOLERANCE_BOUNDS,
  PRICE_CHANGE_TOLERANCE_KEY,
  checkPriceChange,
} from './domain/price-change';
export type { PriceChangeOptions, PriceChangeVerdict, PriceRaiseReason } from './domain/price-change';
export {
  deliveryTimeText,
  dollars,
  floorPrice,
  isBelowFloor,
  marginPercent,
  shopPrice,
  suggestedProfit,
} from './domain/service-figures';
export { IMPORTED_CATEGORY_NAME } from './domain/category-name';
export { INVENTORY_CODE_AAD, inventoryCodeHashInput, lastFour } from './domain/inventory-codes';
export { StorefrontServices } from './application/storefront-services';
export type {
  SellableCategory,
  SellableField,
  SellableFilter,
  SellableService,
  ServiceBrief,
  ServiceName,
} from './application/storefront-services';
export { coversSmallestOrder, showsInStock, smallestOrder } from './domain/storefront-availability';
export { MAX_QTY_OPTIONS, MAX_QUANTITY, quantityRuleProblems, resolveQuantityRule } from './domain/quantity-rule';
export type { QuantityRule } from './domain/quantity-rule';
export { InventoryStock } from './application/inventory-stock';
export type { StockClaim } from './application/inventory-stock';
export { SERVICE_DUPLICATE_RULES, SERVICE_FIELD_TYPES, SERVICE_PRICE_MODES, SERVICE_TYPES } from './db/schema';
export type { ServiceDuplicateRule, ServiceFieldType, ServicePriceMode, ServiceType } from './db/schema';
export { CatalogModule } from './catalog.module';
export { CatalogPricesModule } from './catalog-prices.module';
export { PriceVersionListeners } from './application/price-version-listeners';
export type { PriceVersionListener } from './application/price-version-listeners';
export { PriceChangeScan, PRICE_SCAN_JOB } from './application/price-change-scan';
export type { PriceScanResult } from './application/price-change-scan';
export { PriceChangeScanModule } from './jobs/price-change-scan.module';
export { CatalogAdminModule } from './catalog-admin.module';
export {
  CATEGORY_NAMES_CLEAN_EVENT,
  CATEGORY_NAMES_CLEAN_JOB,
  CategoryNameCleanup,
} from './application/category-name-cleanup';
export type { CategoryNameCleanupResult } from './application/category-name-cleanup';
export { CategoryNameCleanupModule } from './jobs/category-name-cleanup.module';
export {
  FIELD_PATTERNS_REVIEW_EVENT,
  FIELD_PATTERNS_REVIEW_JOB,
  FIELD_PATTERN_CLEARED_AUDIT_ACTION,
  FieldPatternReview,
} from './application/field-pattern-review';
export type { FieldPatternReviewResult } from './application/field-pattern-review';
export { FieldPatternReviewModule } from './jobs/field-pattern-review.module';
export {
  KIND_RESTORED_AUDIT_ACTION,
  KIND_RESTORE_HELD_AUDIT_ACTION,
  SERVICE_KINDS_RESTORE_EVENT,
  SERVICE_KINDS_RESTORE_JOB,
  ServiceKindRestore,
} from './application/service-kind-restore';
export type { ServiceKindRestoreResult } from './application/service-kind-restore';
export { ServiceKindRestoreModule } from './jobs/service-kind-restore.module';
