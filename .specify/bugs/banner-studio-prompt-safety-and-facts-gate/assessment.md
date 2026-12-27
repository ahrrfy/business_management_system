# Bug Assessment: Banner Studio Prompt Injection, Unsanitized AI Secondary Fields, Aspect Ratio, and Facts Gate

- **Slug:** `banner-studio-prompt-safety-and-facts-gate`
- **Severity:** `HIGH`
- **Status:** Assessed & Remediated (Isolated Sandbox)

## Affected Files
- `server/services/storeAdmin/bannerAiStudioService.ts`
- `client/src/components/store-admin/BannerStudioComposer.tsx`

## Verified Root Cause
`marketingDirective` was interpolated unsanitized into `systemInstruction`; 5 secondary AI output fields skipped copy sanitization; scene generation hardcoded `16:9` causing `~41%` crop on `3:1` inline banners; `BannerStudioComposer` forced `targetKind: 'DEALS'` while `facts === null` bypassing product-identity checks.
