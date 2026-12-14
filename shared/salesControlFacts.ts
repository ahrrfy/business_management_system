/**
 * حقائقُ حمولة طلب التحكّم بالبيع — **مصدرٌ واحد** تعرضه الشاشتان (ويب وأندرويد).
 *
 * ## لماذا وُجد هذا الملف
 *
 * التدقيقُ الجنائيّ (١/٩/٢٦) وجد أنّ شاشة الاعتماد الويب كانت تعرض «بنود الإرجاع: 4» عدداً
 * مجرَّداً بلا اسم صنفٍ ولا كمّية — «مراجعٌ لا يرى ما يراجعه ليس مراجعاً». ثمّ حين أُضيف
 * اعتمادُ طلبات البيع إلى صندوق موافقات أندرويد، أعادت المراجعةُ العدائيّة (Codex على PR #932)
 * إنتاجَ العطب نفسه من بابٍ آخر: `approvalDetail` كان يُرجع السببَ وإجماليَّ الفاتورة وحدهما،
 * فينفّذ المُعتمِدُ على الجوّال حركةَ نقدٍ ومخزونٍ ودفترٍ **بلا رؤية أيّ رقمٍ ماليّ للطلب**.
 *
 * فالاشتقاقُ هنا لا في شاشة: الويب يعرضه، والخادمُ يُرسله لأندرويد. تعريفٌ واحد لا اثنان
 * ينجرفان — نفس علّة «مصير البضاعة» التي كانت تُعرَض معكوسةً لأنّ الشاشة أعادت تعريفها محلّياً.
 */

/** سطرُ حقيقةٍ معروضٌ للمراجع. */
export interface SalesControlFact {
  label: string;
  value: string;
}

export type SalesControlFactsType =
  | "SALES_RETURN"
  | "SALES_CANCEL"
  | "SALES_REISSUE"
  | "SALES_EXCHANGE"
  | "SALES_DUE_DATE_CHANGE";

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const METHOD_AR: Record<string, string> = {
  CASH: "نقدي",
  CARD: "بطاقة",
  MIXED: "مختلط (حسب وسائل القبض الأصلية)",
  TRANSFER: "تحويل",
  WALLET: "محفظة",
  CHECK: "صك",
};

function methodLabelAr(raw: unknown, fallback = "غير محددة"): string {
  const key = String(raw ?? "").trim().toUpperCase();
  if (!key) return fallback;
  return METHOD_AR[key] ?? String(raw);
}

function formatCashSourceFact(bucket: unknown, shiftId: unknown): string | null {
  if (bucket === "TREASURY") return "خزينة الفرع (الخزينة الإدارية)";
  const sid = Number(shiftId);
  if (Number.isInteger(sid) && sid > 0) return `درج وردية #${sid}`;
  if (bucket === "DRAWER") return "درج وردية مفتوحة";
  return null;
}

/**
 * مصيرُ البضاعة له **مصدران**: `restock` للعميل المسجَّل، و`resolution.disposition` للزبون
 * العابر (الشاشةُ لا ترسل `restock` له إطلاقاً). فحصُ `restock === false` وحده كان يُقيَّم
 * `undefined !== false` ⇒ «سليمة — تعاد للمخزون» **دائماً** لكلّ مرتجعات العابر، حتى حين
 * اختار الطالبُ «تالفة» — وهي الحالةُ الوحيدة التي تُنتج خسارةً حقيقية.
 */
export function deriveDisposition(payload: unknown): "RESTOCK" | "DAMAGED" | "UNKNOWN" {
  const p = asRecord(payload);
  const resolution = asRecord(p.resolution);
  if (p.restock === false || resolution.disposition === "DAMAGED") return "DAMAGED";
  if (p.restock === true || resolution.disposition === "RESTOCK") return "RESTOCK";
  return "UNKNOWN";
}

const DISPOSITION_LABEL: Record<"RESTOCK" | "DAMAGED" | "UNKNOWN", string> = {
  RESTOCK: "سليمة — تعاد للمخزون",
  DAMAGED: "تالفة — لا تعاد للمخزون",
  UNKNOWN: "غير محدَّد",
};

/**
 * يبني حقائقَ الحمولة. `formatMoney` يُمرَّر من المستدعي كي يبقى هذا الملفّ بلا اعتماديّات
 * (الويب يمرّر `fmt`، والخادمُ يمرّر تنسيقاً بسيطاً لأندرويد).
 */
