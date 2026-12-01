import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import sitemap from '@astrojs/sitemap';
import fs from 'node:fs';
import path from 'node:path';

function hugoUrlize(input) {
  return input
    .trim()
    .toLowerCase()
    .replace(/&/g, '')
    .replace(/[^a-z0-9\s_-]+/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Computes which /tags/<slug>/ pages are indexable (ai tab or >= 3 published posts),
 * matching the exact `noindex` rule in src/pages/tags/[tag].astro.
 */
function getIndexableTagSlugs() {
  const counts = new Map();
  const root = path.resolve('./src/content/blogs');

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.md')) {
        const text = fs.readFileSync(full, 'utf-8');
        if (/^draft:\s*true/m.test(text)) continue;
        const m = text.match(/^tags:\s*\[([^\]]+)\]/m);
        if (!m) continue;
        const seenInPost = new Set();
        for (const tm of m[1].matchAll(/"([^"]+)"|'([^']+)'/g)) {
          const slug = hugoUrlize(tm[1] || tm[2] || '');
          if (slug && !seenInPost.has(slug)) {
            seenInPost.add(slug);
            counts.set(slug, (counts.get(slug) ?? 0) + 1);
          }
        }
      }
    }
  }

  walk(root);
  const indexable = new Set(['ai', 'gcp', 'azure']);
  for (const [slug, count] of counts.entries()) {
    if (count >= 3) indexable.add(slug);
  }
  return indexable;
}

const indexableTagSlugs = getIndexableTagSlugs();

export default defineConfig({
  site: 'https://blog.seifbassem.com',
  trailingSlash: 'always',
  output: 'static',
  integrations: [
    sitemap({
      filter: (page) => {
        if (
          page.endsWith('/search/') ||
          page.endsWith('/contact/') ||
          page.endsWith('/404/')
        ) {
          return false;
        }
        const tagMatch = page.match(/\/tags\/([^/]+)\/$/);
        if (tagMatch) {
          return indexableTagSlugs.has(tagMatch[1]);
        }
        return true;
      },
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
  markdown: {
    shikiConfig: {
      theme: 'github-dark-default',
      wrap: true,
    },
  },
});
