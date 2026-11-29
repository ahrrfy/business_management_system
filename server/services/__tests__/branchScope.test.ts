import { describe, expect, it } from "vitest";
import { deriveAllowedBranches, isBranchAllowed } from "@shared/branchScope";

describe("deriveAllowedBranches — النطاق الفعلي للفرع", () => {
  it("admin ⇒ كل الفروع (null)", () => {
    expect(deriveAllowedBranches({ role: "admin", userBranchId: 1 })).toBeNull();
  });

  it("«كل الفروع» الصريح ⇒ null (قرار مدقق، لا يشتق من الرفع المديري)", () => {
    expect(deriveAllowedBranches({ role: "manager", userBranchId: 1, allBranches: true })).toBeNull();
  });

  it("دور غير مخول بعبور الفروع ⇒ فرعه المفرد فقط", () => {
    expect(deriveAllowedBranches({ role: "cashier", userBranchId: 3 })).toEqual([3]);
    expect(deriveAllowedBranches({ role: "manager", userBranchId: 2 })).toEqual([2]);
  });

  it("دور بلا فرع مفرد ⇒ لا فرع (فشل مغلق، لا فرع ضمني 1)", () => {
    expect(deriveAllowedBranches({ role: "cashier", userBranchId: null })).toEqual([]);
  });
});

describe("isBranchAllowed — فحص العضوية", () => {
  it("null ⇒ كل الفروع مسموحة", () => {
    expect(isBranchAllowed(null, 5)).toBe(true);
  });
  it("مصفوفة ⇒ العضوية فقط", () => {
    expect(isBranchAllowed([1, 2], 2)).toBe(true);
    expect(isBranchAllowed([1, 2], 3)).toBe(false);
  });
  it("فرع فارغ خارج نطاق محدد ⇒ مرفوض (فشل مغلق)", () => {
    expect(isBranchAllowed([1], null)).toBe(false);
  });
});
