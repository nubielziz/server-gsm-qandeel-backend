// Field schemas the storefront content contracts share (feature 15): titles, slugs and Markdown bodies. English only (decision 039,
// B224): there is no language field. Shapes follow the console's types (frontend src/features/storefront/types); limits are the
// server's own.
import { z } from 'zod';

/**
 * A title, trimmed, 1 to `max` characters (200 unless said otherwise).
 *
 * @param empty the message for an empty title
 * @param max the most characters accepted
 * @returns the field schema
 */
export const titleField = (empty: string, max = 200) =>
  z.string().trim().min(1, empty).max(max, `Use at most ${max} characters.`);

/**
 * The longest title customers see on a listing.
 *
 * Why: decision 085: the automatic publish puts the whole title on the shop, whatever its length (the 200-character block is gone), so staff
 * must be able to save a listing whose published title is longer. A title is a shop page's heading, not a text: 500 characters is far over
 * the titles the naming makes (a service name staff type has at most 120 characters; the naming adds device and carrier words) and still a
 * sane bound.
 */
export const LISTING_TITLE_MAX = 500;

/** A slug as typed: trimmed; its form is checked by the use case (`chooseSlug`) so the answer can name the field. */
export const SlugField = z.string().trim().max(120, 'Use at most 120 characters.');

/** An SEO title: trimmed, up to 200 characters, empty clears it. */
export const SeoTitleField = z.string().trim().max(200, 'Use at most 200 characters.');

/** An SEO description: trimmed, up to 400 characters, empty clears it. */
export const SeoDescriptionField = z.string().trim().max(400, 'Use at most 400 characters.');

/**
 * One line of text: trimmed, no control characters (a new line, a tab), at most `max` characters; empty clears it.
 *
 * @param max the most characters accepted
 * @returns the field schema
 */
export const oneLine = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Use at most ${max} characters.`)
    // eslint-disable-next-line no-control-regex -- the point of the rule is to refuse control characters
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), { error: 'Use one line, without line breaks or tabs.' });

/** A country on a listing: empty, or two letters (stored upper case). */
export const ListingCountryField = z
  .string()
  .trim()
  .regex(/^([A-Za-z]{2})?$/, 'Use a two-letter country code like GB, or leave it empty.')
  .transform((value) => value.toUpperCase());

/** The position of a listing in the shop's own order: a whole number from 0 to 1 000 000. */
export const ListingSortField = z.number().int('Enter a whole number.').min(0, 'Enter 0 or more.').max(1_000_000);

/**
 * Markdown exactly as typed (spaces and new lines kept); HTML inside is stored as sent.
 *
 * @param max the most characters accepted
 * @returns the field schema
 */
export const markdown = (max: number) => z.string().max(max, `Use at most ${max} characters.`);

/**
 * Markdown that may not be blank (a help answer, a legal text).
 *
 * @param max the most characters accepted
 * @param empty the message for a blank text
 * @returns the field schema
 */
export const requiredMarkdown = (max: number, empty: string) =>
  markdown(max).refine((value) => value.trim() !== '', { error: empty });

/** The largest page or legal body, in characters. */
export const BODY_MAX = 200_000;

/** The largest help answer, in characters. */
export const ANSWER_MAX = 50_000;
