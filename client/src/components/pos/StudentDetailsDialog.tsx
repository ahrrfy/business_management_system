// بيانات الطالب لكل اشتراك؛ مرجع المزوّد يُدخل وفق سياسة المزوّد في سلة المزوّد.
import { notify } from "@/lib/notify";
import { digitsArabicToLatin } from "@shared/numberNormalize";
import { GraduationCap, UserCheck, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

export type StudentSnapshot = {
  studentName: string;
  studentPhone: string;
};

export type SelectedCustomerQuickFill = {
  name?: string | null;
  phone?: string | null;
};

const C = {
  bg: "var(--pos-bg)", card: "var(--pos-card)", border: "var(--pos-border)",
  muted: "var(--pos-muted)", mutedFg: "var(--pos-muted-fg)", fg: "var(--pos-fg)",
  primary: "var(--pos-primary)", primaryFg: "var(--pos-primary-fg)", overlay: "var(--pos-overlay)",
} as const;

const fieldStyle: React.CSSProperties = {
  width: "100%", height: 48, padding: "0 12px", borderRadius: 10,
  border: `1.5px solid ${C.border}`, background: C.card, color: C.fg,
  fontSize: 16, fontFamily: "inherit", outline: "none", fontWeight: 700,
};

export function iraqNationalFromInput(value: string): string {
  const latin = digitsArabicToLatin(value ?? "").trim();
  if (!latin || /^\+\d{0,2}$/.test(latin)) return "";
  // إزالة بادئة العراق (+964 أو 00964) أينما وقعت في السلسلة قبل تجريد غير الأرقام
  // حتى لا تتحوّل الكتابة قبل +964 (مثل "0+964" أو "7+964") أو الحذف الجزئي ("+96") إلى "964"/"96".
  const withoutExplicitDial = latin.replace(/\+964|00964/g, "");
  let digits = withoutExplicitDial.replace(/\D+/g, "");
  // معالجة لصق 9647xxxxxxxxx أو 96407xxxxxxxxx بدون علامة +
  if (/^964(?=0?7\d{0,9}$)/.test(digits) || (digits.startsWith("964") && digits.length >= 12)) {
    digits = digits.slice(3);
  }
  return digits.replace(/^0+/, "").slice(0, 10);
}

export function iraqPhoneFromInput(value: string): string {
  const national = iraqNationalFromInput(value);
  return national ? `+964${national}` : "+964";
}

export function isValidIraqMobilePhone(value: string): boolean {
  return /^7\d{9}$/.test(iraqNationalFromInput(value));
}

const WALK_IN_CUSTOMER_PLACEHOLDERS = new Set([
  "عميل نقدي",
  "زبون نقدي",
  "زبون عابر",
  "عميل عابر",
]);

function extractValidIraqNationalMobile(
  rawPhone: string | null | undefined,
): string {
  const source = (rawPhone ?? "").trim();
  if (!source) return "";
  if (isValidIraqMobilePhone(source)) {
    return iraqNationalFromInput(source);
  }
  for (const part of source.split(/[\/,;|،\n]+|\s+-\s+/)) {
    if (isValidIraqMobilePhone(part)) {
      return iraqNationalFromInput(part);
    }
  }
  return "";
}

export function resolveSelectedCustomerStudentFill(
  selectedCustomer: SelectedCustomerQuickFill | null | undefined,
): {
  canQuickFill: boolean;
  studentName: string;
  studentNationalPhone: string;
} {
  const trimmedName = (selectedCustomer?.name ?? "").trim().slice(0, 200);
  const normalizedPlaceholder = trimmedName.replace(/\s+/g, " ");
  const name = WALK_IN_CUSTOMER_PLACEHOLDERS.has(normalizedPlaceholder)
    ? ""
    : trimmedName;
  const validNationalPhone = extractValidIraqNationalMobile(
    selectedCustomer?.phone,
  );
  return {
    canQuickFill: Boolean(name || validNationalPhone),
    studentName: name,
    studentNationalPhone: validNationalPhone,
  };
}

export function StudentDetailsDialog({
  open,
  cardName,
  selectedCustomer,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  cardName: string;
  selectedCustomer?: SelectedCustomerQuickFill | null;
  onCancel: () => void;
  onConfirm: (student: StudentSnapshot) => void;
}) {
  const [studentName, setStudentName] = useState("");
  const [studentNationalPhone, setStudentNationalPhone] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const phoneInput = useRef<HTMLInputElement>(null);
  const quickFill = useMemo(
    () => resolveSelectedCustomerStudentFill(selectedCustomer),
    [selectedCustomer],
  );

  useEffect(() => {
    if (!open) return;
    setStudentName("");
    setStudentNationalPhone("");
    const timer = setTimeout(() => nameInput.current?.focus(), 40);
    return () => clearTimeout(timer);
  }, [open]);

  function applySelectedCustomerQuickFill() {
    if (!quickFill.canQuickFill) return;
    const nextName = quickFill.studentName || studentName;
    if (quickFill.studentName) {
      setStudentName(quickFill.studentName);
    }
    if (quickFill.studentNationalPhone) {
      setStudentNationalPhone(quickFill.studentNationalPhone);
    }
    if (!nextName.trim()) {
      nameInput.current?.focus();
    } else {
      phoneInput.current?.focus();
    }
  }

  function submit() {
    const name = studentName.trim();
    const phone = iraqPhoneFromInput(studentNationalPhone);
    if (!name) return notify.err("اسم الطالب مطلوب");
    if (!isValidIraqMobilePhone(phone)) {
      return notify.err("أدخل رقم موبايل الطالب العراقي بصيغة صحيحة (10 أرقام تبدأ بـ 7)");
    }
    onConfirm({ studentName: name, studentPhone: phone });
  }

  function next(e: React.KeyboardEvent<HTMLInputElement>, target?: React.RefObject<HTMLInputElement | null>) {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (target?.current) target.current.focus();
    else submit();
  }

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="بيانات بيع الاشتراك"
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onCancel(); } }}
      style={{ position: "fixed", inset: 0, background: C.overlay, zIndex: 62, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
    >
      <div style={{ width: "min(520px, 100%)", background: C.bg, border: `1px solid ${C.border}`, borderRadius: 14, maxHeight: "calc(100dvh - 2rem)", overflowY: "auto" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 9, padding: "12px 16px", borderBottom: `1px solid ${C.border}`, background: C.card }}>
          <GraduationCap aria-hidden size={20} color={C.primary} />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 900, fontSize: 16, color: C.fg }}>إضافة الاشتراك للسلة</div>
            <div style={{ fontSize: 12, color: C.mutedFg, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{cardName}</div>
          </div>
          <div style={{ flex: 1 }} />
          <button onClick={onCancel} aria-label="إغلاق" style={{ width: 40, height: 40, border: "none", background: "none", cursor: "pointer", color: C.mutedFg, display: "grid", placeItems: "center" }}>
            <X aria-hidden size={20} />
          </button>
        </div>

        <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 13 }}>
          <p style={{ margin: 0, padding: 10, borderRadius: 9, background: C.muted, color: C.mutedFg, fontSize: 12.5, lineHeight: 1.6 }}>
            نحفظ هذه البيانات مع الفاتورة وسجل الاشتراكات؛ لا يوجد اتصال مباشر بمنصة المزوّد.
          </p>
          {quickFill.canQuickFill && (
            <button
              type="button"
              data-testid="student-quick-fill-customer"
              onClick={applySelectedCustomerQuickFill}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                minHeight: 40,
                padding: "6px 12px",
                borderRadius: 10,
                border: `1.5px solid ${C.primary}`,
                background: C.card,
                color: C.primary,
                fontFamily: "inherit",
                fontSize: 13.5,
                fontWeight: 800,
                cursor: "pointer",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <UserCheck aria-hidden size={16} />
                <span>تعبئة من الزبون المختار</span>
              </span>
              <span
                style={{
                  fontSize: 12,
                  color: C.mutedFg,
                  fontWeight: 700,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: 210,
                }}
              >
                {[
                  quickFill.studentName,
                  quickFill.studentNationalPhone
                    ? `+964${quickFill.studentNationalPhone}`
                    : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </button>
          )}
          <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13, fontWeight: 800, color: C.fg }}>
            اسم الطالب
            <input ref={nameInput} value={studentName} maxLength={200} onChange={(e) => setStudentName(e.target.value)} onKeyDown={(e) => next(e, phoneInput)} dir="auto" style={fieldStyle} />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13, fontWeight: 800, color: C.fg }}>
            رقم هاتف الطالب
            <div dir="ltr" style={{ display: "flex", alignItems: "stretch", borderRadius: 10, border: `1.5px solid ${C.border}`, background: C.card, overflow: "hidden" }}>
              <span aria-hidden style={{ display: "inline-flex", alignItems: "center", padding: "0 12px", borderRight: `1px solid ${C.border}`, background: C.muted, color: C.fg, fontSize: 15, fontWeight: 800, userSelect: "none" }}>
                +964
              </span>
              <input
                ref={phoneInput}
                aria-label="رقم هاتف الطالب (+964)"
                value={studentNationalPhone}
                onChange={(e) => setStudentNationalPhone(iraqNationalFromInput(e.target.value))}
                onPaste={(e) => {
                  const pasted = e.clipboardData?.getData("text") ?? "";
                  const normalized = iraqNationalFromInput(pasted);
                  if (normalized.length >= 10) {
                    e.preventDefault();
                    setStudentNationalPhone(normalized);
                  }
                }}
                onKeyDown={(e) => next(e)}
                placeholder="7838666999"
                dir="ltr"
                inputMode="tel"
                maxLength={24}
                style={{ ...fieldStyle, border: "none", borderRadius: 0 }}
              />
            </div>
          </label>
        </div>

        <div style={{ display: "flex", gap: 8, padding: 16, borderTop: `1px solid ${C.border}`, background: C.card }}>
          <button onClick={onCancel} style={{ flex: 1, height: 48, borderRadius: 10, border: `1.5px solid ${C.border}`, background: C.card, color: C.fg, fontFamily: "inherit", fontSize: 15, fontWeight: 700, cursor: "pointer" }}>إلغاء</button>
          <button onClick={submit} style={{ flex: 2, height: 48, borderRadius: 10, border: "none", background: C.primary, color: C.primaryFg, fontFamily: "inherit", fontSize: 15, fontWeight: 900, cursor: "pointer" }}>حفظ وإضافة للسلة</button>
        </div>
      </div>
    </div>
  );
}
