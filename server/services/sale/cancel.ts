// إلغاء فاتورة بيع كاملاً — قرار المالك ١٢/٨/٢٦.
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
//
// **قاعدة الإلغاء الحاكمة:** «الفاتورة كأنّها لم تكن»:
//   ١) عكسٌ كامل: revenue/cost/tax يُعكَسان في الدفتر بقيد RETURN سالبٍ يزنُ ما تبقى غيرَ مُرتجَع.
//   ٢) إرجاعٌ كامل للبضاعة: applyMovement RETURN بالكميّة الأساسية المتبقّية من كل بند (بكجات
//      عبر لقطة `invoiceItemBundleComponents` — لا وصفة حيّة).
//   ٣) استرداد بجهةٍ مُصرَّحة: سند صرف OUT بمبلغ المقبوض المتبقّي، بطريقةٍ مُدخَلة (CASH/CARD/...)
//      — «لا دينار بلا مسار/سند/قيد» (§٥، مبدأ المالك). النقد يمرّ shiftIdForCashTx (DRAWER
//      إن للمشغّل وردية مفتوحة، وإلّا TREASURY للأدوار الإدارية).
//   ٤) تصفير ذمّة العميل عن هذه الفاتورة، وتحرير الكوبون، ووسمها CANCELLED بلقطة تدقيقٍ.
//
// **م٢ (ق٧): الأثرُ كلُّه يمرّ بمحرّك العكس.** كانت الخطوات ٢–٩ هنا نسخةً يدويّةً من
// `returnService` وقد اختلفتا (الكوبون لا يُحرَّر، الحسبات تنجرف). الآن هذا الملفّ **حرّاسٌ +
// قفلُ مصدر النقد + حالةُ المستند** فقط، و`reverseInvoiceSaleInTx` (server/services/reversal)
// يُجسّد الآثار من الحقيقة ثمّ يُنفّذ التعويض نوعاً نوعاً (مخزون · أمانة · قيد · هدايا · تقريب ·
// ردّ مال · ذمّة · كوبون) بمنفّذين مشتركين مع المرتجع الكامل، ويفرض الثابت Σ = 0.
//
// **حراس:**
//   - managerProcedure على الراوتر (SOD مع بائع الفاتورة).
//   - ملكية الفرع هنا (mirror returnService) — admin يعبُر.
//   - فترة مفتوحة (postEntry يفرضها بـassertPeriodOpen على كل قيد جديد).
//   - CANCELLED / RETURNED مُسبقاً ⇒ رفض صريح.
//   - WORKORDER: مسار إلغاء مخصّص (المواد استُهلكت لحظة بدء الأمر، لا تعود بإرجاع فاتورة).
//   - كروت رقميّة: يمرّ بمسار `digitalCards.reversal` لا هذا الإلغاء العام.

import { TRPCError } from "@trpc/server";
import { assertNoActiveAftercareForInvoiceTx } from "../fulfillment/aftercareSources";
import { appErrorMessage } from "@shared/errors";
import { moduleAccessAllowed, type PermissionMap } from "@shared/permissions";
import { isDeadInvoice } from "@shared/predicates";
import Decimal from "decimal.js";
import { and, asc, eq, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import {
  accountingEntries,
  deliveryConsignments,
  deliveryShipmentMembers,
  digitalSaleDetails,
  installmentPlans,
  invoiceItems,
  invoices,
  onlineOrders,
  receipts,
  shifts,
  users,
} from "../../../drizzle/schema";
import {
  fulfillmentChargePayments,
  fulfillmentCharges,
  fulfillmentRequestItems,
  fulfillmentRequests,
} from "../../../drizzle/fulfillmentSchema";
import {
  cancelUnpaidInvoiceChargeInTx,
  refundFulfillmentChargeInTx,
  releaseCourierShortfallOnChargeTx,
  releaseUnremittedCourierCollectionOnCancelTx,
  type ChargeTender,
} from "../fulfillment/charges";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { money, round2, toDbMoney } from "../money";
import { assertPeriodOpen } from "../periodLockService";
import { openShiftIdTx, resolveBranchCashShiftTx, shiftIdForCashTx } from "../shiftService";
import { reverseOnlineOrderLoyaltyPoints } from "../storeAdmin/loyaltyService";
import {
  assertCashOutAvailable,
  computeDrawerCashBalance,
  lockCashSourceForUpdate,
  type CashBucket,
} from "../cash/cashAvailability";
import { withTx, type Actor } from "../tx";
import { logAuditTx } from "../auditService";
import { reverseInvoiceSaleInTx } from "../reversal/invoiceReversal";
import { invoicePaidPool } from "../reversal/materialize/invoice";
import type { RefundLegDecision } from "../reversal/types";
import { loadRefundCaps } from "../returns/refundCaps";
import { userNameSnapshot } from "../userSnapshot";
import { assertInvoiceCancellationDeliverySafeTx } from "./invoiceCancellationGuard";
import { refundHeldInvoiceFeeTx } from "../delivery/returns";
import type { Tx } from "../../db";
import { assertLockedInvoiceControlSnapshotTx, type InvoiceControlSnapshot } from "./controlSnapshot";
import { cancelInvoiceDeliveryTx, invoiceDeliveryAmendmentTx } from "../delivery/invoiceAmendment";
import { reverseAutoOffsetShopDeliveryFeeTx } from "../delivery/shopFeeAutoOffset";
import { adjustCustomerBalance } from "../ledgerService";

async function hasActiveShipmentSiblingTx(tx: Tx, invoiceId: number): Promise<boolean> {
  const [row] = await tx
    .select({ consignmentId: deliveryShipmentMembers.consignmentId })
    .from(deliveryShipmentMembers)
    .innerJoin(deliveryConsignments, eq(deliveryConsignments.id, deliveryShipmentMembers.consignmentId))
    .where(
      and(
        sql`${deliveryShipmentMembers.leaderConsignmentId} IN (
          SELECT dsm2.leaderConsignmentId
          FROM deliveryShipmentMembers dsm2
          INNER JOIN deliveryConsignments dc2 ON dc2.id = dsm2.consignmentId
          WHERE dc2.invoiceId = ${invoiceId}
        )`,
        ne(deliveryConsignments.invoiceId, invoiceId),
        notInArray(deliveryConsignments.parcelStatus, ["CANCELLED", "RETURNED"]),
      ),
    )
    .limit(1);
  return Boolean(row);
}
import { releaseHistoricalCreditOnInvoiceCancelTx } from "../customerReceiptSettlement";
import {
  evaluateRefundOperationalDecision,
  OperationalApprovalRequiredError,
  type OperationalDecision,
} from "@shared/operationalDecision";
import { todayUtcDate } from "../businessDay";
import {
  loadCurrentOperationalAuthorityTx,
  type CurrentOperationalAuthority,
} from "../authorization/currentOperationalAuthority";
import {
  assertOperationAuthorityTx,
  loadOperationUserTx,
  storedCanonicalOperationAllowed,
} from "../authorization/operationAuthority";

// ملاحظة: EXCHANGE ممنوع (مسار الصيرفة له خدمة مخصّصة كما في voucherService)، وWALLET/CHECK/
// TRANSFER تُمرَّر بلا shift-guard إن غاب — النقد وحده يستوجب shiftIdForCashTx.
export type CancelRefundMethod = "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET";

export interface CancelRefundLegInput {
  method: CancelRefundMethod;
  amount: string;
  reference?: string | null;
}

export interface CancelSaleInput {
  invoiceId: number;
  /**
   * جهة الاسترداد الإلزامية — طريقة الدفع للسند الصادر بمبلغ الاسترداد، أو `MIXED` لتفريق الاسترداد
   * تلقائياً بحسب طرق القبض الفعلية المسجَّلة على الفاتورة.
   * النقد يمرّ shiftIdForCashTx فيُعيَّن الدلو تلقائياً (DRAWER للمشغّل ذي الوردية، TREASURY للأدمن/مدير بلا وردية).
   */
  refundPaymentMethod: CancelRefundMethod | "MIXED";
  /** تفاصيل أجزاء الاسترداد المتعددة عند استرداد فاتورة مختلطة (نقد + بطاقة / إلخ). */
  refunds?: CancelRefundLegInput[] | null;
  /** مرجع عملية الاسترداد على جهاز الدفع — تفرضه الخدمة إلزامياً لِـCARD وحدها؛ نظير ReturnSaleInput.refund.reference. */
  reference?: string | null;
  /** Internal reviewer-selected cash source; direct API requests cannot set it. */
  refundShiftId?: number | null;
  refundCashBucket?: CashBucket | null;
  /** سبب الإلغاء — يُخزَّن على قيد RETURN.notes للتدقيق. */
  reason?: string | null;
  /** idempotency: نفس المفتاح ⇒ إلغاءٌ واحد (لا استرداد/عكس مزدوج عند النقر المزدوج/إعادة الشبكة). */
  clientRequestId?: string | null;
  /** تفويض داخلي من طلب التحكم؛ يُطابَق بعد قفل الفاتورة وقبل أول أثر. */
  controlExpectedSnapshot?: InvoiceControlSnapshot | null;
  /** يفعّل حدود التنفيذ المباشر لمسار API التشغيلي؛ اعتماد التحكم يستعمل الحراس السيادية القائمة. */
  enforceOperationalDecision?: boolean;
  /** Server-only restriction: separate authority, same branch invoice, no paid funds of any kind. */
  unpaidCodOnly?: boolean;
}

export function isUnpaidCodCancellationSource(
  invoice: { paymentMode: string | null; paidAmount: string },
  grossIn: Decimal, grossOut: Decimal, custody: Decimal,
  invoiceReceipts: readonly { amount: string; status: string }[],
): boolean {
  return invoice.paymentMode === "COD" && money(invoice.paidAmount).isZero() &&
    grossIn.isZero() && grossOut.isZero() && custody.isZero() &&
    !invoiceReceipts.some(receipt => money(receipt.amount).gt(0) &&
      receipt.status !== "FAILED" && receipt.status !== "REVERSED");
}

export interface CancelSaleResult {
  invoiceId: number;
  invoiceNumber: string;
  cancelledAt: Date;
  /** المبلغ المسترَدّ فعلاً (قد يكون صفراً لفاتورةٍ غير مدفوعة). */
  refundAmount: string;
  /** رقم طلب سند الصرف غير النقدي (null للنقد الفوري أو عند غياب مبلغ). */
  refundVoucherNumber: string | null;
  /** طلب غير نقدي بقي صفري الأثر حتى اعتماده وتنفيذه خارج هذه العملية. */
  pendingRefundAmount?: string;
  /** دلو مصدر الصرف النقدي الفعلي عند تنفيذ رد نقدي (DRAWER أو TREASURY). */
  refundCashBucket?: CashBucket | null;
  /** رقم الوردية التي خرج منها النقد فعلياً إن كان المصدر درج وردية. */
  refundShiftId?: number | null;
  /** اسم موظف الوردية التي خرج منها النقد فعلياً. */
  refundShiftUserName?: string | null;
  /** true عند إعادة تشغيل idempotency لنفس المفتاح. */
  idempotentReplay?: true;
  operationalDecision?: OperationalDecision;
}

class CashRefundSourceChangedError extends TRPCError {
  constructor() {
    super({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذر تثبيت مصدر رد إلغاء الفاتورة",
        why: "سُجل قبض نقدي متزامن بعد فحص الفاتورة الأولي",
        doThis: "أعد المحاولة كي يُقفل النظام درج القبض قبل تنفيذ الرد",
      }),
    });
  }
}

