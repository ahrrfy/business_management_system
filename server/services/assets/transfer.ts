// مناقلة أصل ثابت بين فروع الشركة وتحديث الموقع والعهدة.
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, eq, isNull } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  accrualObligations,
  assetCustodyLog,
  branches,
  employees,
  fixedAssets,
} from "../../../drizzle/schema";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  type PostingSourceComponents,
} from "../accounting/postingEngine";

type PostingLineInput = ReturnType<typeof debitLine>;
import { companyBranchScope } from "../companyBranchScope";
import { postEntry } from "../ledgerService";
import { money, toDateStr } from "../money";
import { nextCounterValue } from "../numbering";
import { assertPeriodOpen } from "../periodLockService";
import type { Actor } from "../tx";
import { withTx } from "../tx";
import { loadForUpdate } from "./helpers";
import { getAsset } from "./queries";

export interface TransferAssetInput {
  assetId: number;
  targetBranchId: number;
  targetCustodianId?: number | null;
  location?: string | null;
  reason: string;
  transferDate?: string;
}

/**
 * مناقلة أصل ثابت من فرع إلى آخر مع تحديث العهدة وسجل تتبع الأصول.
 */
export async function transferAssetBranch(
  input: TransferAssetInput,
  actor: Actor,
) {
  const scope = companyBranchScope(actor);
  const today = input.transferDate ?? toDateStr();

  await withTx(async (tx) => {
    const a = await loadForUpdate(tx, input.assetId, scope);
    if (a.status === "disposed" || a.status === "retired") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذرت مناقلة الأصل",
          why: "الأصل مُستبعَد أو خارج الخدمة نهائياً",
          doThis: "اختر أصلاً نشطاً لنقله بين الفروع",
        }),
      });
    }

    const transferDateObj = new Date(`${today}T00:00:00.000Z`);
    if (Number.isNaN(transferDateObj.getTime())) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذرت مناقلة الأصل",
          why: "تاريخ المناقلة المدخل غير صالح",
          doThis: "أدخل تاريخا صحيحا بصيغة YYYY-MM-DD ثم أعد المحاولة",
        }),
      });
    }
    await assertPeriodOpen(tx, transferDateObj);

    const obligations = await tx
      .select({
        id: accrualObligations.id,
        kind: accrualObligations.kind,
        status: accrualObligations.status,
      })
      .from(accrualObligations)
      .where(eq(accrualObligations.assetId, input.assetId))
      .for("update");
    const unsettledAcquisition = obligations.find(
      (ob) =>
        (ob.kind === "ASSET_ACQUISITION_CASH" ||
          ob.kind === "ASSET_ACQUISITION_SUPPLIER") &&
        ob.status !== "PAID" &&
        ob.status !== "RECOGNITION_REVERSED" &&
        ob.status !== "REFUNDED",
    );
    if (unsettledAcquisition) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذرت مناقلة الأصل الثابت بين الفروع",
          why: "يوجد على الأصل التزام استحواذ غير مسوى أو سند صرف معلق في فرع الاستحواذ الأصلي",
          doThis:
            "أكمل تسوية واعتماد التزام شراء الأصل في فرعه الحالي أولا ثم أعد المناقلة",
        }),
      });
    }

    if (a.branchId != null && Number(a.branchId) === input.targetBranchId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذرت مناقلة الأصل",
          why: "الأصل مسجل بالفعل في هذا الفرع",
          doThis: "حدد فرعاً مستهدفاً مختلفاً عن الفرع الحالي للأصل",
        }),
      });
    }

    // التحقق من وجود الفرع الهدف
    const [targetBranch] = await tx
      .select({ id: branches.id, name: branches.name })
      .from(branches)
      .where(eq(branches.id, input.targetBranchId))
      .for("update")
      .limit(1);

    if (!targetBranch) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر العثور على الفرع المستهدف",
          why: "الفرع المحدد غير موجود أو غير مفعل في النظام",
          doThis: "تحقق من قائمة الفروع النشطة واختر فرعاً صحيحاً",
        }),
      });
    }

    // التحقق من الموظف المستلم في الفرع الهدف إن وُجد
    let newCustodianId: number | null = null;
    if (input.targetCustodianId != null) {
      const [emp] = await tx
        .select({
          id: employees.id,
          status: employees.employmentStatus,
          branchId: employees.branchId,
        })
        .from(employees)
        .where(eq(employees.id, input.targetCustodianId))
        .for("update")
        .limit(1);

      if (!emp) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذر العثور على الموظف المستلم",
            why: "معرف الموظف المحدد للعهدة غير موجود في سجل الموظفين",
            doThis: "اختر موظفاً معتمداً من الفرع الهدف أو اترك العهدة فارغة",
          }),
        });
      }
      if (emp.status !== "active") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر تسليم العهدة للموظف",
            why: "الموظف المحدد ليس على رأس العمل حالياً",
            doThis: "اختر موظفاً نشطاً على رأس عمله في الفرع الهدف",
          }),
        });
      }
      if (
        emp.branchId != null &&
        Number(emp.branchId) !== input.targetBranchId
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر تسليم العهدة",
            why: "الموظف المستلم يتبع فرعاً إدارياً مختلفاً عن الفرع الهدف",
            doThis: "اختر موظفاً يتبع الفرع المستهدف للمناقلة",
          }),
        });
      }
      newCustodianId = Number(emp.id);
    }

    // إغلاق العهدة الحالية إن كان للأصل عهدة جارية
    await tx
      .update(assetCustodyLog)
      .set({
        toDate: today,
        note: `إغلاق العهدة بسبب مناقلة الأصل إلى فرع ${targetBranch.name}: ${input.reason}`,
      })
      .where(
        and(
          eq(assetCustodyLog.assetId, input.assetId),
          isNull(assetCustodyLog.toDate),
        ),
      );

    // إذا تم تحديد موظف مستلم جديد في الفرع الهدف: فتح سجل عهدة جديد
    if (newCustodianId != null) {
      await tx.insert(assetCustodyLog).values({
        assetId: input.assetId,
        employeeId: newCustodianId,
        fromDate: today,
        toDate: null,
        note: `استلام عهدة بموجب مناقلة إلى فرع ${targetBranch.name}: ${input.reason}`,
      });
    }

    if (a.branchId != null) {
      const sourceBranchId = Number(a.branchId);
      const grossCost = money(a.purchaseValue ?? "0");
      const accumDepr = Decimal.min(
        Decimal.max(money(a.accumulatedDepreciation ?? "0"), 0),
        grossCost,
      );
      const nbv = Decimal.max(grossCost.minus(accumDepr), 0);
      if (grossCost.gt(0)) {
        const transferSeq = await nextCounterValue(
          tx as any,
          `asset_branch_transfer_${input.assetId}`,
        );
        const outLines: PostingLineInput[] = [];
        const outDebits: Partial<Record<"ACCUMULATED_DEPRECIATION" | "INTERBRANCH_CLEARING", Decimal>> = {};
        if (accumDepr.gt(0)) {
          outLines.push(debitLine("ACCUMULATED_DEPRECIATION", accumDepr));
          outDebits.ACCUMULATED_DEPRECIATION = accumDepr;
        }
        if (nbv.gt(0)) {
          outLines.push(debitLine("INTERBRANCH_CLEARING", nbv));
          outDebits.INTERBRANCH_CLEARING = nbv;
        }
        outLines.push(creditLine("FIXED_ASSETS", grossCost));
        const outSource: PostingSourceComponents = {
          roleDebits: outDebits,
          roleCredits: { FIXED_ASSETS: grossCost },
        };
        await postEntry(tx, {
          entryType: "ADJUST",
          branchId: sourceBranchId,
          amount: grossCost,
          entryDate: transferDateObj,
          createdBy: actor.userId,
          dedupeKey: `ASSET_XFER_OUT:${input.assetId}:${transferSeq}`,
          notes: `مناقلة أصل ثابت ${a.code} صادرة إلى فرع ${targetBranch.name}: ${input.reason}`,
          postingSourceComponents: outSource,
          postingIntent: createPostingIntent(
            "ADJUST_FIXED_ASSET_INTERBRANCH_OUT",
            "ADJUST",
            outLines,
            outSource,
          ),
        });

        const inLines: PostingLineInput[] = [debitLine("FIXED_ASSETS", grossCost)];
        const inCredits: Partial<Record<"ACCUMULATED_DEPRECIATION" | "INTERBRANCH_CLEARING", Decimal>> = {};
        if (accumDepr.gt(0)) {
          inLines.push(creditLine("ACCUMULATED_DEPRECIATION", accumDepr));
          inCredits.ACCUMULATED_DEPRECIATION = accumDepr;
        }
        if (nbv.gt(0)) {
          inLines.push(creditLine("INTERBRANCH_CLEARING", nbv));
          inCredits.INTERBRANCH_CLEARING = nbv;
        }
        const inSource: PostingSourceComponents = {
          roleDebits: { FIXED_ASSETS: grossCost },
          roleCredits: inCredits,
        };
        await postEntry(tx, {
          entryType: "ADJUST",
          branchId: input.targetBranchId,
          amount: grossCost,
          entryDate: transferDateObj,
          createdBy: actor.userId,
          dedupeKey: `ASSET_XFER_IN:${input.assetId}:${transferSeq}`,
          notes: `مناقلة أصل ثابت ${a.code} واردة إلى فرع ${targetBranch.name}: ${input.reason}`,
          postingSourceComponents: inSource,
          postingIntent: createPostingIntent(
            "ADJUST_FIXED_ASSET_INTERBRANCH_IN",
            "ADJUST",
            inLines,
            inSource,
          ),
        });
      }
    }

    // تحديث الفرع والموقع والعهدة على الأصل
    await tx
      .update(fixedAssets)
      .set({
        branchId: input.targetBranchId,
        location: input.location ?? a.location,
        custodianId: newCustodianId,
      })
      .where(eq(fixedAssets.id, input.assetId));
  });

  return getAsset(input.assetId, { branchId: null });
}
