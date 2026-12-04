// Unit tests of listWhere's search term (decision 047): a search with no field left to search matches no row; and of `bigintArray`, which
// binds a list of ids as one parameter (decision 090).
import { describe, expect, it } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bigintArray, listWhere } from '@src/infra/db/list-sql';

const dialect = new PgDialect();
const columns = { name: sql`c.name`, email: sql`c.email` };

describe('listWhere search', () => {
  it('matches the listed fields, case-insensitively and escaped', () => {
    const where = listWhere({ filters: [], search: { text: '50%_x', fields: ['name', 'email'] } }, columns);
    const query = dialect.sqlToQuery(where!);
    expect(query.sql).toBe('(c.name ilike $1 or c.email ilike $2)');
    expect(query.params).toEqual(['%50\\%\\_x%', '%50\\%\\_x%']);
  });

  it('matches no row when no field is left to search (a caller who may not search addresses)', () => {
    const where = listWhere({ filters: [], search: { text: 'jane', fields: [] } }, columns);
    expect(dialect.sqlToQuery(where!)).toEqual({ sql: 'false', params: [] });
    const withFilter = listWhere(
      { filters: [{ field: 'name', op: 'eq', values: ['a'] }], search: { text: 'jane', fields: [] } },
      columns,
    );
    expect(dialect.sqlToQuery(withFilter!).sql).toBe('c.name = $1 and false');
  });

  it('has no condition without a search or a filter', () => {
    expect(listWhere({ filters: [], search: undefined }, columns)).toBeUndefined();
  });
});

describe('bigintArray', () => {
  it('binds the ids as one array parameter, however many there are', () => {
    const ids = Array.from({ length: 10_000 }, (_, i) => i + 1);
    const query = dialect.sqlToQuery(bigintArray(ids));
    expect(query.sql).toBe('$1::bigint[]');
    expect(query.params).toHaveLength(1);
    expect(String(query.params[0]).startsWith('{1,2,3,')).toBe(true);
    expect(String(query.params[0]).endsWith(',9999,10000}')).toBe(true);
  });

  it('keeps the order and the repeats of the ids it is given', () => {
    expect(dialect.sqlToQuery(bigintArray([30, 1, 30])).params).toEqual(['{30,1,30}']);
  });

  it('is an empty array for no ids', () => {
    expect(dialect.sqlToQuery(bigintArray([])).params).toEqual(['{}']);
  });

  it('sits inside a larger statement as one more parameter', () => {
    const query = dialect.sqlToQuery(
      sql`select * from services where id = any(${bigintArray([5, 6])}) and sort > ${3}`,
    );
    expect(query.sql).toBe('select * from services where id = any($1::bigint[]) and sort > $2');
    expect(query.params).toEqual(['{5,6}', 3]);
  });
});
