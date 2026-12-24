# Folio · 9Drive design guide

Folio is a personal filing cabinet. The artwork belongs to the files and folders, not the interface around them. A user returning to a large library should recognize where they are, what is selected and where the next upload goes without consulting a dashboard.

## Composition

- Use one horizontal masthead and one centered content column. The left edge of the brand, page title, section headings and first tile align. Do not bring back the permanent sidebar, a greeting banner, statistic cards above the files, or nested panels around every section.
- Primary destinations: **My drive**, **Gallery**, **Shared**, **Starred**, **Trash**. Use real route links with `aria-current`; underline the current route. Account, storage, settings and less frequent actions live behind the avatar. Keep search visible and `/` available outside text fields and dialogs.
- Each page has one `PageHeader` with a short, sentence-case noun for its `h1`. Put context above it (folder path), and one primary action at the right. On My drive, New folder is secondary, Upload is primary. Wrap actions rather than truncating the title. Do not repeat the same actions in the masthead.
- Sections have a plain `h2` on the left and contextual sorting, density or display tools on the right. Start with folders, then files. Keep file lists and gallery tiles directly on the paper. Reserve `Card` for bounded content like a sign-in form. Settings uses section links and flat account rows, not nested cards. Keep administrator tools behind verified access. Quota tracker shows one usage total; draw a ring only for multiple measured accounts with nonzero combined usage. Arcs show share of bytes used, never fullness of an uncapped account.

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

## Layout and motion

`.folio-container` is 90% wide, capped at 1280px. Sticky masthead 52px (78px with mobile tabs); use a translucent paper backdrop with 16px blur and a solid fallback. Title margins 17px above and 14px below (12px/8px mobile). Columns use `--gap: clamp(16px, 2.1vw, 34px)`; rows 24px. Use `minmax(0, 1fr)` and `min-width: 0` for flexible content.

| Viewport | Container | Default folder / file columns | Adaptation |
| --- | --- | --- | --- |
| >960px | 90% | 5 / 4 | Single-row navigation; grid/list switch |
| 761–960px | 92% | 5 / 3 | Tighter toolbar and title spacing |
| 541–760px | 92% | 3 / 2 | Search beside brand; tabs on a second row |
| ≤540px | 91% | Horizontal shelf / 2 | Folder scroll snap, labeled icon for New folder, smaller covers |

Density can override these defaults. Overflow belongs to the shelf, not the page. Desktop covers use a 1.62 ratio, small screens 1.43. Keep actions reachable without hover. Lift only the folder papers (5px) or thumbnail (3px) on hover, around 200ms. Respect reduced motion. Never shift a whole form or move a hover target away from the pointer.

## Shared components and interaction

Paths below are relative to `frontend/src/`. Extend primitives rather than cloning their markup. Keep feature styles scoped to the feature; use `cn` for utility composition.

