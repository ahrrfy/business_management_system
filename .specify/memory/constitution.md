# Al-Arabiya Business Management System — SDD & UI Engineering Constitution

## Core Principles

### I. 100% Zero-Omission UI Coverage & Cross-Feature Registry (NON-NEGOTIABLE)
Every frontend UI file in `client/src/` — currently `265` operational and public pages (`client/src/pages/**/*.tsx`), `811` UI and domain components across `80` directories (`client/src/components/**/*.tsx`), `12` stylesheet files (`client/src/**/*.css`), `6` entry/bootstrap files, `7` shared `.tsx` modules under `hooks/` and `lib/`, and `2` shared `*Style*.ts` modules (`1,103` files baseline), and every tab surface (`PageTabs`, Radix `TabsList`, and custom `role="tablist"` bars) — MUST remain assigned to exactly one bounded micro-package (`PKG-01`..`PKG-NN`) in `specs/001-macos-sequoia-ui/package-manifest.json` and pass `.specify/scripts/verify-ui-package-coverage.py` (`0` missing, `0` duplicated, `0` phantoms). Any subsequent feature (including `002-wo-invoice-delivery-lifecycle`) that adds new `client/src/` UI files MUST register them in `specs/001-macos-sequoia-ui/package-manifest.json` (respecting the ≤25 files/package bound) and update `componentInventory`/`screenInventory` counts before completion.

### II. Bounded Micro-Packages & Zero Hallucination
Work MUST execute in small, cohesive micro-packages (typically 5 to 22 files per package) rather than monolithic sweeps. Before editing any file in a package, the implementer MUST inspect its live code and check callers/importers via `Graphify` (`graphify importers` / `graphify callers`). No unverified symbol, route, prop, or claim may ever be written or reported.

### III. Al-Arabiya Brand Identity × macOS Sequoia Craft & Vitality
All surfaces MUST unite Al-Arabiya's official identity (`#0A6B53` Emerald primary, `#C8940A` Royal Gold accent, uncropped `/logo.png`, local `Cairo` RTL typeface with Latin `tabular-nums` digits via `ar-IQ-u-nu-latn`) with authentic Apple / `macOS Sequoia` materiality and vitality:
- Layered translucent chrome (`backdrop-blur-xl` / `backdrop-blur-2xl`) with crisp 1px top specular inset highlights and automatic opaque fallbacks for `prefers-reduced-transparency` and `prefers-contrast: more`.
- Recessed Aqua/Sequoia input wells (`Input`, `Textarea`, `MoneyInput`, `NumberInput`, `AppSelect`) with clear ≥3:1 control borders and Apple Focus Blue (`#007AFF` light / `#0A84FF` dark) focus rings.
- Unified spring-animated Segmented Controls across all tab bars (`stiffness: 440, damping: 35, mass: 0.85`), tactile button press physics (`active:scale-[0.98]`), and responsive state feedback strictly honoring `<MotionConfig reducedMotion="user">` and `@media (prefers-reduced-motion: reduce)`.

### IV. Four Canonical macOS Window Archetypes
Every screen MUST conform to one of four canonical macOS archetypes (plus dedicated full-bleed touch/kiosk surfaces):
1. **macOS Finder / Numbers Workspace** (Lists, Hubs, Queues, Reports): Unified `WorkspaceBar` command header + compact `ListToolbar`/`FilterShell` + frosted sticky-header `DataTable`/`ScrollTableShell` + bottom `WorkspaceStatusBar` (`TablePager`).
2. **macOS System Settings Split-Pane & Grouped Inset Rows** (Settings, Governance, Account, Roles, Integrations): Persistent section navigator + grouped inset preference cards with crisp row dividers.
3. **macOS Inspector / Quick Look View** (`*Detail.tsx` Documents, Parties, Assets, Employees): Top translucent summary header with status badge, hero `tabular-nums` metrics, and primary actions + structured `InfoGrid` inspector panels.
4. **macOS Grouped Sheet & RecordForm** (`*New.tsx` / `*Edit.tsx` Forms): Grouped inset form sections + unified `SaveBar`/`RecordForm` with visible `blockedBy` reasons and `Ctrl+S` shortcut (eliminating ad-hoc manual sticky bars).

