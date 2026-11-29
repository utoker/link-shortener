import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROUTES } from '../appRoutes';
import { isReservedSlug } from '../reservedSlugs';

const APP_DIR = path.join(__dirname, '..', '..', 'app');

/**
 * The first URL segment of every page and route handler under src/app, read
 * from the folders the way Next.js routes them: (group) folders add nothing
 * to the URL, @slot folders neither, and _private folders aren't routes.
 */
function firstSegmentsOnDisk(): string[] {
  const found = new Set<string>();
  const walk = (dir: string, segments: string[]) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const name = entry.name;
        if (name.startsWith('_') || name === '__tests__') continue;
        const inUrl = !/^\(.*\)$/.test(name) && !name.startsWith('@');
        walk(path.join(dir, name), inUrl ? [...segments, name] : segments);
      } else if (/^(page|route)\.(tsx?|jsx?|mdx)$/.test(entry.name)) {
        if (segments.length > 0) found.add(segments[0]);
      }
    }
  };
  walk(APP_DIR, []);
  return Array.from(found).sort();
}

describe('APP_ROUTES', () => {
  it('should list exactly the routes in src/app', () => {
    // Fails when a page is added without listing it (the proxy would then
    // look it up as a short link and show the 404 page) or when a listed
    // page is removed.
    expect([...APP_ROUTES].sort()).toEqual(firstSegmentsOnDisk());
  });

  it('should find the routes it is meant to find', () => {
    // guards the folder walk itself: nested and dynamic routes count
    const onDisk = firstSegmentsOnDisk();
    expect(onDisk).toContain('about'); // about/page.tsx
    expect(onDisk).toContain('links'); // links/[slug]/stats/page.tsx
    expect(onDisk).toContain('api'); // api/cron/link-check/route.ts
    expect(onDisk).not.toContain('actions'); // server actions, no page
    expect(onDisk).not.toContain('context');
  });

  it('should reserve every route so no short link can take it', () => {
    for (const route of APP_ROUTES) expect(isReservedSlug(route)).toBe(true);
  });
});
