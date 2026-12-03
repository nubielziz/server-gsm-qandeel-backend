// CustomerOrderPlacement: creates the order of a storefront customer after its payment was confirmed (feature 16, scenario b2c-paid step 7).
// It is OrderPlacement's counterpart for a customer: no wallet hold, the price and tax come from the checkout session, the order is delivered
// from stock at once when the codes are there, and the dispatch job is queued otherwise.
import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from 'decimal.js';
import { CLOCK, type Clock } from '../../../common/clock';
import { Money } from '../../../common/money';
import { CapabilityTokenVault } from '../../../infra/crypto';
import type { DbExecutor } from '../../../infra/db';
import { InventoryStock } from '../../catalog';
import type { Order } from '../db/schema';
import { carriedImeiInputs, mainInputOf } from '../domain/main-input';
import { placementDispatchState } from '../domain/order-machine';
import {
  type TimelineLine,
  SYSTEM_ACTOR,
  createdLine,
  holdReviewLine,
  manualReviewLine,
} from '../domain/order-timeline';
import { STOCK_DELIVERY_FROM, stockDeliveryLines } from '../domain/stock-delivery';
import { hasActiveSupplierLink, serviceFieldsOf, storefrontServiceOf } from '../infra/foreign-reads.repository';
import { insertEvents, insertOrder } from '../infra/order.repository';
import { OrderLedger } from './order-ledger';
import { OrderOutbox } from './order-outbox';

/** What the capture of a paid checkout gives placement. */
export interface CustomerPlacementRequest {
  /** The buyer: the account that opened the checkout (a login account or a guest row). */
  readonly accountId: number;
  readonly checkoutSessionId: number;
  readonly serviceId: number;
  readonly quantity: number;
  /**
   * The main input the checkout stored encrypted for an IMEI service (already decrypted): the main-input field's value, else the `imei` an
   * older page sent (decision 073: an IMEI service's main input need not be an IMEI).
   */
  readonly imei: string | undefined;
  /** The order field values by field key. */
  readonly inputs: Readonly<Record<string, string>>;
  /** The whole order's net price and its VAT, USD 4-decimal texts, as the session locked them. */
  readonly net: string;
  readonly tax: string;
  readonly taxCountry: string | null;
  /** The tracking link token the buyer gets (decision 010). */
  readonly publicToken: string;
  /** What the pricing snapshot keeps: the locked currency, rate and tax rate. */
  readonly snapshot: Readonly<Record<string, string>>;
  /** The line that says the payment arrived (`Payment of $4.79 received (Visa •••• 4242)`). */
  readonly paidMessage: string;
  /**
   * Set when the risk rules hold the order (feature 18): the sentence for the timeline (`Risk hold: score 62. ...`). The order then starts
   * `held`: no stock is claimed and nothing is queued for dispatch until staff release it.
   */
  readonly holdReason?: string | undefined;
}

const CURRENCY = 'USD';

/**
 * Places the order of a paid checkout.
 *
 * Why: scenario b2c-paid step 7: in the capture's transaction the order exists with the buyer's `account_id`, the `store` door and a tracking token
 * (stored as a keyed hash and an encrypted copy, decision 054) and no hold, the payment is posted, and an automatic order is queued for dispatch ("B2C never dispatches before payment", CLAUDE.md).
 * The door decides the money path, never the buyer's rank: an account that crossed to a merchant rank between the payment and the capture still gets a shop order. The
 * capture holds the buyer's account row `FOR KEY SHARE` (decision 064) before it calls this.
 * Codes in stock are delivered at once like a merchant's order (RULES orders 10), only for a service delivered from code stock (decision
 * 069: `InventoryStock.claim` reads the flag). The customer already paid the locked price, so
 * nothing here refuses: a service switched off since is still delivered or worked by hand. An order the risk rules hold (feature 18,
 * `holdReason` set) starts `held` through `placementDispatchState({ held })`: it claims no stock, queues no dispatch and carries the
 * hold sentence on its timeline, so the review queue shows why. An IMEI typed while the service was an IMEI service and paid after it
 * became a server service (the supplier sync of decision 042 until decision 085, or a staff edit) is kept under the field flagged as the main input (`carriedImeiInputs`, decision 065).
 * `orders.imei` is `mainInputOf`: on an IMEI service with a main-input field that field's value, else the stored main input, else
 * nothing; without one the stored main input, else the server rule (decision 073).
 *
 * Side effects (on the caller's transaction): inserts `orders` and `order_events`; claims and sells stock codes (not for a held order);
 * posts the settlement of a stock delivery; inserts `outbox_events` (`order.dispatch_requested`, or `order.status_changed` for a stock
 * delivery).
 *
 * @see docs/decisions/025-order-state-machine.md
 */
