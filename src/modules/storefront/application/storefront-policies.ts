// StorefrontPolicies: the storefront switches staff set in Settings (guest checkout, the withdrawal waiver).
// They live as flat keys of the settings table (RULES settings 3); feature 16 builds the route that writes them.
// StorefrontShopSettings: the shop settings of decision 088 (the Help Center switch, the hidden service types, the contact details) the
// public shop reads on every request, through the cached settings snapshot.
import { Injectable } from '@nestjs/common';
import type { DbExecutor } from '../../../infra/db';
import { SettingsReader, SettingsService } from '../../platform';
import { type ShopSettings, shopSettingsOf } from '../domain/policy-rules';

/** The switches the storefront reads. */
export interface StorefrontPolicySwitches {
  /** Off means an account is required at checkout. */
  readonly guestCheckout: boolean;
  /** On means a checkout records the waiver of the withdrawal right, and a session is not complete without it. */
  readonly withdrawalWaiver: boolean;
}

/** `autoRefundFailed` is on until staff turn it off (the console's hint: "refunded without waiting for a person"). */
export const DEFAULT_AUTO_REFUND_FAILED = true;

/** Every switch is on until staff turn it off (the demo's defaults). */
export const DEFAULT_POLICY_SWITCHES: StorefrontPolicySwitches = {
  guestCheckout: true,
  withdrawalWaiver: true,
};

/**
 * Reads the storefront policy switches.
 *
 * Why: RULES settings 5: `guestCheckout` off makes an account required, `withdrawalWaiver` makes checkout record the waiver
 * consent. A key that was never set, or holds anything but `true` or
 * `false`, means the default (on): the shop keeps selling when a setting row is missing or damaged.
 *
 * Side effects: none (reads only).
 */
@Injectable()
export class StorefrontPolicies {
  constructor(private readonly settings: SettingsService) {}

  /**
   * Reads the two switches.
   *
   * @param db the database or a transaction to read with
   * @returns the switches, defaults filled in
   */
  async switches(db: DbExecutor): Promise<StorefrontPolicySwitches> {
    const read = async (key: keyof StorefrontPolicySwitches): Promise<boolean> => {
      const value = await this.settings.get(key, db);
      return typeof value === 'boolean' ? value : DEFAULT_POLICY_SWITCHES[key];
    };
    return {
      guestCheckout: await read('guestCheckout'),
      withdrawalWaiver: await read('withdrawalWaiver'),
    };
  }

  /**
   * Reads `autoRefundFailed`: whether a storefront order the system rejects (a supplier's rejection) is refunded by the system.
   *
   * Why: RULES settings 5: on means the money goes back without waiting for a person; off means the rejection opens a refund request that
   * staff approve. It is read apart from {@link switches} because only the order engine needs it, at the moment of a rejection.
   * Like the others it is on until staff turn it off, and anything but `true` or `false` in the row means on.
   *
   * @param db the database or a transaction to read with
   * @returns false only when staff switched it off
   */
  async autoRefundFailed(db: DbExecutor): Promise<boolean> {
    const value = await this.settings.get('autoRefundFailed', db);
    return typeof value === 'boolean' ? value : DEFAULT_AUTO_REFUND_FAILED;
  }
}

/**
 * Reads the shop settings of decision 088: whether the Help Center is on, which service types the shop hides, and the contact details of
 * the footer.
 *
 * Why: decision 088 (the owner's three requests): `GET /store/v1/config` shows them, the public catalog and search reads leave the hidden
 * types out, and the public help routes answer nothing while the Help Center is off. Every public request reads them, so they come from
 * the settings snapshot `SettingsReader` caches (one cache read for all keys, 60 seconds at most; `PATCH /admin/storefront/settings`
 * clears it after its commit). A missing or damaged row reads as the default (`shopSettingsOf`), so the shop keeps working.
 *
 * Side effects: none (reads the settings snapshot, `gsm:{env}:platform:settings:all`).
 */
@Injectable()
export class StorefrontShopSettings {
  constructor(private readonly reader: SettingsReader) {}

  /**
   * Reads the shop settings.
   *
   * @returns the Help Center switch, the hidden service types (never every type) and the contact details, defaults filled in
   */
  async read(): Promise<ShopSettings> {
    return shopSettingsOf(await this.reader.all());
  }
}
