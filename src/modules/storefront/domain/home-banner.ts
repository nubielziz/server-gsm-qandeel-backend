// Rules of the home page banners (decision 080): where a link may lead, how many banners fit and when an order is stale. Pure.

/** The most banners the home page holds. */
export const MAX_HOME_BANNERS = 12;

/** The longest banner title (it is also the picture's alt text), in characters. */
export const BANNER_TITLE_MAX = 120;

/** The longest banner link, in characters. */
export const BANNER_LINK_MAX = 500;

/** The smallest side of a banner picture, in pixels (the shop shows it large). */
export const BANNER_MIN_SIDE = 400;

/** What {@link parseBannerLink} answers: the link to store (`null` for none), or the reason it is refused. */
export type BannerLinkResult =
  { readonly ok: true; readonly link: string | null } | { readonly ok: false; readonly message: string };

const refuse = (message: string): BannerLinkResult => ({ ok: false, message });

// A path that starts with one "/" and then not "/" or "\" (a browser reads "/\host" as "//host", a link to another site).
const SITE_PATH = /^\/(?![/\\])/;

/**
 * Reads the link of a banner.
 *
 * Why: the link is clicked by every visitor of the home page, so it may only lead to a page of the site or to an `https` address:
 * never `javascript:`, `data:`, a plain `http:` address, a protocol-relative `//host` or a link with credentials. Nothing is
 * guessed or repaired: what is not a site path or an `https://` address is refused.
 *
 * @param raw the text staff typed; `null`, `undefined`, empty or blank means no link
 * @returns the trimmed link, `null` for none, or the refusal with its message
 */
export function parseBannerLink(raw: string | null | undefined): BannerLinkResult {
  const text = (raw ?? '').trim();
  if (text === '') return { ok: true, link: null };
  if (text.length > BANNER_LINK_MAX) return refuse(`Use at most ${BANNER_LINK_MAX} characters.`);
  // eslint-disable-next-line no-control-regex -- the point of the rule is to refuse control characters
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(text)) return refuse('Use no spaces or control characters.');
  if (SITE_PATH.test(text)) return { ok: true, link: text };
  // A backslash is read as "/" by browsers, so "https://host\@other" would lead to a different host than the one it shows.
  if (/^https:\/\//i.test(text) && !text.includes('\\')) {
    // The part between "https://" and the first "/", "?" or "#": it names the host, so it must exist and carry no "user@".
    const authority = text.slice('https://'.length).split(/[/?#]/, 1)[0]!;
    try {
      const url = new URL(text);
      if (authority !== '' && !authority.includes('@') && url.protocol === 'https:' && url.hostname !== '') {
        return { ok: true, link: text };
      }
    } catch {
      // Not an address: refused below.
    }
  }
  return refuse(
    'Use a path on this site such as /services, or a full address that starts with https:// and has no user name.',
  );
}

/**
 * Tells whether an order names exactly the banners that exist.
 *
 * Why: the console sends the order it saw; a banner added or deleted since (by another staff member) makes it stale, and saving it
 * would drop or misplace a banner, so the route refuses it and the console reloads.
 *
 * @param existing the ids of all banners now
 * @param sent the ids in the wanted order
 * @returns true when `sent` holds each existing id once and nothing else
 */
export function namesEveryBannerOnce(existing: readonly number[], sent: readonly number[]): boolean {
  if (existing.length !== sent.length) return false;
  const known = new Set(existing);
  return new Set(sent).size === sent.length && sent.every((id) => known.has(id));
}
