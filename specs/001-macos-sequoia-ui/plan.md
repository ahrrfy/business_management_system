# Implementation Plan: Full-System Apple & macOS Sequoia UI Architecture

**Branch**: `session/macos-ui-system` | **Date**: 2026-12-26 | **Spec**: [spec.md](./spec.md)

## Summary

Audit and modernize 100.0% of the Al-Arabiya Business Management System frontend (`1,104` UI files: `265` pages, `812` components across `80` directories, `7` shared `.tsx` modules, `2` shared `*Style*.ts` modules, `12` CSS files, and `6` bootstrap entries) into a cohesive, lively Apple / `macOS Sequoia` operational experience inside an isolated local sandbox (`http://127.0.0.1:3020/`), partitioned into **74 small, non-overlapping Micro-Packages (`PKG-01`..`PKG-74`) across 10 Phases** under strict continuous verification.

## Technical Context

**Language/Version**: TypeScript 5.9.3, React 19.3.1, Node 24.22.3

**Primary Dependencies**: Vite 7.3.8, Tailwind CSS v4.3.5, Radix UI / shadcn primitives, Framer Motion 12.43.0, TanStack Query v5 & Table v8, tRPC v11, wouter 3.13, `lucide-react`

**Storage**: Isolated user-space MySQL 8.4.13 sandbox on `127.0.0.1:3320` (`erp_macos_ui_dev`) — zero schema changes, zero production contact

**Testing**: Vitest 4.1 (`TZ=UTC`), TypeScript (`pnpm check` + `pnpm check:test-types`), 49 Architectural Guards (`pnpm check:guards`), `.specify/scripts/verify-ui-package-coverage.py`, and live browser inspection on `http://127.0.0.1:3020/`

**Target Platform**: Desktop & 15-inch Touch POS Web PWA (`1440×900`, `1366×768`, tablet `1024×768`, and responsive mobile `390×844`), Arabic RTL (`ar-IQ-u-nu-latn`)

**Project Type**: Full-stack Enterprise ERP + B2C Storefront Web Application (UI/UX & Frontend Architecture modernization in isolated worktree)

**Performance Goals**: 60–120fps composite-only transitions (`150–220ms`), chunk budgets `<500KB` (`audit:bundle` green), zero layout shift (`tabular-nums` + skeleton states)

**Constraints**: Zero Duplication, Zero AI Slop (`check:emoji`, no `Sparkles`), Zero Illusion Loops, 1:1 UI-to-Server RBAC parity, 1:1 HTML/ESC-POS print parity, strict `coord:claim` file locking

**Scale/Scope**: `1,104` frontend UI files (`265` pages, `812` components, `7` shared `.tsx` modules, `2` shared `*Style*.ts` modules, `12` CSS files, `6` entry files) + `223+` tabs across `74` micro-packages (`5–20` files per package, max `25`)

## Constitution Check

*GATE: Verified before and after Phase 1 design against `.specify/memory/constitution.md` v1.0.0.*

- [x] **Principle I (100% Zero-Omission Coverage)**: Enforced mechanically via `package-manifest.json` + `.specify/scripts/verify-ui-package-coverage.py`.
- [x] **Principle II (Bounded Micro-Packages & Zero Hallucination)**: 74 disjoint micro-packages (`avg ~14.7` files/package, max `25`), Graphify caller check required before edits.
- [x] **Principle III (Al-Arabiya Identity × macOS Sequoia Vitality)**: `#0A6B53` Emerald + `#C8940A` Gold + `#007AFF`/`#0A84FF` Apple Focus Blue + `Cairo` RTL + damped spring physics + reduced-motion/transparency fallbacks.
- [x] **Principle IV (4 Canonical macOS Window Archetypes)**: Documented in `contracts/macos-sequoia-ui-contract.md`.
- [x] **Principle V (Operational Discipline)**: Zero Duplication, Zero AI Slop, Zero Illusion Loops, single-row tabs, opt-in `stickyActions`.
- [x] **Principle VI (Strict Local Sandbox Isolation)**: Running on `127.0.0.1:3020` + `127.0.0.1:3320` inside `alroya-backup-remediation-worktrees/macos-ui-system`.
- [x] **Principle VII (5-Gate Verification per Package)**: Mandatory per micro-package.

## Project Structure

### Documentation (this feature)

```text
specs/001-macos-sequoia-ui/
├── spec.md                              # Feature specification & acceptance criteria
├── plan.md                              # This implementation plan
├── research.md                          # Graphify god-node & tab fracture findings
├── data-model.md                        # Micro-package governance schema
├── quickstart.md                        # Per-package verification runbook
├── package-manifest.json                # Machine-verified 100% mapping of all 1,104 UI files
├── contracts/
│   └── macos-sequoia-ui-contract.md     # Apple/macOS Sequoia visual, layout & vitality contract
├── checklists/
│   └── requirements.md                  # Spec quality validation checklist
└── tasks.md                             # 74 dependency-ordered executable micro-packages
```

### Source Code (isolated worktree root)

```text
client/src/
├── index.css                            # Shared fonts, root tokens, storefront styles
├── erp.css                              # ERP Tailwind bundle & Sequoia sidebar chrome
├── main.tsx / BootstrapApp.tsx / App.tsx # Root providers, MotionConfig, 217 routes
├── StorefrontBootstrap.tsx / storefront-main.tsx
├── styles/                              # Animation subsets & split ERP variants
├── lib/theme/                           # tokens.css, comfort.css, semantic-utilities.css
├── components/                          # 812 component files across 80 directories
│   ├── ui/                              # 37 core Radix/macOS primitives
│   ├── workspace/                       # OperationalWorkspace & new macOS layout primitives
│   ├── data-table/ & table/ & list/     # DataTable, ScrollTableShell, TablePager, ListToolbar, FilterShell
│   ├── form/                            # 28 form controls, RecordForm, SaveBar
│   ├── navigation/ & dashboard/         # HybridSidebarNav, Launchpad grid, MacCommandDock, InternalMacAutoDock
│   └── <70 domain component folders>/   # CRM, sales, invoice, purchases, inventory, treasury, HR, POS, etc.
└── pages/                               # 265 page files (top-level + digitalCards/, reception/, store/)
```

**Structure Decision**: Preserve the existing repository file layout and dual-bundle CSS architecture (`index.css` vs `erp.css`) intact; add at most 2–3 small shared macOS layout primitives under `client/src/components/workspace/` (`GroupedInsetSection.tsx`, `SystemSettingsLayout.tsx`, `InspectorHeader.tsx`) and upgrade existing primitives/pages in place across 74 disjoint micro-packages.
