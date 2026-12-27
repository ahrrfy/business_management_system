import { describe, expect, it } from "vitest";
import {
  canonicalPartyKey,
  partyIdentityIndex,
  resolvePartyIdentity,
} from "../partyIdentity";

describe("partyIdentity Iraqi phone normalization & multi-slot matching", () => {
  it("normalizes local 077..., +964077..., and +96477... forms to one canonical key", () => {
    const k1 = canonicalPartyKey({ name: "مكتبة النور", phone: "07701234567" });
    const k2 = canonicalPartyKey({ name: "مكتبة النور", phone: "+9647701234567" });
    const k3 = canonicalPartyKey({ name: "مكتبة النور", phone: "+96407701234567" });
    expect(k1).toBe(k2);
    expect(k2).toBe(k3);
  });

  it("matches imported local phone against existing customer phone2/phone3/whatsapp slots to prevent Split AR", () => {
    const index = partyIdentityIndex([
      {
        id: 55,
        name: "أحمد علي",
        phone: "+9647801112233",
        whatsapp: "+9647709998877",
        legacyCode: null,
      },
    ]);
    const match = resolvePartyIdentity(
      { name: "أحمد علي", phone: "07709998877", legacyCode: null },
      index,
    );
    expect(match).toEqual({ id: 55 });
  });

  it("retains [null, name] canonical key when existing party has only phone2/phone3/whatsapp", () => {
    const index = partyIdentityIndex([
      {
        id: 77,
        name: "دار السلام",
        phone: null,
        phone2: "07705556677",
        legacyCode: null,
      },
    ]);
    expect(
      resolvePartyIdentity({ name: "دار السلام", phone: null, legacyCode: null }, index),
    ).toEqual({ id: 77 });
    expect(
      resolvePartyIdentity({ name: "دار السلام", phone: "+9647705556677", legacyCode: null }, index),
    ).toEqual({ id: 77 });
  });
});
