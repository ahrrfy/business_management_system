import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { employeeAdvances, employeeCustody, employees } from "../../drizzle/schema";
import { logAuditTx } from "./auditService";
import { getDb } from "../db";
import { withTx, type Actor, type MaybeScopedActor } from "./tx";
import { baghdadToday } from "./businessDay";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "./idempotency";
import { postEntry } from "./ledgerService";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "./accounting/postingEngine";
import { money, toDbMoney } from "./money";
import { extractInsertId } from "../lib/insertId";
import { lockHrEmployeeTx, resolveHrActorTx } from "./hr/resourceScope";
import {
  assertNotSelfBeneficiary,
  assertOwnerOnly,
} from "./hr/selfDealingGuard";
import { recomputeDraftPayrollItemTx } from "./payroll/recomputeDraftItem";

const CUSTODY_ASSIGN_IDEM_OP = "hr.custody.assign";
const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9._:-]+$/;

function requireDb() {
  const db = getDb();
  if (!db) throw new Error("DATABASE_URL not set");
  return db;
}

export type CustodyItemType =
  | "TOOL"
  | "DEVICE"
  | "VEHICLE"
  | "KEY"
  | "DOCUMENT"
  | "UNIFORM"
  | "OTHER";

export type CustodyStatus = "HELD" | "RETURNED" | "DAMAGED" | "LOST";

export interface AssignCustodyInput {
  employeeId: number;
  itemType: CustodyItemType;
  itemName: string;
  itemCode?: string | null;
  serialNumber?: string | null;
  quantity?: number;
  conditionAtHandover?: string | null;
  handoverDate: string;
  expectedReturnDate?: string | null;
  notes?: string | null;
  clientRequestId?: string | null;
}

export interface ReturnCustodyInput {
  id: number;
  actualReturnDate: string;
  conditionAtReturn?: string | null;
  returnNotes?: string | null;
  status?: "RETURNED" | "DAMAGED" | "LOST";
  damageAmount?: string | number | null;
  waiveDamage?: boolean;
  waiverReason?: string | null;
}

