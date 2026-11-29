/**
 * shared/branchScope.ts — محلل نطاق الفرع الفعلي للمستخدم.
 *
 * النموذج الثنائي المعتمد في الإنتاج:
 *  - admin أو allBranches الصريح ⇒ كل الفروع (null = بلا قيد).
 *  - غير ذلك ⇒ فرع المستخدم المفرد المخزن (users.branchId)، وعند غيابه فشل مغلق ([]).
 */

/** allowedBranchIds=null ⇒ كل الفروع؛ مصفوفة ⇒ العضوية المسموحة. */
export type AllowedBranches = number[] | null;

export interface BranchScopeInput {
  role: string;
  /** فرع المستخدم المفرد المخزن (users.branchId). */
  userBranchId: number | null;
  /** هل منح الدور «كل الفروع» صراحة؟ (قرار مدقق منفصل عن الرفع المديري). */
  allBranches?: boolean;
}

/**
 * يشتق النطاق الفعلي (AllowedBranches). null = كل الفروع. مصفوفة = العضوية.
 */
export function deriveAllowedBranches(input: BranchScopeInput): AllowedBranches {
  if (input.role === "admin" || input.allBranches) return null;
  return input.userBranchId != null ? [input.userBranchId] : [];
}

/** هل الفرع المطلوب ضمن النطاق المسموح؟ null ⇒ نعم دائما (كل الفروع). */
export function isBranchAllowed(allowed: AllowedBranches, branchId: number | null | undefined): boolean {
  if (allowed === null) return true;
  if (branchId == null) return false;
  return allowed.includes(Number(branchId));
}
