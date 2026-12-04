// The order of the shop's list in group order (`StorefrontServices.inGroupOrder`, decision 090): the group's position (the order of the
// menu), then the staff's order inside the group (`services.sort`, then the name: the console's Product / Services table), then the id.
// The position of a group and of a service differ from their id order here, so only the rule can produce the expected sequences.
// Real Postgres.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { Database } from '@src/infra/db';
import {
  countServicesByCategory,
  findServiceIdsInGroupOrder,
} from '@src/modules/catalog/infra/storefront-services.repository';
import { insertCategory, insertService } from '../../support/catalog';
import { closeTestDb, resetDb, testDb } from '../../support/db';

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

/**
 * Three groups made in the order late, early, tied (ids ascending) whose `sort` says early, tied, late (early and tied have the same
 * `sort`, so the id decides between them), and services made so that no id order, name order or creation order is the answer.
 */
async function shop() {
  const late = await insertCategory(db, { name: 'Late', sort: 2 });
  const early = await insertCategory(db, { name: 'Early', sort: 1 });
  const tied = await insertCategory(db, { name: 'Tied', sort: 1 });
  const alpha = await insertService(db, late, { name: 'Alpha', sort: 0 });
  const bravo = await insertService(db, early, { name: 'Bravo', sort: 5 });
  const charlie = await insertService(db, early, { name: 'Charlie', sort: 1 });
  // The same position as Bravo: the name decides, so Able goes before Bravo although it was made later.
  const able = await insertService(db, early, { name: 'Able', sort: 5 });
  const delta = await insertService(db, tied, { name: 'Delta' });
  // The same position and the same name: the id decides.
  const echoFirst = await insertService(db, tied, { name: 'Echo' });
  const echoSecond = await insertService(db, tied, { name: 'Echo' });
  const categoryOf = new Map([
    [alpha, late],
    [bravo, early],
    [charlie, early],
    [able, early],
    [delta, tied],
    [echoFirst, tied],
    [echoSecond, tied],
  ]);
  return {
    categories: { late, early, tied },
    inOrder: [charlie, able, bravo, delta, echoFirst, echoSecond, alpha],
    categoryOf,
  };
}

describe('the services in group order', () => {
  it('orders by the group position, the position inside the group, the name, then the id', async () => {
    const world = await shop();
    expect(await findServiceIdsInGroupOrder(db, [...world.categoryOf.keys()])).toEqual(world.inOrder);
  });

  it('gives the same order whatever order the ids come in, and each id once', async () => {
    const world = await shop();
    const scrambled = [...world.inOrder].reverse();
    expect(await findServiceIdsInGroupOrder(db, scrambled)).toEqual(world.inOrder);
    expect(await findServiceIdsInGroupOrder(db, [...world.inOrder, ...world.inOrder])).toEqual(world.inOrder);
  });

  it('orders only the ids it is given, and leaves an unknown id out', async () => {
    const world = await shop();
    const [first, , third, , , sixth] = world.inOrder;
    expect(await findServiceIdsInGroupOrder(db, [sixth!, 987_654, first!, third!])).toEqual([first!, third!, sixth!]);
    expect(await findServiceIdsInGroupOrder(db, [])).toEqual([]);
    expect(await findServiceIdsInGroupOrder(db, [987_654])).toEqual([]);
  });

  it('answers a long list as one array parameter', async () => {
    const world = await shop();
    // More ids than Postgres takes placeholders in one statement (65 535): most are unknown, and one placeholder per id would fail.
    const many = Array.from({ length: 70_000 }, (_, i) => 1_000_000 + i);
    expect(await findServiceIdsInGroupOrder(db, [...many, ...world.inOrder])).toEqual(world.inOrder);
  });

  it('puts the groups in the order of the menu: the first appearance of each group is the order of the category counts', async () => {
    const world = await shop();
    const ids = [...world.categoryOf.keys()];
    const ordered = await findServiceIdsInGroupOrder(db, ids);
    const appearances = [...new Set(ordered.map((id) => world.categoryOf.get(id)))];
    expect(appearances).toEqual([world.categories.early, world.categories.tied, world.categories.late]);
    expect(appearances).toEqual((await countServicesByCategory(db, ids)).map((row) => row.id));
  });
});
