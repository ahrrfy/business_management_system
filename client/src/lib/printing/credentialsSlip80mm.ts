import { qrCodeSvgSync } from "./qr";
import { CAIRO_FONT, CO, logoUrl, esc, type PrintWindowOptions } from "./brand";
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
export function buildCredentialsSlip80mmHtml(data: CredentialsSlip80mmData): string {
  const safeLoginUrl = data.loginUrl.trim() || "https://erp.alarabiya.online";
  const qrSvg = qrCodeSvgSync(safeLoginUrl, { size: 112 });
  const legalCompany = data.companyName?.trim() || "";
  const showLegalSubline =
    Boolean(legalCompany) &&
    legalCompany !== "مكتبة العربية" &&
    legalCompany !== "مكتبة ومطبعة العربية";
  const identifier = data.username?.trim() || data.email?.trim() || "";

  return `<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
  <meta charset="utf-8">
  <title>قصاصة بيانات الدخول - ${esc(data.employeeName)}</title>
  ${CAIRO_FONT}
  <style>
    @page {
      size: 80mm auto;
      margin: 2mm;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Cairo', system-ui, sans-serif;
      width: 74mm;
      margin: 0 auto;
      color: #0f172a;
      background: #ffffff;
      padding: 3mm 2mm;
      font-size: 12px;
      line-height: 1.5;
    }
    .header {
      text-align: center;
      border-bottom: 1.5px dashed #334155;
      padding-bottom: 6px;
      margin-bottom: 8px;
    }
    .company { font-size: 15px; font-weight: 800; }
    .doc-title { font-size: 12px; font-weight: 700; color: #334155; margin-top: 2px; }
    .row {
      display: flex;
      justify-content: space-between;
      gap: 6px;
      padding: 2px 0;
      font-size: 11.5px;
    }
    .label { color: #475569; font-weight: 600; }
    .val { font-weight: 700; text-align: left; }
    .creds-box {
      margin: 8px 0;
      border: 1.5px solid #0f172a;
      border-radius: 6px;
      padding: 7px 8px;
      background: #f8fafc;
    }
    .cred-item { margin-bottom: 5px; }
    .cred-item:last-child { margin-bottom: 0; }
    .cred-caption { font-size: 10.5px; color: #475569; font-weight: 700; }
    .cred-mono {
      direction: ltr;
      text-align: left;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 14px;
      font-weight: 800;
      letter-spacing: 0.5px;
      word-break: break-all;
    }
    .qr-wrap {
      text-align: center;
      margin: 8px 0;
      padding: 6px 0;
      border-top: 1px dashed #94a3b8;
      border-bottom: 1px dashed #94a3b8;
    }
    .qr-note { font-size: 10px; color: #475569; margin-top: 3px; }
    .url-mono {
      direction: ltr;
      font-family: ui-monospace, monospace;
      font-size: 10px;
      color: #334155;
      word-break: break-all;
    }
    .warn-box {
      margin-top: 8px;
      border: 1.5px solid #b91c1c;
      border-radius: 5px;
      padding: 6px;
      text-align: center;
      font-size: 10.5px;
      font-weight: 800;
      background: #fef2f2;
    }
  </style>
</head>
<body>
  <div class="header">
    <img src="${esc(logoUrl())}" alt="شعار مكتبة ومطبعة العربية" style="height:28px;width:auto;object-fit:contain;margin:0 auto 4px;display:block" />
    <div class="company">مكتبة العربية</div>
    ${showLegalSubline ? `<div style="font-size:10px;font-weight:700;color:#374151;margin-top:1px">${esc(legalCompany)}</div>` : ""}
    <div class="doc-title">بطاقة تسليم حساب موظف (سرّية)</div>
  </div>

  <div class="row">
    <span class="label">الموظف:</span>
    <span class="val">${esc(data.employeeName)}</span>
  </div>
  ${data.roleLabel ? `<div class="row"><span class="label">الدور الوظيفي:</span><span class="val">${esc(data.roleLabel)}</span></div>` : ""}
  <div class="row">
    <span class="label">الفرع:</span>
    <span class="val">${esc(data.branchName?.trim() || "كل الفروع")}</span>
  </div>

  <div class="creds-box">
    <div class="cred-item">
      <div class="cred-caption">معرّف الدخول (اسم المستخدم):</div>
      <div class="cred-mono">${esc(identifier)}</div>
    </div>
    <div class="cred-item">
      <div class="cred-caption">${data.mustChangePassword ? "كلمة المرور المؤقتة (تُغيّر فور الدخول):" : "كلمة المرور المبدئية:"}</div>
      <div class="cred-mono">${esc(data.password)}</div>
    </div>
  </div>

  <div class="qr-wrap">
    <div>${qrSvg}</div>
    <div class="qr-note">امسح الرمز لفتح بوابة الدخول فقط (لا يحوي كلمة المرور)</div>
    <div class="url-mono">${esc(safeLoginUrl)}</div>
  </div>

  <div class="warn-box">
    سرّي للموظف فقط: سجّل دخولك الآن، وغيّر كلمة المرور من «حسابي»، ثم أتلف هذه القصاصة الورقية فوراً.
  </div>
</body>
</html>`;
}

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
