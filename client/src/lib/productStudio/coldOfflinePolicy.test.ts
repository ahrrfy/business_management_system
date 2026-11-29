import { describe, expect, it } from "vitest";
import {
  COLD_OFFLINE_STUDIO_PATH,
  STUDIO_APP_PATH,
  isProductStudioRoute,
  isColdOfflineStudioRoute,
  coldOfflineStudioActor,
  studioOfflineProfileInput,
  shouldSkipColdStudioAuth,
  coldStudioShellCapabilities,
  shouldMountGlobalStudioTools,
  studioOfflineCapabilities,
} from "./coldOfflinePolicy";

describe("cold offline product studio policy", () => {
  it("retires cold offline Studio boot so Studio requires online session", () => {
    expect(isColdOfflineStudioRoute(COLD_OFFLINE_STUDIO_PATH)).toBe(false);
    expect(isColdOfflineStudioRoute(`${COLD_OFFLINE_STUDIO_PATH}?tab=mine`)).toBe(
      false,
    );
    expect(isColdOfflineStudioRoute("/inventory")).toBe(false);
    expect(isColdOfflineStudioRoute(STUDIO_APP_PATH)).toBe(false);
    expect(isColdOfflineStudioRoute(`${STUDIO_APP_PATH}?tab=review`)).toBe(false);
    expect(isColdOfflineStudioRoute("/catalog/image-studio/other")).toBe(false);
    expect(isProductStudioRoute(STUDIO_APP_PATH)).toBe(true);
    expect(isProductStudioRoute(`${STUDIO_APP_PATH}?tab=review`)).toBe(true);
    expect(isProductStudioRoute(COLD_OFFLINE_STUDIO_PATH)).toBe(true);
    expect(isProductStudioRoute("/inventory")).toBe(false);
  });

  it("disables Studio editing and remote actions while offline", () => {
    expect(
      studioOfflineCapabilities({ offline: true, storageReady: undefined }),
    ).toEqual({
      canEditLocalDraft: false,
      canCallServer: false,
      canUseProviderOrStorage: false,
    });
    expect(
      studioOfflineCapabilities({ offline: false, storageReady: true }),
    ).toEqual({
      canEditLocalDraft: true,
      canCallServer: true,
      canUseProviderOrStorage: true,
    });
  });

  it("denies cold offline Studio actor unconditionally after cold Studio retirement", () => {
    const profile = {
      companyId: 17,
      userId: 7,
      name: "موظف الصور",
      role: "print_operator",
      branchId: 1,
      hasPin: true,
    };
    expect(
      coldOfflineStudioActor({
        pinVerified: false,
        profile,
        draftIdentity: { companyId: 17, userId: 7 },
      }),
    ).toBeNull();
    expect(
      coldOfflineStudioActor({
        pinVerified: true,
        profile,
        draftIdentity: { companyId: 17, userId: 7 },
      }),
    ).toBeNull();
  });

  it("provisions the existing device profile from an online Studio/login identity without a PIN", () => {
    expect(
      studioOfflineProfileInput({
        id: 7,
        name: "موظف الصور",
        email: "studio@example.test",
        role: "print_operator",
        branchId: 1,
        companyId: 17,
      }),
    ).toEqual({
      id: 7,
      companyId: 17,
      name: "موظف الصور",
      role: "print_operator",
      branchId: 1,
    });
  });

  it("never skips AppLayout auth for Studio now that cold Studio is retired", () => {
    expect(
      shouldSkipColdStudioAuth({
        location: COLD_OFFLINE_STUDIO_PATH,
        offline: true,
        pinVerified: true,
        localProfile: { userId: 7, role: "print_operator" },
      }),
    ).toBe(false);
    expect(
      shouldSkipColdStudioAuth({
        location: "/inventory",
        offline: true,
        pinVerified: true,
        localProfile: { userId: 7, role: "print_operator" },
      }),
    ).toBe(false);
  });

  it("mounts neither global search nor mobile navigation when coldStudio flag is passed", () => {
    expect(coldStudioShellCapabilities(true)).toEqual({
      mountGlobalSearch: false,
      mountMobileBottomNav: false,
      allowRemoteNavigation: false,
    });
    expect(coldStudioShellCapabilities(false)).toEqual({
      mountGlobalSearch: true,
      mountMobileBottomNav: true,
      allowRemoteNavigation: true,
    });
  });

  it("mounts global search/barcode surface on internal routes", () => {
    expect(
      shouldMountGlobalStudioTools({
        location: COLD_OFFLINE_STUDIO_PATH,
        offline: true,
      }),
    ).toBe(true);
    expect(
      shouldMountGlobalStudioTools({
        location: COLD_OFFLINE_STUDIO_PATH,
        offline: false,
      }),
    ).toBe(true);
  });

  it("never mounts internal CommandPalette/scanner tools on public paths or public host root", () => {
    for (const publicLoc of [
      "/store",
      "/store?q=notebook",
      "/store/mobile-turnstile",
      "/apply",
      "/legal",
      "/legal/privacy",
      "/shelf-lookup?branch=1",
      "/price-check",
      "/s/w",
      "/s/w/tok_abc123",
    ]) {
      expect(
        shouldMountGlobalStudioTools({
          location: publicLoc,
          offline: false,
          hostname: "localhost",
        }),
      ).toBe(false);
      expect(
        shouldMountGlobalStudioTools({
          location: publicLoc,
          offline: false,
        }),
      ).toBe(false);
    }

    expect(
      shouldMountGlobalStudioTools({
        location: "/",
        offline: false,
        hostname: "alarabiya.online",
      }),
    ).toBe(false);
    expect(
      shouldMountGlobalStudioTools({
        location: "//",
        offline: false,
        hostname: "alarabiya.online",
      }),
    ).toBe(false);
    expect(
      shouldMountGlobalStudioTools({
        location: "/s/w/",
        offline: false,
      }),
    ).toBe(false);
    expect(
      shouldMountGlobalStudioTools({
        location: "/?utm_source=social",
        offline: false,
        hostname: "www.alarabiya.online",
      }),
    ).toBe(false);

    expect(
      shouldMountGlobalStudioTools({
        location: "/",
        offline: false,
        hostname: "srv1548487.hstgr.cloud",
      }),
    ).toBe(true);
    expect(
      shouldMountGlobalStudioTools({
        location: "/",
        offline: false,
        hostname: "localhost",
      }),
    ).toBe(true);
    expect(
      shouldMountGlobalStudioTools({
        location: "/inventory",
        offline: false,
      }),
    ).toBe(true);
  });
});
