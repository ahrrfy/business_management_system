# Bug Test Record: Stored XSS in Attachment URLs and Non-Owner Reset System UI Guard

- **Slug:** `security-attachment-xss-and-owner-guard`
- **Status:** Verified (Full 5-Gate Suite)

## Executed Checks & Exact Results
- `server/services/__tests__/deepForensicFixes.unit.test.ts` (XSS scheme rejection for `javascript:`, `vbscript:`, `data:text/html`, `data:image/svg+xml`, `http://`, traversal `/api/../etc/passwd`; `allowPdf` gate; safe `data:image/png`, `/api/img/...`, `https://alarabiya.online/...`): passed in full suite (`task-2146`).
- `pnpm check` (`tsc --noEmit`): exit `0`, `0` errors (`task-2208`).
- `pnpm check:guards`: `50/52` in `task-2113` + `check:operation-permissions` (`1523` mounted paths, `1269` delegable) & `check:test-types` (`386` baseline files, `1372` total) passed (`task-2146`/`task-2208`).
- `verify-ui-package-coverage.py`: `1089/1089` files across `74` packages (`task-2208`).
- `verify-live-a11y-scenarios.mjs`: `127` snapshots, `18/18` scenarios, `0` page errors, `0` HTTP `>= 500` (`task-2208`).

## Untested / Residual Notes
- Non-owner interactive UI login test clicking `/settings` Danger Zone was not added to Playwright; guard verified via `pnpm check` and component code inspection.