/** تسليم عهدة عينية أو أداة عمل لموظف. */
export async function assignEmployeeCustody(
  actor: MaybeScopedActor,
  input: AssignCustodyInput,
) {
  const rawReqId = input.clientRequestId?.trim() || null;
  if (
    rawReqId != null &&
    (rawReqId.length < 4 ||
      rawReqId.length > 120 ||
      !CLIENT_REQUEST_ID_RE.test(rawReqId))
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مفتاح الطلب غير صالح",
        why: "يجب أن يتكون مفتاح منع التكرار من 4 إلى 120 محرفاً قياسياً",
        doThis: "أعد فتح النموذج وأعد المحاولة",
      }),
    });
  }

  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(tx, actor, "hrEnterprise.custody.assign");
    const emp = await lockHrEmployeeTx(tx, currentActor, input.employeeId);
    assertNotSelfBeneficiary(
      { userId: currentActor.userId, isOwner: currentActor.isOwner === true },
      emp.userId,
      {
        what: "غير مصرّح بتسليم عهدة عينية لنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر إثبات تسليم عهدة لملفك الوظيفي بنفسك لغير المالك النشط",
        doThis: "اطلب من مسؤول المخزن أو مدير مخوّل آخر أو المالك تسجيل تسليم العهدة",
      },
    );

    const payloadDigest =
      rawReqId != null
        ? idempotencyHash({
            employeeId: input.employeeId,
            itemType: input.itemType,
            itemName: input.itemName.trim(),
            itemCode: input.itemCode?.trim() || null,
            serialNumber: input.serialNumber?.trim() || null,
            quantity: input.quantity ?? 1,
            handoverDate: input.handoverDate,
            expectedReturnDate: input.expectedReturnDate || null,
          })
        : undefined;

    if (rawReqId != null) {
      const existingRefId = await checkIdempotency(
        tx,
        CUSTODY_ASSIGN_IDEM_OP,
        rawReqId,
        payloadDigest,
        { requireStoredHash: true },
      );
      if (existingRefId != null) {
        const [existingRow] = await tx
          .select({ id: employeeCustody.id, status: employeeCustody.status })
          .from(employeeCustody)
          .where(eq(employeeCustody.id, existingRefId))
          .limit(1);
        if (existingRow) {
          return {
            id: Number(existingRow.id),
            status: existingRow.status,
            replayed: true,
          };
        }
      }
    }

    if (emp.employmentStatus !== "active") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن تسليم عهدة عينية",
          why: `الموظف بحالة وظيفية (${emp.employmentStatus}) ولا يمارس عمله الفعلي`,
          doThis: "يجب أن تكون حالة الموظف نشطة (active) لتسليم عهد العمل",
        }),
      });
    }

    const branchId = emp.branchId ?? actor.branchId;
    if (!branchId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل العهدة",
          why: "لم يتم تحديد الفرع المسؤول عن العهدة",
          doThis: "حدّد فرع العمل لتسجيل العهدة في ذمته",
        }),
      });
    }

    const [res] = await tx.insert(employeeCustody).values({
      employeeId: input.employeeId,
      branchId,
      itemType: input.itemType,
      itemName: input.itemName.trim(),
      itemCode: input.itemCode?.trim() || null,
      serialNumber: input.serialNumber?.trim() || null,
      quantity: input.quantity ?? 1,
      conditionAtHandover: input.conditionAtHandover?.trim() || "جيدة",
      handoverDate: input.handoverDate,
      expectedReturnDate: input.expectedReturnDate || null,
      status: "HELD",
      notes: input.notes?.trim() || null,
      createdById: actor.userId,
    });
    const insertedId = extractInsertId(res);
    if (rawReqId != null) {
      await recordIdempotencyKey(
        tx,
        CUSTODY_ASSIGN_IDEM_OP,
        rawReqId,
        insertedId,
        payloadDigest,
      );
    }

    return { id: insertedId, status: "HELD" as const, replayed: false };
  });
}

