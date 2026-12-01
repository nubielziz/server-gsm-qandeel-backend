// Unit tests of the storefront price arithmetic (feature 14a): the retail floor (the effective cost, decision 081), the tax in
// cents, the locked rate and the conversion into the buyer's currency.
import { describe, expect, it } from 'bun:test';
import { Money } from '@src/common/money';
import {
  amountsOf,
  inCurrency,
  lockedFxRate,
  percentWire,
  retailNet,
  taxOn,
} from '@src/modules/storefront/domain/retail-quote';

const m = (text: string) => Money.of(text);

describe('retailNet', () => {
  // The storefront floor is catalog's: the effective cost (decision 081); for the demo's AT&T unlock it is 13.50.
  it('keeps the staff price when it is above the storefront floor', () => {
    expect(retailNet(m('25.99'), m('13.50')).toWire()).toBe('25.9900');
    expect(retailNet(m('13.51'), m('13.50')).toWire()).toBe('13.5100');
  });

  it('lifts a price that is under the storefront floor (the cost), however little', () => {
    expect(retailNet(m('13.00'), m('13.50')).toWire()).toBe('13.5000');
    expect(retailNet(m('13.49'), m('13.50')).toWire()).toBe('13.5000');
  });

  it('keeps a price exactly at the floor', () => {
    expect(retailNet(m('13.50'), m('13.50')).toWire()).toBe('13.5000');
  });

  it('rounds a price with more than two decimals up to the next cent, never down (B169)', () => {
    // A floor-clamped price: an effective cost of 4.2831 is the floor, and 4.2831 -> 4.29, not 4.28.
    expect(retailNet(m('4.2831'), m('4.2831')).toWire()).toBe('4.2900');
    expect(retailNet(m('3.00'), m('4.2831')).toWire()).toBe('4.2900');
    expect(retailNet(m('5.0001'), m('4.00')).toWire()).toBe('5.0100');
    expect(retailNet(m('5.0000'), m('4.00')).toWire()).toBe('5.0000');
  });
});

describe('taxOn', () => {
  it('rounds the tax half up to cents', () => {
    expect(taxOn(m('3.99'), '20.0000').toWire()).toBe('0.8000'); // 0.798
    expect(taxOn(m('25.99'), '19.0000').toWire()).toBe('4.9400'); // 4.9381
    expect(taxOn(m('10.25'), '10.0000').toWire()).toBe('1.0300'); // 1.025 rounds up
    expect(taxOn(m('9.99'), '0.0000').toWire()).toBe('0.0000');
  });
});

describe('amountsOf', () => {
  it('multiplies the unit price by the quantity before the tax', () => {
    const amounts = amountsOf(m('3.99'), 3, '20.0000');
    expect(amounts.net.toWire()).toBe('11.9700');
    expect(amounts.tax.toWire()).toBe('2.3900'); // 2.394
    expect(amounts.gross.toWire()).toBe('14.3600');
  });

  it('has no tax without a rate', () => {
    const amounts = amountsOf(m('25.99'), 1, '0.0000');
    expect(amounts.tax.isZero()).toBe(true);
    expect(amounts.gross.toWire()).toBe('25.9900');
  });
});

describe('lockedFxRate', () => {
  it('puts the markup on top of the market rate with 8 decimals', () => {
    expect(lockedFxRate('0.79000000', '1.5000')).toBe('0.80185000');
    expect(lockedFxRate('10.60000000', '1.5000')).toBe('10.75900000');
    expect(lockedFxRate('1.00000000', '0.0000')).toBe('1.00000000');
  });

  it('rounds half up at the eighth decimal', () => {
    expect(lockedFxRate('0.33333333', '1.0000')).toBe('0.33666666');
  });
});

describe('inCurrency', () => {
  it('converts the gross and the tax and keeps the three adding up', () => {
    const usd = amountsOf(m('3.99'), 1, '20.0000'); // net 3.99, tax 0.80, gross 4.79
    const gbp = inCurrency(usd, '0.80185000', 2);
    expect(gbp.gross.toWire()).toBe('3.8400'); // 3.84071
    expect(gbp.tax.toWire()).toBe('0.6400'); // 0.64148
    expect(gbp.net.toWire()).toBe('3.2000');
    expect(gbp.net.add(gbp.tax).eq(gbp.gross)).toBe(true);
  });

  it('rounds to the currency decimals (a zero-decimal currency has whole units)', () => {
    const jpy = inCurrency(amountsOf(m('3.99'), 1, '0.0000'), '150.50000000', 0);
    expect(jpy.gross.toWire()).toBe('600.0000'); // 600.495
    expect(jpy.tax.toWire()).toBe('0.0000');
    expect(jpy.net.toWire()).toBe('600.0000');
  });

  it('is the identity in USD', () => {
    const usd = amountsOf(m('25.99'), 1, '8.0000');
    const same = inCurrency(usd, '1.00000000', 2);
    expect(same.gross.eq(usd.gross)).toBe(true);
    expect(same.tax.eq(usd.tax)).toBe(true);
    expect(same.net.eq(usd.net)).toBe(true);
  });
});

describe('percentWire', () => {
  it('writes a percent with four decimals', () => {
    expect(percentWire('20')).toBe('20.0000');
    expect(percentWire('7.5')).toBe('7.5000');
  });
});
