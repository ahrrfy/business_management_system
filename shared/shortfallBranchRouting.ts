/**
 * توجيه فرع أوامر الشراء وطلبات الاحتياج من شاشة النواقص وفق قاعدة G3:
 * لا افتراض صامت لفرع (لا ?? 1 ولا || 1 أبداً)؛ إما فرع صريح متسق مع الصلاحية وإما رفض واضح.
 */

export type ShortfallBranchResolution =
  | { ok: true; branchId: number }
  | {
      ok: false;
      reason:
        | "MULTI_BRANCH_SELECTION"
        | "NO_BRANCH_SELECTED"
        | "CROSS_BRANCH_FORBIDDEN";
      message: string;
    };

export function resolveShortfallTargetBranchId(input: {
  canCrossBranches: boolean;
  userBranchId: number | null | undefined;
  pickedBranchId: number | null | undefined;
  selectedRowBranchIds: readonly number[];
}): ShortfallBranchResolution {
  const uniqueRowBranches = Array.from(
    new Set(
      input.selectedRowBranchIds
        .map(Number)
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  );

  if (uniqueRowBranches.length > 1) {
    return {
      ok: false,
      reason: "MULTI_BRANCH_SELECTION",
      message: "امر الشراء او طلب الاحتياج لفرع واحد — اختر اصنافا من نفس الفرع",
    };
  }

  const rowBranch = uniqueRowBranches[0] ?? null;
  const picked =
    input.pickedBranchId != null &&
    Number.isInteger(Number(input.pickedBranchId)) &&
    Number(input.pickedBranchId) > 0
      ? Number(input.pickedBranchId)
      : null;
  const own =
    input.userBranchId != null &&
    Number.isInteger(Number(input.userBranchId)) &&
    Number(input.userBranchId) > 0
      ? Number(input.userBranchId)
      : null;

  if (!input.canCrossBranches) {
    if (own == null) {
      return {
        ok: false,
        reason: "NO_BRANCH_SELECTED",
        message: "لا يوجد فرع مسند لحسابك لتنفيذ العملية",
      };
    }
    if (
      (rowBranch != null && rowBranch !== own) ||
      (picked != null && picked !== own)
    ) {
      return {
        ok: false,
        reason: "CROSS_BRANCH_FORBIDDEN",
        message: "لا يمكنك انشاء طلب شراء او امر شراء لفرع غير فرعك المسند",
      };
    }
    return { ok: true, branchId: own };
  }

  if (rowBranch != null && picked != null && rowBranch !== picked) {
    return {
      ok: false,
      reason: "MULTI_BRANCH_SELECTION",
      message: "الاصناف المحددة لا تطابق الفرع المختار في اعلى الشاشة",
    };
  }

  const target = rowBranch ?? picked ?? null;
  if (target == null) {
    return {
      ok: false,
      reason: "NO_BRANCH_SELECTED",
      message: "اختر الفرع المستهدف اولا قبل انشاء المستند",
    };
  }

  return { ok: true, branchId: target };
}
