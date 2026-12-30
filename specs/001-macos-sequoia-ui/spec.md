# Feature Specification: Full-System Apple & macOS Sequoia UI Architecture, Vitality & Component Unification

**Feature Branch**: `session/macos-ui-system`

**Created**: 2026-12-26

**Status**: Approved for Phased Micro-Package Execution

**Input**: User description: "فحص شامل للشاشات والتبويبات والمكونات بشكل كامل للنظام وبعدها نوزعها على حزم ومراحل ولكن يجب ان تكون جميع الشاشات والمكونات والعناصر مشمولة ويتم معالجتها ضمن اسلوب ونمط ابل وماك ولكن عبارة عن حزم كثيرة وصغيرة لتكون الدقة عالية وكبيرة وبدون هلوسة مع الحوكمة الصارمة والتدقيق المستمر على التفاصيل والشاشات والواجهات واضافة الحيوية ابل وماك"

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Unified Tactile Apple Controls, Surfaces & Vitality Across All Screens (Priority: P1)

Operators, cashiers, accountants, and managers interacting with any input field, dropdown, button, switch, modal, popover, toast, or Spotlight search experience a single, unmistakable `macOS Sequoia` tactile language — crisp recessed input wells, translucent frosted toolbars, Apple blue focus rings, and responsive spring micro-interactions — in both Light and Dark appearances.

**Why this priority**: Core primitives and CSS tokens are imported across all 265 screens and 812 components; upgrading them establishes the baseline visual and kinetic identity everywhere before per-screen layout work.

**Independent Test**: Open `http://127.0.0.1:3020/` in Light and Dark modes, test keyboard tab focus, inputs, selects, switches, dialogs, context menus, and `Ctrl+K` Spotlight search, and verify reduced-motion/reduced-transparency compliance.

**Acceptance Scenarios**:

1. **Given** any form or filter bar in Light or Dark mode, **When** an operator focuses or edits an `Input`, `MoneyInput`, `Textarea`, or `AppSelect`, **Then** the control displays a recessed macOS well with ≥3:1 border contrast and a smooth `#007AFF`/`#0A84FF` focus ring.
2. **Given** `prefers-reduced-motion: reduce` is enabled on the OS, **When** an operator switches tabs or opens dialogs, **Then** state changes complete instantaneously without spring oscillation.

---

### User Story 2 - Unified Single-Row Spring Segmented Controls for All Hubs & Inner Tabs (Priority: P1)

Whether an employee switches top-level module tabs (`PageTabs` across 19 Hub pages), inner panel/drawer tabs (18 `TabsList` surfaces), or sub-view mode strips (8 custom `tablist` surfaces), every tab bar behaves as a single-row horizontally scrollable macOS Segmented Control with an elevated active pill and zero wrapped orphan lines.

**Why this priority**: Split tab designs (modern `PageTabs` vs legacy grey `TabsList` vs ad-hoc button strips) are the single most visible visual fracture inside ERP screens today.

**Independent Test**: Navigate through multi-tab hubs (`AdminHub`, `StoreHub`, `HrHub`, `InventoryHub`, `TreasuryHub`, `PurchasesHub`), inner-tab screens (`CostWaves`, `Leaves`, `StatutoryAccounting`, `ProductImageStudio`, `PrintStudio`), and custom tab views (`CrmHub`, `ZakatSadaqahHub`, `CardAccount`) at `1366×768`.

**Acceptance Scenarios**:

1. **Given** a screen with 6–12 tabs on a `1366×768` display, **When** the screen renders or a deep-linked tab opens, **Then** all tabs remain on one horizontal scrollable row with the active capsule scrolled into view and zero line wrapping.
2. **Given** an inner drawer or detail screen using `TabsList`, **When** the user clicks another tab, **Then** the active pill transitions with the same macOS capsule elevation and keyboard arrow navigation (`dir="rtl"`) as `PageTabs`.

---

### User Story 3 - macOS System Settings Experience for Admin, Preferences, Governance & Account (Priority: P2)

System administrators and owners configuring company profile, backups, tax, opening mode, branches, users, roles/permissions, integrations, devices, or personal account security navigate structured `macOS System Settings` grouped-inset panels with instant section navigation instead of scrolling long vertical walls of mismatched cards.

**Why this priority**: Settings and governance screens have high cognitive density and directly benefit from Apple's grouped-inset row hierarchy.

**Independent Test**: Open `/admin` (`AdminHub` tabs), `/settings`, `/account`, and `/roles/:id` and verify grouped-inset rows, clear toggle alignment, and instant section navigation without horizontal overflow.

**Acceptance Scenarios**:

1. **Given** the Settings or Account screen, **When** the admin views or changes a preference, **Then** related controls appear inside clean grouped-inset sections with hairline dividers, right-aligned Arabic labels/descriptions, and left-aligned switches/actions.

---

### User Story 4 - macOS Finder & Numbers Workspace for Operational Lists, Queues & Reports (Priority: P2)

