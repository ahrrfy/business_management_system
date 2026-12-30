import { CO, type PrintWindowOptions } from "./brand";
import { printDoc, type PrintDoc, type PrintResult } from "./print";

export interface CredentialsSlip80mmData {
  companyName?: string | null;
  employeeName: string;
  roleLabel?: string | null;
  branchName?: string | null;
  loginUrl: string;
  username?: string | null;
  email?: string | null;
  password: string;
  mustChangePassword?: boolean;
}

/**
 * قصاصة تسليم بيانات الدخول الحرارية (80مم):
 * رمز QR يحوي رابط بوابة الدخول فقط (URL-only) ولا يتضمن كلمة المرور مطلقاً لحماية الحساب من نسخ الكاميرات.
 */
export function buildCredentialsSlipDoc(data: CredentialsSlip80mmData): PrintDoc {
  const safeLoginUrl = data.loginUrl.trim() || "https://erp.alarabiya.online";
  const identifier = data.username?.trim() || data.email?.trim() || "";
  const safeBarcode = /^[\x20-\x7E]+$/.test(identifier) && identifier
    ? identifier
    : "ERP-LOGIN";

  const meta: string[] = [
    `الموظف: ${data.employeeName}`,
    ...(data.roleLabel ? [`الدور الوظيفي: ${data.roleLabel}`] : []),
    `الفرع: ${data.branchName?.trim() || "كل الفروع"}`,
    `رابط البوابة: ${safeLoginUrl}`,
  ];

  const rows: string[][] = [
    ["معرّف الدخول", identifier || "—"],
    [
      data.mustChangePassword ? "كلمة المرور المؤقتة" : "كلمة المرور المبدئية",
      data.password,
    ],
  ];

  return {
    kind: "opening",
    title: "بطاقة تسليم حساب موظف (سرّية)",
    subtitle: data.companyName?.trim() && data.companyName.trim() !== CO.short && data.companyName.trim() !== CO.name
      ? data.companyName.trim()
      : undefined,
    meta,
    columns: ["البيان", "القيمة"],
    rows,
    barcodeSet: {
      qrPayload: safeLoginUrl,
      barcode128: safeBarcode,
      displayLabel: `امسح الرمز لفتح بوابة الدخول فقط (لا يحوي كلمة المرور)\n${safeLoginUrl}`,
    },
    footer:
      "سرّي للموظف فقط: سجّل دخولك الآن، وغيّر كلمة المرور من «حسابي»، ثم أتلف هذه القصاصة الورقية فوراً.",
  };
}

export async function printCredentialsSlip80mm(
  data: CredentialsSlip80mmData,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildCredentialsSlipDoc(data), options);
}
