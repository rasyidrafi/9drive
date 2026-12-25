# Folio UI

- Use a single masthead and centered column. Align navigation, `PageHeader`, section titles and content. Keep one sentence-case `h1`. Place context above it and primary actions alongside it.
- Reuse shared controls, layout and CSS tokens. Match focus, hover, loading, empty and error states across tabs. Reserve final geometry while loading. Respect reduced motion and native window controls.
- Preserve actions, permissions, filters, pagination, bulk operations, progress and recovery. Hide technical detail behind disclosure, never warnings or consent. Use switches for settings and checkboxes for selection or consent.
- Keep Workers and Jobs split by Thumbnails, Compression and AI when available. Show file, task, status and action before IDs or logs. Do not invent controls or change defaults in mockups.

## Color, type and surface

The source of truth is `frontend/src/style.css`. Use semantic CSS variables or the matching Tailwind utilities (`text-ink`, `bg-surface`, `border-line`, `font-display`). Keep legacy palette mappings out of new components. Don't set colors on every descendant, override utilities with `!important`, or rely on animated glass, glowing buttons, blue gradients or transparent menus.

| Role | Light | Dark | Use |
| --- | --- | --- | --- |
| `--paper` | `#f9f7ee` | `#14221d` | Application canvas |
| `--surface` | `#fffdf6` | `#1d3029` | Sheets, inputs, selected controls |
| `--inset` | `#efeee4` | `#253a31` | Search, quiet hover, switch track |
| `--ink` | `#193e33` | `#f4f0de` | Names, titles, line icons |
| `--dim` | `#606e61` | `#b3bfaf` | Dates, sizes, hints |
| `--line` / `--edge` | `#dadbcf` / `#c6cbbc` | `#384e43` / `#52695b` | Dividers / control edges |
| `--primary` | `#204f3b` | `#33684e` | Filled action with white text |
| `--accent` / `--selected` | `#296044` / `#e1ebdb` | `#a4d1ad` / `#2f4b3a` | Active ink / selection wash |
| `--focus` | `#a46b29` | `#f4bb70` | Keyboard focus |
| `--danger` | `#a33828` | `#ffad98` | Destructive text; always add a verb |

Light paper is the default. Respect `9drive:theme` before first paint. Dark mode changes the paper and ink, not the file's actual photo, illustration or thumbnail. Use the stacked green/ochre 9 mark in `BrandLogo` and the PWA icons. Keep brand assets local.

- Headline: Source Serif 4, Georgia, serif; weight 500, 32px, line height 1.12, tracking −.035em. Mobile 25px. Use serif sparingly, never for tools or dense metadata.
- UI: Geist Sans with system sans fallback, 14px. Section heading 16px semibold; file name 14px medium, metadata 12px, buttons 13px semibold. Self-host both variable fonts. File names truncate visually only; preserve the complete name for accessibility, details and downloads.
- A 1px rule separates surfaces. Radius: 6px small options, 10px controls, 12px covers, 14px menus and dialogs. Pills are for search. Shadows are subtle contact shadows, except elevated menus (`--shadow-menu`). Use Lucide outline icons around 16–18px. No emoji as controls.


## Files and Gallery

- Keep folder, search and filter state in URLs. Cancel stale reads. Preserve server order and stable IDs; discard cursors after filter changes. Virtualize rows within large days, preserve the anchor on resize and offer keyboard-accessible pagination.
- Group Gallery by local capture day, falling back to date added. Albums reference originals. Distinguish removing membership from trashing files. Show selection count and the 100-item limit.
- Use `MediaViewer` for Drive and Gallery. Contain full images; crop only thumbnails. Restore focus by ID on close. Respect video keyboard controls. Cancel offscreen thumbnail requests and revoke blob URLs.
- Keep private thumbnails, tokens and People data out of analytics, persistent browser caches and public shares. People requires explicit consent.
- Verify mobile and desktop in both themes: long names, populated and empty tabs, slow or failed loads, Back, Escape, selection, keyboard focus and dialog validation. Report untested states.
