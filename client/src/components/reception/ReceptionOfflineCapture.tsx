import type { RouterOutputs } from "@/lib/trpc";
import type { OrderDeliveryValue } from "@/components/reception/ReceptionTypes";
import {
  allocateOfflineReceiptNumber,
  assertCanCapture,
  enqueueOfflineItem,
  isOfflineSaleEnabled,
  type OfflineReceptionPayload,
} from "@/lib/offline/outbox";
import Decimal from "decimal.js";
import { D, fmt, round2 } from "@/lib/money";
import { stripRecipeSelectionMeta } from "@shared/recipeVariantSelection";
import { notify } from "@/lib/notify";
import { fmtDate, fmtTime } from "@/lib/date";
import {
  allocateProportionalDiscount,
  canCarryReceptionRecipeSelections,
  effectivePrice,
  isCustomKind,
  lineTotal,
  officialReceptionPromoInfo,
  PAY_METHOD_LABEL,
  type CartLine,
  type PayMethod,
  type Tier,
} from "@/components/reception/cartMath";
import { type ReceiptBrowserData } from "@/lib/printing/print";

export interface ReceptionOfflineCaptureInput {
  canActionRef: React.RefObject<(path: string) => boolean>;
  shift: RouterOutputs["shifts"]["current"];
  cart: import("@/components/reception/cartMath").CartLine[];
  me: { data: RouterOutputs["auth"]["me"] | undefined };
  activeDraftRef: React.RefObject<{ id: number; version: number } | null>;
  method: import("@/components/reception/cartMath").PayMethod;
  couponCode: string | null;
  heldDelivery: number;
  orderDelivery:
    | import("@/components/reception/ReceptionTypes").OrderDeliveryValue
    | null;
  payInput: string;
  grandTotalD: import("decimal.js").Decimal;
  branchId: number;
  customer: import("@/components/customers/customerByPhoneMachine").PhoneCustomer;
  receptionPhone?: string;
  deferred?: boolean;
  quickFullPay?: boolean;
  effectiveTier: import("@/components/reception/cartMath").Tier;
  invoiceDiscountAmountD: import("decimal.js").Decimal;
  reqIdRef: React.RefObject<string>;
  printAuthorizedReceiptData: (
    rec: import("@/lib/printing/printTemplates").ReceiptBrowserData,
    reprint?: boolean,
  ) => Promise<
    | { via: "browser" | "server" | "thermal"; ok: true }
    | { via: "browser"; ok: false; reason: "popup-blocked" }
    | { ok: false; via: "browser" }
  >;
  sumDirectD: import("decimal.js").Decimal;
  sumCustomD: import("decimal.js").Decimal;
  resetAfterCommittedWorkspace: () => boolean;
}
export async function ReceptionOfflineCapture(
  {
    canActionRef,
    shift,
    cart,
    me,
    activeDraftRef,
    method,
    couponCode,
    heldDelivery,
    orderDelivery,
    payInput,
    grandTotalD,
    branchId,
    customer,
    receptionPhone,
    deferred,
    quickFullPay,
    effectiveTier,
    invoiceDiscountAmountD,
    reqIdRef,
    printAuthorizedReceiptData,
    sumDirectD,
    sumCustomD,
    resetAfterCommittedWorkspace,
  }: ReceptionOfflineCaptureInput,
  hadActiveDraft = false,
): Promise<boolean> {
  if (!canActionRef.current("offline.replayReception")) {
    notify.err("التقاط طلب استقبال دون اتصال غير مفوض لحسابك");
    return false;
  }
  if (!shift || cart.length === 0) return false;
  if (cart.some((line) => line.digital)) {
    notify.errBig(
      "الكروت الرقمية تحتاج اتصالاً",
      "لا يمكن إصدار الكرت أو حجز رصيد المزوّد دون اتصال. أعد الاتصال ثم أتمم العملية من السلة نفسها.",
    );
    return false;
  }
  const capturedByUserId = me.data?.id;
  if (!Number.isInteger(capturedByUserId) || Number(capturedByUserId) <= 0) {
    notify.errBig(
      "تعذّر تثبيت هوية الموظف — أعد تسجيل الدخول قبل قبض نقد دون اتصال",
    );
    return false;
  }
  // مراجعة عدائية (٥/٨) — **حاصرة**: طلبٌ محفوظ (مسوّدة) لا يُلتقَط أوفلاينياً أبداً.
  // التثبيت يلتزم خادمياً بمفتاح المسوّدة (commitRequestId) بينما الالتقاط كان سيرحّل
  // بمفتاح الواجهة (reqIdRef) المختلف ⇒ uq_invoice_source عاجزٌ عن صدّ فاتورةٍ ثانية
  // إذا كان الالتزام وصل قبل انقطاع الردّ. المسوّدة الخادمية **هي** الأثر الناجي.
  if (hadActiveDraft || activeDraftRef.current) {
    notify.errBig(
      "طلبك محفوظٌ على الخادم — لا يُلتقَط دون اتصال",
      "عند عودة الاتصال افتح الطلب من «طلبات محفوظة» واضغط التثبيت — لن يتكرّر ولن يضيع.",
    );
    return false;
  }
  const directLines = cart.filter((c) => !isCustomKind(c));
  const regularLines = directLines.filter(
    (c) => !c.digital && !c.row.isPrintService,
  );
  const printLines = directLines.filter(
    (c) => !c.digital && c.row.isPrintService,
  );
  const customItems = cart.filter(isCustomKind);
  if (customItems.length > 0) {
    notify.errBig(
      "أوامر الشغل تحتاج اتصالاً",
      "ترقيم أمر الشغل وإسناده ورفع صوره تتمّ على الخادم. أزل بنود التخصيص من السلّة لإتمام البيع نقداً الآن، أو انتظر عودة الاتصال.",
    );
    return false;
  }
  if (!(await isOfflineSaleEnabled())) {
    notify.errBig(
      "البيع دون اتصال مُعطَّل على هذا الجهاز",
      "عُطِّل يدوياً من «إعدادات الجهاز» في شارة المزامنة أسفل الشاشة — الافتراضي مفعَّل، فأعِد تفعيله ليقبل النقد أثناء الانقطاع.",
    );
    return false;
  }
  if (method !== "CASH") {
    notify.errBig(
      "أثناء انقطاع الاتصال: النقد فقط — البطاقة والتحويل يتطلبان الخادم للتحقّق من المرجع.",
    );
    return false;
  }
  if (couponCode) {
    notify.errBig("الكوبونات غير متاحة دون اتصال — أزل الكوبون أولاً.");
    return false;
  }
  if (heldDelivery > 0) {
    notify.errBig(
      "أجرة التوصيل أمانةً تحتاج اتصالاً",
      "إسناد المندوب وصرف الأجرة عمليّتان خادميّتان — أتمّ الطلب بلا توصيل الآن.",
    );
    return false;
  }
  // مراجعة PR #495: بعد أن صار الإسناد **داخل** معاملة التثبيت، التقاطٌ أوفلاينيّ لطلبٍ مُسنَدٍ
  // لمندوب كان سيُرحّل فاتورةً بلا إرسالية — إسنادٌ يسقط صامتاً (والحارس القديم يمسك أجرة
  // COUNTER وحدها). الرفض صريحٌ الآن: الترقيم والعهدة والأقفال كلّها خادميّة.
  if (orderDelivery) {
    notify.errBig(
      "إسناد التوصيل يحتاج اتصالاً",
      "ترقيم الإرسالية وعهدة المندوب يُكتبان مع الفاتورة في معاملةٍ واحدة على الخادم — أزل التوصيل لإتمام البيع نقداً الآن، أو انتظر عودة الاتصال.",
    );
    return false;
  }
  if (deferred) {
    notify.errBig(
      "دون اتصال: الدفع النقدي الكامل فقط",
      "البيع الآجل يتطلّب اتصالاً بالخادم للتحقّق من حساب العميل وسقف ائتمانه.",
    );
    return false;
  }
  // الدفع الكامل شرطٌ: الأوفلاين لا يُقيّم ذمّة عميل ولا سقف ائتمانه من نسخةٍ محليّة.
  const isElevatedOfflineActor =
    me.data?.isOwner === true ||
    me.data?.role === "admin" ||
    me.data?.role === "manager";
  if (!isElevatedOfflineActor && cart.some((line) => (line.disc ?? 0) > 10)) {
    notify.errBig(
      "دون اتصال: خصم السطر فوق 10% يتطلب اتصالاً",
      "اعتماد المدير للخصم فوق 10% لا يُوثَّق أوفلاين؛ خفّض الخصم إلى 10% أو انتظر عودة الاتصال.",
    );
    return false;
  }
  const paidNowD = round2(
    quickFullPay && !payInput.trim() ? grandTotalD : D(payInput || 0),
  );
  const fullyPaid = paidNowD.gte(grandTotalD);
  if (!fullyPaid) {
    notify.errBig(
      "دون اتصال: الدفع الكامل فقط",
      `المطلوب ${fmt(grandTotalD.toFixed(2))} د.ع — الآجل والعربون الجزئيّ يتطلبان اتصالاً.`,
    );
    return false;
  }
  const gate = await assertCanCapture(grandTotalD.toNumber());
  if (!gate.ok) {
    notify.errBig(gate.reason);
    return false;
  }

  const regularGrossD = regularLines.reduce(
    (sum, c) => sum.plus(D(lineTotal(c))),
    D(0),
  );
  const printGrossD = printLines.reduce(
    (sum, c) => sum.plus(D(lineTotal(c))),
    D(0),
  );
  const [saleInvoiceDiscountD, printInvoiceDiscountD] =
    allocateProportionalDiscount(invoiceDiscountAmountD, [
      regularGrossD,
      printGrossD,
    ]);
  const receiptNumber = await allocateOfflineReceiptNumber(branchId);
  const contactName = customer.name.trim();
  const contactPhone = customer.phone?.trim() || receptionPhone?.trim() || "";
  const payload: OfflineReceptionPayload = {
    branchId,
    shiftId: shift.id,
    ...(customer.customerId ? { customerId: customer.customerId } : {}),
    ...(contactName ? { contactName } : {}),
    ...(contactPhone ? { contactPhone } : {}),
    priceTier: effectiveTier,
    paymentMethod: "CASH",
    paidAmount: round2(grandTotalD).toFixed(2),
    regularSale:
      regularLines.length > 0
        ? {
            lines: regularLines.map((c) => {
              const promoInfo = officialReceptionPromoInfo(c);
              const strippedLineSelections = canCarryReceptionRecipeSelections(c)
                ? stripRecipeSelectionMeta(c.recipeSelections)
                : undefined;
              const selectionsPatch = strippedLineSelections?.length ? { recipeSelections: strippedLineSelections } : {};
              if (!promoInfo) {
                return {
                  variantId: c.row.variantId,
                  productUnitId: c.row.productUnitId,
                  quantity: String(c.qty),
                  unitPriceOverride: round2(D(effectivePrice(c))).toFixed(2),
                  ...selectionsPatch,
                };
              }
              const listWhole = D(c.row.price ?? 0).toDecimalPlaces(0, 4);
              const listGross = listWhole.times(c.qty);
              const netLine = round2(D(lineTotal(c)));
              const discAmt = Decimal.max(0, round2(listGross.minus(netLine)));
              const promoDiscount = Decimal.min(discAmt, promoInfo.promoDiscountD);
              const cashierDiscount = Decimal.max(0, round2(discAmt.minus(promoDiscount)));
              return {
                variantId: c.row.variantId,
                productUnitId: c.row.productUnitId,
                quantity: String(c.qty),
                unitPriceOverride: listWhole.toFixed(2),
                ...(discAmt.gt(0) ? { discountAmount: discAmt.toFixed(2) } : {}),
                promotionId: promoInfo.promotionId,
                ...(promoDiscount.gt(0) ? { promotionDiscount: promoDiscount.toFixed(2) } : {}),
                ...(cashierDiscount.gt(0) ? { cashierDiscountAmount: cashierDiscount.toFixed(2) } : {}),
                ...selectionsPatch,
              };
            }),
            amount: round2(regularGrossD.minus(saleInvoiceDiscountD)).toFixed(2),
            ...(saleInvoiceDiscountD.gt(0)
              ? { invoiceDiscount: saleInvoiceDiscountD.toFixed(2) }
              : {}),
          }
        : null,
    printSale:
      printLines.length > 0
        ? {
            lines: printLines.map((c) => {
              const strippedPrintSelections = canCarryReceptionRecipeSelections(c)
                ? stripRecipeSelectionMeta(c.recipeSelections)
                : undefined;
              return {
                variantId: c.row.variantId,
                productUnitId: c.row.productUnitId,
                quantity: String(c.qty),
                unitPriceOverride: round2(D(effectivePrice(c))).toFixed(2),
                ...(strippedPrintSelections?.length ? { recipeSelections: strippedPrintSelections } : {}),
              };
            }),
            amount: round2(printGrossD.minus(printInvoiceDiscountD)).toFixed(2),
            ...(printInvoiceDiscountD.gt(0)
              ? { invoiceDiscount: printInvoiceDiscountD.toFixed(2) }
              : {}),
          }
        : null,
    clientRequestId: reqIdRef.current,
  };
  const stored = await enqueueOfflineItem({
    kind: "RECEPTION",
    payload,
    offlineReceiptNumber: receiptNumber,
    total: round2(grandTotalD).toFixed(2),
    capturedByUserId: Number(capturedByUserId),
  });
  if (!stored) {
    notify.errBig(
      "تعذّر حفظ العملية محلياً (مساحة المتصفح؟) — لا تُسلّم البضاعة قبل عودة الاتصال.",
    );
    return false;
  }

  // إيصالٌ مؤقّت بنفس تصميم الإيصال الرسميّ — الزبون يخرج بورقةٍ قابلة للبحث برقمها.
  const now = new Date();
  const cashierName = me.data?.name ?? "موظف الخدمة";
  const contact = contactName || contactPhone;
  void printAuthorizedReceiptData({
    receiptNumber,
    date: fmtDate(now),
    time: fmtTime(now),
    cashierName,
    customerName: contact || null,
    items: [...regularLines, ...printLines].map((c) => ({
      name: `${c.row.productName} (${c.row.unitName})${c.disc ? ` −${c.disc}%` : ""}`,
      quantity: c.qty,
      price: round2(D(effectivePrice(c))).toFixed(2),
      total: round2(D(lineTotal(c))).toFixed(2),
    })),
    // ٢٣/٨ — Codex P1: subtotal يعرض الخام (`sumDirect + sumCustom`) وdiscount يعلن الخصم
    // صراحةً على الإيصال المؤقّت — لولا هذا يظهر إجماليٌّ أقلّ من مجموع الأسطر بلا سبب.
    subtotal: round2(sumDirectD.plus(sumCustomD)).toFixed(2),
    discount: invoiceDiscountAmountD.gt(0)
      ? invoiceDiscountAmountD.toFixed(2)
      : null,
    total: round2(grandTotalD).toFixed(2),
    paid: round2(paidNowD).toFixed(2),
    change: paidNowD.gt(grandTotalD)
      ? round2(paidNowD.minus(grandTotalD)).toFixed(2)
      : null,
    paymentMethod: PAY_METHOD_LABEL.CASH,
  })
    .then((printed) => {
      if (!printed.ok)
        notify.err(
          "تعذّرت طباعة الإيصال المؤقت",
          "حجب المتصفح نافذة الطباعة؛ اسمح بالنوافذ المنبثقة ثم أعد المحاولة",
        );
    })
    .catch(() => {
      /* فشل الطابعة لا يُلغي التقاطاً التزم محلياً */
    });

  notify.ok(
    `بيع دون اتصال — إيصال مؤقّت ${receiptNumber}`,
    "الرقم الرسميّ يصدر تلقائياً عند عودة الاتصال (شارة المزامنة أسفل الشاشة)",
  );
  resetAfterCommittedWorkspace();
  return true;
}
