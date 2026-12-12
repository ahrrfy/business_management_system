import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "client", "src"),
      "@shared": path.resolve(import.meta.dirname, "shared"),
    },
  },
  test: {
    environment: "node",
    fileParallelism: false,
    include: [
      "server/services/__tests__/storefrontCacheLabPolicy.test.ts",
      "server/lib/__tests__/storefrontCachePolicy.test.ts",
      "server/middleware/__tests__/runtimeLabObservation.test.ts",
      "server/lib/__tests__/clusterRole.test.ts",
      "server/__tests__/dbPoolPolicy.test.ts",
      "server/services/__tests__/pm2EnvDeclaration.test.ts",
      "server/services/__tests__/publicStorefrontHost.test.ts",
      "server/middleware/__tests__/runtimeBoundary.test.ts",
      "server/middleware/__tests__/privateHttpDrain.test.ts",
      "client/src/lib/__tests__/trpcClient.nonBatch.test.ts",
      "server/auth/sessionResourceSettlement.test.ts",
      "server/lib/__tests__/resourceAdmission.test.ts",
      "server/lib/__tests__/ttlCache.test.ts",
      "server/middleware/__tests__/storefrontAdmission.test.ts",
      "server/middleware/__tests__/storefrontAdmission.integration.test.ts",
      "server/middleware/__tests__/storefrontReviewResourceOverlap.test.ts",
      "server/services/__tests__/storeConversionResourceTail.test.ts",
      "server/services/__tests__/storefrontCartShareService.test.ts",
      "client/src/lib/storefrontRequestPolicy.test.ts",
      "client/src/sentry.test.ts",
      "client/src/components/PwaUpdateManager.test.ts",
      "client/src/lib/pwaUpdateLifecycle.test.ts",
      "client/src/lib/realtime/__tests__/tabCoordinator.test.ts",
      "client/src/components/InteractionDraftSafety.test.ts",
      "client/src/lib/interactionDraft.test.ts",
      "server/config/storefrontProductionReadiness.test.ts",
      "server/middleware/__tests__/storefrontPublicBatchGuard.test.ts",
      "server/realtime/__tests__/sseStream.test.ts",
      "server/realtime/__tests__/pwaQuiesceRouter.test.ts",
      "server/realtime/__tests__/bridge.test.ts",
      "server/services/__tests__/storefrontOrderGate.test.ts",
      "server/services/__tests__/storefrontTurnstile.test.ts",
    ],
  },
});