export function salesControlFacts(
  type: SalesControlFactsType,
  payload: unknown,
  formatMoney: (value: string) => string = (value) => value,
): SalesControlFact[] {
  const p = asRecord(payload);
  const lines = Array.isArray(p.lines) ? p.lines : [];

  if (type === "SALES_DUE_DATE_CHANGE") {
    return [{
      label: "تاريخ الاستحقاق المطلوب",
      value: p.dueDate == null ? "إزالة تاريخ الاستحقاق" : String(p.dueDate),
    }];
  }

  if (type === "SALES_CANCEL") {
    // مرجع الجهاز يخصّ CARD وحدها — عرضه لِـCASH/TRANSFER/CHECK/WALLET يوهم المُعتمِد بمرجعٍ
    // مطلوب لا تفرضه الخدمة، فتبدو موافقاتٌ سليمة ناقصةً (مراجعة Codex P2 على PR #997).
    const refunds = Array.isArray(p.refunds) ? p.refunds : [];
    const cardLeg = refunds.map(asRecord).find((r) => r.method === "CARD");
    const facts: SalesControlFact[] = [
      { label: "طريقة الاسترداد", value: methodLabelAr(p.refundPaymentMethod) },
    ];
    const proposedCashSrc = formatCashSourceFact(p.refundCashBucket, p.refundShiftId);
    if (proposedCashSrc) {
      facts.push({ label: "مصدر الصرف المقترح", value: proposedCashSrc });
    }
    if (refunds.length > 0) {
      facts.push({
        label: "تفصيل الاسترداد",
        value: refunds
          .map((r) => {
            const leg = asRecord(r);
            return `${methodLabelAr(leg.method, "")}: ${formatMoney(String(leg.amount ?? "0"))}`;
          })
          .join(" + "),
      });
    }
    if (p.refundPaymentMethod === "CARD" || p.refundPaymentMethod === "MIXED" || cardLeg) {
      const ref = p.reference ?? cardLeg?.reference;
      facts.push({
        label: "مرجع جهاز الدفع",
        value: ref == null || String(ref).trim() === ""
          ? "لم يُدخَل بعد — يُدخله أو يؤكّده المُعتمِد"
          : String(ref),
      });
    }
    return facts;
  }
  if (type === "SALES_RETURN") {
    // `refund` للعميل المسجَّل و`resolution` للزبون العابر — أحدهما يحمل المبلغ والطريقة.
    const refund = p.refund && typeof p.refund === "object"
      ? asRecord(p.refund)
      : p.resolution && typeof p.resolution === "object"
        ? asRecord(p.resolution)
        : null;
    const extraChargeLines = Array.isArray(p.extraChargeLines) ? p.extraChargeLines : [];
    const quantity = lines.reduce((sum: number, line: unknown) => {
      const l = asRecord(line);
      return sum + (Number(l.baseQuantity) || 0);
    }, 0);
    const proposedReturnSrc = formatCashSourceFact(refund?.cashBucket, refund?.shiftId);
    const out: SalesControlFact[] = [
      { label: "بنود الإرجاع", value: String(lines.length) },
      { label: "الكمية بالوحدة الأساس", value: String(quantity) },
    ];
    if (extraChargeLines.length > 0) {
      out.push({ label: "بنود الأجور الإضافية", value: String(extraChargeLines.length) });
    }
    out.push(
      { label: "مصير البضاعة", value: DISPOSITION_LABEL[deriveDisposition(payload)] },
      {
        label: "مبلغ الرد",
        value: refund?.amount == null ? "لا يوجد رد فوري" : `${formatMoney(String(refund.amount))} د.ع`,
      },
      { label: "طريقة الرد", value: refund?.method ? methodLabelAr(refund.method, "—") : "—" },
    );
    if (proposedReturnSrc) {
      out.push({ label: "مصدر الصرف المقترح", value: proposedReturnSrc });
    }
    return out;
  }

  const payment = p.additionalPayment && typeof p.additionalPayment === "object"
    ? asRecord(p.additionalPayment)
    : null;
  const facts: SalesControlFact[] = [
    { label: "بنود الفاتورة البديلة", value: String(lines.length) },
    { label: "العميل البديل", value: p.customerId == null ? "كما هو/عابر" : `#${String(p.customerId)}` },
    {
      label: "تحصيل فرق الآن",
      value: payment?.amount == null
        ? "لا يوجد"
        : `${formatMoney(String(payment.amount))} د.ع — ${String(payment.method ?? "")}`,
    },
    {
      label: "معالجة الزيادة",
      value: p.overpayHandling === "CASH_REFUND"
        ? "رد نقدي"
        : p.overpayHandling === "CREDIT" ? "رصيد دائن" : "حسب النتيجة",
    },
  ];
  // التصحيح الكامل (٣/١٠/٢٦): ما استُلم فعلاً من المقبوض المسجَّل؛ الباقي يُعكَس من وردية الأصل.
  if (p.priorPaymentReceivedAmount != null && String(p.priorPaymentReceivedAmount).trim() !== "") {
    facts.push({
      label: "المستلَم فعلاً من المقبوض المسجَّل",
      value: `${formatMoney(String(p.priorPaymentReceivedAmount))} د.ع — والباقي يُعكَس من وردية الفاتورة الأصلية`,
    });
  }
  return facts;
}
