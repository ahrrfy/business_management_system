# Phase 0 Research: Graphify Structural Analysis & macOS Sequoia UI Decisions

## 1. Graphify Knowledge-Graph Findings (High-Impact UI God Nodes)

Querying `graphify-out/graph.json` (`graphify importers`) across `client/src/` identified the highest-leverage shared UI nodes (changes here propagate instantly across 100–200+ screens and therefore belong in **Phase 1 & Phase 2** foundational micro-packages):

- **Decision 1 — Core UI Primitives (`client/src/components/ui/*` + CSS Token Layer) First**:
  - *Rationale*: `Button`, `Card`, `Input`, `AppSelect`, `Dialog`, `Badge`, `DropdownMenu`, `Sheet`, and `Tabs` are imported across >90% of `client/src/pages/**` and `client/src/components/**`. Upgrading them first in small dedicated packages (`PKG-01`..`PKG-06`) delivers immediate macOS Sequoia visual & kinetic coherence before per-page structural passes.
  - *Alternatives considered*: Editing 265 pages one-by-one with local Tailwind overrides — rejected because it creates visual drift and violates Ponytail Rung 2 ("fix root causes once in shared code").

- **Decision 2 — Unify the Three Fractured Tab Implementations (`PageTabs`, `ui/tabs.tsx`, and Custom `tablist` Bars)**:
  - *Observed Reality*:
    1. `PageTabs.tsx` (imported by 19 Hub pages, hosting 162 tab routes) already implements macOS Segmented Control with spring capsule `layoutId`.
    2. `client/src/components/ui/tabs.tsx` (imported by 18 pages and drawers, hosting 61 tab triggers) still renders a flat boxed shadcn strip without frosted capsule trough, without horizontal scroll protection, and without spring/elevated pill parity.
    3. 8 operational screens (`CrmHub.tsx`, `ZakatSadaqahHub.tsx`, `PointOfSale.tsx`, `SalesReport.tsx`, `OrderFulfillment.tsx`, `MyWork.tsx`, `CardAccount.tsx`, `DeliveryHub.tsx`) hand-roll custom `role="tablist"` button bars with divergent borders and active colors.
  - *Decision*: Upgrade `ui/tabs.tsx` to the exact macOS Segmented Control contract (single-row horizontally scrollable frosted trough + crisp elevated active pill) and provide a lightweight reusable `SegmentedControl` primitive so custom `role="tablist"` bars share 100% identical Apple physics and RTL keyboard semantics.

- **Decision 3 — Introduce Two Missing macOS Layout Primitives (`GroupedInsetSection` & `InspectorSummaryBar`)**:
  - *Rationale*: While lists already have `WorkspaceBar`, `ListToolbar`, `FilterShell`, and `DataTable`, Settings screens (`Settings.tsx`, `Account.tsx`, `CompanyProfile.tsx`, `IntegrationsSettings.tsx`, `Roles`/`RoleEdit`) and Detail screens (`*Detail.tsx`, dossiers) lack a shared `macOS System Settings` grouped-inset container and a shared `macOS Inspector` summary header. Adding two ~60-line composable primitives eliminates repeated raw border boxes (`raw-card-baseline`: 28 files).
  - *Alternatives considered*: Heavy page-builder framework — rejected per Karpathy anti-bloat guidelines.

- **Decision 4 — True Apple Vitality Without AI Slop**:
  - *Decision*: Define vitality strictly through **tactile physics, material depth, and immediate state feedback**:
    - Specular 1px top highlight (`inset 0 1px 0`) + layered translucent chrome (`backdrop-blur-xl/2xl`) on toolbars, segmented controls, popovers, sheets, Spotlight (`Ctrl+K`), and floating `SaveBar`.
    - Damped Apple spring (`stiffness: 440, damping: 35, mass: 0.85`) on segmented pills and disclosure panels; `160ms cubic-bezier(0.22, 1, 0.36, 1)` on hover/press/dialog transitions; tactile `active:scale-[0.985]` press response; live numeric pulse via `LiveValue`.
    - Strict zero-motion / opaque-surface degradation for `@media (prefers-reduced-motion: reduce)` and `@media (prefers-reduced-transparency: reduce)`.
    - Zero `Sparkles`, zero emojis (`check:emoji`), zero decorative gradients on data text, and zero slow page-load choreographies.

- **Decision 5 — Preserve Dual-Bundle CSS Split (`index.css` + `erp.css` / `erp-variants.css`)**:
  - *Rationale*: `vite.config.ts` (`splitCompiledErpUtilitiesCss`) splits `@layer utilities` across `erp.css` and `erp-variants.css` while keeping public routes (`/store`, `/verify`, `/apply`) lightweight on `index.css` + `tokens.css` + `semantic-utilities.css` + `comfort.css`. All new macOS surface tokens belong in `tokens.css` / `comfort.css` so both bundles resolve variables cleanly without breaking the Vite build budget guard (`audit:bundle`).
