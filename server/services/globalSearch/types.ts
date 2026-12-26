// عقد البحث الشامل: تصنيف الاستعلام (BARCODE/DOC_NUMBER/PHONE/TEXT) وأنواع النتائج.
import type { AccessLevel } from "@shared/permissions";
import type { OperationUser } from "@shared/operationPermissions";

export type SearchEntityType =
  | "PRODUCT"
  | "INVOICE"
  | "QUOTATION"
  | "ONLINE_ORDER"
  | "DELIVERY_CONSIGNMENT"
  | "PURCHASE_ORDER"
  | "SUPPLIER_INVOICE"
  | "VOUCHER"
  | "WORK_ORDER"
  | "CUSTOMER"
  | "SUPPLIER"
  | "EXPENSE"
  | "EMPLOYEE"
  | "USER";

export type SearchKind = "BARCODE" | "DOC_NUMBER" | "PHONE" | "TEXT";

export type SearchResult = {
  type: SearchEntityType;
  id: number;
  title: string;
  subtitle: string | null;
  meta: string | null;
  /** باركود الوحدة الفعلي المحلول خادمياً للبيع المباشر في كاشير التجزئة (null عند مطابقة SKU فقط أو البحث النصي). */
  barcode?: string | null;
  route: string;
  /** 0 = تطابق تامّ (باركود/رقم وثيقة)، 1+ = جزئي. أصغر = أقرب للبداية. */
  rank: number;
};

import { canonicalizeBarcodeInput } from "../../../shared/barcodeNormalize";

const DOC_PREFIX_RX = /^(INV|QT|QUO|PO|WO|SR|PR|ORD|CN|CNS|SINV|VCH|RV|PV)[-\s]?/i;
const NUM_ONLY_RX = /^\d+$/;
const PHONE_PREFIX_RX = /^\+/;
const IRAQI_PHONE_RX = /^(?:(?:\+|00)?964|0)?7\d{9}$/;

export function classifyQuery(raw: string): {
  kind: SearchKind;
  query: string;
} {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { kind: "TEXT", query: "" };

  const canon = canonicalizeBarcodeInput(trimmed);

  // هاتف بصيغة E.164 (+9647...) أو رقم عراقي محلي (07xxxxxxxxx أو 7xxxxxxxxx).
  if (PHONE_PREFIX_RX.test(trimmed) || IRAQI_PHONE_RX.test(canon)) {
    return { kind: "PHONE", query: trimmed };
  }

  // باركود ماسح ضوئي: أرقام صرفة + طول قياسي (يدعم الأرقام اللاتينية والمطوية من العربية-الهندية).
  if (NUM_ONLY_RX.test(canon) && canon.length >= 8 && canon.length <= 14) {
    return { kind: "BARCODE", query: canon };
  }
  // مُعرّف وثيقة بصيغة المشروع: INV-2606-1234 / QT-... / PO-... / WO-... / SR-... / PR-... / ORD-... / CN-...
  if (DOC_PREFIX_RX.test(trimmed)) {
    return { kind: "DOC_NUMBER", query: trimmed };
  }
  // رقم وثيقة قصير (المالك يكتب أحياناً «9164» قاصداً QT-2606-9164).
  if (NUM_ONLY_RX.test(canon) && canon.length <= 7) {
    return { kind: "DOC_NUMBER", query: canon };
  }
  return { kind: "TEXT", query: trimmed };
}

export type GlobalSearchInput = {
  query: string;
  /** فرع المستخدم؛ null صالح فقط للمالك/الأدمن المطبَّع ذي صلاحية عبور الفروع. */
  branchId: number | null;
  role: string;
  /** فروق صلاحيات الدور المخصّص (يُحلّ إلى خريطة وحدات؛ يُحكم وصول الموظفين به). */
  permissionsOverride?: Record<string, AccessLevel> | null;
  /** سياق خادمي موثوق فقط؛ لا يقبل من مدخلات البحث. */
  operationUser?: (OperationUser & { id?: number }) | null;
  /** الحد لكل كيان (افتراضي ٦). */
  perEntityLimit?: number;
  /** قصر البحث على أنواع محدّدة (اختياري). */
  scopes?: SearchEntityType[];
};
