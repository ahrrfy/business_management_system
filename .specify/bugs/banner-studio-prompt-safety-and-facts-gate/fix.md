# Bug Fix: Banner Studio Prompt Injection, Unsanitized AI Secondary Fields, Aspect Ratio, and Facts Gate

- **Slug:** `banner-studio-prompt-safety-and-facts-gate`
- **Status:** Applied on `session/macos-ui-system` (Isolated)

## Changes Applied
Sanitized `marketingDirective` via `sanitizeBannerSceneHint` and moved it into `FACTS.operatorDirective`; sanitized all 5 secondary AI fields with forbidden-jargon fallback; aligned `INLINE`/`HERO` scene requests to `ASPECT_RATIO_TWENTY_ONE_BY_NINE`; preserved `fallback.targetKind` and blocked publish until `facts !== null`.

## Files Touched
- `server/services/storeAdmin/bannerAiStudioService.ts`
- `client/src/components/store-admin/BannerStudioComposer.tsx`
