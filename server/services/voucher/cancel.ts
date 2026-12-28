// إلغاء سند قبض/صرف مستقلّ — المرآة الدقيقة لـcreateVoucher (إيصال تعويضي + قيد معاكس + عكس رصيد).
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { componentRightsRefunds } from "../../../drizzle/fulfillmentRightsSchema";
import { withdrawSupplierVoucherSettlementTx } from "./supplierSettlement";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  accountingEntries,
  cashTransfers,
  charityDisbursements,
  employeeLoanRequests,
  employeeSpotBonuses,
  employees,
  invoices,
  purchaseOrders,
  receipts,
  shifts,
  suppliers,
} from "../../../drizzle/schema";
import {
  assertNotSelfBeneficiary,
  resolveSelfDealingActorTx,
} from "../hr/selfDealingGuard";
import { money, toDbMoney } from "../money";
import { getActiveLock } from "../periodLockService";
import { type Actor } from "../tx";
import { withSupplierBookVoucherTx, receiptNeedsSupplierBookGateTx } from "./supplierSettlement";
import { lockCashSourceForUpdate } from "../cash/cashAvailability";
import { assertBranchOwnership } from "./helpers";
import {
  createVoucherTx,
  hasSystemPaymentRequestEnvelope,
  isCanonicalSystemPaymentRequest,
  isSystemPaymentReference,
  parseSystemPaymentRequest,
} from "./create";
import { assertEmployeeAdvanceVoucherRequestTx } from "../advances";
import type { PartyType, PaymentMethod } from "./types";
import { loadVoucherCategoryForPosting } from "./categoryAccounting";
import { lockUntouchedEmployeeAdvanceForCancellationTx } from "../advances";
import {
  assertPurchaseUsdSettlementMaterializedTx,
  repairLegacyPurchaseUsdSettlementReceiptTx,
} from "../purchase/usdSettlement";

import { pendingInstallmentTargetTx } from "../installment/receiptClaims";
import { assertInstallmentReceiptNotReversedTx } from "../installment/receiptAllocations";
import { detectNonCancellableHrSubledgerReceiptTx } from "../hr/receiptClassification";

export interface CancelVoucherResult {
  receiptId: number;
  voucherNumber: string;
  status: "REVERSED" | "PENDING_APPROVAL";
  approvalReceiptId?: number;
}

/**
 * إلغاء سند قبض/صرف مستقلّ — المرآة الدقيقة لـcreateVoucher:
 *   - الأصل يُعلَّم REVERSED (يبقى في السجلّ للتدقيق).
 *   - إيصال تعويضي بالاتجاه المعاكس على نفس الوردية/الطريقة/المبلغ
 *     (تسوية الصندوق تجمع COMPLETED وREVERSED وتستبعد PENDING/FAILED؛ قلب الحالة وحده
 *     يُفسد الصندوق، بينما جمع الأصل المعكوس مع التعويض يصافر الأثر).
 *   - قيد دفتر معاكس (PAYMENT_OUT لإلغاء قبض، PAYMENT_IN لإلغاء صرف) بمبلغ موجب —
 *     ⚠️ ليس ADJUST: صيَغ reconcile تتجاهل ADJUST ⇒ انحراف وهمي دائم.
 *   - عكس رصيد الطرف بإشارة معاكسة تماماً لما كتبه createVoucher.
 *
 * إن كان السند PENDING_APPROVAL ⇒ لا أثر مالي لإلغائه (لم يُسجَّل أصلاً) ⇒ نُعلّمه REVERSED مباشرة.
 * يُمنع الإلغاء على وردية مغلقة (Z-report صدر بالأرقام القديمة).
 */