@Injectable()
export class CustomerOrderPlacement {
  constructor(
    private readonly ledger: OrderLedger,
    private readonly outbox: OrderOutbox,
    private readonly stock: InventoryStock,
    private readonly vault: CapabilityTokenVault,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Places the order.
   *
   * @param tx the capture's transaction
   * @param request the paid session's data
   * @param onInserted runs right after the order row exists and before any delivery: the payment is posted here, so the journal order
   *   is payment first, settlement after
   * @returns the stored order (completed when its codes came from stock)
   */
  async place(
    tx: DbExecutor,
    request: CustomerPlacementRequest,
    onInserted: (order: Order) => Promise<void>,
  ): Promise<Order> {
    const service = await storefrontServiceOf(tx, request.serviceId);
    if (!service) throw new Error(`The paid checkout names service ${request.serviceId}, which does not exist.`);
    const fields = await serviceFieldsOf(tx, service.id);
    // A checkout opened while the service took an IMEI and paid after it became a server service (decision 042, or a staff edit): the buyer's
    // value goes under the flagged main-input field (decision 065), so the order is stored and sent as it would have been before.
    const inputs = carriedImeiInputs({ type: service.type, imei: request.imei, inputs: request.inputs, fields });
    const box = fields.find((field) => field.isMainInput);
    const mainInput = mainInputOf({
      type: service.type,
      imei: request.imei,
      inputs: request.imei !== undefined && box ? { [box.key]: request.imei, ...inputs } : inputs,
      fields,
      fileName: undefined,
    });
    const hasLink = await hasActiveSupplierLink(tx, service.id);
    const manualService = service.fulfillment === 'manual';
    const held = request.holdReason !== undefined;
    // A held order keeps the stock until staff release it: nothing is delivered before the review.
    const claim = held ? null : await this.stock.claim(tx, service.id, request.quantity);
    const begin = placementDispatchState({
      held,
      deliveredFromInventory: claim !== null,
      manualService,
      hasActiveSupplierLink: hasLink,
    });
    const now = this.clock.now();
    const net = Money.of(request.net);
    const unitPrice = Money.of(new Decimal(request.net).div(request.quantity).toDecimalPlaces(4).toFixed(4));
    const unitCost = Money.of(service.effectiveCost);
    // Decision 054: the tracking token is stored only as its keyed hash and an encrypted copy.
    const sealed = this.vault.seal('tracking', request.publicToken);
    const order = await insertOrder(tx, {
      accountId: request.accountId,
      serviceId: service.id,
      type: service.type,
      source: 'store',
      status: begin.status,
      dispatchState: begin.dispatchState,
      placedAt: now,
      createdAt: now,
      ...(claim ? { resultCode: claim.codes.join('\n'), completedAt: now } : {}),
      imei: mainInput,
      quantity: request.quantity,
      inputs: { ...inputs },
      unitPrice: unitPrice.toWire(),
      totalPrice: net.toWire(),
      unitCost: unitCost.toWire(),
      totalCost: unitCost.mul(request.quantity).toWire(),
      currency: CURRENCY,
      pricingSnapshot: { source: 'storefront', ...request.snapshot },
      publicToken: null,
      publicTokenHash: sealed.hash,
      publicTokenEnc: sealed.enc,
      checkoutSessionId: request.checkoutSessionId,
      taxAmount: Money.of(request.tax).toWire(),
      taxCountry: request.taxCountry,
    });
    const lines: TimelineLine[] = [
      createdLine('store', SYSTEM_ACTOR),
      {
        type: 'paid',
        actor: SYSTEM_ACTOR,
        fromStatus: null,
        toStatus: null,
        data: { message: request.paidMessage },
      },
      ...(begin.dispatchState === 'manual' ? [manualReviewLine()] : []),
      ...(request.holdReason === undefined ? [] : [holdReviewLine(request.holdReason)]),
    ];
    await insertEvents(tx, rows(order.id, lines));
    await onInserted(order);

    if (claim) {
      await this.stock.sell(tx, claim, order.id);
      const moved = await this.ledger.move(tx, order, 'b2c_deliver', {
        actor: { type: 'system', id: null },
        completedBefore: 0,
        costBooked: false,
      });
      await insertEvents(tx, rows(order.id, stockDeliveryLines(claim.codes.length, moved)));
      await this.outbox.statusChanged(tx, {
        orderId: order.id,
        accountId: order.accountId,
        source: order.source,
        fromStatus: STOCK_DELIVERY_FROM,
        toStatus: order.status,
      });
    }
    if (begin.enqueueDispatch) await this.outbox.dispatchRequested(tx, order.id);
    return order;
  }
}

function rows(orderId: number, lines: readonly TimelineLine[]) {
  return lines.map((line) => ({
    orderId,
    type: line.type,
    fromStatus: line.fromStatus,
    toStatus: line.toStatus,
    actorType: line.actor.type,
    actorId: line.actor.id,
    data: line.data,
  }));
}