- `layouts/DriveLayout.tsx` owns navigation, account and upload status, shared accounts and search. Register protected pages inside its route in `App.tsx`. Keep URL filters and folder IDs navigable with browser history.
- Loading states reuse the loaded region's grid, gaps, cover ratios, toolbars and metadata lines. Reserve geometry immediately, delay visible placeholders for fast loads, and leave existing data in place during refresh. Only item counts may be remembered for layout while the protected shell is mounted.
- Settings places its title over navigation and starts the detail area at the same height. Keep Connect S3 inside Storage. Load health metrics and update history automatically when their sections open. Keep results visible during refresh. Starting an update always requires explicit action; keep consent, failure and destructive-action information visible and put diagnostics behind details.
- `components/drive/PageHeader` owns title, description and actions. `components/ui/button` provides `default`, `outline`, `soft`, `ghost` and `danger`; choose `type="button"` for non-submit controls inside forms. Keep page titles free of horizontal rules. `Input` needs a label, not only placeholder text. Indicate field focus with its existing border instead of an additional ring; preserve forced-color focus indicators. Use `ViewSwitch` for mutually exclusive icon choices, not for links.
- `components/ui/dialog` is a controlled native modal. `ActionMenu` and `MenuItem` present short contextual commands, anchored on desktop and as a bottom sheet on small screens. Group destructive actions last. Keep Escape, focus containment and restoration intact. Never show shortcuts that do not work.
- `components/ui/empty-state` pairs one decorative illustration with a short heading, explanation and optional action. Only show it after loading succeeds. Distinguish an empty collection from a filtered result; hide irrelevant sorting and density tools, not the filters needed to recover.
- Search opens `/search` with the existing query and filters. Keep folder scope in the URL, but never show the folder shelf or upload controls on results.
- Installed desktop apps use the native window controls overlay when available. Respect the OS title bar rectangle, keep controls non-draggable and fall back to standalone without it.
- `MoveDialog` browses from My drive with breadcrumbs, folder search, inline creation and a visible destination. Opening a folder never moves a file. Only Move here commits the destination.
- `UploadStatus` shows one thumbnail toast for a single file. Batches use one overall progress bar with a collapsible queue. Minimize without dropping retry or cancel state.
- `UploadDropZone` accepts external file drops across the viewport in My drive and Gallery. Show the destination before release, preserve the open folder ID and automatic storage routing, and leave internal moves and modal uploads alone. Albums and Starred are not upload destinations.
- `FolderVisual` draws layered folders with a back, paper inserts, a folded front and a small identifying mark. Respect the saved color and icon. `FolderGrid`, `FileGrid` and `FileTable` share interaction rules. A normal click opens; a checkbox selects. Preserve multiselect, contextual actions, keyboard operation and drag-to-folder. Show accurate counts only when available; unknown is not zero.
- `FileCover` fills the aspect-ratio box supplied by the caller. Real image thumbnails take precedence. For unsupported media and documents, use type artwork and the real extension, not a fictional screenshot. `useStarredFiles` synchronizes account-wide favorites through `/library/stars`. Gallery Favorites is the media subset of Starred, not another independent collection. Device-local legacy IDs are imported per user; never discard the only copy on failure.
- Use `apiFetch` for JSON and `apiBlob` for authenticated thumbnails. `useDriveListing` cancels stale reads and reloads the committed route. Keep fetchers stable. Distinguish loading, an empty library, no matches, failure and unavailable preview. Don't erase a usable list on a background failure. Never present demo content as personal data.

```tsx
<PageHeader title="Projects" actions={
  <Button type="button" onClick={createProject}>New project</Button>
} />
```

## Gallery and privacy

`/gallery` uses the same paper and tools as My drive, not a separate dark theme. Keep the album sidebar beside the timeline on desktop and use a horizontally scrollable album strip on narrow screens. Group media by **local capture day** when a valid EXIF date is available, otherwise by date added. Do not infer a location or present an upload timestamp as a verified capture date. Offer filename/date filtering, newest/oldest order, normal/compact density and a native lightbox with Escape and previous/next controls. Drive and Gallery share `MediaViewer`: use a dark full-window stage, contain the active image and crop only grid and filmstrip thumbnails. Keep the floating filmstrip bounded around the current ID. Do not intercept a video's own keyboard controls.

Use `useGalleryFeed` and `GET /gallery` for authenticated, cursor-paginated media across folders. Virtualize rows inside each day as well as entire days. Keep the visible item anchored across density and viewport changes, and restore focus by file ID when a preview closes. Keep the server order including ties. Never reuse a cursor after changing filters. Infinite scroll must also have a keyboard-accessible load button. Preserve the open item by ID on refresh. Show selection count, selection limit (100) and a clear action. Album membership never moves or copies the original. Confirm destructive actions, distinguishing removal from an album from sending originals to Trash.

`FileCover` requests `/files/:id/thumbnail` near the viewport through `thumbnail-queue` (three active requests). Revoke object URLs and abort abandoned tasks. The server generates private WebP thumbnails up to 384px, using bounded image decoding and video frame extraction. Type artwork is the fallback when a thumbnail is unavailable. Only derived thumbnails may be cached on a private server volume, never originals. Use short-lived preview tokens for full media only. Never put credentials or private thumbnails in local storage, static assets, analytics, public links or the service-worker cache.

**People** is a reserved view, not an active classifier. Never display fabricated people or silently enable processing. Future grouping needs explicit per-library opt-in, private per-user results, explanation of what is indexed, merge/split/correction controls and a way to remove the index. Never expose names or groups on public shares.

## Review before shipping

1. Check at 320, 390, 768, 1024 and 1440px in both themes. Include long names, nested folders, no accounts and an uncapped S3 account.
2. Test keyboard focus, `/`, Escape, browser Back, selection, list/grid, mobile menus and reduced motion. Confirm dialogs return focus and do not hide validation errors.
3. Test slow and failed thumbnails, rapid filter changes, new uploads during gallery viewing, unsupported files, empty states and signed-out access. Avoid layout shift while images load.
4. Run `npm test` and `npm run build` in `frontend/`; run `npm run build` and `node --import tsx --test tests/*.test.ts` in `backend/` when media APIs change. No production files or credentials in tests.
