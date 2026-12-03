// Unit test of the catalog's copy of the suppliers module's main-box check (decision 085): `hasSupplierMainBox(raw)` is true exactly when
// `supplierMainInput(raw)` finds a box, on the shapes real Dhru panels write and on the edge cases of the check.
import { describe, expect, it } from 'bun:test';
import { hasSupplierMainBox } from '@src/modules/catalog/infra/foreign-reads.repository';
import { supplierMainInput } from '@src/modules/suppliers/domain/supplier-main-input';

const box = (custom: unknown) => ({ SERVICEID: '12', SERVICENAME: 'Remote', CUSTOM: custom });

const SAMPLES: ReadonlyArray<readonly [string, unknown]> = [
  [
    'a Dhru Fusion serial box',
    box({ allow: '1', bulk: '0', customname: 'Serial Number', customlen: '12', maxlength: '12', regex: '' }),
  ],
  ['allow as a number', box({ allow: 1, customname: 'ECID' })],
  ['allow as true', box({ allow: true, customname: 'ECID' })],
  ['allow with spaces', box({ allow: ' 1 ', customname: 'ECID' })],
  ['allow off', box({ allow: '0', customname: 'Serial Number' })],
  ['allow missing', box({ customname: 'Serial Number' })],
  ['allow as on', box({ allow: 'on', customname: 'Serial Number' })],
  ['no name', box({ allow: '1' })],
  ['an empty name', box({ allow: '1', customname: '  \t ' })],
  ['a name as a number', box({ allow: '1', customname: 12 })],
  ['a name that only says IMEI', box({ allow: '1', customname: 'IMEI' })],
  ['IMEI No.', box({ allow: '1', customname: ' IMEI No. ' })],
  ['IMEI number', box({ allow: '1', customname: 'imei-number' })],
  ['IMEI or serial', box({ allow: '1', customname: 'IMEI or Serial' })],
  ['an Arabic name', box({ allow: '1', customname: '\u0627\u0644\u0631\u0642\u0645' })],
  ['a long name', box({ allow: '1', customname: `${'Serial '.repeat(40)}IMEI` })],
  ['CUSTOM as a list', box([{ allow: '1', customname: 'Serial' }])],
  ['CUSTOM as text', box('Serial')],
  ['CUSTOM null', box(null)],
  ['no CUSTOM', { SERVICEID: '12' }],
  ['raw null', null],
  ['raw a list', [{ CUSTOM: { allow: '1', customname: 'Serial' } }]],
  ['an inherited CUSTOM', Object.create({ CUSTOM: { allow: '1', customname: 'Serial' } })],
];

describe('hasSupplierMainBox', () => {
  it('agrees with the suppliers module on every sample', () => {
    for (const [name, raw] of SAMPLES) {
      expect(hasSupplierMainBox(raw), name).toBe(supplierMainInput(raw) !== null);
    }
  });

  it('finds a serial box and refuses a box named only IMEI', () => {
    expect(hasSupplierMainBox(box({ allow: '1', customname: 'Serial Number' }))).toBe(true);
    expect(hasSupplierMainBox(box({ allow: '1', customname: 'IMEI' }))).toBe(false);
  });
});