### V. Operational Discipline (Zero Duplication, Zero AI Slop, Zero Illusion Loops)
- **Zero Duplication**: One function in one place per screen (no duplicate search inputs, theme toggles, audio buttons, or KPIs).
- **Zero AI Slop**: No `Sparkles` icons, no theatrical/poetic copy, no decorative filler cards, no self-explaining UI tutorial text, and no emojis (`check:emoji`).
- **Zero Illusion Loops**: Every interactive control MUST execute its real server/state action end-to-end and mirror actual server RBAC permissions 1:1.
- **Layout Invariants**: Home Launchpad grid fits `1440×900` and `1366×768` without outer scroll or section dividers; inner tab strips remain single-row horizontally scrollable without orphan wrapping; `DataTable` action column pinning remains strictly opt-in (`stickyActions === true`); receipt/print outputs preserve 1:1 HTML and ESC/POS raster parity with «مكتبة العربية» brand-first headers.

### VI. Strict Local Sandbox Isolation
All development, verification, and browser previews MUST run exclusively inside the active isolated feature worktree (e.g., `session/macos-ui-system` or `session/wo-delivery-lifecycle` on `http://127.0.0.1:3020`, backed by isolated user-space MySQL on `127.0.0.1:3320`). Touching `/opt/alroya-erp`, production ports (`3001`, `3306`, `3307`, `3009`), co-tenant `Siraj`, `.lock` files, or `/home/ahrrfy/Documents/Codex/...` is strictly forbidden.

### VII. Continuous Multi-Gate Verification per Micro-Package / Milestone
No micro-package or feature milestone may be marked complete until ALL five gates pass cleanly:
1. Static Type Gate: `pnpm check` (and `pnpm check:test-types` when tests are touched).
2. 49 Architectural Guards Gate: `pnpm check:guards` (zero regressions, monotonic ratchet reduction, `check:page-size` ≤ 1200 lines).
3. Unit & Integration Test Gate: `TZ=UTC` targeted Vitest unit/DB integration suite for touched modules.
4. Structural Graph & Coverage Gate: `.specify/scripts/verify-ui-package-coverage.py` + `Graphify` caller integrity.
5. Live Browser Visual Gate: Rendered inspection on the active isolated dev server (`http://127.0.0.1:3020/`) across Light & Dark themes, verifying RTL alignment, `tabular-nums`, keyboard focus, network/console cleanliness, and zero clipping at `1440×900` and `1366×768`.

## Visual & Technical Constraints

- **Color & Dark-Mode Hygiene**: Raw light-only surfaces (`bg-white`, `bg-slate-*`, `bg-gray-*`, `bg-zinc-*`) outside print paper previews MUST be replaced by semantic tokens (`bg-card`, `bg-muted`, `bg-popover`, `--sem-*`).
- **Arabic Typography Floor**: Arbitrary micro-font classes (`text-[9px]`, `text-[10px]`, `text-[11px]`) MUST be elevated to the calibrated `Cairo` token scale (`text-xs` / `text-sm` / `text-base`, reserving `text-2xs` strictly for compact badges, kbd hints, and secondary metadata) so Arabic diacritics and dots remain legible.
- **Touch & Barcode Safety**: Coarse-pointer touch targets remain ≥44px; forms MUST NOT break HID barcode scanner `Enter` bursts or trim live spaces during Arabic typing (`UnifiedSearchInput` contract).

## Development Workflow & Quality Gates

1. Claim only the active micro-package's / milestone's files via `pnpm coord:claim`.
2. Inspect every target file and its `Graphify` importers before editing.
3. Apply surgical, minimal, token-compliant edits implementing the active Spec Kit feature contract.
4. Run the 5-part verification gate (`pnpm check`, `pnpm check:guards`, unit/integration tests, `.specify/scripts/verify-ui-package-coverage.py`, visual check on the isolated sandbox port) and auto-remediate any failure before advancing to the next milestone.
5. Update task status in the active feature's `specs/<NNN>-<slug>/tasks.md` after verified completion.

## Governance

This Constitution governs all frontend UI, backend service/router, and Spec Kit feature workflows alongside the repository's root `CLAUDE.md`. Amendments require explicit owner/teamwork review approval, version increment, and re-verification of `.specify/scripts/verify-ui-package-coverage.py`.

**Version**: 1.2.0 | **Ratified**: 2026-12-26 | **Last Amended**: 2026-12-28