Staff working in sales, purchases, inventory, stocktakes, CRM, suppliers, treasury, expenses, vouchers, delivery, HR, assets, and financial/operational reports see a consistent `macOS Finder / Numbers` window: a unified top command bar (`PageHeader`), a compact filter bar (`ListToolbar` / `FilterShell`), an orthogonal grid table with frosted sticky headers, and a clean bottom status/pagination bar (`WorkspaceStatusBar`).

**Why this priority**: Data lists and reports make up over 65% of the 265 screens; unifying headers, toolbars, raw tables, and typography eliminates visual drift across departments.

**Independent Test**: Inspect list and report pages across all operational hubs at `1440×900` and `1366×768`, verifying zero missing headers, zero broken dark-mode hardcoded colors, and aligned `tabular-nums` totals.

**Acceptance Scenarios**:

1. **Given** any standalone list or report page (among the 87 pages currently missing `PageHeader` or 15 pages with raw `<table>`), **When** opened directly or embedded in a Hub, **Then** it renders a single non-duplicated command header, token-compliant table styling, and legible Arabic typography (`≥12px` for operational data).

---

### User Story 5 - macOS Inspector Views & Grouped-Sheet Record Forms (Priority: P2)

Viewing any document or dossier (`InvoiceDetail`, `PurchaseOrderDetail`, `QuotationDetail`, `WorkOrderDetail`, `AssetDetail`, `EmployeeDetail`, `DeliveryPartyDetail`, customer/supplier dossiers) presents a crisp `macOS Inspector` summary bar and structured `InfoGrid` panels; creating or editing any record (`*New` / `*Edit`) uses grouped form sections and a unified floating/docked `SaveBar` that explicitly states why save is disabled (`blockedBy`) and responds to `Ctrl+S`.

**Why this priority**: Eliminates the 6 ad-hoc manual sticky save bars, raw border boxes, and scattered detail card layouts.

**Independent Test**: Open create/edit forms (`CustomerNew/Edit`, `SupplierNew/Edit`, `ProductNew/Edit`, `PurchaseNew/Edit`, `EmployeeNew`, `ConsignmentNotes`) and document detail screens; test `Ctrl+S` and validation blocker feedback.

**Acceptance Scenarios**:

1. **Given** an incomplete create/edit form, **When** required fields are missing or `Ctrl+S` is pressed, **Then** the unified `SaveBar` visibly lists the unmet conditions without silent dead buttons.

---

### User Story 6 - High-Velocity Touch Stations, Studios & Public Surfaces (Priority: P3)

Cashiers on 15-inch touchscreens (`PointOfSale`, `POS`, `PrintPOS`, `Reception`), print/image studio operators (`PrintStudio`, `ProductImageStudio`), courier mobile views (`MyDeliveries`), kiosks (`Kiosk`, `PriceChecker`, `CustomerFacingDisplay`, `CountPortal`), and public storefront visitors (`Storefront`, `VerifyDocument`, `JobApply`, `LegalDocument`) enjoy Apple-grade clarity, calm contrast, and tactile responsiveness without sacrificing 1ms of barcode scanning speed, touch target size (`≥44px`), or 1:1 print parity.

**Why this priority**: Specialized full-screen stations and public surfaces already have dedicated ergonomic constraints that must be refined with surgical care after core primitives and standard ERP windows are unified.

**Independent Test**: Test POS modes (`RETAIL`, `PRINT_SERVICES`, `RECEPTION`), Print Studio 8 surfaces, Product Image Studio, Kiosk/CFD, and `/store` in Light and Dark modes.

**Acceptance Scenarios**:

1. **Given** the POS or Reception station on a `1366×768` touchscreen, **When** scanning barcodes rapidly or selecting payment rails, **Then** all touch controls remain `≥44px`, mode tabs use crisp macOS segmented styling, and zero scanner keystrokes are dropped.

---

### Edge Cases

