import { useState, useRef, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { ScanLine, KeyRound, Lock, AlertTriangle } from "lucide-react";
import type { ManagerApprovalInput } from "@shared/managerApproval";
export type { ManagerApprovalInput };

/** حوار اعتماد المدير (مسح باركود الشارة، رمز PIN السريع، أو كلمة المرور) — يُتحقَّق خادمياً عبر verifyManagerApproval.
 *  الافتراضيّ نصّ تجاوز الخصم (>١٠٪)؛ ويُعاد استعماله بعنوانٍ/وصفٍ مخصّصين لأيّ اعتماد
 *  مديريّ آخر (مثل ردّ العربون النقديّ عبر وردية) بتمرير title/description. */
export function ManagerApprovalDialog({
  pct,
  title,
  description,
  onApprove,
  onCancel,
  zIndexClass,
  loading = false,
  error = null,
}: {
  pct?: number;
  title?: string;
  description?: string;
  onApprove: (approval: ManagerApprovalInput) => void;
  onCancel: () => void;
  zIndexClass?: string;
  loading?: boolean;
  error?: string | null;
}) {
  const [tab, setTab] = useState<"BARCODE" | "PIN" | "PASSWORD">("BARCODE");
  const barcodeRef = useRef<HTMLInputElement>(null);
  const pinIdentRef = useRef<HTMLInputElement>(null);
  const pinRef = useRef<HTMLInputElement>(null);
  const pwdIdentRef = useRef<HTMLInputElement>(null);

  // Barcode
  const [barcode, setBarcode] = useState("");

  // PIN
  const [identifier, setIdentifier] = useState("");
  const [pin, setPin] = useState("");

  // Password
  const [email, setEmail] = useState("");
  const [pwd, setPwd] = useState("");
  const hasApprovedRef = useRef(false);

  const heading = title ?? `اعتماد مدير — خصم ${pct}٪`;
  const desc =
    description ??
    "العمليات الحساسة تتطلب موافقة المدير (مسح شارة الباركود، رمز PIN السريع، أو اسم المستخدم وكلمة المرور).";

  useEffect(() => {
    hasApprovedRef.current = false;
    if (tab === "BARCODE") {
      setTimeout(() => barcodeRef.current?.focus(), 50);
    } else if (tab === "PIN") {
      setTimeout(() => pinIdentRef.current?.focus(), 50);
    } else if (tab === "PASSWORD") {
      setTimeout(() => pwdIdentRef.current?.focus(), 50);
    }
  }, [tab]);

  useEffect(() => {
    if (!loading) {
      hasApprovedRef.current = false;
    }
  }, [loading, error]);

  function handleBarcodeSubmit() {
    if (hasApprovedRef.current || loading) return;
    const cleanMatch = barcode.trim().match(/MGR-\d+-\d+/i);
    const code = cleanMatch ? cleanMatch[0].toUpperCase() : barcode.trim();
    if (!code) return;
    hasApprovedRef.current = true;
    onApprove({ barcode: code });
    setTimeout(() => { hasApprovedRef.current = false; }, 600);
  }

  function handlePinSubmit() {
    if (hasApprovedRef.current || loading) return;
    const p = pin.trim();
    const ident = identifier.trim();
    if (!p || !ident) return;
    hasApprovedRef.current = true;
    onApprove({ pin: p, identifier: ident });
    setTimeout(() => { hasApprovedRef.current = false; }, 600);
  }

  function handlePasswordSubmit() {
    if (hasApprovedRef.current || loading) return;
    const ident = email.trim();
    if (!ident || !pwd) return;
    hasApprovedRef.current = true;
    onApprove({ identifier: ident, password: pwd });
    setTimeout(() => { hasApprovedRef.current = false; }, 600);
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={heading}
      data-state="open"
      data-manager-approval-dialog="open"
      className={cn("fixed inset-0 grid place-items-center bg-black/50 p-4", zIndexClass ?? "z-[160]")}
      dir="rtl"
      onKeyDownCapture={(e) => {
        if (["F2", "F3", "F4", "F9", "F12"].includes(e.key)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !loading) {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        if (!loading) onCancel();
      }}
    >
      <div
        className="w-full max-w-sm space-y-3 rounded-2xl bg-card p-5 shadow-2xl"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2">
          <div className="p-1.5 rounded-lg bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]">
            <AlertTriangle className="size-4" aria-hidden />
          </div>
          <h3 className="text-sm font-extrabold">{heading}</h3>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{desc}</p>

        {/* أزرار التبويب */}
        <div
          className="flex flex-nowrap overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 text-xs gap-1 shadow-[var(--macos-trough-shadow)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
          aria-label="طريقة موافقة المدير"
        >
          <button
            type="button"
            role="tab"
            disabled={loading}
            aria-selected={tab === "BARCODE"}
            onClick={() => setTab("BARCODE")}
            className={cn(
              "min-h-11 flex-1 flex items-center justify-center gap-1.5 px-2 py-2 rounded-md font-bold transition-all",
              tab === "BARCODE" ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <ScanLine className="size-3.5" aria-hidden />
            <span>مسح الشارة</span>
          </button>
          <button
            type="button"
            role="tab"
            disabled={loading}
            aria-selected={tab === "PIN"}
            onClick={() => setTab("PIN")}
            className={cn(
              "min-h-11 flex-1 flex items-center justify-center gap-1.5 px-2 py-2 rounded-md font-bold transition-all",
              tab === "PIN" ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <KeyRound className="size-3.5" aria-hidden />
            <span>رمز PIN</span>
          </button>
          <button
            type="button"
            role="tab"
            disabled={loading}
            aria-selected={tab === "PASSWORD"}
            onClick={() => setTab("PASSWORD")}
            className={cn(
              "min-h-11 flex-1 flex items-center justify-center gap-1.5 px-2 py-2 rounded-md font-bold transition-all",
              tab === "PASSWORD" ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Lock className="size-3.5" aria-hidden />
            <span>كلمة المرور</span>
          </button>
        </div>

        {/* محتوى التبويبات */}
        {tab === "BARCODE" && (
          <div className="space-y-2 pt-1">
            <label htmlFor="rec-mgr-barcode" className="text-xs font-bold text-foreground">رمز شارة المدير</label>
            <Input
              id="rec-mgr-barcode"
              ref={barcodeRef}
              value={barcode}
              disabled={loading}
              onFocus={(e) => e.target.select()}
              onChange={(e) => {
                const val = e.target.value;
                setBarcode(val);
                hasApprovedRef.current = false;
                const match = val.trim().match(/MGR-\d+-\d+/i);
                if (match && !hasApprovedRef.current && !loading) {
                  hasApprovedRef.current = true;
                  onApprove({ barcode: match[0].toUpperCase() });
                  setTimeout(() => { hasApprovedRef.current = false; }, 600);
                }
              }}
              placeholder="امسح باركود الشارة هنا"
              dir="ltr"
              className="h-11 text-sm"
              onKeyDown={(e) => {
                if (e.key === "Enter" && barcode.trim()) {
                  e.preventDefault();
                  handleBarcodeSubmit();
                }
              }}
            />
            <p className="text-xs text-muted-foreground">وجّه الماسح الضوئي إلى شارة المدير لاعتماد الطلب فوراً.</p>
          </div>
        )}

        {tab === "PIN" && (
          <div className="space-y-2 pt-1">
            <label htmlFor="rec-mgr-pin-ident" className="text-xs font-bold text-foreground">اسم المستخدم أو البريد</label>
            <Input
              id="rec-mgr-pin-ident"
              ref={pinIdentRef}
              value={identifier}
              disabled={loading}
              onChange={(e) => {
                hasApprovedRef.current = false;
                setIdentifier(e.target.value);
              }}
              placeholder="اسم المستخدم أو البريد"
              dir="ltr"
              className="h-11 text-sm"
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (pin.trim()) {
                    handlePinSubmit();
                  } else {
                    pinRef.current?.focus();
                  }
                }
              }}
            />
            <label htmlFor="rec-mgr-pin-code" className="text-xs font-bold text-foreground">رمز PIN (4 - 8 أرقام)</label>
            <Input
              id="rec-mgr-pin-code"
              ref={pinRef}
              value={pin}
              disabled={loading}
              type="password"
              inputMode="numeric"
              maxLength={8}
              onChange={(e) => {
                hasApprovedRef.current = false;
                setPin(e.target.value.replace(/\D/g, ""));
              }}
              placeholder="••••"
              dir="ltr"
              className="h-11 text-base tracking-widest"
              onKeyDown={(e) => {
                if (e.key === "Enter" && identifier.trim() && pin.trim()) {
                  e.preventDefault();
                  handlePinSubmit();
                }
              }}
            />
          </div>
        )}

        {tab === "PASSWORD" && (
          <div className="space-y-2 pt-1">
            <label htmlFor="rec-mgr-pwd-email" className="text-xs font-bold text-foreground">اسم مستخدم المدير (أو البريد)</label>
            <Input
              id="rec-mgr-pwd-email"
              ref={pwdIdentRef}
              type="text"
              value={email}
              disabled={loading}
              onChange={(e) => {
                hasApprovedRef.current = false;
                setEmail(e.target.value);
              }}
              placeholder="اسم المستخدم أو البريد"
              dir="ltr"
              className="h-11 text-sm"
              autoComplete="username"
            />
            <label htmlFor="rec-mgr-pwd-secret" className="text-xs font-bold text-foreground">كلمة المرور</label>
            <Input
              id="rec-mgr-pwd-secret"
              value={pwd}
              disabled={loading}
              onChange={(e) => {
                hasApprovedRef.current = false;
                setPwd(e.target.value);
              }}
              type="password"
              placeholder="كلمة المرور"
              dir="ltr"
              className="h-11 text-sm"
              autoComplete="current-password"
              onKeyDown={(e) => {
                if (e.key === "Enter" && email.trim() && pwd) {
                  e.preventDefault();
                  handlePasswordSubmit();
                }
              }}
            />
          </div>
        )}

        {error && (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-bold text-destructive">
            {error}
          </p>
        )}

        {/* الإجراءات */}
        <div className="flex gap-2 pt-2">
          <Button type="button" variant="outline" className="min-h-11 flex-1" disabled={loading} onClick={onCancel}>
            إلغاء
          </Button>
          <Button
            type="button"
            className="min-h-11 flex-1"
            disabled={
              loading ||
              (tab === "BARCODE" && !barcode.trim()) ||
              (tab === "PIN" && (!identifier.trim() || !pin.trim())) ||
              (tab === "PASSWORD" && (!email.trim() || !pwd))
            }
            onClick={() => {
              if (tab === "BARCODE") handleBarcodeSubmit();
              else if (tab === "PIN") handlePinSubmit();
              else handlePasswordSubmit();
            }}
          >
            {loading ? "جارٍ التحقق…" : "اعتماد"}
          </Button>
        </div>
      </div>
    </div>
  );
}