/** إرجاع أو تسوية عهدة موظف. */
export async function returnEmployeeCustody(
  actor: MaybeScopedActor,
  input: ReturnCustodyInput,
) {
  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(tx, actor, "hrEnterprise.custody.return");
    const [probe] = await tx
      .select({
        id: employeeCustody.id,
        employeeId: employeeCustody.employeeId,
        branchId: employeeCustody.branchId,
      })
      .from(employeeCustody)
      .where(eq(employeeCustody.id, input.id))
      .limit(1);

    if (!probe) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر استرجاع العهدة",
          why: "سجل العهدة المطلوب غير موجود في النظام",
          doThis: "تحقّق من رقم العهدة من جدول العهد النشطة",
        }),
      });
    }

    // ترتيب الأقفال الشامل: users (resolveHrActorTx) -> employees FOR UPDATE -> employeeCustody FOR UPDATE
    const employee = await lockHrEmployeeTx(
      tx,
      currentActor,
      probe.employeeId,
      probe.branchId,
    );

    const [c] = await tx
      .select()
      .from(employeeCustody)
      .where(eq(employeeCustody.id, input.id))
      .limit(1)
      .for("update");

    if (
      !c ||
      Number(c.employeeId) !== Number(probe.employeeId) ||
      Number(c.branchId) !== Number(probe.branchId)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر سجل العهدة أثناء الاسترجاع",
          why: "تعدّل ارتباط العهدة بالموظف أو الفرع بالتزامن مع العملية",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
      });
    }

    assertNotSelfBeneficiary(
      { userId: currentActor.userId, isOwner: currentActor.isOwner === true },
      employee.userId,
      {
        what: "غير مصرّح بإبراء أو استلام عهدتك بنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر إثبات استرجاع أو تسوية عهدة مسلّمة لك شخصياً لغير المالك النشط",
        doThis: "اطلب من مسؤول المخزن أو مدير آخر مخوّل أو المالك فحص العهدة واستلامها",
      },
    );
    if (c.status !== "HELD") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن استرجاع العهدة",
          why: `العهدة مسواة مسبقاً بحالة (${c.status}) وليست في ذمة الموظف`,
          doThis: "يمكن استرجاع وتصفية العهد التي بحالة (في ذمة الموظف) فقط",
        }),
      });
    }
    const handoverYmd = c.handoverDate ? String(c.handoverDate).slice(0, 10) : null;
    if (
      handoverYmd &&
      input.actualReturnDate &&
      String(input.actualReturnDate).slice(0, 10) < handoverYmd
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تاريخ استرجاع العهدة غير صالح",
          why: `تاريخ الاسترجاع (${String(input.actualReturnDate).slice(0, 10)}) يسبق تاريخ تسليم العهدة (${handoverYmd})`,
          doThis: "أدخل تاريخ استرجاع مطابقاً لتاريخ التسليم أو لاحقاً له",
        }),
      });
    }

    const finalStatus = input.status ?? "RETURNED";

    let accountingEntryId: number | null = null;
    let advanceId: number | null = null;
    let returnNotesToSave = input.returnNotes?.trim() || null;

    if (finalStatus === "DAMAGED" || finalStatus === "LOST") {
      const lossAmount = money(input.damageAmount ?? 0);
      if (lossAmount.lt(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "مبلغ التعويض غير صالح",
            why: "لا يجوز إدخال مبلغ تعويض سالب للعهدة التالفة أو المفقودة",
            doThis: "أدخل مبلغ تعويض موجب أو استخدم إعفاء المالك الموثّق",
          }),
        });
      }
      if (lossAmount.eq(0)) {
        if (input.waiveDamage !== true) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر إغلاق العهدة التالفة أو المفقودة بلا تعويض",
              why: "إغلاق عهدة تالفة أو مفقودة بمبلغ صفر يطيح بذمة الأصل دون قيد تعويض أو قرار إعفاء موثق",
              doThis: "أدخل مبلغ التعويض المستحق على الموظف أو اطلب من مالك النظام اعتماد إعفاء مسبّب",
            }),
          });
        }
        assertOwnerOnly(
          { isOwner: currentActor.isOwner === true },
          {
            what: "إعفاء تعويض العهدة التالفة أو المفقودة محصور بمالك النظام النشط",
            why: "التنازل عن تعويض أصل تالف أو مفقود يترتب عليه إسقاط حق مالي للشركة ولا يُجاز لغير المالك النشط",
            doThis: "اطلب من مالك النظام النشط مراجعة الحالة وتنفيذ الإعفاء المسبّب",
          },
        );
        const waiverReason = input.waiverReason?.trim() ?? "";
        if (waiverReason.length < 5) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "سبب إعفاء العهدة مطلوب",
              why: "يلزم توثيق سبب واضح لا يقل عن 5 أحرف لإعفاء الموظف من تعويض العهدة التالفة أو المفقودة",
              doThis: "اكتب سبب الإعفاء التفصيلي ثم أعد الحفظ",
            }),
          });
        }
        const waiverTag = `[إعفاء مالك موثق: ${waiverReason}]`;
        returnNotesToSave = returnNotesToSave
          ? `${returnNotesToSave} — ${waiverTag}`
          : waiverTag;
        await logAuditTx(
          tx,
          { userId: currentActor.userId, branchId: c.branchId ?? employee.branchId ?? null },
          {
            action: "employeeCustody.damageWaiver",
            entityType: "employeeCustody",
            entityId: String(c.id),
            oldValue: { status: c.status, itemName: c.itemName, employeeId: c.employeeId },
            newValue: {
              status: finalStatus,
              waiveDamage: true,
              waiverReason,
              damageAmount: "0.00",
            },
          },
        );
      }
      if (lossAmount.gt(0)) {
        const branchId = c.branchId ?? employee.branchId;
        if (branchId == null) throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
          what: "تعذّر تسوية العهدة",
          why: "لا يوجد فرع موثّق للعهدة أو الموظف",
          doThis: "حدّد فرع الموظف والعهدة قبل تسجيل التسوية",
        }) });
        const entryDate = input.actualReturnDate
          ? new Date(`${input.actualReturnDate}T00:00:00Z`)
          : new Date();

        const postingSourceComponents = {
          roleDebits: { EMPLOYEE_ADVANCES: lossAmount },
          roleCredits: { OTHER_REVENUE: lossAmount },
        };
        const postingIntent = createPostingIntent(
          "ADJUST_CUSTODY_RECOVERY",
          "ADJUST",
          [
            debitLine("EMPLOYEE_ADVANCES", lossAmount),
            creditLine("OTHER_REVENUE", lossAmount),
          ],
          postingSourceComponents,
        );

        accountingEntryId = await postEntry(tx, {
          entryType: "ADJUST",
          branchId,
          dedupeKey: `CUSTODY_LOSS:${c.id}`,
          amount: lossAmount,
          notes: `تعويض عهدة ${finalStatus === "DAMAGED" ? "تالفة" : "مفقودة"}: ${c.itemName} (موظف #${c.employeeId})`,
          createdBy: actor.userId,
          entryDate,
          postingIntent,
          postingSourceComponents,
        });

        const notePrefix = `استقطاع تعويض عهدة ${finalStatus === "DAMAGED" ? "تالفة" : "مفقودة"}: `;
        const noteSuffix = ` (#${c.id})`;
        const maxItemLength = Math.max(1, 255 - notePrefix.length - noteSuffix.length);
        const custodyAdvanceNote = `${notePrefix}${c.itemName.slice(0, maxItemLength)}${noteSuffix}`;

        const [advRes] = await tx.insert(employeeAdvances).values({
          employeeId: c.employeeId,
          branchId,
          amount: toDbMoney(lossAmount),
          remaining: toDbMoney(lossAmount),
          sourceType: "OTHER_DEDUCTION",
          sourceEntryId: accountingEntryId,
          payrollPeriod: null,
          status: "ACTIVE",
          note: custodyAdvanceNote,
          createdBy: actor.userId,
        });
        advanceId = extractInsertId(advRes);
        await recomputeDraftPayrollItemTx(tx, { employeeId: c.employeeId });
      }
    }

    await tx
      .update(employeeCustody)
      .set({
        actualReturnDate: input.actualReturnDate,
        conditionAtReturn: input.conditionAtReturn?.trim() || null,
        returnNotes: returnNotesToSave,
        status: finalStatus,
        receivedById: actor.userId,
      })
      .where(eq(employeeCustody.id, input.id));

    return {
      id: input.id,
      status: finalStatus,
      accountingEntryId,
      advanceId,
    };
  });
}

/** استعلام عهد الموظف مع دعم عزل الفروع. */
export async function listEmployeeCustody(
  employeeId: number,
  scopedBranchId?: number | null,
) {
  const db = requireDb();
  const conds = [eq(employeeCustody.employeeId, employeeId)];
  if (scopedBranchId != null) {
    conds.push(eq(employeeCustody.branchId, scopedBranchId));
  }
  return db
    .select()
    .from(employeeCustody)
    .where(and(...conds))
    .orderBy(desc(employeeCustody.handoverDate));
}

/** استعلام عدد العهد المفتوحة بذمة الموظف (لحارس إنهاء الخدمة). */
export async function getOpenEmployeeCustody(employeeId: number, conn?: any) {
  const db = conn ?? requireDb();
  return db
    .select()
    .from(employeeCustody)
    .where(
      and(
        eq(employeeCustody.employeeId, employeeId),
        eq(employeeCustody.status, "HELD"),
      ),
    );
}
