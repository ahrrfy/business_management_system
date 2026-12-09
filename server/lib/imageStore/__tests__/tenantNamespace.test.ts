import { describe, expect, it } from "vitest";
import { isLegacyRawStudioOriginalKey as isLegacyRawStudioOriginalKeyFromBarrel } from "../index";
import {
  customizerObjectPrefix,
  customizerObjectRoot,
  imageStoreTenantPrefix,
  isCurrentTenantCandidateKey,
  isCurrentTenantCustomizerKey,
  isLegacyRawStudioOriginalKey,
  studioObjectPrefix,
  studioObjectRoot,
} from "../tenantNamespace";

describe("image store single-company namespace", () => {
  it("always uses the stable single prefix for Studio and customizer objects", () => {
    expect(imageStoreTenantPrefix()).toBe("single");
    expect(studioObjectRoot()).toBe("single/studio/");
    expect(studioObjectPrefix("candidate")).toBe("single/studio/candidate");
    expect(studioObjectPrefix("original")).toBe("single/studio/original");
    expect(customizerObjectRoot()).toBe("single/storefront-customizer/");
    expect(customizerObjectPrefix("logo")).toBe("single/storefront-customizer/logo");
    expect(customizerObjectPrefix("preview")).toBe("single/storefront-customizer/preview");
  });

  it("validates candidate and customizer keys strictly under single/", () => {
    expect(isCurrentTenantCandidateKey("single/studio/candidate/img-1.webp")).toBe(true);
    expect(isCurrentTenantCandidateKey("company-1/studio/candidate/img-1.webp")).toBe(false);
    expect(isCurrentTenantCustomizerKey("single/storefront-customizer/logo/a.png")).toBe(true);
    expect(isCurrentTenantCustomizerKey("single/storefront-customizer/logo/../a.png")).toBe(false);
  });

  it("classifies legacy raw studio original keys across single and historical company-N prefixes", () => {
    expect(isLegacyRawStudioOriginalKeyFromBarrel).toBe(isLegacyRawStudioOriginalKey);

    expect(isLegacyRawStudioOriginalKey("single/studio/original/ab/abcdef.jpg")).toBe(true);
    expect(isLegacyRawStudioOriginalKey("company-1/studio/original/ab/abcdef.png")).toBe(true);
    expect(isLegacyRawStudioOriginalKey("company-2/studio/original/raw-capture.webp")).toBe(true);
    expect(isLegacyRawStudioOriginalKey("company-45/studio/original/01/hash.jpg")).toBe(true);

    expect(isLegacyRawStudioOriginalKey("single/studio/candidate/ab/abcdef.webp")).toBe(false);
    expect(isLegacyRawStudioOriginalKey("company-2/studio/candidate/ab/abcdef.webp")).toBe(false);
    expect(isLegacyRawStudioOriginalKey("company-0/studio/original/ab/abcdef.jpg")).toBe(false);
    expect(isLegacyRawStudioOriginalKey("single/p/ab/abcdef.png")).toBe(false);
    expect(isLegacyRawStudioOriginalKey("single/storefront-customizer/logo/a.png")).toBe(false);
    expect(isLegacyRawStudioOriginalKey("single/studio/original/../candidate/a.webp")).toBe(false);
    expect(isLegacyRawStudioOriginalKey("single/studio/original\\a.webp")).toBe(false);
    expect(isLegacyRawStudioOriginalKey("")).toBe(false);
    expect(isLegacyRawStudioOriginalKey(null)).toBe(false);
    expect(isLegacyRawStudioOriginalKey(undefined)).toBe(false);
  });
});
