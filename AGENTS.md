# AGENTS.md — `sebassem/myBlog` (`blog.seifbassem.com`)

Guidance for AI coding agents working on Seif Bassem's Cloud & AI technical blog.

## Architecture & Tech Stack
- **Framework:** Astro 5 (static output) + Tailwind CSS v4 + Pagefind full-text search.
- **Design System:** Neo-brutalist light theme + calm dark mode toggle, `Google Sans Flex` + `Google Sans Code`, aligned with `seifbassem.com`.
- **Hosting & Media:** Deployed to **Azure Static Web Apps** behind Cloudflare. Blog images are hosted on **Cloudflare R2 (`images.seifbassem.com`)** and backed up to Azure Blob Storage via `.github/workflows/sync-r2-to-azure-backup.yml` (keyless Entra ID OIDC).
- **Integrations:** Exposes `/posts.json` (consumed dynamically by `seifbassem.com`), `/llms.txt`, `/rss.xml`, and `/sitemap-index.xml`.

## Content, Taxonomy & SEO Invariants
1. **Top-Level Filter Tabs (`src/config/site.ts`):**
   - `AI` -> `/tags/ai/`
   - `Google Cloud` -> `/tags/gcp/` (always tag Google Cloud posts with `"GCP"`, not `"Google Cloud"`)
   - `Azure` -> `/tags/azure/` (keep `"Azure"` on Azure community posts too)
   - `Community` -> `/categories/community/` (never use `"contributions"`; old `/categories/contributions` 301-redirects in `staticwebapp.config.json`)
2. **Canonical Tag Naming:**
   - Use `"Gemini Platform"` (never `"Gemini_platform"` or `"Vertex AI"`).
   - Use `"GCP"` for Google Cloud posts so they appear under the **Google Cloud** tab.
3. **SEO & Sitemap Rules (Enforced in CI):**
   - Keep `noindex, follow` on archive/utility routes (`/tags/*`, `/categories/*`, `/page/*`, `/search/`).
   - Never include `/tags/`, `/categories/`, or `/page/` URLs in `dist/sitemap-0.xml` (configured in `astro.config.mjs` and verified in the SWA workflow).
   - Always write a concise, custom `description:` frontmatter (120-160 chars) on every new post.
   - Set `draft: true` when creating unfinished drafts; flip to `draft: false` only when ready to publish.
4. **Embeds & Diagrams:**
   - Every YouTube `<iframe>` MUST include `referrerpolicy="strict-origin-when-cross-origin"` (prevents YouTube Error 153).
   - Use valid Mermaid syntax inside fenced `mermaid` blocks (never ASCII art).
5. **Writing & Branding Style:**
   - First-person, practical Cloud & AI Architect tone (clear tables, real trade-offs, concise code snippets).
   - Avoid em-dashes (`—`) in prose; use colons, commas, parentheses, or hyphens instead.
   - Keep `src/pages/about.astro` company-neutral.

## Verification Commands
Run before opening a PR:
- **Full build + Pagefind index:** `npm run build`
- **Verify outputs:** Confirm `dist/posts.json` is valid JSON, `dist/llms.txt` exists, and `dist/sitemap-0.xml` contains no `/tags/`, `/categories/`, or `/page/` URLs.

## Git & PR Workflow
- `main` is protected and requires PR reviews. Always work on a feature branch and open a PR; never push directly to `main` or bypass branch protection.
- Never commit static credentials, SAS tokens, or secrets.
