import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import { eq, inArray } from "drizzle-orm";
import { branches, commissionAttributionPolicies } from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { logAuditTx } from "../auditService";
import { money, round2 } from "../money";
import { requireDb, withTx, type Actor } from "../tx";
import { resolveSelfDealingActorTx } from "../hr/selfDealingGuard";
import { assertCompanyCommissionAuthority } from "./scope";

export interface EffectiveCommissionAttributionPolicy {
  branchId: number | null;
  scopeKey: number;
  workOrderTechnicianPct: string;
  receptionDraftSplitPct: string;
  inheritedFromGlobal: boolean;
}

const DEFAULT_WORK_ORDER_TECHNICIAN_PCT = "0.00";
const DEFAULT_RECEPTION_DRAFT_SPLIT_PCT = "50.00";

function parsePct(raw: string | number, label: string): string {
  let d: Decimal;
  try {
    d = round2(money(raw));
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: `نسبة ${label} غير صالحة`,
        why: "يجب إدخال رقم عشري صالح بين 0 و 100",
        doThis: "أدخل نسبة بين 0 و 100 ثم أعد الحفظ",
      }),
    });
  }
  if (d.lt(0) || d.gt(100)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: `نسبة ${label} خارج النطاق`,
        why: `القيمة المدخلة (${d.toFixed(2)}%) يجب أن تكون بين 0% و 100%`,
        doThis: "اضبط النسبة ضمن النطاق 0 إلى 100 ثم أعد الحفظ",
      }),
    });
  }
  return d.toFixed(2);
}

/**
 * قراءة سياسة توزيع نسب الإسناد لفرع محدد مع سقوط آمن للسياسة العامة (scopeKey = 0)
 * ثم القيم الافتراضية المضمونة (فني 0% / توزيع الاستقبال 50%).
 */
export async function getCommissionAttributionPolicy(
  branchId?: number | null,
  runner: DB | Tx = requireDb(),
): Promise<EffectiveCommissionAttributionPolicy> {
  const scopeKeys = branchId != null && branchId > 0 ? [branchId, 0] : [0];
  const rows = await runner
    .select()
    .from(commissionAttributionPolicies)
    .where(inArray(commissionAttributionPolicies.scopeKey, scopeKeys));

  const branchRow = branchId != null && branchId > 0
    ? rows.find((r) => Number(r.scopeKey) === branchId)
    : undefined;
  const globalRow = rows.find((r) => Number(r.scopeKey) === 0);
  const chosen = branchRow ?? globalRow;

  if (!chosen) {
    return {
      branchId: branchId ?? null,
      scopeKey: branchId ?? 0,
      workOrderTechnicianPct: DEFAULT_WORK_ORDER_TECHNICIAN_PCT,
      receptionDraftSplitPct: DEFAULT_RECEPTION_DRAFT_SPLIT_PCT,
      inheritedFromGlobal: true,
    };
  }
  return {
    branchId: chosen.branchId != null ? Number(chosen.branchId) : null,
    scopeKey: Number(chosen.scopeKey),
    workOrderTechnicianPct: round2(money(chosen.workOrderTechnicianPct)).toFixed(2),
    receptionDraftSplitPct: round2(money(chosen.receptionDraftSplitPct)).toFixed(2),
    inheritedFromGlobal: branchId != null && branchId > 0 && !branchRow,
  };
}

export async function upsertCommissionAttributionPolicy(
  input: {
    branchId?: number | null;
    workOrderTechnicianPct: string | number;
    receptionDraftSplitPct: string | number;
  },
  actor: Actor,
): Promise<EffectiveCommissionAttributionPolicy> {
  const workOrderTechnicianPct = parsePct(input.workOrderTechnicianPct, "حصة الفني في أوامر الشغل");
  const receptionDraftSplitPct = parsePct(input.receptionDraftSplitPct, "توزيع الاستقبال/الكاشير");
  const normalizedBranchId = input.branchId != null && input.branchId > 0 ? Number(input.branchId) : null;

  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    assertCompanyCommissionAuthority({
      role: verifiedActor.role ?? actor.role ?? "user",
      branchId: verifiedActor.branchId ?? actor.branchId,
      isOwner: verifiedActor.isOwner,
    });
    if (normalizedBranchId != null) {
      const [br] = await tx
        .select({ id: branches.id })
        .from(branches)
        .where(eq(branches.id, normalizedBranchId))
        .limit(1);
      if (!br) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "الفرع المحدد غير موجود",
            why: `لم يُعثر على فرع بالمعرّف #${normalizedBranchId}`,
            doThis: "اختر فرعاً صالحاً أو احفظها كسياسة عامة للشركة",
          }),
        });
      }
    }
    const scopeKey = normalizedBranchId ?? 0;
    const [prev] = await tx
      .select()
      .from(commissionAttributionPolicies)
      .where(eq(commissionAttributionPolicies.scopeKey, scopeKey))
      .for("update")
      .limit(1);

    if (prev) {
      await tx
        .update(commissionAttributionPolicies)
        .set({
          workOrderTechnicianPct,
          receptionDraftSplitPct,
          updatedBy: actor.userId,
        })
        .where(eq(commissionAttributionPolicies.id, Number(prev.id)));
    } else {
      await tx.insert(commissionAttributionPolicies).values({
        branchId: normalizedBranchId,
        workOrderTechnicianPct,
        receptionDraftSplitPct,
        updatedBy: actor.userId,
      });
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: normalizedBranchId ?? actor.branchId },
      {
        action: "commissions.policy.upsert",
        entityType: "commissionAttributionPolicy",
        entityId: scopeKey,
        branchId: normalizedBranchId ?? actor.branchId,
        oldValue: prev
          ? {
              workOrderTechnicianPct: prev.workOrderTechnicianPct,
              receptionDraftSplitPct: prev.receptionDraftSplitPct,
            }
          : null,
        newValue: {
          branchId: normalizedBranchId,
          workOrderTechnicianPct,
          receptionDraftSplitPct,
        },
      },
    );

    return {
      branchId: normalizedBranchId,
      scopeKey,
      workOrderTechnicianPct,
      receptionDraftSplitPct,
      inheritedFromGlobal: false,
    };
  });
}
