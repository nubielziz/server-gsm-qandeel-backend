// The home page banners (decision 080; spec B-TBD home-banners): a route beyond the map (decision 035). The console's "Home banners" tab of Shop
// content uploads, edits, orders and deletes the pictures of the shop's hero slider; the shop reads the active ones from a public route.
// One row per route, not a CRUD row: the delete needs storefront:update (a CRUD row with storefront:* would ask for storefront:delete).
// Written in English only (decision 039): no Arabic sentence, the permission as auth text. The console calls the admin routes, so they
// have `successStatus`.
import { R } from '../lib/map-additions.mjs';

const SPEC = 'B-TBD home-banners';

export const rows = [
  R('admin', 'storefront', 'GET', '/admin/home-banners', undefined, 'storefront:read', 80, ['home_banners', 'files'], {
    en: 'List the home page banners with their picture, link, switch and position.',
    module: 'storefront',
    spec: SPEC,
    successStatus: 200,
  }),
  R(
    'admin',
    'storefront',
    'POST',
    '/admin/home-banners',
    undefined,
    'storefront:create',
    80,
    ['home_banners', 'files', 'audit_logs'],
    {
      en: 'Create a home page banner from a picture, a title and an optional link (active, last).',
      module: 'storefront',
      spec: SPEC,
      successStatus: 201,
    },
  ),
  R(
    'admin',
    'storefront',
    'PATCH',
    '/admin/home-banners/:id',
    undefined,
    'storefront:update',
    80,
    ['home_banners', 'audit_logs'],
    {
      en: 'Change the title or link of a home page banner, or switch it on or off.',
      module: 'storefront',
      spec: SPEC,
      successStatus: 200,
    },
  ),
  R(
    'admin',
    'storefront',
    'POST',
    '/admin/home-banners/:id/image',
    undefined,
    'storefront:update',
    80,
    ['home_banners', 'files', 'audit_logs'],
    {
      en: 'Replace the picture of a home page banner.',
      module: 'storefront',
      spec: SPEC,
      successStatus: 200,
    },
  ),
  R(
    'admin',
    'storefront',
    'DELETE',
    '/admin/home-banners/:id',
    undefined,
    'storefront:update',
    80,
    ['home_banners', 'audit_logs'],
    {
      en: 'Delete a home page banner (its stored picture stays).',
      module: 'storefront',
      spec: SPEC,
      successStatus: 204,
    },
  ),
  R(
    'admin',
    'storefront',
    'POST',
    '/admin/home-banners/order',
    undefined,
    'storefront:update',
    80,
    ['home_banners', 'audit_logs'],
    {
      en: 'Set the order of all home page banners in one call, all or none.',
      module: 'storefront',
      spec: SPEC,
      successStatus: 200,
    },
  ),
  R('store', 'content', 'GET', '/store/v1/home-banners', undefined, 'public', 80, ['home_banners', 'files'], {
    en: 'List the active home page banners in order.',
    module: 'storefront',
    spec: SPEC,
  }),
];
