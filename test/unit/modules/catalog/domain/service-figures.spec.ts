// Unit tests of the service figures: the first price of an import (decision 091), the floor (the effective cost, decision 081; the least amount
// on clearance, decision 083), the shop price (decision 083), margin, below-floor and the delivery time text.
import { describe, expect, it } from 'bun:test';
import { Money } from '@src/common/money';
import {
  deliveryTimeText,
  dollars,
  floorPrice,
  importPrice,
  isBelowFloor,
  marginPercent,
  shopPrice,
} from '@src/modules/catalog/domain/service-figures';

describe('importPrice (decision 091)', () => {
  it('is the cost itself: no profit is added', () => {
    expect(importPrice(Money.of('0.0001')).toWire()).toBe('0.0001');
    expect(importPrice(Money.of('0.08')).toWire()).toBe('0.0800');
    expect(importPrice(Money.of('13.5')).toWire()).toBe('13.5000');
    expect(importPrice(Money.of('100')).toWire()).toBe('100.0000');
  });

  it('keeps all four digits: the cost is not rounded to cents', () => {
    expect(importPrice(Money.of('0.4159')).toWire()).toBe('0.4159');
  });

  it('is 0.0200 for an item that costs nothing, because the database refuses a price of 0', () => {
    expect(importPrice(Money.of('0')).toWire()).toBe('0.0200');
    expect(importPrice(Money.zero()).toWire()).toBe('0.0200');
  });

  it('refuses a negative cost', () => {
    expect(() => importPrice(Money.of('-1'))).toThrow(RangeError);
  });
});

describe('floor, margin and below-floor', () => {
  it('is the effective cost itself: no profit is added (decision 081)', () => {
    expect(floorPrice(Money.of('13.5'), false).toWire()).toBe('13.5000');
    expect(floorPrice(Money.of('0.08'), false).toWire()).toBe('0.0800');
    expect(floorPrice(Money.of('0.0001'), false).toWire()).toBe('0.0001');
  });

  it('is the least amount above zero, 0.0001, when the service costs nothing', () => {
    expect(floorPrice(Money.zero(), false).toWire()).toBe('0.0001');
  });

  it('is where the first price of an import sits: a price equal to the cost is not below the floor, until the cost rises', () => {
    // Decision 091: an import starts at its cost, so the first price sits exactly on the floor; any price above it is fine too.
    const cost = Money.of('13.5');
    expect(importPrice(cost).toWire()).toBe(floorPrice(cost, false).toWire());
    expect(isBelowFloor(importPrice(cost), floorPrice(cost, false))).toBe(false);
    expect(isBelowFloor(Money.of('13.51'), floorPrice(cost, false))).toBe(false);
    // A later rise of the cost puts the first price below the floor, like any other price.
    expect(isBelowFloor(importPrice(cost), floorPrice(Money.of('13.51'), false))).toBe(true);
  });

  it('is the least amount, 0.0001, whatever the cost, while the service is on clearance (decision 083)', () => {
    expect(floorPrice(Money.of('13.5'), true).toWire()).toBe('0.0001');
    expect(floorPrice(Money.zero(), true).toWire()).toBe('0.0001');
    // A price under the cost is not below the floor of a service on clearance.
    expect(isBelowFloor(Money.of('5'), floorPrice(Money.of('13.5'), true))).toBe(false);
    expect(isBelowFloor(Money.of('5'), floorPrice(Money.of('13.5'), false))).toBe(true);
  });

  it('works out the margin on the price, half-up at four digits', () => {
    expect(marginPercent(Money.of('17.28'), Money.of('13.5')).toString()).toBe('21.8750');
    expect(marginPercent(Money.of('3'), Money.of('1')).toString()).toBe('66.6667');
    expect(marginPercent(Money.of('19.5'), Money.of('19.8')).toString()).toBe('-1.5385');
    expect(() => marginPercent(Money.zero(), Money.of('1'))).toThrow(RangeError);
  });

  it('is below the floor only when strictly under it', () => {
    expect(isBelowFloor(Money.of('13.4999'), floorPrice(Money.of('13.5'), false))).toBe(true);
    expect(isBelowFloor(Money.of('13.50'), floorPrice(Money.of('13.5'), false))).toBe(false);
    expect(isBelowFloor(Money.of('0.0001'), floorPrice(Money.zero(), false))).toBe(false);
    expect(isBelowFloor(Money.zero(), floorPrice(Money.zero(), false))).toBe(true);
  });
});

describe('shopPrice (decision 083)', () => {
  it('is the typed shop price when there is one, under the cost too', () => {
    expect(shopPrice(Money.of('25.99'), Money.of('13.5'))?.toWire()).toBe('25.9900');
    expect(shopPrice(Money.of('9'), Money.of('13.5'))?.toWire()).toBe('9.0000');
    expect(shopPrice(Money.of('4'), Money.zero())?.toWire()).toBe('4.0000');
  });

  it('is the effective cost when nothing is typed', () => {
    expect(shopPrice(null, Money.of('13.5'))?.toWire()).toBe('13.5000');
    expect(shopPrice(null, Money.of('0.0001'))?.toWire()).toBe('0.0001');
  });

  it('is null with nothing typed and a cost of 0: the shop has no price for the service', () => {
    expect(shopPrice(null, Money.zero())).toBeNull();
  });
});

describe('dollars', () => {
  it('shows at least two and at most four decimals', () => {
    expect(dollars(Money.of('12.5'))).toBe('$12.50');
    expect(dollars(Money.of('0.0825'))).toBe('$0.0825');
    expect(dollars(Money.of('7'))).toBe('$7.00');
  });
});

describe('deliveryTimeText', () => {
  it('writes minutes, hours and days', () => {
    expect(deliveryTimeText(1)).toBe('1 min');
    expect(deliveryTimeText(45)).toBe('45 min');
    expect(deliveryTimeText(60)).toBe('1 hour');
    expect(deliveryTimeText(120)).toBe('2 hours');
    expect(deliveryTimeText(90)).toBe('1 h 30 min');
    expect(deliveryTimeText(1440)).toBe('1 day');
    expect(deliveryTimeText(2880)).toBe('2 days');
    expect(deliveryTimeText(1800)).toBe('1 d 6 h');
    expect(deliveryTimeText(1830)).toBe('1 d 6 h 30 min');
  });

  it('refuses a value that is not a whole number from 1', () => {
    expect(() => deliveryTimeText(0)).toThrow(RangeError);
    expect(() => deliveryTimeText(1.5)).toThrow(RangeError);
  });
});
