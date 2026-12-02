// The ids the shop's lists start from (`StorefrontServices.priced`, decision 083): a service is in them when the retail group may buy it, it
// has a shop price (typed, else a cost above zero) and its listing is switched on. The ceiling counts listed services only: since nearly
// every service has a cost, a ceiling counted before the listing would fill with services that have no shop page. Real Postgres.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { Database } from '@src/infra/db';
import { findPricedServiceIds } from '@src/modules/catalog/infra/storefront-services.repository';
import { insertCategory, insertService } from '../../support/catalog';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { insertDemoGroups } from '../../support/pricing';
import { insertListingRow } from '../../support/storefront';

let db: Database;

beforeAll(async () => {
  ({ db } = await testDb());
});
beforeEach(async () => {
  await resetDb();
});
afterAll(async () => {
  await resetDb();
  await closeTestDb();
});

/** Services with a cost (so each has a shop price), in id order, in a category open to every group. */
async function costed(count: number): Promise<number[]> {
  const categoryId = await insertCategory(db, { name: 'Carrier unlock' });
  const ids: number[] = [];
  for (let i = 0; i < count; i += 1) {
    ids.push(await insertService(db, categoryId, { cost: '4.0000', effectiveCost: '4.0000', basePrice: '5.0000' }));
  }
  return ids;
}

describe('the priced ids of the shop', () => {
  it('holds only services whose listing is switched on, and counts its ceiling over them alone', async () => {
    const { retail } = await insertDemoGroups(db);
    const [noPage, switchedOff, listed] = await costed(3);
    await insertListingRow(db, switchedOff!, { isListed: false });
    await insertListingRow(db, listed!, { isListed: true });

    expect(await findPricedServiceIds(db, retail)).toEqual([listed!]);
    // A ceiling of one: the first costed services (no page, a page switched off) must not take the place of the listed one.
    expect(await findPricedServiceIds(db, retail, {}, 1)).toEqual([listed!]);
    expect(noPage).toBeLessThan(listed!);
  });
});