export async function cancelSale(input: CancelSaleInput, actor: Actor): Promise<CancelSaleResult> {
  try {
    return await withTx((tx) => cancelSaleInTx(tx, input, actor));
  } catch (error) {
    if (!(error instanceof CashRefundSourceChangedError)) throw error;
    return withTx((tx) => cancelSaleInTx(tx, input, actor));
  }
}

/** جسم الإلغاء داخل معاملة قائمة؛ تستخدمه موافقة التحكم كي يكون التنفيذ وختم الطلب ذريَّين. */
export async function cancelSaleInTx(
  tx: Tx,
  input: CancelSaleInput,
  actor: Actor,
): Promise<CancelSaleResult> {
    let currentOperationalAuthority: CurrentOperationalAuthority | null = null;
    if (input.unpaidCodOnly) {
      currentOperationalAuthority = await loadCurrentOperationalAuthorityTx(tx, actor.userId);
      if (currentOperationalAuthority.role !== actor.role ||
        (!currentOperationalAuthority.isOwner && currentOperationalAuthority.branchId !== actor.branchId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذر تثبيت إلغاء COD دون قبض",
          why: "تغير دور الحساب أو فرعه", doThis: "حدث الصفحة وأعد المحاولة بصلاحيات الحساب الحالية" }) });
      }
      // Even a replay must use the currently saved restricted authority.
      await assertOperationAuthorityTx(tx, actor, "sales.cancelUnpaidCod", (current) => moduleAccessAllowed(current.role, current.permissionsOverride as PermissionMap | null, "sales", "FULL", ["cashier", "manager"]) || moduleAccessAllowed(current.role, current.permissionsOverride as PermissionMap | null, "workorders", "FULL", ["cashier", "manager", "print_operator"]));
      if (input.refundPaymentMethod !== "CASH" || input.reference != null || input.refundShiftId != null || input.refundCashBucket != null) {
        throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذر إلغاء COD دون قبض",
          why: "هذا المسار لا يقبل أي بيانات استرداد", doThis: "أرسل سبب الإلغاء ورقم الفاتورة فقط" }) });
      }
    }
    const requestFingerprint = input.clientRequestId?.trim() ? idempotencyHash(input) : null;
    // ═══ Idempotency: تكرار المفتاح ⇒ إرجاع نتيجة الإلغاء الأول (لا استرداد/عكس مزدوج) ═══
    // Codex P2 (١٢/٨): نُعيد بناء تفاصيل الاسترداد الحقيقية من الإيصال الذي كُتب — لا صفراً وهمياً.
    if (input.clientRequestId?.trim()) {
      const existingRefId = await checkIdempotency(tx, "sale.cancel", input.clientRequestId, requestFingerprint);
      if (existingRefId != null) {
        if (Number(existingRefId) !== Number(input.invoiceId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذر إتمام طلب الإلغاء",
              why: "تعارض idempotency: المفتاح مستعمَل لإلغاءٍ على فاتورة مختلفة",
              doThis: "استخدم مفتاح طلب فريداً لكل عملية إلغاء",
            }),
          });
        }
        const rInv = (await tx.select().from(invoices).where(eq(invoices.id, input.invoiceId)).limit(1))[0];
        if (!rInv) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "تعذر العثور على الفاتورة",
              why: "الفاتورة غير موجودة",
              doThis: "تحقق من صحة معرّف الفاتورة",
            }),
          });
        }
        if (input.unpaidCodOnly && (Number(rInv.branchId) !== actor.branchId ||
          rInv.paymentMode !== "COD" || !money(rInv.paidAmount).isZero())) {
          throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذر إعادة طلب إلغاء COD",
            why: "الفاتورة لا تطابق نطاق الإلغاء دون قبض", doThis: "افتح فاتورة في فرعك وأعد المحاولة" }) });
        }
        // أحدث خروج قد يكون نقداً منفذاً أو طلب سند غير نقدي ما زال معلقاً (أو عدة إيصالات عند الاسترداد المقسم).
        const priorRefunds = await tx
          .select({
            amount: receipts.amount,
            id: receipts.id,
            status: receipts.status,
            approvalStatus: receipts.approvalStatus,
            voucherNumber: receipts.voucherNumber,
            cashBucket: receipts.cashBucket,
            shiftId: receipts.shiftId,
          })
          .from(receipts)
          .where(
            and(
              eq(receipts.invoiceId, input.invoiceId),
              eq(receipts.direction, "OUT"),
              sql`(${receipts.description} = ${`استرداد إلغاء فاتورة ${rInv.invoiceNumber}`} OR EXISTS (
                SELECT 1 FROM ${fulfillmentChargePayments} fcp
                WHERE fcp.receiptId = ${receipts.id}
                  AND fcp.kind = 'REFUND'
                  AND fcp.clientRequestId LIKE ${`CANCEL-INV:${input.invoiceId}:P:%`}
              ))`,
            ),
          )
          .orderBy(sql`${receipts.id} DESC`);
        const replayedRefundAmount = priorRefunds
          .filter((r) => r.status === "COMPLETED" && r.approvalStatus === "APPROVED")
          .reduce((acc, r) => acc.plus(money(r.amount)), money(0));
        const replayedPendingAmount = priorRefunds
          .filter((r) => r.status === "PENDING" && r.approvalStatus === "PENDING_APPROVAL")
          .reduce((acc, r) => acc.plus(money(r.amount)), money(0));
        const replayedVoucherNumber =
          priorRefunds.find((r) => r.voucherNumber != null)?.voucherNumber ?? null;
        const firstCashOut = priorRefunds.find((r) => r.cashBucket != null);
        return {
          invoiceId: input.invoiceId,
          invoiceNumber: rInv.invoiceNumber,
          cancelledAt: rInv.cancelledAt ?? new Date(),
          refundAmount: replayedRefundAmount.toFixed(2),
          refundVoucherNumber: replayedVoucherNumber,
          pendingRefundAmount: replayedPendingAmount.toFixed(2),
          refundCashBucket: (firstCashOut?.cashBucket as CashBucket | null) ?? null,
          refundShiftId: firstCashOut?.shiftId != null ? Number(firstCashOut.shiftId) : null,
          idempotentReplay: true,
        };
      }
    }

    let currentCancellationAllowed = true;
    let currentApprovalAllowed = false;
    if (input.enforceOperationalDecision || input.unpaidCodOnly) {
      currentOperationalAuthority ??= await loadCurrentOperationalAuthorityTx(
        tx,
        actor.userId,
      );
      if (
        currentOperationalAuthority.role !== actor.role ||
        (
          currentOperationalAuthority.role !== "admin" &&
          !currentOperationalAuthority.isOwner &&
          currentOperationalAuthority.branchId !== actor.branchId
        )
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تثبيت تفويض إلغاء الفاتورة",
            why: "تغير دور الحساب أو فرعه أثناء تنفيذ الإلغاء",
            doThis: "حدث الصفحة وأعد الإلغاء بصلاحيات الحساب الحالية",
          }),
        });
      }
      let legacyCancellationAllowed = false;
      const canonicalCancellationAllowed = input.unpaidCodOnly ? true : await assertOperationAuthorityTx(
        tx,
        actor,
        "sales.cancel",
        (current) => {
          legacyCancellationAllowed =
            moduleAccessAllowed(
              current.role ?? "user",
              current.permissionsOverride as PermissionMap | null,
              "sales",
              "FULL",
              ["cashier", "manager"],
            ) ||
            moduleAccessAllowed(
              current.role ?? "user",
              current.permissionsOverride as PermissionMap | null,
              "workorders",
              "FULL",
              ["cashier", "manager", "print_operator"],
            ) ||
            moduleAccessAllowed(
              current.role ?? "user",
              current.permissionsOverride as PermissionMap | null,
              "pos",
              "FULL",
              ["cashier", "manager", "print_operator"],
            );
          return legacyCancellationAllowed;
        },
      );
      currentCancellationAllowed =
        canonicalCancellationAllowed || legacyCancellationAllowed;
      const currentOperationUser = await loadOperationUserTx(tx, actor.userId);
      currentApprovalAllowed = currentOperationalAuthority.isOwner || (
        storedCanonicalOperationAllowed(currentOperationUser, "salesControl.approve") ??
        moduleAccessAllowed(
          currentOperationUser.role,
          currentOperationUser.permissionsOverride as PermissionMap | null,
          "sales",
          "FULL",
          ["manager", "admin"],
        )
      );
    }

    // ترتيب الأقفال الحاكم: مصدر النقد قبل الفاتورة/مورّدي الأمانة. اعتماد سند مورد
    // نقدي يسلك source→supplier؛ تأخير المصدر هنا كان يصنع المسار المعاكس.
    const invPreview = (
      await tx.select({ branchId: invoices.branchId, shiftType: shifts.shiftType })
        .from(invoices).leftJoin(shifts, eq(shifts.id, invoices.shiftId))
        .where(eq(invoices.id, input.invoiceId)).limit(1)
    )[0];
    if (!invPreview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر العثور على الفاتورة",
          why: "الفاتورة غير موجودة",
          doThis: "تحقق من صحة معرّف الفاتورة",
        }),
      });
    }
    if (actor.role !== "admin" && Number(invPreview.branchId) !== Number(actor.branchId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر إلغاء الفاتورة",
          why: "الفاتورة لا تخصّ فرعك",
          doThis: "سجّل الدخول بحساب الفرع المالك للفاتورة لإلغائها",
        }),
      });
    }
    let prelockedCashSource: Awaited<ReturnType<typeof shiftIdForCashTx>> | null = null;
    let prelockedCashShiftUserName: string | null = null;
    let prelockedCashAccount: Awaited<ReturnType<typeof lockCashSourceForUpdate>> | null = null;
    const wantsCashOrMixed =
      input.refundPaymentMethod === "CASH" ||
      input.refundPaymentMethod === "MIXED" ||
      Boolean(input.refunds?.some((r) => r.method === "CASH"));
    const previewRefundCaps =
      !input.unpaidCodOnly && wantsCashOrMixed
        ? await loadRefundCaps(tx, input.invoiceId, { includeExtraCharges: true })
        : null;
    const previewCashNet = previewRefundCaps?.netByMethod.get("CASH") ?? money(0);
    const previewExpectedCashNeed =
      input.refunds && input.refunds.length > 0
        ? input.refunds
            .filter((r) => r.method === "CASH")
            .reduce((acc, r) => acc.plus(money(r.amount || 0)), money(0))
        : input.refundPaymentMethod === "MIXED"
          ? previewCashNet
          : (previewRefundCaps?.pool ?? money(0));
    const hasActiveSibling = !input.unpaidCodOnly && (await hasActiveShipmentSiblingTx(tx, input.invoiceId));
    const previewHeldFeeRows = !input.unpaidCodOnly && !hasActiveSibling
      ? await tx
          .select({ direction: receipts.direction, amount: receipts.amount, paymentMethod: receipts.paymentMethod })
          .from(receipts)
          .where(
            and(
              eq(receipts.invoiceId, input.invoiceId),
              sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD')`,
              eq(receipts.status, "COMPLETED"),
              eq(receipts.approvalStatus, "APPROVED"),
            ),
          )
      : [];
    const previewHeldFeeNet = round2(
      previewHeldFeeRows.reduce(
        (sum, r) => (r.direction === "IN" ? sum.plus(money(r.amount)) : sum.minus(money(r.amount))),
        money(0),
      ),
    );
    const previewHeldFeeHasCash =
      previewHeldFeeNet.gt(0) && previewHeldFeeRows.some((r) => r.direction === "IN" && r.paymentMethod === "CASH");
    const expectsCashRefund =
      (!input.unpaidCodOnly &&
        previewRefundCaps != null &&
        previewRefundCaps.pool.gt(0) &&
        (input.refundPaymentMethod === "CASH" ||
          (input.refundPaymentMethod === "MIXED" && previewCashNet.gt(0)) ||
          Boolean(input.refunds?.some((r) => r.method === "CASH" && money(r.amount || 0).gt(0))))) ||
      previewHeldFeeHasCash;
    if (expectsCashRefund) {
      const directLimitsApply =
        input.enforceOperationalDecision === true &&
        currentOperationalAuthority != null &&
        !currentApprovalAllowed;
      if (directLimitsApply) {
        if (input.refundCashBucket === "TREASURY") {
          // الكاشير طلب الصرف من الخزينة صراحةً ⇒ يُحال لطلب موافقة المدير بلا رفض قاطع.
          prelockedCashSource = null;
        } else if (input.refundShiftId != null) {
          const [ownRequestedShift] = await tx
            .select({ id: shifts.id, userName: users.name })
            .from(shifts)
            .leftJoin(users, eq(users.id, shifts.userId))
            .where(
              and(
                eq(shifts.id, input.refundShiftId),
                eq(shifts.branchId, Number(invPreview.branchId)),
                eq(shifts.userId, actor.userId),
                eq(shifts.status, "OPEN"),
              ),
            )
            .limit(1);
          prelockedCashSource = ownRequestedShift
            ? { shiftId: Number(ownRequestedShift.id), cashBucket: "DRAWER" as const }
            : null;
          prelockedCashShiftUserName = ownRequestedShift?.userName ?? null;
        } else {
          const shiftId = await openShiftIdTx(
            tx,
            actor.userId,
            Number(invPreview.branchId),
            invPreview.shiftType ?? "RETAIL",
          );
          prelockedCashSource = shiftId == null
            ? null
            : { shiftId, cashBucket: "DRAWER" as const };
        }
      } else if (input.refundCashBucket === "TREASURY") {
        prelockedCashSource = { shiftId: null, cashBucket: "TREASURY" };
      } else if (input.refundShiftId != null) {
        const resolved = await resolveBranchCashShiftTx(
          tx,
          Number(invPreview.branchId),
          input.refundShiftId,
        );
        prelockedCashSource = { shiftId: resolved.shiftId, cashBucket: "DRAWER" };
      } else {
        prelockedCashSource = await shiftIdForCashTx(
          tx,
          actor,
          Number(invPreview.branchId),
          "استرداد إلغاء فاتورة",
        );
      }
      if (prelockedCashSource?.shiftId != null && !prelockedCashShiftUserName) {
        const [shUser] = await tx
          .select({ name: users.name })
          .from(shifts)
          .leftJoin(users, eq(users.id, shifts.userId))
          .where(eq(shifts.id, prelockedCashSource.shiftId))
          .limit(1);
        prelockedCashShiftUserName = shUser?.name ?? null;
      }
      if (prelockedCashSource) {
        prelockedCashAccount = await lockCashSourceForUpdate(tx, {
          branchId: Number(invPreview.branchId),
          cashBucket: prelockedCashSource.cashBucket,
          shiftId: prelockedCashSource.shiftId,
        });
      }
    }

    // بعد مصدر النقد، اقفل جهة التوصيل→الإرسالية/طلب المتجر قبل الفاتورة. الحارس لا يكتفي
    // بوسم CANCELLED: يثبت أيضاً انعدام الحيازة وCOD والتسوية المفتوحة تحت الأقفال نفسها.
    await assertInvoiceCancellationDeliverySafeTx(tx, {
      invoiceId: input.invoiceId,
      expectedBranchId: Number(invPreview.branchId),
      allowAssignedCancellation: input.enforceOperationalDecision === true || input.controlExpectedSnapshot != null,
      allowAtomicAmendment: true,
    });
    // ═══ ١) قراءة الفاتورة تحت FOR UPDATE + الحراس ═══
    const invRows = await tx.select().from(invoices).where(eq(invoices.id, input.invoiceId)).for("update").limit(1);
    const inv = invRows[0];
    if (inv) await assertNoActiveAftercareForInvoiceTx(tx, inv.id);
    if (!inv) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر العثور على الفاتورة المطلوبة للإلغاء",
          why: "الفاتورة غير موجودة",
          doThis: "تحقق من رقم الفاتورة أو ابحث عنها في قائمة المبيعات",
        }),
      });
    }
    if (Number(inv.branchId) !== Number(invPreview.branchId)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر إتمام إلغاء الفاتورة",
          why: "تغيّر فرع الفاتورة أثناء الإلغاء؛ أعد المحاولة",
          doThis: "أعد فتح تفاصيل الفاتورة وتأكد من الفرع التشغيلي ثم كرر المحاولة",
        }),
      });
    }
    await assertLockedInvoiceControlSnapshotTx(tx, inv, input.controlExpectedSnapshot);

    // ═══ حارس حالة الفاتورة والتعشيق الذري المالي + فحص الأجور الإضافية المتبقية ═══
    // نقفل الأجور الإضافية هنا بالترتيب القياسي (cashSource -> delivery -> invoices -> fulfillmentCharges -> fulfillmentChargePayments)
    // حتى لا نغلق الباب أمام فواتير أُرجعت أصنافها (RETURNED) وبقيت عليها أجورٌ إضافية غير ملغاة أو غير مستردة.
    const lockedInvoiceCharges = await tx
      .select()
      .from(fulfillmentCharges)
      .where(
        and(
          eq(fulfillmentCharges.invoiceId, input.invoiceId),
          inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
        ),
      )
      .orderBy(asc(fulfillmentCharges.id))
      .for("update");
    const unboundReceiptCollections = await tx
      .select({
        paymentId: fulfillmentChargePayments.id,
        chargeId: fulfillmentChargePayments.chargeId,
      })
      .from(fulfillmentChargePayments)
      .innerJoin(receipts, eq(fulfillmentChargePayments.receiptId, receipts.id))
      .innerJoin(
        fulfillmentCharges,
        eq(fulfillmentChargePayments.chargeId, fulfillmentCharges.id),
      )
      .where(
        and(
          eq(receipts.invoiceId, input.invoiceId),
          eq(receipts.direction, "IN"),
          eq(receipts.status, "COMPLETED"),
          eq(receipts.approvalStatus, "APPROVED"),
          eq(fulfillmentChargePayments.kind, "COLLECTION"),
          isNull(fulfillmentCharges.invoiceId),
          inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
        ),
      );
    const boundChargeIdSet = new Set(lockedInvoiceCharges.map((c) => c.id));
    const unboundChargeIds = Array.from(
      new Set(
        unboundReceiptCollections
          .map((r) => r.chargeId)
          .filter((id) => !boundChargeIdSet.has(id)),
      ),
    ).sort((a, b) => a - b);
    const lockedUnboundCharges = unboundChargeIds.length
      ? await tx
          .select()
          .from(fulfillmentCharges)
          .where(
            and(
              inArray(fulfillmentCharges.id, unboundChargeIds),
              inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
            ),
          )
          .orderBy(asc(fulfillmentCharges.id))
          .for("update")
      : [];
    const allLockedCharges = [...lockedInvoiceCharges, ...lockedUnboundCharges];
    const allLockedChargeIds = allLockedCharges.map((c) => c.id);
    const unboundPaymentIdSet = new Set(
      unboundReceiptCollections
        .filter((r) => !boundChargeIdSet.has(r.chargeId))
        .map((r) => r.paymentId),
    );
    const lockedChargePayments = allLockedChargeIds.length
      ? await tx
          .select()
          .from(fulfillmentChargePayments)
          .where(inArray(fulfillmentChargePayments.chargeId, allLockedChargeIds))
          .orderBy(asc(fulfillmentChargePayments.id))
          .for("update")
      : [];
    const initialRefundedByOrigId = new Map<number, Decimal>();
    for (const p of lockedChargePayments) {
      if (p.kind !== "REFUND" || p.originalPaymentId == null) continue;
      const origId = Number(p.originalPaymentId);
      initialRefundedByOrigId.set(
        origId,
        (initialRefundedByOrigId.get(origId) ?? money(0)).plus(money(p.amount)),
      );
    }
    const boundExtraPaid = lockedInvoiceCharges.reduce(
      (sum, c) =>
        sum.plus(
          Decimal.max(
            0,
            money(c.paidAmount).minus(money(c.refundedAmount)),
          ),
        ),
      money(0),
    );
    const boundExtraUnpaid = lockedInvoiceCharges.reduce(
      (sum, c) =>
        sum.plus(
          Decimal.max(
            0,
            money(c.amount).minus(money(c.paidAmount)),
          ),
        ),
      money(0),
    );
    const unboundExtraPaid = lockedChargePayments.reduce((sum, p) => {
      if (!unboundPaymentIdSet.has(p.id)) return sum;
      const net = Decimal.max(
        0,
        money(p.amount).minus(initialRefundedByOrigId.get(p.id) ?? money(0)),
      );
      return sum.plus(net);
    }, money(0));
    const extraPaidTotal = round2(boundExtraPaid.plus(unboundExtraPaid));
    const extraRemainingTotal = round2(extraPaidTotal.plus(boundExtraUnpaid));
    const hasRemainingExtraCharges = extraRemainingTotal.gt(0);

    if (inv.status === "CANCELLED" || inv.status === "SUPERSEDED" || (isDeadInvoice(inv) && !hasRemainingExtraCharges)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          inv.status === "CANCELLED"
            ? appErrorMessage({
                what: `تعذّر إلغاء الفاتورة ${inv.invoiceNumber}`,
                why: "الفاتورة ملغاة مسبقاً",
                doThis: "تحقّق من سجلّ الفاتورة في قائمة المبيعات للتأكّد من تفاصيل الإلغاء السابقة",
                action: { label: "سجل المبيعات", href: "/invoices" },
              })
            : inv.status === "SUPERSEDED"
              ? appErrorMessage({
                  what: `تعذّر إلغاء الفاتورة ${inv.invoiceNumber}`,
                  why: "الفاتورة مستبدلة بفاتورة مصححة ولا يجوز إلغاؤها",
                  doThis: "افتح الفاتورة المصحّحة البديلة من سجلّ الفاتورة تحت «استُبدلت بـ» إن كنت بحاجة لتعديلها أو إلغائها",
                  action: { label: "تفاصيل الفاتورة", href: `/invoices/${inv.id}` },
                })
              : appErrorMessage({
                  what: `تعذّر إلغاء الفاتورة ${inv.invoiceNumber}`,
                  why: "الفاتورة مُرتجَعة بالكامل — لا حاجة للإلغاء (المخزون والذمة مُصفَّران)",
                  doThis: "راجع سجلّ المرتجعات للتأكّد ممّا استُرِدّ للزبون وتصفير بنود الفاتورة",
                  action: { label: "سجل المرتجعات", href: "/sales-returns" },
                }),
      });
    }

    const returnedTotalDec = money(inv.returnedTotal ?? "0");
    const totalDec = money(inv.total);
    const goodsAlreadyFullyReturned =
      inv.status === "RETURNED" || (totalDec.gt(0) && returnedTotalDec.gte(totalDec));
    if (goodsAlreadyFullyReturned && !hasRemainingExtraCharges) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `تعذّر إلغاء الفاتورة ${inv.invoiceNumber}`,
          why: `الفاتورة مُرتجَعة بالكامل مالياً: إجمالي المرتجع (${returnedTotalDec.toFixed(2)} د.ع) استنفد كامل قيمة الفاتورة (${totalDec.toFixed(2)} د.ع)`,
          doThis: "راجع سجلّ المرتجعات للتأكّد من المبالغ المستردة قبل اتخاذ أي إجراء إداري",
          action: { label: "سجل المرتجعات", href: "/sales-returns" },
        }),
      });
    }
    await assertPeriodOpen(tx, inv.invoiceDate);
    if (actor.role !== "admin" && Number(inv.branchId) !== Number(actor.branchId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر إلغاء الفاتورة",
          why: "الفاتورة لا تخصّ فرعك",
          doThis: "سجّل الدخول بحساب الفرع المالك للفاتورة أو راجع الإدارة المركزية",
        }),
      });
    }
    const lockedPaidPool = await invoicePaidPool(tx, input.invoiceId, {
      includeExtraCharges: true,
    });
    const deliveryAmendment = await invoiceDeliveryAmendmentTx(tx, input.invoiceId);
    // Refund caps intentionally exclude held delivery fees and unsupported rails.
    // This authority allows no collected funds, including pending money documents.
    const heldFeeCancelCheckRows = await tx
      .select({
        direction: receipts.direction,
        amount: receipts.amount,
        paymentMethod: receipts.paymentMethod,
        shiftId: receipts.shiftId,
      })
      .from(receipts)
      .where(
        and(
          eq(receipts.invoiceId, input.invoiceId),
          sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD')`,
          eq(receipts.status, "COMPLETED"),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      )
      .for("update");
    const heldFeeCancelNet = round2(
      heldFeeCancelCheckRows.reduce(
        (sum, r) => (r.direction === "IN" ? sum.plus(money(r.amount)) : sum.minus(money(r.amount))),
        money(0),
      ),
    );
    const willRefundHeldFee =
      !input.unpaidCodOnly && heldFeeCancelNet.gt(0) && !hasActiveSibling;
    const heldFeeByMethod = new Map<string, Decimal>();
    const heldFeeCashByShift = new Map<string, Decimal>();
    if (willRefundHeldFee) {
      for (const r of heldFeeCancelCheckRows) {
        const delta = r.direction === "IN" ? money(r.amount) : money(r.amount).neg();
        const mKey = String(r.paymentMethod ?? "CASH");
        heldFeeByMethod.set(mKey, (heldFeeByMethod.get(mKey) ?? money(0)).plus(delta));
        if (mKey === "CASH" && r.shiftId != null) {
          const sKey = String(r.shiftId);
          heldFeeCashByShift.set(sKey, (heldFeeCashByShift.get(sKey) ?? money(0)).plus(delta));
        }
      }
      for (const [mKey, val] of Array.from(heldFeeByMethod.entries())) {
        if (val.lte(0)) heldFeeByMethod.delete(mKey);
        else heldFeeByMethod.set(mKey, round2(val));
      }
    }
    const heldFeeCashAmount = willRefundHeldFee
      ? Decimal.max(0, round2(heldFeeByMethod.get("CASH") ?? money(0)))
      : money(0);
    const heldFeeTotalAmount = willRefundHeldFee ? heldFeeCancelNet : money(0);
    const cancellationReceipts = input.unpaidCodOnly ? await tx
      .select({ amount: receipts.amount, status: receipts.status })
      .from(receipts).where(eq(receipts.invoiceId, input.invoiceId)).for("update") : [];
    if (input.unpaidCodOnly && (
      (actor.role !== "admin" && !actor.isOwner && Number(inv.branchId) !== Number(actor.branchId)) ||
      extraPaidTotal.gt(0) ||
      heldFeeCancelNet.gt(0) ||
      !isUnpaidCodCancellationSource(inv, lockedPaidPool.totalIn, lockedPaidPool.outPrior,
        deliveryAmendment?.custody ?? money(0), cancellationReceipts)
    )) {
      throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذر إلغاء COD دون قبض",
        why: "يلزم أن تكون الفاتورة في فرعك، وبلا عربون أو قبض أو أمانة توصيل أو عهدة تحصيل",
        doThis: "حدث الفاتورة؛ أحل الفاتورة المقبوضة إلى موظف مخول بالاسترداد" }) });
    }
    const lockedRefundable = lockedPaidPool.totalIn.minus(lockedPaidPool.outPrior);
    let resolvedLegs: RefundLegDecision[] | null = null;
    if (input.refunds && input.refunds.length > 0) {
      resolvedLegs = input.refunds.map((leg) => ({
        method: leg.method,
        amount: round2(money(leg.amount)),
        reference: leg.reference ?? (leg.method === "CARD" ? input.reference ?? null : null),
        cashSource: leg.method === "CASH" ? prelockedCashSource : null,
      }));
    } else if (lockedRefundable.gt(0) && input.refundPaymentMethod === "MIXED") {
      const entries = Object.entries(lockedPaidPool.byMethod).filter(([, amt]) => money(amt).gt(0));
      if (entries.length > 0) {
        resolvedLegs = entries.map(([method, amount]) => ({
          method: method as CancelRefundMethod,
          amount: round2(money(amount)),
          reference: method === "CARD" ? input.reference ?? null : null,
          cashSource: method === "CASH" ? prelockedCashSource : null,
        }));
      }
    }
    const cashRefundAmount =
      resolvedLegs != null
        ? resolvedLegs
            .filter((leg) => leg.method === "CASH")
            .reduce((acc, leg) => acc.plus(money(leg.amount)), money(0))
        : input.refundPaymentMethod === "CASH"
          ? lockedRefundable
          : money(0);
    const hasCashRefund = cashRefundAmount.gt(0);

    let directDecision: OperationalDecision | undefined;
    if (
      (input.enforceOperationalDecision || input.unpaidCodOnly) &&
      currentOperationalAuthority != null &&
      !currentApprovalAllowed
    ) {
      const pool = lockedPaidPool;
      const refundable = lockedRefundable;
      const decisionRefundTotal = round2(refundable.plus(heldFeeTotalAmount));
      const decisionCashRefundAmount = round2(cashRefundAmount.plus(heldFeeCashAmount));
      const decisionHasCashRefund = decisionCashRefundAmount.gt(0);
      const decisionPoolByMethod: Record<string, string> = { ...pool.byMethod };
      if (willRefundHeldFee) {
        for (const [mKey, amt] of Array.from(heldFeeByMethod.entries())) {
          if (amt.lte(0)) continue;
          decisionPoolByMethod[mKey] = round2(
            money(decisionPoolByMethod[mKey] ?? "0").plus(amt),
          ).toFixed(2);
        }
      }
      const decisionShiftCash =
        prelockedCashSource?.shiftId != null
          ? round2(
              money(lockedPaidPool.cashByShift[String(prelockedCashSource.shiftId)] ?? "0").plus(
                Decimal.max(0, heldFeeCashByShift.get(String(prelockedCashSource.shiftId)) ?? money(0)),
              ),
            )
          : money(0);
      const drawerHasFunds =
        !decisionHasCashRefund ||
        prelockedCashAccount == null ||
        (prelockedCashAccount?.cashBucket === "DRAWER" &&
          prelockedCashAccount.shiftId != null &&
          (await computeDrawerCashBalance(
            tx,
            prelockedCashAccount.shiftId,
            prelockedCashAccount.openingBalance ?? "0",
          )).gte(decisionCashRefundAmount));
      const requestedByMethod = new Map<string, Decimal>();
      if (resolvedLegs) {
        for (const leg of resolvedLegs) {
          requestedByMethod.set(
            leg.method,
            (requestedByMethod.get(leg.method) ?? money(0)).plus(money(leg.amount)),
          );
        }
      }
      const failingLegEntry = resolvedLegs
        ? Array.from(requestedByMethod.entries()).find(([m, amt]) => {
            const cap = money(pool.byMethod[m] ?? "0");
            return cap.lte(0) || amt.gt(cap);
          })
        : undefined;
      const legsMatchOriginalRails =
        resolvedLegs != null && resolvedLegs.length > 0 && failingLegEntry == null;
      const decisionMethodCount = Object.values(decisionPoolByMethod).filter((v) => money(v).gt(0)).length;
      const combinedMatchesOriginalRails =
        willRefundHeldFee &&
        decisionMethodCount > 1 &&
        (resolvedLegs ? legsMatchOriginalRails : money(pool.byMethod[input.refundPaymentMethod] ?? "0").gte(refundable) || refundable.lte(0));

      directDecision = evaluateRefundOperationalDecision({
        operationAllowed: currentCancellationAllowed,
        sameBranch: Number(inv.branchId) === Number(actor.branchId),
        ownsTransaction: Number(inv.createdBy) === Number(actor.userId),
        cashSourceReady:
          !decisionHasCashRefund ||
          (prelockedCashSource?.cashBucket === "DRAWER" && prelockedCashSource.shiftId != null),
        sameOpenShift:
          !decisionHasCashRefund ||
          (prelockedCashSource?.cashBucket === "DRAWER" &&
            prelockedCashSource.shiftId != null &&
            decisionShiftCash.gte(decisionCashRefundAmount)),
        sameBusinessDay: inv.invoiceDate.toISOString().slice(0, 10) === todayUtcDate(),
        accountingPeriodOpen: true,
        hasDownstreamEffects: returnedTotalDec.gt(0),
        hasSourceDocument: true,
        refundAmountIqd: (failingLegEntry ? failingLegEntry[1] : decisionRefundTotal).toFixed(2),
        sourcePaidAmountIqd: Decimal.max(
          money(inv.paidAmount).plus(extraPaidTotal).plus(heldFeeTotalAmount),
          decisionRefundTotal,
          deliveryAmendment?.custody ?? money(0),
        ).toFixed(2),
        maxRefundAmountIqd: currentOperationalAuthority.caps.maxRefundAmountIqd,
        refundMethod: combinedMatchesOriginalRails
          ? "MIXED"
          : resolvedLegs
            ? legsMatchOriginalRails
              ? "MIXED"
              : (failingLegEntry?.[0] ?? "MIXED")
            : input.refundPaymentMethod,
        originalPaymentMethods:
          combinedMatchesOriginalRails || (resolvedLegs && legsMatchOriginalRails)
            ? [...Object.keys(decisionPoolByMethod), "MIXED"]
            : Object.keys(decisionPoolByMethod),
        originalPaymentAmounts:
          combinedMatchesOriginalRails || (resolvedLegs && legsMatchOriginalRails)
            ? { ...decisionPoolByMethod, MIXED: decisionRefundTotal.toFixed(2) }
            : decisionPoolByMethod,
        drawerHasFunds,
        approvalOperation: "salesControl.requestCancel",
      });
      if (directDecision.result === "APPROVAL_REQUIRED")
        throw new OperationalApprovalRequiredError(directDecision);
      if (directDecision.result === "DENY")
        throw new TRPCError({ code: "FORBIDDEN", message: directDecision.reason });
    }
    if (lockedRefundable.gt(0)) {
      const requestedNonCash = new Map<string, Decimal>();
      if (resolvedLegs) {
        for (const leg of resolvedLegs) {
          if (leg.method !== "CASH") {
            requestedNonCash.set(
              leg.method,
              (requestedNonCash.get(leg.method) ?? money(0)).plus(money(leg.amount)),
            );
          }
        }
      } else if (
        inv.paymentMethod === "MIXED" &&
        input.refundPaymentMethod !== "CASH" &&
        input.refundPaymentMethod !== "MIXED"
      ) {
        requestedNonCash.set(input.refundPaymentMethod, lockedRefundable);
      }
      for (const [m, amt] of Array.from(requestedNonCash.entries())) {
        const cap = money(lockedPaidPool.byMethod[m] ?? "0");
        if (amt.gt(cap)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: `تعذّر تسجيل استرداد إلغاء الفاتورة عبر ${m}`,
              why: `المبلغ المطلوب ردّه عبر ${m} (${amt.toFixed(2)} د.ع) يتجاوز صافي المقبوض الفعلي بهذه الوسيلة (${cap.toFixed(2)} د.ع)`,
              doThis: "استخدم الاسترداد المقسّم وفق وسائل القبض الفعلية أو استرد الجزء النقدي نقداً",
            }),
          });
        }
      }
    }
    if (hasCashRefund && !prelockedCashSource) {
      throw new CashRefundSourceChangedError();
    }
    if (hasCashRefund && prelockedCashSource) {
      // The final source is checked only after the direct/approval decision. A
      // short cashier drawer therefore creates an approval request; an approved
      // manager execution checks its newly selected drawer/treasury here.
      await assertCashOutAvailable(tx, {
        branchId: Number(inv.branchId),
        cashBucket: prelockedCashSource.cashBucket,
        shiftId: prelockedCashSource.shiftId,
        amount: cashRefundAmount,
        operation: "رد إلغاء فاتورة من مصدر النقد المعتمد",
      });
    }
    // فصل المهام (SOD): فاتورة بيع نهائية مكتملة أو أمر بيع مكتبي لا يُلغيه منشئه بنفسه؛
    // بينما الطلبات المحجوزة أو المعلقة بعربون جزئي في نقاط البيع (POS + PENDING / PARTIALLY_PAID)
    // يحق للكاشير إلغاؤها واسترداد العربون للعميل من ورديته المفتوحة مباشرة عند شباك الخدمة.
    if (
      !input.enforceOperationalDecision &&
      actor.role !== "admin" &&
      !actor.isOwner &&
      !(inv.sourceType === "POS" && (inv.status === "PENDING" || inv.status === "PARTIALLY_PAID")) &&
      Number(actor.userId) === Number(inv.createdBy)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "مرفوض وفق سياسة فصل المهام",
          why: "لا يجوز إلغاء فاتورةٍ أصدرتها بنفسك — يلزم مدير آخر (فصل المهام)",
          doThis: "اطلب من مدير فرع آخر أو مشرف معتمد مراجعة واعتماد طلب الإلغاء",
        }),
      });
    }
    // Codex P1 (١٢/٨) — خطة الأقساط ACTIVE مرتبطة بالفاتورة تبقى صالحة للتحصيل بعد الإلغاء
    // (installmentService.payLine يُنشئ سنداً بـinvoiceId=null بقصد فيتّسق مع فواتير ملغاة سابقاً)
    // فيستمرّ التحصيل على التزامٍ سبق إلغاؤه. الحلّ: أرفض حتى تُلغى الخطة يدوياً (قرار محاسبيّ خارج نطاق هذا).
    if (inv.customerId) {
      const activePlan = (
        await tx
          .select({ id: installmentPlans.id })
          .from(installmentPlans)
          .where(and(eq(installmentPlans.invoiceId, input.invoiceId), eq(installmentPlans.status, "ACTIVE")))
          .limit(1)
      )[0];
      if (activePlan) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر إلغاء الفاتورة",
            why: "الفاتورة مرتبطة بخطة أقساطٍ نشطة — ألغِ الخطة أولاً ثم أعِد المحاولة",
            doThis: "توجّه إلى شاشة إدارة الأقساط وألغِ الخطة أولاً ثم أعِد محاولة إلغاء الفاتورة",
          }),
        });
      }
    }
    // فاتورة أمر شغل: المواد استُهلكت لحظة إنشاء أمر الشغل، وإعادتها للمخزون تخلق مخزوناً وهمياً
    // لمنتج مُخصَّص لا يُباع من الرفّ. مسار إلغاء أمر الشغل يعالج ذلك بشكل صحيح.
    if (inv.sourceType === "WORKORDER") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مسار الإلغاء غير صحيح",
          why: "لا تُلغى فواتير أوامر الشغل من هنا — استعمل مسار إلغاء أمر الشغل نفسه",
          doThis: "انتقل إلى صفحة أمر الشغل المرتبط ونفّذ إجراء عكس التسليم أو إلغاء الأمر",
        }),
      });
    }
    // كروت رقميّة: الكرت صدر من جهاز المزوّد وقد يكون استُهلك ⇒ إلغاء الفاتورة لا يستعيده.
    // المسار الوحيد الآمن: `digitalCards.reversal` بقرار المدير (مثل حظر المرتجع في returnService).
    const digitalRows = await tx
      .select({ id: digitalSaleDetails.invoiceItemId })
      .from(digitalSaleDetails)
      .where(eq(digitalSaleDetails.invoiceId, input.invoiceId));
    if (digitalRows.length) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر إلغاء فاتورة الكروت الرقمية",
          why: "الفاتورة تحوي كروتاً رقميّة — استعمل «عكس بيع الكروت» في مسار الكروت الرقمية لا الإلغاء العام",
          doThis: "استخدم إجراء «عكس بيع الكروت» المخصص في وحدة البطاقات الرقمية",
        }),
      });
    }

    // ═══ ٢) الفاتورة يلزمها بندٌ أو أجورٌ إضافية فعّالة ═══
    const itemCount = (
      await tx.select({ n: sql<number>`COUNT(*)` }).from(invoiceItems).where(eq(invoiceItems.invoiceId, input.invoiceId))
    )[0];
    const hasGoodsItems = Number(itemCount?.n ?? 0) > 0;
    if (!hasGoodsItems && allLockedCharges.length === 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر إلغاء الفاتورة",
          why: "الفاتورة بلا بنود — تعذّر الإلغاء",
          doThis: "تحقق من بنود الفاتورة في سجل المبيعات قبل محاولة الإلغاء",
        }),
      });
    }

    // ═══ ٢-ب) البطاقةُ بلا مرجع جهازٍ تُرفض **قبل أيّ أثر** حين يوجد مقبوضٌ يُردّ ═══
    // الإثباتُ لا الإقفال (سياسة القبض ١٦/٨): المرجع هو الأثر الوحيد الذي يربط المبلغَ الخارج من
    // حسابنا البنكيّ بمستنده. منفّذُ الردّ في المحرّك يفرضه أيضاً لكلّ مستدعٍ؛ وهنا يُرفض مبكّراً
    // بلا تجسيدٍ ولا كتابة — والنصّ متعاقَدٌ عليه في `saleCancel.test.ts` (check:message-drift).
    const missingCardRefAmount =
      resolvedLegs != null
        ? resolvedLegs
            .filter((leg) => leg.method === "CARD" && money(leg.amount).gt(0) && !leg.reference?.trim())
            .reduce((acc, leg) => acc.plus(money(leg.amount)), money(0))
        : input.refundPaymentMethod === "CARD" && !input.reference?.trim()
          ? lockedRefundable
          : money(0);
    if (missingCardRefAmount.gt(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل استرداد إلغاء الفاتورة على البطاقة",
          why: `مرجع عملية الاسترداد من جهاز الدفع لم يصل، وهو الأثر الوحيد الذي يربط ${missingCardRefAmount.toFixed(2)} د.ع خرجت من حسابنا البنكيّ بمستندها`,
          doThis: "نفّذ الاسترداد على جهاز الدفع أوّلاً، ثمّ أدخِل رقم العملية أو كود الموافقة المطبوع على قسيمة الجهاز في حقل المرجع",
        }),
      });
    }

    // ═══ ٣) الأثرُ كلُّه عبر محرّك العكس (ق٧): مخزون · أمانة · قيد · هدايا · تقريب · ردّ مال · ذمّة · كوبون ═══
    const cancelOperatorName = await userNameSnapshot(tx, actor.userId);
    const reasonNote = input.reason?.trim() || null;
    if (deliveryAmendment) {
      const reversedCustody = await cancelInvoiceDeliveryTx(tx, deliveryAmendment, actor,
        input.clientRequestId ?? `cancel-${input.invoiceId}`, reasonNote ?? "إلغاء الفاتورة");
      await reverseAutoOffsetShopDeliveryFeeTx(tx, {
        consignmentId: Number(deliveryAmendment.cn.id),
        actor: {
          userId: actor.userId,
          branchId: actor.branchId ?? null,
          role: actor.role,
        },
        operationKey: `INVOICE_CANCEL:${input.clientRequestId ?? `cancel-${input.invoiceId}`}`,
        reason: reasonNote ?? "إلغاء الفاتورة",
      });
      // Courier credit had already settled this customer; reversing custody is
      // not a drawer refund. Restore only that credit before invoice reversal.
      if (inv.customerId != null && reversedCustody.gt(0)) {
        await adjustCustomerBalance(tx, Number(inv.customerId), reversedCustody);
      }
    }
    const goodsPool = await invoicePaidPool(tx, input.invoiceId);
    const goodsRefundable = round2(
      Decimal.max(0, goodsPool.totalIn.minus(goodsPool.outPrior)),
    );
    let goodsRefundLegs: RefundLegDecision[] | null = null;
    const remainingLegPool: Array<{
      method: CancelRefundMethod;
      remaining: Decimal;
      reference: string | null;
      cashSource: typeof prelockedCashSource;
    }> = [];
    if (resolvedLegs && resolvedLegs.length > 0) {
      for (const leg of resolvedLegs) {
        remainingLegPool.push({
          method: leg.method,
          remaining: round2(money(leg.amount)),
          reference: leg.reference ?? null,
          cashSource: leg.cashSource ?? null,
        });
      }
      if (goodsRefundable.gt(0)) {
        goodsRefundLegs = [];
        let goodsNeed = goodsRefundable;
        const goodsCapRemaining = new Map<string, Decimal>(
          Object.entries(goodsPool.byMethod).map(([m, v]) => [m, money(v)]),
        );
        for (const item of remainingLegPool) {
          if (!goodsNeed.gt(0)) break;
          const methodCap = goodsCapRemaining.get(item.method) ?? money(0);
          const take = Decimal.min(item.remaining, Decimal.min(methodCap, goodsNeed));
          if (take.gt(0)) {
            goodsRefundLegs.push({
              method: item.method,
              amount: take,
              reference: item.reference,
              cashSource: item.cashSource,
            });
            item.remaining = item.remaining.minus(take);
            goodsCapRemaining.set(item.method, methodCap.minus(take));
            goodsNeed = goodsNeed.minus(take);
          }
        }
        if (goodsNeed.gt(0)) {
          for (const item of remainingLegPool) {
            if (!goodsNeed.gt(0)) break;
            const take = Decimal.min(item.remaining, goodsNeed);
            if (take.gt(0)) {
              goodsRefundLegs.push({
                method: item.method,
                amount: take,
                reference: item.reference,
                cashSource: item.cashSource,
              });
              item.remaining = item.remaining.minus(take);
              goodsNeed = goodsNeed.minus(take);
            }
          }
        }
      }
    }

    const summary =
      hasGoodsItems && !goodsAlreadyFullyReturned
        ? await reverseInvoiceSaleInTx(
            tx,
            {
              invoiceId: input.invoiceId,
              flavor: "CANCEL",
              reason: `إلغاء فاتورة ${inv.invoiceNumber}${reasonNote ? ` — ${reasonNote.slice(0, 120)}` : ""}`,
              reasonNote,
              restock: true,
              refund: {
                method: input.refundPaymentMethod === "MIXED" ? "CASH" : input.refundPaymentMethod,
                reference: input.reference ?? null,
                cashSource: prelockedCashSource,
                requestFingerprint,
                legs: goodsRefundLegs,
              },
            },
            actor,
          )
        : {
            refundAmount: money(0),
            pendingRefundAmount: money(0),
            pendingRefundVoucherNumber: null as string | null,
            remainingDocumentTotal: money(0),
          };
    let extraRefundedAmount = money(0);
    if (allLockedCharges.length > 0) {
      const reservedRefsInThisTx = new Set<string>();
      if (goodsRefundable.gt(0)) {
        if (goodsRefundLegs?.length) {
          for (const gLeg of goodsRefundLegs) {
            if (gLeg.method !== "CASH" && gLeg.amount.gt(0) && gLeg.reference?.trim()) {
              reservedRefsInThisTx.add(`${gLeg.method}:${gLeg.reference.trim().toUpperCase()}`);
            }
          }
        } else if (input.refundPaymentMethod !== "CASH" && input.refundPaymentMethod !== "MIXED" && input.reference?.trim()) {
          reservedRefsInThisTx.add(`${input.refundPaymentMethod}:${input.reference.trim().toUpperCase()}`);
        }
      }
      const refundedByOrigPaymentId = new Map<number, Decimal>();
      for (const p of lockedChargePayments) {
        if (p.kind !== "REFUND" || p.originalPaymentId == null) continue;
        const origId = Number(p.originalPaymentId);
        refundedByOrigPaymentId.set(
          origId,
          (refundedByOrigPaymentId.get(origId) ?? money(0)).plus(money(p.amount)),
        );
      }
      const chargesById = new Map(allLockedCharges.map((c) => [c.id, c]));
      const chargeReceiptIds = Array.from(
        new Set(
          lockedChargePayments
            .filter(
              (p) =>
                (boundChargeIdSet.has(p.chargeId)
                  ? p.kind === "COLLECTION" || p.kind === "COURIER_REMITTANCE"
                  : unboundPaymentIdSet.has(p.id)) && p.receiptId != null,
            )
            .map((p) => Number(p.receiptId)),
        ),
      );
      const chargeReceiptMethodById = new Map<number, string>();
      if (chargeReceiptIds.length) {
        const crRows = await tx
          .select({ id: receipts.id, paymentMethod: receipts.paymentMethod })
          .from(receipts)
          .where(inArray(receipts.id, chargeReceiptIds));
        for (const cr of crRows) {
          chargeReceiptMethodById.set(Number(cr.id), cr.paymentMethod);
        }
      }
      for (const origPay of lockedChargePayments) {
        if (boundChargeIdSet.has(origPay.chargeId)) {
          if (origPay.kind !== "COLLECTION" && origPay.kind !== "COURIER_REMITTANCE") continue;
        } else if (!unboundPaymentIdSet.has(origPay.id)) {
          continue;
        }
        if (!origPay.receiptId) continue;
        const charge = chargesById.get(origPay.chargeId);
        if (!charge) continue;
        const origNet = round2(
          Decimal.max(
            0,
            money(origPay.amount).minus(refundedByOrigPaymentId.get(origPay.id) ?? money(0)),
          ),
        );
        if (!origNet.gt(0)) continue;
        if (remainingLegPool.length > 0) {
          const totalRemainingBudget = remainingLegPool.reduce(
            (sum, leg) => sum.plus(leg.remaining),
            money(0),
          );
          let needForPay = round2(Decimal.min(origNet, totalRemainingBudget));
          if (!needForPay.gt(0)) continue;
          const origMethod = chargeReceiptMethodById.get(Number(origPay.receiptId));
          let sliceIdx = 0;
          while (needForPay.gt(0)) {
            const legToConsume =
              remainingLegPool.find((l) => l.remaining.gt(0) && l.method === origMethod) ??
              remainingLegPool.find((l) => l.remaining.gt(0));
            if (!legToConsume) break;
            const take = round2(Decimal.min(needForPay, legToConsume.remaining));
            if (!take.gt(0)) break;
            const refundMethod = legToConsume.method as CancelRefundMethod;
            if (!["CASH", "CARD", "TRANSFER", "WALLET"].includes(refundMethod)) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "تعذّر رد أجر الفاتورة بهذه الوسيلة",
                  why: `وسيلة الاسترداد «${refundMethod}» غير مدعومة لرد الأجور الإضافية`,
                  doThis: "استخدم وسيلة نقدية أو إلكترونية مطابقة لأصل القبض",
                }),
              });
            }
            const explicitRef = (legToConsume.reference ?? input.reference ?? "").trim() || null;
            const refundRef =
              refundMethod === "CASH"
                ? null
                : explicitRef ??
                  (refundMethod === "TRANSFER" || refundMethod === "WALLET"
                    ? `CANCEL-${inv.invoiceNumber}-P${origPay.id}`
                    : null);
            const cashSrc =
              refundMethod === "CASH"
                ? (legToConsume.cashSource ?? prelockedCashSource)
                : null;
            if (refundMethod === "CASH" && cashSrc == null) {
              throw new CashRefundSourceChangedError();
            }
            const tenderOverride: ChargeTender = {
              method: refundMethod as ChargeTender["method"],
              cashBucket: cashSrc?.cashBucket ?? null,
              shiftId: cashSrc?.shiftId ?? null,
              reference: refundRef,
            };
            const refKey =
              tenderOverride.method !== "CASH" && refundRef?.trim()
                ? `${tenderOverride.method}:${refundRef.trim().toUpperCase()}`
                : null;
            const alreadyReservedInTx =
              (refundMethod !== "CARD" && !explicitRef) ||
              (refKey ? reservedRefsInThisTx.has(refKey) : false);
            await refundFulfillmentChargeInTx(
              tx,
              {
                id: charge.id,
                expectedVersion: charge.version,
                originalPaymentId: origPay.id,
                amount: toDbMoney(take),
                reason: reasonNote ?? `إلغاء فاتورة ${inv.invoiceNumber}`,
                reference: refundRef,
                tenderOverride,
                skipExternalRefundConfirmation: alreadyReservedInTx,
                skipBranchCheck: true,
                skipDrawerOwnerCheck: true,
                skipTreasuryAuthorization: true,
                clientRequestId:
                  sliceIdx === 0
                    ? `CANCEL-INV:${input.invoiceId}:P:${origPay.id}`
                    : `CANCEL-INV:${input.invoiceId}:P:${origPay.id}:${sliceIdx}`,
              },
              actor,
            );
            if (refKey) reservedRefsInThisTx.add(refKey);
            charge.version += 1;
            charge.refundedAmount = toDbMoney(money(charge.refundedAmount).plus(take));
            legToConsume.remaining = Decimal.max(0, legToConsume.remaining.minus(take));
            needForPay = round2(needForPay.minus(take));
            extraRefundedAmount = extraRefundedAmount.plus(take);
            sliceIdx += 1;
          }
          continue;
        }
        const refundMethod = (
          input.refundPaymentMethod === "MIXED"
            ? chargeReceiptMethodById.get(Number(origPay.receiptId)) ?? "CASH"
            : input.refundPaymentMethod
        ) as CancelRefundMethod;
        if (!["CASH", "CARD", "TRANSFER", "WALLET"].includes(refundMethod)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر رد أجر الفاتورة بهذه الوسيلة",
              why: `وسيلة الاسترداد «${refundMethod}» غير مدعومة لرد الأجور الإضافية`,
              doThis: "استخدم وسيلة نقدية أو إلكترونية مطابقة لأصل القبض",
            }),
          });
        }
        const explicitRef = (input.reference ?? "").trim() || null;
        const refundRef =
          refundMethod === "CASH"
            ? null
            : explicitRef ??
              (refundMethod === "TRANSFER" || refundMethod === "WALLET"
                ? `CANCEL-${inv.invoiceNumber}-P${origPay.id}`
                : null);
        const cashSrc =
          refundMethod === "CASH" ? prelockedCashSource : null;
        if (refundMethod === "CASH" && cashSrc == null) {
          throw new CashRefundSourceChangedError();
        }
        const tenderOverride: ChargeTender = {
          method: refundMethod as ChargeTender["method"],
          cashBucket: cashSrc?.cashBucket ?? null,
          shiftId: cashSrc?.shiftId ?? null,
          reference: refundRef,
        };
        const refKey =
          tenderOverride.method !== "CASH" && refundRef?.trim()
            ? `${tenderOverride.method}:${refundRef.trim().toUpperCase()}`
            : null;
        const alreadyReservedInTx =
          (refundMethod !== "CARD" && !explicitRef) ||
          (refKey ? reservedRefsInThisTx.has(refKey) : false);
        await refundFulfillmentChargeInTx(
          tx,
          {
            id: charge.id,
            expectedVersion: charge.version,
            originalPaymentId: origPay.id,
            amount: toDbMoney(origNet),
            reason: reasonNote ?? `إلغاء فاتورة ${inv.invoiceNumber}`,
            reference: refundRef,
            tenderOverride,
            skipExternalRefundConfirmation: alreadyReservedInTx,
            skipBranchCheck: true,
            skipDrawerOwnerCheck: true,
            skipTreasuryAuthorization: true,
            clientRequestId: `CANCEL-INV:${input.invoiceId}:P:${origPay.id}`,
          },
          actor,
        );
        if (refKey) reservedRefsInThisTx.add(refKey);
        charge.version += 1;
        charge.refundedAmount = toDbMoney(money(charge.refundedAmount).plus(origNet));
        extraRefundedAmount = extraRefundedAmount.plus(origNet);
      }
      if (deliveryAmendment) {
        const remittedOnChargeMap = new Map<number, Decimal>();
        for (const p of lockedChargePayments) {
          if (p.kind !== "COURIER_REMITTANCE") continue;
          remittedOnChargeMap.set(
            p.chargeId,
            (remittedOnChargeMap.get(p.chargeId) ?? money(0)).plus(money(p.amount)),
          );
        }
        const remainingRemitToAllocate = new Map(remittedOnChargeMap);
        for (const collPay of lockedChargePayments) {
          if (collPay.kind !== "COURIER_COLLECTION") continue;
          const charge = chargesById.get(collPay.chargeId);
          if (!charge) continue;
          const alreadyRefunded = refundedByOrigPaymentId.get(collPay.id) ?? money(0);
          let collLeft = Decimal.max(0, money(collPay.amount).minus(alreadyRefunded));
          const remitLeft = remainingRemitToAllocate.get(collPay.chargeId) ?? money(0);
          const absorbedByRemit = Decimal.min(collLeft, remitLeft);
          collLeft = collLeft.minus(absorbedByRemit);
          remainingRemitToAllocate.set(collPay.chargeId, remitLeft.minus(absorbedByRemit));
          const netChargeRemaining = Decimal.max(
            0,
            money(charge.paidAmount).minus(money(charge.refundedAmount)),
          );
          const unremittedToRelease = round2(Decimal.min(collLeft, netChargeRemaining));
          if (!unremittedToRelease.gt(0)) continue;
          await releaseUnremittedCourierCollectionOnCancelTx(
            tx,
            {
              id: charge.id,
              originalPaymentId: collPay.id,
              consignmentId: collPay.consignmentId ?? null,
              partyId: collPay.partyId ?? null,
              amount: toDbMoney(unremittedToRelease),
              reason: reasonNote ?? `إلغاء فاتورة ${inv.invoiceNumber}`,
              clientRequestId: `CANCEL-COURIER:${input.invoiceId}:P:${collPay.id}`,
              skipBranchCheck: true,
            },
            actor,
          );
          charge.version += 1;
          charge.refundedAmount = toDbMoney(
            money(charge.refundedAmount).plus(unremittedToRelease),
          );
        }
        for (const charge of lockedInvoiceCharges) {
          const shortfallRemaining = round2(
            Decimal.max(
              0,
              money(charge.paidAmount).minus(money(charge.refundedAmount)),
            ),
          );
          if (!shortfallRemaining.gt(0)) continue;
          await releaseCourierShortfallOnChargeTx(
            tx,
            {
              id: charge.id,
              amount: toDbMoney(shortfallRemaining),
              reason: reasonNote ?? `إلغاء فاتورة ${inv.invoiceNumber}`,
              clientRequestId: `CANCEL-SHORTFALL:${input.invoiceId}:C:${charge.id}`,
              skipBranchCheck: true,
            },
            actor,
          );
          charge.version += 1;
          charge.refundedAmount = toDbMoney(
            money(charge.refundedAmount).plus(shortfallRemaining),
          );
        }
      }
      for (const charge of lockedInvoiceCharges) {
        await cancelUnpaidInvoiceChargeInTx(
          tx,
          {
            id: charge.id,
            reason: reasonNote ?? `إلغاء فاتورة ${inv.invoiceNumber}`,
            skipBranchCheck: true,
          },
          actor,
        );
      }
    }
    const lockedDraftCharges = await tx
      .select({ id: fulfillmentCharges.id })
      .from(fulfillmentCharges)
      .where(
        and(
          eq(fulfillmentCharges.invoiceId, input.invoiceId),
          eq(fulfillmentCharges.status, "DRAFT"),
        ),
      )
      .orderBy(asc(fulfillmentCharges.id))
      .for("update");
    if (lockedDraftCharges.length > 0) {
      await tx
        .update(fulfillmentCharges)
        .set({
          status: "CANCELLED",
          cancelledBy: actor.userId,
          cancelledAt: new Date(),
          reason: reasonNote ?? `إلغاء فاتورة ${inv.invoiceNumber}`,
          version: sql`${fulfillmentCharges.version} + 1`,
        })
        .where(
          inArray(
            fulfillmentCharges.id,
            lockedDraftCharges.map((c) => c.id),
          ),
        );
    }
    const refundAmount = money(summary.refundAmount).plus(extraRefundedAmount).toFixed(2);
    const pendingRefundAmount = summary.pendingRefundAmount;
    const pendingRefundVoucherNumber = summary.pendingRefundVoucherNumber;

    if (inv.customerId != null) {
      await releaseHistoricalCreditOnInvoiceCancelTx(tx, {
        invoiceId: input.invoiceId,
        customerId: Number(inv.customerId),
        branchId: Number(inv.branchId),
        actor,
        requestKey: input.clientRequestId ?? `cancel-${input.invoiceId}`,
      });
    }
        // تصفية عناصر وطلبات التجهيز غير المسندة المرتبطة بهذه الفاتورة (Decision 1 أ).
        const activeReqItems = await tx
          .select({
            id: fulfillmentRequestItems.id,
            requestId: fulfillmentRequestItems.requestId,
            status: fulfillmentRequestItems.status,
          })
          .from(fulfillmentRequestItems)
          .where(
            and(
              eq(fulfillmentRequestItems.isActive, true),
              or(
                eq(fulfillmentRequestItems.invoiceId, input.invoiceId),
                eq(fulfillmentRequestItems.materializedInvoiceId, input.invoiceId),
              ),
            ),
          )
          .for("update");
        if (activeReqItems.length > 0) {
          const pendingItemIds = activeReqItems
            .filter((item) => item.status === "WAITING" || item.status === "READY")
            .map((item) => Number(item.id));
          const releasedItemIds = activeReqItems
            .filter((item) => item.status === "RELEASED")
            .map((item) => Number(item.id));
          if (pendingItemIds.length > 0) {
            await tx
              .update(fulfillmentRequestItems)
              .set({ status: "CANCELLED", isActive: false })
              .where(inArray(fulfillmentRequestItems.id, pendingItemIds));
          }
          if (releasedItemIds.length > 0) {
            await tx
              .update(fulfillmentRequestItems)
              .set({ isActive: false })
              .where(inArray(fulfillmentRequestItems.id, releasedItemIds));
          }
          const touchedRequestIds = Array.from(
            new Set(activeReqItems.map((item) => Number(item.requestId))),
          );
          for (const requestId of touchedRequestIds) {
            const [req] = await tx
              .select({
                id: fulfillmentRequests.id,
                partyId: fulfillmentRequests.partyId,
                status: fulfillmentRequests.status,
              })
              .from(fulfillmentRequests)
              .where(eq(fulfillmentRequests.id, requestId))
              .for("update")
              .limit(1);
            if (
              !req ||
              req.partyId != null ||
              (req.status !== "DRAFT" &&
                req.status !== "PREPARING" &&
                req.status !== "READY")
            ) {
              continue;
            }
            const remaining = await tx
              .select({
                id: fulfillmentRequestItems.id,
                status: fulfillmentRequestItems.status,
                isActive: fulfillmentRequestItems.isActive,
              })
              .from(fulfillmentRequestItems)
              .where(eq(fulfillmentRequestItems.requestId, requestId))
              .for("update");
            const hasRemainingActive = remaining.some(
              (r) =>
                r.isActive &&
                (r.status === "WAITING" ||
                  r.status === "READY" ||
                  r.status === "RELEASED"),
            );
            if (!hasRemainingActive) {
              await tx
                .update(fulfillmentRequests)
                .set({
                  status: "CANCELLED",
                  cancelledBy: actor.userId,
                  cancelledAt: new Date(),
                  cancellationReason: reasonNote ?? `إلغاء فاتورة ${inv.invoiceNumber}`,
                  version: sql`${fulfillmentRequests.version} + 1`,
                })
                .where(eq(fulfillmentRequests.id, requestId));
            }
          }
        }
        await tx
          .update(fulfillmentRequests)
          .set({
            status: "CANCELLED",
            cancelledBy: actor.userId,
            cancelledAt: new Date(),
            cancellationReason: reasonNote ?? `إلغاء فاتورة ${inv.invoiceNumber}`,
            version: sql`${fulfillmentRequests.version} + 1`,
          })
          .where(
            and(
              eq(fulfillmentRequests.branchId, Number(inv.branchId)),
              eq(fulfillmentRequests.notes, `INV:${input.invoiceId}`),
              isNull(fulfillmentRequests.partyId),
              inArray(fulfillmentRequests.status, ["DRAFT", "PREPARING", "READY"]),
            ),
          );

    // تصفية أمانة أجرة التوصيل (DLV-FEE-INV-*) عند إلغاء الفاتورة حتى لا تبقى يتيمة في DELIVERY_FEE_HELD.
    // لا تُردّ الأمانة المشتركة عند إلغاء عضو واحد داخل شحنة مجمّعة ما دام هناك عضو شقيق نشط.
    if (willRefundHeldFee) {
      await refundHeldInvoiceFeeTx(
        tx,
        {
          invoiceId: input.invoiceId,
          branchId: Number(inv.branchId),
          sourceNumber: inv.invoiceNumber,
          reason: reasonNote ?? `إلغاء فاتورة ${inv.invoiceNumber}`,
          approvedByManagerId: null,
        },
        {
          userId: actor.userId,
          branchId: Number(inv.branchId),
          role: actor.role,
        },
        prelockedCashSource,
      );
    }

    // Codex P2 (١٢/٨) — مزامنة الطلب الإلكتروني: فاتورة ONLINE مرتبطة بطلب في `onlineOrders`؛ الإلغاء
    // بلا مزامنة يترك الطلب SHIPPED/DELIVERED بينما المخزون رجع والقيد عُكس ⇒ طوابير المندوبين وتحليلات
    // المتجر تُظهر طلباً حيّاً مقابل فاتورةٍ ملغاة. نُحدّث للحالة CANCELLED بنفس المعاملة (ذرّياً).
    if (inv.sourceType === "ONLINE") {
      const linkedOrders = await tx
        .select({ id: onlineOrders.id, orderNumber: onlineOrders.orderNumber })
        .from(onlineOrders)
        .where(eq(onlineOrders.invoiceId, input.invoiceId))
        .for("update");
      await tx
        .update(onlineOrders)
        .set({
          status: "CANCELLED",
          cancelReason: input.reason?.trim() || "إلغاء فاتورة",
        })
        .where(and(eq(onlineOrders.invoiceId, input.invoiceId), sql`${onlineOrders.status} != 'CANCELLED'`));
      for (const ord of linkedOrders) {
        await reverseOnlineOrderLoyaltyPoints(tx, {
          onlineOrderId: Number(ord.id),
          remainingNetMerchandiseIqd: "0.00",
          idempotencyKey: `rev:order:${ord.id}:cancelinv:${input.invoiceId}`,
          reasonLabel: `استرداد نقاط إلغاء فاتورة الطلب ${ord.orderNumber}`,
        });
      }
    }

    // ═══ ٤) وسم CANCELLED مع لقطة تدقيق — المدفوع أنقصه منفّذُ الردّ بما خرج فعلاً ═══
    // الأساسُ المستنديّ (total − returnedTotal) لا قيد SALE الخامّ: الأوّل يشمل تقريب IQD فيساوي
    // returnedTotal بعده الإجماليَّ بالضبط — كان الأساسُ الخامّ يترك فارقَ التقريب في العمود.
    const newReturnedTotal = money(inv.returnedTotal ?? "0").plus(summary.remainingDocumentTotal);
    const cancelledAt = new Date();
    await tx
      .update(invoices)
      .set({
        status: "CANCELLED",
        returnedTotal: toDbMoney(newReturnedTotal),
        cancelledBy: actor.userId,
        cancelledByNameSnapshot: cancelOperatorName,
        cancelledAt,
      })
      .where(eq(invoices.id, input.invoiceId));

    await syncInvoiceSadaqahInTx(tx, input.invoiceId, actor.userId);

    if (input.clientRequestId?.trim()) {
      // recordIdempotencyKey ذرّي: INSERT وحيد يرمي ER_DUP_ENTRY عند ازدواج (سباقٌ نظيف).
      await recordIdempotencyKey(tx, "sale.cancel", input.clientRequestId, input.invoiceId, requestFingerprint);
    }

    if (input.unpaidCodOnly) await logAuditTx(tx, actor, {
      action: "sale.cancel.unpaidCod", entityType: "invoice", entityId: input.invoiceId,
      oldValue: { status: inv.status, paymentMode: inv.paymentMode, paidAmount: inv.paidAmount },
      newValue: { status: "CANCELLED", refundAmount: "0.00", reason: input.reason },
    });

    return {
      invoiceId: input.invoiceId,
      invoiceNumber: inv.invoiceNumber,
      cancelledAt,
      refundAmount: new Decimal(refundAmount).toFixed(2),
      refundVoucherNumber: pendingRefundVoucherNumber,
      pendingRefundAmount: new Decimal(pendingRefundAmount).toFixed(2),
      refundCashBucket: hasCashRefund ? (prelockedCashSource?.cashBucket ?? null) : null,
      refundShiftId: hasCashRefund ? (prelockedCashSource?.shiftId ?? null) : null,
      refundShiftUserName: hasCashRefund ? prelockedCashShiftUserName : null,
      ...(directDecision ? { operationalDecision: directDecision } : {}),
    };
}
