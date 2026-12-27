# UI Contract: Al-Arabiya × Apple macOS Sequoia Visual, Layout & Vitality Specification

Every micro-package (`PKG-01`..`PKG-74`) MUST implement and audit against these exact visual, structural, and kinetic rules.

## 1. Materiality & Surface Hierarchy (Light & Dark Parity)

| Layer | Light Mode (`macOS Sequoia Warm Paper`) | Dark Mode (`macOS Sequoia Midnight Slate`) | Rules |
| :--- | :--- | :--- | :--- |
| **Window Canvas** | `var(--background)` (`oklch(0.962 0.008 82)`) | `#0b1018` | Never pure `#fff` or `#000`; calm contrast for 10-hour shifts. |
| **Elevated Card / Group** | `var(--card)` + `border-border/80` + subtle top specular `inset 0 1px 0 rgba(255,255,255,0.78)` | `#121925` + `border-[#253044]` + `inset 0 1px 0 rgba(255,255,255,0.06)` | Zero Box-in-Box: flush tables inside `CardContent.p-0` strip inner border/radius. |
| **Translucent Chrome** (`WorkspaceBar`, `PageTabs`, `TabsList`, `SaveBar`, `Popover`, `Dialog`, `Sheet`, `Spotlight`) | `bg-card/86 backdrop-blur-xl` (overlays `bg-popover/95 backdrop-blur-2xl`) | `bg-[#131b28]/88 backdrop-blur-xl` (overlays `bg-[#141d2b]/95 backdrop-blur-2xl`) | Must degrade to solid `bg-card` / `bg-popover` under `@media (prefers-reduced-transparency: reduce)`. |
| **Recessed Input Well** (`Input`, `Textarea`, `AppSelect`, `MoneyInput`, `NumberInput`) | `bg-card` + `border-input` (`≥3:1`) + `shadow-[inset_0_1px_2px_rgba(15,23,42,0.06)]` | `bg-[#0e1520]/90` + `border-[#2f3d55]` + `shadow-[inset_0_1px_2px_rgba(0,0,0,0.42)]` | Focus ring: `2px` / `3px` Apple Blue (`#007AFF` light / `#0A84FF` dark), `150ms` transition. |
| **Brand & Selection Accents** | Primary CTA: `#0A6B53` (Al-Arabiya Emerald); Gold Accent: `#C8940A`; Selection/Focus/Menu Highlight: `#007AFF` | Primary CTA: `#118264`; Gold Accent: `#E5A91A`; Selection/Focus/Menu Highlight: `#0A84FF` | Never use raw `bg-emerald-*`/`bg-amber-*`/`bg-red-*` status fills; use `--sem-*` and `Badge` semantic variants. |

## 2. Kinetic Vitality & Apple Physics Contract

1. **Segmented Pill & Disclosure Spring**: `{ type: "spring", stiffness: 440, damping: 35, mass: 0.85 }`.
2. **Micro-Interaction Curve**: `160ms–200ms cubic-bezier(0.22, 1, 0.36, 1)` for hover lift, button press (`active:scale-[0.985]`), popover/dialog zoom (`0.96 -> 1.0`), and subtle row highlight.
3. **Live Numeric Vitality**: Monetary KPIs and totals wrap values in `LiveValue` with `tabular-nums` so numbers never jitter horizontally when updating in real time.
4. **Strict Accessibility Override**: `<MotionConfig reducedMotion="user">` + `@media (prefers-reduced-motion: reduce)` disables all spring/transform animations immediately. Zero decorative motion, zero `Sparkles`, zero page-load delays.

## 3. Unified Tab & Segmented Control Contract

- Every `PageTabs`, `<TabsList>` (`ui/tabs.tsx`), and custom `role="tablist"` strip MUST:
  1. Render in a single horizontal scrollable row (`flex flex-nowrap items-center overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden`) — **never wrapping into an orphan second row**.
  2. Sit inside a frosted capsule trough (`rounded-xl` or `rounded-2xl`, `bg-muted/70 dark:bg-[#0e141f]/88`, subtle inset shadow).
  3. Render the active trigger as an elevated macOS pill (`bg-card dark:bg-[#1a2436]`, crisp border + specular highlight) and auto-scroll the active trigger into view (`scrollIntoView({ block: "nearest", inline: "nearest" })`).

## 4. Four Canonical Window Archetype Contracts

1. **Finder / Numbers Workspace (Lists & Reports)**:
   - Top: Single `PageHeader` (`variant="workspace"`, automatically suppressed to `sr-only` + action slot when embedded inside `PageTabs`).
   - Second bar: `ListToolbar` (single command/search row + Sheet drawer for secondary filters) or compact `FilterShell`.
   - Body: `DataTable` / `ScrollTableShell` with frosted sticky `thead th` (`backdrop-blur-md`), orthogonal column alignment (`text-start` text, `text-end tabular-nums` money/numbers, `text-center` status/dates), opt-in `stickyActions === true` only.
   - Bottom: `WorkspaceStatusBar` / `TablePager` with RTL-safe `<bdi dir="ltr">` ranges.
2. **System Settings Split-Pane & Grouped Inset (`Settings`, `Account`, `AdminHub`, `Integrations`, `Roles`)**:
   - Sticky section navigation rail (on desktop `lg:grid-cols-[14.5rem_minmax(0,1fr)]`, horizontal pill rail on mobile/tablet).
   - `GroupedInsetSection`: Rounded-2xl card with crisp section title, optional concise subtitle, and divided setting rows (`divide-y divide-border/70`) pairing right-side label/helper with left-side control.
3. **Inspector / Quick Look (`*Detail.tsx` & Dossiers)**:
   - Top translucent summary header: Document number/title, semantic status `Badge`, key monetary totals (`tabular-nums`), and primary action buttons (1:1 RBAC gated).
   - Body: `InfoGrid` (`InfoField` with automatic `<bdi dir="ltr">` isolation for dates/codes/phones/money) + line-items `DataTable`.
4. **Grouped Sheet & SaveBar (`*New.tsx` / `*Edit.tsx`)**:
   - Logical field groups inside `GroupedInsetSection` cards (2-column/3-column responsive `grid-cols-1 sm:grid-cols-*`).
   - Single `RecordForm` / `SaveBar` docked cleanly at bottom of the content viewport with translucent glass surface, explicit `blockedBy` checklist when disabled, structured `SaveOutcomeNotice`, and `Ctrl+S` shortcut hint.
