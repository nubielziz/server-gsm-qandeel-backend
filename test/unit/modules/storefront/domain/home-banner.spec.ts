// Tests of the home banner rules (decision 080): where a link may lead, and when an order names every banner once.
import { describe, expect, it } from 'bun:test';
import { BANNER_LINK_MAX, namesEveryBannerOnce, parseBannerLink } from '@src/modules/storefront/domain/home-banner';

const link = (raw: string | null | undefined) => {
  const result = parseBannerLink(raw);
  return result.ok ? result.link : `refused: ${result.message}`;
};

describe('parseBannerLink', () => {
  it.each([null, undefined, '', '   ', '\n\t '])('reads %p as no link', (raw) => {
    expect(parseBannerLink(raw)).toEqual({ ok: true, link: null });
  });

  it.each([
    '/',
    '/services',
    '/services/12-apple-unlock',
    '/help?q=imei&x=1#top',
    '/a/b/',
    '/%2F/evil',
    '/a\\b',
    '/javascript:alert(1)',
  ])('accepts the site path %p', (raw) => {
    expect(link(raw)).toBe(raw);
  });

  it.each([
    'https://example.com',
    'https://example.com/',
    'https://shop.example.com/path?x=1#y',
    'https://example.com:8443/a',
    'https://[2001:db8::1]/a',
    'HTTPS://EXAMPLE.COM/a',
  ])('accepts the https address %p', (raw) => {
    expect(link(raw)).toBe(raw);
  });

  it('trims the text around the link and keeps the rest as typed', () => {
    expect(link('  /services \n')).toBe('/services');
    expect(link('\thttps://example.com/a  ')).toBe('https://example.com/a');
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://example.com/a',
    'mailto:someone@example.com',
    'tel:+441234567890',
  ])('refuses the scheme in %p', (raw) => {
    expect(link(raw)).toStartWith('refused:');
  });

  it.each([
    'http://example.com',
    'HTTP://example.com/a',
    'http:example.com',
    'https:example.com',
    'https:/example.com',
  ])('refuses %p: only https:// is an absolute address', (raw) => {
    expect(link(raw)).toStartWith('refused:');
  });

  it.each([
    '//evil.example',
    '//evil.example/a',
    '///evil.example',
    '/\\evil.example',
    '/\\/evil.example',
    '\\\\evil.example',
    '\\/evil.example',
  ])('refuses %p: a browser would leave the site', (raw) => {
    expect(link(raw)).toStartWith('refused:');
  });

  it.each([
    'https://user@example.com',
    'https://user:secret@example.com/a',
    'https://:secret@example.com',
    'https://@example.com',
    'https://example.com\\@evil.example',
    'https://',
    'https:///a',
    'https://exa mple.com',
  ])('refuses %p: credentials, no host or a host that a browser reads another way', (raw) => {
    expect(link(raw)).toStartWith('refused:');
  });

  it.each([
    '/a b',
    '/a\tb',
    '/a\nb',
    '/a\u0000b',
    '/a\u001fb',
    '/a\u007fb',
    '/a\u0085b',
    '/a\u00a0b',
    '/a\u2028b',
    '\u0001/a',
    'https://example.com/a b',
    'https://example.com/a\r\nHost: evil',
  ])('refuses %p: whitespace or a control character', (raw) => {
    expect(link(raw)).toBe('refused: Use no spaces or control characters.');
  });

  it.each(['services', 'example.com', 'www.example.com', '?x=1', '#top', '.', 'about:blank', 'localhost:3000'])(
    'refuses %p: neither a site path nor an https address',
    (raw) => {
      expect(link(raw)).toStartWith('refused:');
    },
  );

  it('accepts 500 characters and refuses 501', () => {
    const path = (length: number) => '/' + 'a'.repeat(length - 1);
    expect(link(path(BANNER_LINK_MAX))).toBe(path(BANNER_LINK_MAX));
    expect(link(path(BANNER_LINK_MAX + 1))).toBe(`refused: Use at most ${BANNER_LINK_MAX} characters.`);
    const address = (length: number) => 'https://example.com/' + 'a'.repeat(length - 'https://example.com/'.length);
    expect(link(address(BANNER_LINK_MAX))).toBe(address(BANNER_LINK_MAX));
    expect(link(address(BANNER_LINK_MAX + 1))).toStartWith('refused:');
  });
});

describe('namesEveryBannerOnce', () => {
  it('is true for the same ids in any order', () => {
    expect(namesEveryBannerOnce([1, 2, 3], [3, 1, 2])).toBe(true);
    expect(namesEveryBannerOnce([5], [5])).toBe(true);
    expect(namesEveryBannerOnce([], [])).toBe(true);
  });

  it('is false for a missing, an extra, an unknown or a repeated id', () => {
    expect(namesEveryBannerOnce([1, 2, 3], [1, 2])).toBe(false);
    expect(namesEveryBannerOnce([1, 2], [1, 2, 3])).toBe(false);
    expect(namesEveryBannerOnce([1, 2, 3], [1, 2, 9])).toBe(false);
    expect(namesEveryBannerOnce([1, 2, 3], [1, 2, 2])).toBe(false);
    expect(namesEveryBannerOnce([1, 2], [])).toBe(false);
    expect(namesEveryBannerOnce([], [1])).toBe(false);
  });
});
