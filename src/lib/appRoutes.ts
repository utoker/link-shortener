// The first path segment of every route in src/app: reqq.cc/<segment> is (or
// leads into) one of the site's own pages, never a short link. The proxy lets
// these through without a slug lookup, and they are reserved slugs, so no
// short link can take one.
//
// src/lib/__tests__/appRoutes.test.ts compares this list with the folders in
// src/app and fails when a route is added or removed without updating it.
export const APP_ROUTES: readonly string[] = [
  '404',
  'about',
  'api',
  'auth',
  'bitly-alternative',
  'blocked',
  'link-checker',
  'link-click-counter',
  'links',
  'privacy',
  'protected',
  'qr-code-generator',
  'rebrandly-alternative',
  'terms',
  'tinyurl-alternative',
  'url-shortener-without-sign-up',
  'utm-builder',
];
