// The fields of a service an audit row keeps: one shape for the create, the edit, the archive and the delete of a service, whether staff
// removed the service alone or with its group (decision 082).
import type { Service } from '../db/schema';

/**
 * The audited fields of a service, under the names the console reads.
 *
 * Why: every admin write writes `audit_logs`; the service routes and the group delete record the same snapshot, so a service's history
 * reads the same whichever route changed it.
 *
 * @param service the service row
 * @returns the fields to keep in `before` or `after`
 */
export const serviceSnapshot = (service: Service) => ({
  name: service.name,
  code: service.code,
  type: service.type,
  categoryId: service.categoryId,
  status: service.status,
  executionMode: service.fulfillment,
  basePrice: service.basePrice,
  minProfit: service.minProfit,
  slaMinutes: service.slaMinutes,
  allowCancel: service.allowCancel,
  allowVerify: service.allowVerify,
  verifyWindowH: service.verifyWindowH,
  minQty: service.minQty,
  maxQty: service.maxQty,
  qtyOptions: service.qtyOptions,
  ownCost: service.cost,
  stockDelivery: service.stockDelivery,
});
