# Quickstart & Per-Package Verification Runbook

Every micro-package (`PKG-01`..`PKG-74`) MUST execute this exact local verification loop inside `/home/ahrrfy/.gemini/antigravity/scratch/alroya-backup-remediation-worktrees/macos-ui-system`:

## 1. Pre-Edit Governance & Graphify Check

```bash
export PATH="/usr/local/lib/alroya-node/bin:/home/ahrrfy/.cache/node/corepack/v1/pnpm/12.23.0:$HOME/.local/bin:$PATH"
cd /home/ahrrfy/.gemini/antigravity/scratch/alroya-backup-remediation-worktrees/macos-ui-system

# 1. Verify 100% manifest integrity
python3 .specify/scripts/verify-ui-package-coverage.py

# 2. Check Graphify callers/importers for shared components in the active package
graphify importers <client/src/components/...>

# 3. Claim active package files in coord
pnpm coord:claim macos-ui-system --files <package-files...>
```

## 2. Post-Edit 5-Gate Verification Loop

```bash
# Gate 1: Static TypeScript verification (production + test types)
pnpm check

# Gate 2: All 49 Architectural & UI Ratchet Guards
pnpm check:guards

# Gate 3: Unit & Component Tests (TZ=UTC)
pnpm test:unit

# Gate 4: Coverage & Manifest Audit
python3 .specify/scripts/verify-ui-package-coverage.py
```

## 3. Gate 5: Live Browser Visual Audit (`http://127.0.0.1:3020/`)

- Verify every modified screen/component live on `http://127.0.0.1:3020/` in **Light** and **Dark** appearances.
- Check viewports `1440×900` and `1366×768` (plus `390×844` mobile card/sheet responsiveness).
- Confirm:
  - Single-row non-wrapping segmented tab bars.
  - Recessed input wells & `#007AFF`/`#0A84FF` focus rings.
  - Translucent frosted toolbars & crisp `tabular-nums` alignment.
  - Zero duplicate headers/search inputs, zero hardcoded `bg-white` dark-mode breaks, zero console errors.