export async function cancelVoucher(
  receiptId: number,
  actor: Actor,
): Promise<CancelVoucherResult> {
  // Owner auto-approval may reverse a BOOK source in this same transaction.
  return withSupplierBookVoucherTx(tx => receiptNeedsSupplierBookGateTx(tx, receiptId), async (tx) => {
    let [preview] = await tx
      .select()
      .from(receipts)
      .where(eq(receipts.id, receiptId))
      .limit(1);
    if (!preview) {
      throw new TRPCError({ code: "NOT_FOUND", message: "السند غير موجود" });
    }
    const [componentRefund] = await tx.select({ id: componentRightsRefunds.id }).from(componentRightsRefunds).where(eq(componentRightsRefunds.receiptId, receiptId)).limit(1);
    if (componentRefund) throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر عكس رد مصدر مرتبط", why: "هذا الإيصال يسند حق عميل أصلي وعكسه العام لا يثبت أن مزود الدفع أعاد المال فعلياً", doThis: "راجع تسوية النقص والتعويض وإثبات الدفع الأصلي مع المسؤول؛ صحّح أي حركة مالية فعلية بمستندها دون محو حق العميل" }) });
    const [charityDisb] = await tx
      .select({ id: charityDisbursements.id })
      .from(charityDisbursements)
      .where(eq(charityDisbursements.receiptId, receiptId))
      .limit(1);
    if (charityDisb || preview.internalNote?.startsWith("CHARITY_DISBURSEMENT:")) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إلغاء سند صرف الزكاة أو الصدقة من شاشة السندات العامة",
          why: "هذا السند مرتبط بسجل صرف خيري ومسيّر صدقة أو شهادة زكاة وقيد تسوية محاسبي مستقل",
          doThis: "راجع سجل دفعات الزكاة والصدقة في الوحدة المصدرية؛ لا يجوز إلغاء السند العام بمعزل عن التزام الصدقة أو الزكاة",
        }),
      });
    }
    const [linkedCashTransfer] = await tx
      .select({ id: cashTransfers.id, transferNumber: cashTransfers.transferNumber })
      .from(cashTransfers)
      .where(eq(cashTransfers.sentReceiptId, receiptId))
      .limit(1);
    if (linkedCashTransfer || preview.referenceNumber?.startsWith("CT-")) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إلغاء سند تحويل نقدي بين الفروع من شاشة السندات العامة",
          why: "هذا السند مرتبط بتحويل نقدي بين الفروع، وإلغاؤه وحده يترك التحويل معلّقاً في الطريق ويعطّل المطابقة اليومية للخزينة",
          doThis: "افتح شاشة التحويلات النقدية بين الفروع واستخدم إجراء إلغاء التحويل (cashTransfers.cancel) لعكس السند والتحويل معاً",
        }),
      });
    }
    const hrSubledgerKind = await detectNonCancellableHrSubledgerReceiptTx(tx, preview);
    if (hrSubledgerKind === "ADVANCE_REPAYMENT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إلغاء سند سداد السلفة من شاشة السندات العامة",
          why: "هذا السند مرتبط بطلب وتخصيص سداد سلفة موظف في دفتر السلف الفرعي، وإلغاؤه العام يفصل رصيد السلفة عن النقد",
          doThis: "افتح شاشة سداد سلف الموظفين واستخدم إجراء «إعادة سداد السلفة» المعتمد لعكس التخصيص والقيد معاً",
        }),
      });
    }
    if (
      hrSubledgerKind === "SPOT_BONUS" ||
      hrSubledgerKind === "PAYROLL_EVENT" ||
      hrSubledgerKind === "COMMISSION_STANDALONE_PAYOUT"
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إلغاء سند الموارد البشرية أو الرواتب من شاشة السندات العامة",
          why: "هذا السند مرتبط بمكافأة موظف أو تسوية رواتب في وحدة الموارد البشرية وله قيد وحالة مصدرية مستقلة",
          doThis: "ارجع إلى شاشة الموارد البشرية أو مسيّر الرواتب واستخدم مسار الاسترداد أو الإعادة الموثّق هناك",
        }),
      });
    }
      if (preview.internalNote?.startsWith("COMPONENT_REFUND_PENDING:"))
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "حق رد مصدر معتمد ينتظر التنفيذ",
            why: "إلغاء السند وحده يترك حق العميل الأصلي بلا رافد رد",
            doThis:
              "افتح حالة النقص والتعويض وأكمل إثبات الرد الأصلي؛ راجع خطة الرد من نفس الحالة قبل أي محاولة أخرى",
          }),
        });
      // Serialize a legacy pending voucher with the native upgrade before reading its link.
    // Withdrawal takes no PO/cash locks; upgrade follows supplier -> request -> receipt.
    if (preview.direction === "OUT" && preview.partyType === "SUPPLIER" && preview.partyId && preview.status === "PENDING" &&
      !hasSystemPaymentRequestEnvelope(preview.internalNote) && !isSystemPaymentReference(preview.referenceNumber)) {
      await tx.select({ id: suppliers.id }).from(suppliers).where(eq(suppliers.id, preview.partyId)).for("update");
    }
    const supplierWithdrawal = await withdrawSupplierVoucherSettlementTx(tx, receiptId, actor);
    if (supplierWithdrawal) return supplierWithdrawal;
    if (preview.voucherNumber == null) {
      // الإصدار القديم من settlePurchaseUsdDirect كتب إيصالاً بلا envelope.
      // حتى مع اكتمال قيوده لا يمكن إثبات أن caches الحالية ما زالت تحمل تخصيص
      // هذا الإيصال بعينه؛ لذلك يبقى للقراءة والتدقيق ويُرفض عكسه تلقائياً.
      preview = await repairLegacyPurchaseUsdSettlementReceiptTx(tx, receiptId);
    }
    const cancellationReference = `CANCEL-VCH-${receiptId}`;
    const previewAttemptIds = (
      await tx
        .select({ id: receipts.id })
        .from(receipts)
        .where(eq(receipts.referenceNumber, cancellationReference))
        .orderBy(asc(receipts.id))
    ).map((row) => Number(row.id));
    const previewBucket = preview.cashBucket as "DRAWER" | "TREASURY" | null;
    const materialCash =
      preview.paymentMethod === "CASH" && previewBucket != null;
    if (materialCash) {
      if (previewBucket === "DRAWER" && preview.shiftId != null) {
        const [previewShift] = await tx
          .select({ status: shifts.status })
          .from(shifts)
          .where(eq(shifts.id, Number(preview.shiftId)))
          .for("update")
          .limit(1);
        if (previewShift?.status === "OPEN") {
          await lockCashSourceForUpdate(tx, {
            branchId: Number(preview.branchId),
            cashBucket: "DRAWER",
            shiftId: Number(preview.shiftId),
          });
        } else {
          await lockCashSourceForUpdate(tx, {
            branchId: Number(preview.branchId),
            cashBucket: "TREASURY",
            shiftId: null,
          });
        }
      } else {
        await lockCashSourceForUpdate(tx, {
          branchId: Number(preview.branchId),
          cashBucket: previewBucket,
          shiftId: preview.shiftId != null ? Number(preview.shiftId) : null,
        });
      }
    }
    if (preview.invoiceId != null && preview.partyType === "CUSTOMER" && preview.status !== "REVERSED") {
      await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, preview.invoiceId)).for("update");
      await assertInstallmentReceiptNotReversedTx(tx, preview.invoiceId, receiptId);
    }
    // اعتماد طلب الإلغاء يقفل الطلب والأصل بترتيب id. يجب أن يسلك إنشاء/إعادة
    // طلب الإلغاء الترتيب نفسه، وإلا انعكس R1→R2 مقابل R2→R1 لغير النقد.
    const receiptIdsToLock = Array.from(
      new Set([receiptId, ...previewAttemptIds]),
    ).sort((left, right) => left - right);
    const lockedReceiptRows = await tx
      .select()
      .from(receipts)
      .where(inArray(receipts.id, receiptIdsToLock))
      .orderBy(asc(receipts.id))
      .for("update");
    const r = lockedReceiptRows.find((row) => Number(row.id) === receiptId);
    if (!r || r.voucherNumber == null) {
      throw new TRPCError({ code: "NOT_FOUND", message: "السند غير موجود" });
    }
    if (
      materialCash &&
      (r.paymentMethod !== "CASH" ||
        r.direction !== preview.direction ||
        r.cashBucket !== previewBucket ||
        Number(r.branchId) !== Number(preview.branchId) ||
        Number(r.shiftId ?? 0) !== Number(preview.shiftId ?? 0))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تغيّر مصدر السند النقدي أثناء الإلغاء — أعد المحاولة",
      });
    }
    // تدقيق ١٧/٧: السند المستقل قد يُربَط توثيقياً بفاتورة بيع (ميزة ٥/٧، receipts.invoiceId) — والربط
    // توثيقيٌّ بحت لا يمسّ invoice.paidAmount (createVoucher يُخزّن الرابط فقط)، فعكسه آمنٌ بمرآة الإنشاء
    // (استعادة رصيد العميل + قيد معاكس). الحارس القديم كان يمنع كلّ سندٍ مربوط ⇒ يستحيل عكسه إطلاقاً.
    // نمنع فقط الإيصالات **غير-السندية** المرتبطة (مدفوعات فاتورة/تسليم أمر شغل) — وهي لا تبلغ هنا أصلاً
    // (السطر أعلاه يرفض voucherNumber == null)، فالشرط دفاعٌ متعمّق موثِّق للنيّة.
    if (
      r.voucherNumber == null &&
      (r.invoiceId != null || r.workOrderId != null)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن إلغاء إيصال مرتبط بفاتورة/طلب خدمة من هنا",
      });
    }
    if (r.status === "REVERSED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "السند ملغى بالفعل",
      });
    }
    if (
      r.status !== "COMPLETED" &&
      r.approvalStatus !== "PENDING_APPROVAL" &&
      r.approvalStatus !== "REJECTED"
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن إلغاء سند غير مكتمل",
      });
    }
    if (r.paymentMethod === "EXCHANGE") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "هذا السند مرتبط بعملية صيرفة؛ اعكس العملية من وحدة الصيرفة كي يُستعاد رصيد المورد والصيرفة معاً",
      });
    }
    await assertBranchOwnership(
      tx,
      actor,
      r.branchId != null ? Number(r.branchId) : null,
      "سند",
    );
    const originalSystemRequest = parseSystemPaymentRequest(r.internalNote);
    if (
      originalSystemRequest?.kind === "PURCHASE_SUPPLIER_USD" &&
      originalSystemRequest.legacyReceiptId != null
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "تسديد USD التاريخي متاح للتدقيق فقط؛ يلزم تصحيح مالي موثق بعد المطابقة قبل العكس",
      });
    }
    const reservedSystemSource =
      hasSystemPaymentRequestEnvelope(r.internalNote) ||
      isSystemPaymentReference(r.referenceNumber);
    if (
      reservedSystemSource &&
      (!originalSystemRequest ||
        !isCanonicalSystemPaymentRequest(
          originalSystemRequest,
          r.referenceNumber,
        ))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "بيانات الطلب النظامي غير صالحة؛ أوقف الإلغاء وراجع سجل التدقيق",
      });
    }
    if (
      originalSystemRequest &&
      originalSystemRequest.kind !== "EMPLOYEE_ADVANCE" &&
      originalSystemRequest.kind !== "PURCHASE_SUPPLIER" &&
      originalSystemRequest.kind !== "PURCHASE_SUPPLIER_USD"
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "هذا طلب دفع لعملية نظامية وله قيد/التزام مستقل؛ يُرفض أو يُعكس من الوحدة المصدر كي لا يبقى أصل أو مصروف بلا مسار تسوية",
      });
    }

    const voucherNumber = String(r.voucherNumber);

    if (originalSystemRequest?.kind === "EMPLOYEE_ADVANCE") {
      const verifiedCancelActor = await resolveSelfDealingActorTx(tx, actor, {
        lockShare: false,
      });
      const [beneficiaryEmp] = await tx
        .select({ userId: employees.userId })
        .from(employees)
        .where(eq(employees.id, Number(originalSystemRequest.employeeId)))
        .limit(1);
      assertNotSelfBeneficiary(verifiedCancelActor, beneficiaryEmp?.userId, {
        what: "غير مصرّح بإلغاء سند سلفتك بنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر على الموظف المستفيد إلغاء سند صرف سلفته بنفسه لغير المالك النشط",
        doThis: "اطلب من مسؤول مالي مخوّل آخر أو من مالك النظام إلغاء السند",
      });
    }

    // سند مُعلَّق غير مُعتمَد ⇒ لا أثَر مالي لعَكسه (ولا يخضع لقفل الفترة المحاسبية).
    // نُحدِّث status إلى REVERSED وapprovalStatus إلى REJECTED كي لا يعلّق إقفال الشهر أو يظهر قابلاً للاعتماد.
    if (
      r.approvalStatus === "PENDING_APPROVAL" ||
      r.approvalStatus === "REJECTED"
    ) {
      await pendingInstallmentTargetTx(tx, r.invoiceId, r, true);
      await tx
        .update(employeeLoanRequests)
        .set({ receiptId: null })
        .where(
          and(
            eq(employeeLoanRequests.receiptId, receiptId),
            inArray(employeeLoanRequests.status, ["PENDING", "APPROVED"]),
          ),
        );
      await tx
        .update(employeeSpotBonuses)
        .set({ voucherId: null })
        .where(
          and(
            eq(employeeSpotBonuses.voucherId, receiptId),
            eq(employeeSpotBonuses.status, "APPROVED"),
          ),
        );
      await tx
        .update(receipts)
        .set({
          status: "REVERSED",
          approvalStatus: "REJECTED",
        })
        .where(eq(receipts.id, receiptId));
      return { receiptId, voucherNumber, status: "REVERSED" as const };
    }

    // قفل الفترة (تدقيق ١٧/٧): الإلغاء يقلب الأصل المرحَّل إلى REVERSED فيختفي من تدفّق الشهر النقدي — لو كان
    // السند مؤرَّخاً داخل فترة مُقفَلة تتغيّر أرقامها بأثر رجعي. نرفض الإلغاء ونطلب فتح الفترة أولاً
    // (يبقى مبدأ العكس بقيد مؤرَّخ اليوم للحالات المفتوحة فقط — مطابق لدلالة assertPeriodOpen).
    const lock = await getActiveLock(tx);
    if (lock) {
      const rawDate = r.voucherDate ?? r.createdAt;
      const vDay = rawDate
        ? new Date(rawDate).toISOString().slice(0, 10)
        : "";
      if (vDay && vDay <= lock.cutoffDate) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا يمكن إلغاء سند مرحَّل داخل فترة محاسبية مقفلة",
            why: `الفترة المالية مُقفَلة حتى ${lock.cutoffDate}، والسند مؤرَّخ في ${vDay}`,
            doThis: "اطلب فتح الفترة المحاسبية أوّلاً من صلاحية الإدارة قبل عكس هذا السند",
          }),
        });
      }
    }

    const amount = money(r.amount);
    const direction = r.direction as "IN" | "OUT";
    const materializedEntries = await tx
      .select({
        id: accountingEntries.id,
        entryType: accountingEntries.entryType,
        amount: accountingEntries.amount,
        customerId: accountingEntries.customerId,
        supplierId: accountingEntries.supplierId,
        purchaseOrderId: accountingEntries.purchaseOrderId,
      })
      .from(accountingEntries)
      .where(eq(accountingEntries.receiptId, receiptId))
      .for("update")
      .limit(originalSystemRequest?.kind === "PURCHASE_SUPPLIER_USD" ? 4 : 2);
    const materialized = materializedEntries[0];
    if (originalSystemRequest?.kind === "PURCHASE_SUPPLIER_USD") {
      await assertPurchaseUsdSettlementMaterializedTx(
        tx,
        r,
        originalSystemRequest,
      );
    } else if (
      materializedEntries.length !== 1 ||
      !materialized ||
      materialized.entryType !==
        (direction === "IN" ? "PAYMENT_IN" : "PAYMENT_OUT") ||
      !money(materialized.amount).eq(amount) ||
      Number(materialized.customerId ?? 0) !==
        (r.partyType === "CUSTOMER" ? Number(r.partyId ?? 0) : 0) ||
      Number(materialized.supplierId ?? 0) !==
        (r.partyType === "SUPPLIER" ? Number(r.partyId ?? 0) : 0)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "تعذر إثبات القيد المالي المنفذ للسند؛ أوقف الإلغاء وراجع التدقيق",
      });
    }
    if (originalSystemRequest?.kind === "PURCHASE_SUPPLIER") {
      const [purchaseOrder] = await tx
        .select()
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, originalSystemRequest.purchaseOrderId))
        .for("update")
        .limit(1);
      if (
        !purchaseOrder ||
        direction !== "OUT" ||
        r.partyType !== "SUPPLIER" ||
        r.partyId == null ||
        Number(purchaseOrder.branchId) !== Number(r.branchId) ||
        Number(purchaseOrder.supplierId) !== Number(r.partyId) ||
        !/^[0-9a-f]{16}$/i.test(originalSystemRequest.requestToken) ||
        r.referenceNumber !==
          `PO-PAY-${purchaseOrder.poNumber}-${originalSystemRequest.requestToken}` ||
        typeof originalSystemRequest.expectedAmount !== "string" ||
        !money(originalSystemRequest.expectedAmount).eq(amount) ||
        typeof originalSystemRequest.sourceTotal !== "string" ||
        !money(purchaseOrder.total).eq(
          money(originalSystemRequest.sourceTotal),
        ) ||
        Number(materialized.purchaseOrderId ?? 0) !==
          Number(purchaseOrder.id) ||
        money(purchaseOrder.paidAmount).lt(amount)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "رابط دفعة أمر الشراء أو تخصيصها تغيّر؛ أوقف الإلغاء وراجع التدقيق",
        });
      }
    }

    const requestPaymentMethod = r.paymentMethod as Exclude<
      PaymentMethod,
      "EXCHANGE"
    >;
    const isDeliveryPartyVoucher =
      r.partyType === "OTHER" &&
      r.partyId != null &&
      typeof r.internalNote === "string" &&
      r.internalNote.startsWith("DELIVERY_PARTY:");
    const requestPartyType: PartyType = isDeliveryPartyVoucher
      ? "DELIVERY_PARTY"
      : ((r.partyType as PartyType | null) ?? "OTHER");
    if (originalSystemRequest?.kind === "EMPLOYEE_ADVANCE") {
      await assertEmployeeAdvanceVoucherRequestTx(
        tx,
        {
          id: receiptId,
          branchId: r.branchId != null ? Number(r.branchId) : null,
          direction,
          amount: String(r.amount),
          paymentMethod: requestPaymentMethod,
          partyType: r.partyType,
          referenceNumber: r.referenceNumber,
          createdBy: r.createdBy != null ? Number(r.createdBy) : null,
        },
        originalSystemRequest,
        { requireMaterialized: true },
      );
      await lockUntouchedEmployeeAdvanceForCancellationTx(tx, {
        originalReceiptId: receiptId,
        employeeId: originalSystemRequest.employeeId,
        branchId: originalSystemRequest.branchId,
        expectedAmount: originalSystemRequest.expectedAmount,
      });
    } else if (requestPartyType === "OTHER") {
      if (r.voucherCategoryId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "السند التاريخي بلا فئة محاسبية؛ عيّن تصنيفاً معتمداً قبل طلب الإلغاء كي ينعكس الحساب الأصلي نفسه",
        });
      }
      await loadVoucherCategoryForPosting(
        tx,
        Number(r.voucherCategoryId),
        direction,
        { allowInactive: true, lock: true },
      );
    }

    const currentAttemptIds = (
      await tx
        .select({ id: receipts.id })
        .from(receipts)
        .where(eq(receipts.referenceNumber, cancellationReference))
        .orderBy(asc(receipts.id))
    ).map((row) => Number(row.id));
    if (
      JSON.stringify(currentAttemptIds) !== JSON.stringify(previewAttemptIds) ||
      lockedReceiptRows.length !== receiptIdsToLock.length
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "تغيّرت سلسلة محاولات إلغاء السند أثناء الطلب؛ أعد المحاولة على أحدث حالة",
      });
    }
    const previewAttemptIdSet = new Set(previewAttemptIds);
    const priorAttempts = lockedReceiptRows.filter((row) =>
      previewAttemptIdSet.has(Number(row.id)),
    );
    for (const prior of priorAttempts) {
      const priorRequest = parseSystemPaymentRequest(prior.internalNote);
      if (
        priorRequest?.kind !== "VOUCHER_CANCELLATION" ||
        priorRequest.originalReceiptId !== receiptId ||
        !isCanonicalSystemPaymentRequest(priorRequest, prior.referenceNumber)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "سجل محاولات إلغاء السند غير canonical؛ أوقف الإلغاء وراجع التدقيق",
        });
      }
    }
    const priorAttempt = priorAttempts.at(-1) ?? null;
    if (
      priorAttempt?.status === "PENDING" &&
      priorAttempt.approvalStatus === "PENDING_APPROVAL"
    ) {
      return {
        receiptId,
        voucherNumber,
        status: "PENDING_APPROVAL" as const,
        approvalReceiptId: Number(priorAttempt.id),
      };
    }
    if (
      priorAttempt &&
      priorAttempt.status !== "FAILED" &&
      priorAttempt.status !== "REVERSED" &&
      priorAttempt.approvalStatus !== "REJECTED"
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "آخر محاولة إلغاء ليست منتهية بالرفض ولا تسمح بإعادة الإصدار",
      });
    }
    const attempt = priorAttempts.length + 1;
    const priorCancellationReceiptId =
      priorAttempt == null ? null : Number(priorAttempt.id);
    const reissueReason =
      priorAttempt == null
        ? null
        : `إعادة إصدار طلب الإلغاء بعد رفض المحاولة #${priorAttempt.id}`;

    const request = await createVoucherTx(
      tx,
      {
        voucherType: direction === "IN" ? "PAYMENT" : "RECEIPT",
        branchId: Number(r.branchId),
        amount: toDbMoney(amount),
        paymentMethod: requestPaymentMethod,
        partyType: requestPartyType,
        partyId: r.partyId != null ? Number(r.partyId) : null,
        // يحمل السند المضادّ فاتورةَ الأصل كي يعكس تخصيصها عند اعتماده (اتجاهٌ معاكس ⇒
        // `paidAmount` ينقص بنفس المقدار). بلا هذا كان الإلغاء يُعيد رصيد العميل والقيد
        // ويترك الفاتورة «مدفوعة» بمالٍ استُرجع — وهو ما يجعل الربط الماليّ نصفَ عكوس.
        invoiceId:
          requestPartyType === "CUSTOMER" && r.invoiceId != null
            ? Number(r.invoiceId)
            : null,
        counterpartyName:
          requestPartyType === "OTHER"
            ? r.counterpartyName?.trim() || `إلغاء سند ${r.voucherNumber}`
            : null,
        description: `طلب إلغاء سند ${r.voucherNumber} — المحاولة A${attempt}${reissueReason ? ` — ${reissueReason}` : ""}`,
        referenceNumber: cancellationReference,
        checkNumber: r.checkNumber?.trim() || null,
        cardLastFour: r.cardLastFour?.trim() || null,
        voucherCategoryId:
          r.voucherCategoryId != null ? Number(r.voucherCategoryId) : null,
        clientRequestId: `voucher-cancellation-${receiptId}-A${attempt}`,
      },
      actor,
      {
        systemRequest: {
          kind: "VOUCHER_CANCELLATION",
          originalReceiptId: receiptId,
          originalCreatorId: r.createdBy != null ? Number(r.createdBy) : null,
          originalDirection: direction,
          originalPaymentMethod: requestPaymentMethod,
          originalReferenceNumber: r.referenceNumber?.trim() || null,
          originalCheckNumber: r.checkNumber?.trim() || null,
          originalCardLastFour: r.cardLastFour?.trim() || null,
          originalCategoryId:
            r.voucherCategoryId != null ? Number(r.voucherCategoryId) : null,
          attempt,
          priorCancellationReceiptId,
          reissueReason,
        },
      },
    );
    return {
      receiptId,
      voucherNumber,
      status:
        request.approvalStatus === "APPROVED"
          ? ("REVERSED" as const)
          : ("PENDING_APPROVAL" as const),
      approvalReceiptId: request.receiptId,
    };
  });
}
