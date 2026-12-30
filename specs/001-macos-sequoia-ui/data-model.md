# Data Model: UI Governance & 100%-Coverage Micro-Package Registry

This feature introduces zero database schema migrations (`drizzle/schema.ts` untouched). Its canonical governance data model lives in `specs/001-macos-sequoia-ui/package-manifest.json` and enforces 100% deterministic coverage across all frontend UI files.

## Entities & Constrained Fields

### 1. `MicroPackage`
Represents one small, bounded, independently verifiable slice of UI modernization.
- `MicroPackage.id`: Non-empty string matching `^PKG-\d{2}$` (`PKG-01` through `PKG-74`), unique across the manifest.
- `MicroPackage.phase`: Integer `1..10` ordering foundational layers before domain pages and specialized stations.
- `MicroPackage.titleAr`: Concise Arabic title naming the exact component group or business screen slice.
- `MicroPackage.archetype`: Enum constrained to `["FoundationTokens", "CorePrimitives", "ShellNavigation", "FinderWorkspace", "SystemSettings", "InspectorView", "GroupedSheetForm", "TouchStation", "StudioSurface", "PublicKiosk"]`.
- `MicroPackage.files`: Non-empty array of repo-relative POSIX paths under `client/src/` (`1 <= length <= 25`), disjoint across all `MicroPackage` entries (zero overlap, 100% union coverage of all 1,104 UI files).
- `MicroPackage.VerificationGate`: Required 5-boolean gate record (`typecheck`, `guards49`, `unitTests`, `coverageCheck`, `liveVisualLightDark`).

### 2. `ScreenInventoryItem`
Represents each of the `265` page files (`client/src/pages/**/*.tsx`).
- `ScreenInventoryItem.file`: Exact repo-relative POSIX path.
- `ScreenInventoryItem.packageId`: Foreign reference to `MicroPackage.id` (mandatory, non-null).
- `ScreenInventoryItem.tabSystem`: Enum `["PageTabs", "RadixTabs", "CustomTablist", "None"]`.
- `ScreenInventoryItem.detectedGaps`: Array of detected pre-remediation UI gap codes (`no_canonical_header`, `legacy_station_header`, `legacy_shadcn_tabs`, `custom_tablist`, `raw_html_table`, `raw_html_select`, `raw_html_input`, `manual_sticky_savebar`, `hardcoded_neutral_bg`, `micro_font_px`, `raw_border_box`).

### 3. `ComponentInventoryGroup`
Represents each of the `80` component directories (`812` files total under `client/src/components/**/*.tsx`).
- `ComponentInventoryGroup.group`: Directory key (`_root`, `ui`, `form`, `data-table`, `list`, `pos`, `reception`, etc.).
- `ComponentInventoryGroup.fileCount`: Exact integer count of non-test `.tsx` files in that directory.
- `ComponentInventoryGroup.packageIds`: One or more `MicroPackage.id` values covering 100% of files in that directory.