- **RTL + Latin Digits/Dates/Codes**: Prices, quantities, invoice numbers, phone numbers, and dates MUST remain Latin (`0-9`) with `tabular-nums` and proper `bdi`/`unicode-bidi: isolate` so ranges (`1–50`) and signs never invert in RTL.
- **HID Barcode Burst Protection**: Forms and global Spotlight overlays MUST never intercept rapid `<40ms` scanner bursts on active scanner routes or prematurely submit a `<form>` on scanner `Enter`.
- **Embedded vs Standalone Page Headers**: Pages rendered inside a `PageTabs` hub MUST suppress duplicate `<h1>` titles via `EmbeddedPageHeaderContext` while preserving their action buttons (`Zero Duplication`).
- **Accessibility & OS Preferences**: `@media (prefers-reduced-motion: reduce)`, `@media (prefers-reduced-transparency: reduce)`, and `@media (prefers-contrast: more)` MUST gracefully degrade animations and glass blur to crisp high-contrast solid surfaces.
- **1:1 RBAC Action Visibility**: No UI polish or toolbar refactoring may expose a button, tab, or link that the current actor's server role/atomic policy forbids.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The package roadmap MUST partition 100.0% of `client/src/pages/**/*.tsx` (265 files), `client/src/components/**/*.tsx` (812 files), `client/src/**/*.css` (12 files), shared `.tsx` modules (7 files), shared `*Style*.ts` modules (2 files), and root entry files (6 files) into small, non-overlapping micro-packages verified by automated script.
- **FR-002**: Core form controls (`Input`, `Textarea`, `AppSelect`/`Select`, `MoneyInput`, `NumberInput`, `Switch`, `Checkbox`, `RadioGroup`) MUST implement macOS Sequoia surface, border contrast (`≥3:1`), and focus-ring tokens across Light and Dark themes.
- **FR-003**: `client/src/components/ui/tabs.tsx` (`TabsList`, `TabsTrigger`) and all custom `role="tablist"` strips MUST adopt the unified single-row horizontally scrollable macOS Segmented Control contract matching `PageTabs`.
- **FR-004**: `StationPageHeader` and standalone pages lacking canonical headers MUST align with the `PageHeader` / `WorkspaceBar` macOS window toolbar contract without introducing duplicate headings inside Hub tabs.
- **FR-005**: Settings, governance, and account surfaces MUST adopt `macOS System Settings` grouped-inset section layouts (`GroupedInsetSection` / `SystemSettingsSplitLayout`).
- **FR-006**: Document, party, employee, and asset detail screens MUST adopt consistent `macOS Inspector` summary headers and `InfoGrid` field panels, eliminating ad-hoc raw card markup.
- **FR-007**: Create/edit forms with manual sticky footers MUST unify onto `SaveBar` / `RecordForm` with visible blocker reasons and `Ctrl+S` keyboard support.
- **FR-008**: Remaining raw HTML `<table>` and `<select>` usages in ERP screens MUST migrate to `DataTable` / `ScrollTableShell` (or token-aligned `tableStyles`) and `AppSelect` where applicable, lowering guard baselines monotonically.
- **FR-009**: Hardcoded light-only neutral backgrounds (`bg-white`, `bg-slate-*`, `bg-gray-*`, `bg-zinc-*`) outside physical paper/print previews MUST migrate to dark-safe semantic tokens.
- **FR-010**: Arbitrary micro-font utilities (`text-[9px]`, `text-[10px]`, `text-[11px]`) on primary/operational labels and table cells MUST be normalized to readable `Cairo` typography tokens (`text-xs`, `text-sm`, `text-base`, or `text-2xs` strictly for compact badges/metadata).
- **FR-011**: Every micro-package MUST pass `pnpm check`, `pnpm check:guards` (all 49 guards), targeted unit tests (`TZ=UTC`), and live browser verification on `http://127.0.0.1:3020/` before completion.

### Key Entities

- **MicroPackage (`PKG-01`..`PKG-NN`)**: Bounded unit of UI work owning an explicit, disjoint list of frontend files, a target macOS archetype, specific detected gaps to close, and a mandatory 5-gate verification checklist.
- **WindowArchetype**: One of `FinderWorkspace`, `SystemSettings`, `InspectorView`, `GroupedSheetForm`, `TouchStation`, or `PublicSurface`.
- **VitalityTokenSet**: Standardized CSS & Framer Motion constants governing translucency, specular borders, recessed wells, elevation shadows, and damped Apple springs.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Automated coverage audit reports **100.0% file assignment** across all 1,104 frontend UI files (`265` pages, `812` components, `7` shared `.tsx` modules, `2` shared `*Style*.ts` modules, `12` CSS files, `6` root entries) with `0` unassigned and `0` duplicated files.
- **SC-002**: 100% of tab bars across all 19 `PageTabs` hubs, 18 `TabsList` views, and 8 custom tablist views render as single-row macOS Segmented Controls with zero orphan line wrapping at `1366×768` and `1440×900`.
- **SC-003**: 0 regressions across all 49 automated repository guards (`pnpm check:guards`) and TypeScript (`pnpm check`), with monotonic reduction in `raw-card`, `raw-tables`, `raw-select`, and `page-header` baselines.
- **SC-004**: 100% of screens pass Light and Dark theme contrast checks without white-on-white or pale-block artifacts from hardcoded `bg-white`/`bg-slate-*` classes.
- **SC-005**: All animations and glass effects run within 150–240ms damped spring/cubic budgets and degrade cleanly to 0ms / opaque surfaces under `prefers-reduced-motion` and `prefers-reduced-transparency`.

## Assumptions

- All work executes locally in the isolated `session/macos-ui-system` worktree (`http://127.0.0.1:3020/`) without modifying backend business logic, financial math, database schemas, or server RBAC policies.
- Print paper canvases inside `PrintStudio` and print templates intentionally keep literal white `#ffffff` paper backgrounds to represent physical thermal/A4 paper accurately.
