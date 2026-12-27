# Bug Test Record: Banner Studio Prompt Injection, Unsanitized AI Secondary Fields, Aspect Ratio, and Facts Gate

- **Slug:** `banner-studio-prompt-safety-and-facts-gate`
- **Status:** Verified (Full 5-Gate Suite; Catch Fixed in `BannerStudioComposer.tsx`)

## Executed Checks & Exact Results
- Fixed `GeminiImageAspectRatioEnum` in `server/services/aiImageStudioService.ts` to include `"ASPECT_RATIO_TWENTY_ONE_BY_NINE"`.
- Fixed real UX catch surfaced by `bannerStudio.test.tsx`: changed `BannerStudioComposer.tsx:917` from `if (subject.mode !== "UPLOAD" && !facts)` to `if (subject.mode !== "UPLOAD" && Boolean(subjectSignature) && !facts)` so standalone general banners (no DB product/promo selected yet) can still be published manually while product/promo/category banners remain strictly gated on server `facts`.
- `client/src/components/store-admin/__tests__/bannerStudio.test.tsx`: `7/7` passed (`task-2199`).
- `pnpm check` (`tsc --noEmit`): exit `0`, `0` errors (`task-2208`).
- `verify-live-a11y-scenarios.mjs`: `banner_studio_dual_agents_live_composer` passed (`opened=true dualAgentsVisible=true`, `task-2208`).

## Untested / Residual Notes
- Live Gemini API image generation (`ASPECT_RATIO_TWENTY_ONE_BY_NINE`) was not called in this isolated sandbox (`aiAvailable: false`).
