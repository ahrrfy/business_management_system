// نافذة اعتماد المدير لبيعٍ يتجاوز سقف الائتمان/الخصم.
// تدعم ثلاثة مسارات:
//  1. مسح باركود شارة المدير (Scan)
//  2. إدخال رمز PIN السريع مع اسم المستخدم/البريد (PIN)
//  3. البريد وكلمة المرور الكلاسيكي (Password)

import { useState, useRef, useEffect } from "react";
import { AlertTriangle, ScanLine, KeyRound, Lock, CheckCircle2, FileCheck2 } from "lucide-react";
import { PasswordInput } from "@/components/form/PasswordInput";
import { useModalFocus } from "./useModalFocus";
import type { PosColors as C } from "./posShared";
import type { ManagerApprovalInput } from "@shared/managerApproval";
import { trpc } from "@/lib/trpc";
import { useRealtimeEvent } from "@/lib/realtime";
import { REALTIME_EVENT_TYPES } from "@shared/realtimeEvents";
import { playAnnouncementChime } from "@/lib/notifyBeep";
import { fmt } from "@/lib/money";
import { fmtDateTime } from "@/lib/date";

export interface CreditApprovalDialogProps {
  C: C;
  message: string;
  mgrEmail?: string;
  setMgrEmail?: (s: string) => void;
  mgrPwd?: string;
  setMgrPwd?: (s: string) => void;
  isPending: boolean;
  onApprove: (approval?: ManagerApprovalInput, creditApprovalId?: number) => void;
  onCancel: () => void;
  branchId?: number;
  customerId?: number | null;
  currentUserId?: number;
  requestId?: number | string | null;
}

type TabType = "BARCODE" | "PIN" | "PASSWORD" | "PRE_APPROVED";

export function CreditApprovalDialog({
  C,
  message,
  mgrEmail: propEmail = "",
  setMgrEmail: propSetEmail,
  mgrPwd: propPwd = "",
  setMgrPwd: propSetPwd,
  isPending,
  onApprove,
  onCancel,
  branchId,
  customerId,
  currentUserId,
  requestId,
}: CreditApprovalDialogProps) {
  const modalRef = useModalFocus<HTMLDivElement>();
  const [activeTab, setActiveTab] = useState<TabType>("BARCODE");
  const [preApprovalIdInput, setPreApprovalIdInput] = useState("");
  const activePreApprovalsQ = trpc.creditApproval.activeForCustomer.useQuery(
    { customerId: Number(customerId ?? 0), branchId },
    { enabled: customerId != null && Number(customerId) > 0, staleTime: 10_000 },
  );
  const preApprovals = activePreApprovalsQ.data?.rows ?? [];
  const usablePreApprovalsCount = preApprovals.filter((row) => !row.isOwnApproval).length;

  // State for Barcode
  const [barcode, setBarcode] = useState("");
  const barcodeInputRef = useRef<HTMLInputElement>(null);

  // State for PIN
  const [pinIdentifier, setPinIdentifier] = useState("");
  const [pinCode, setPinCode] = useState("");
  const pinIdentInputRef = useRef<HTMLInputElement>(null);
  const pinCodeInputRef = useRef<HTMLInputElement>(null);

  // State for Password
  const [localEmail, setLocalEmail] = useState(propEmail);
  const [localPwd, setLocalPwd] = useState(propPwd);

  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verifiedManager, setVerifiedManager] = useState<{ id: number; name: string } | null>(null);
  const isSubmittingRef = useRef(false);

  const verifyMutation = trpc.sales.verifyManager.useMutation({
    onSuccess: (data) => {
      setVerifiedManager({ id: data.managerId, name: data.name });
      setVerifyError(null);
    },
    onError: (err) => {
      isSubmittingRef.current = false;
      setVerifyError(err.message);
      setVerifiedManager(null);
      barcodeInputRef.current?.select();
    },
  });

  // إعادة فتح إمكانية الإرسال تلقائياً بمجرد انتهاء حالة التعليق أو انتهاء الطلب
  useEffect(() => {
    if (!isPending && !verifyMutation.isPending) {
      isSubmittingRef.current = false;
    }
  }, [isPending, verifyMutation.isPending]);

  // الاستماع اللحظي لاعتماد المدير عن بعد فقط عند ارتباطه بطلب جلسة صريح وبيانات تفويض صالحة
  useRealtimeEvent(REALTIME_EVENT_TYPES.APPROVAL_RESOLVED, (event) => {
    if (requestId == null) return;

    const payload = event.payload as {
      entityType?: string;
      entityId?: number | string | null;
      decision?: string;
      outcome?: string;
      action?: string;
      branchId?: number | null;
      managerId?: number;
      managerName?: string;
      actorUserId?: number;
      approvalToken?: string | null;
    } | undefined;

    if (!payload) return;
    if (payload.entityId == null || String(payload.entityId) !== String(requestId)) {
      return;
    }

    const isPosEntity =
      payload.entityType === "pos_manager_verification" ||
      payload.entityType === "sales_control_request" ||
      payload.entityType?.startsWith("sales.control");
    if (!isPosEntity) return;

    const isApproved =
      payload.decision === "APPROVED" ||
      payload.outcome === "APPROVED" ||
      payload.action === "APPROVE";
    if (!isApproved) return;

    if (branchId != null && payload.branchId != null && payload.branchId !== branchId) {
      return;
    }

    if (isSubmittingRef.current || isPending || verifyMutation.isPending) {
      return;
    }

    if (currentUserId != null && payload.actorUserId != null && payload.actorUserId !== currentUserId) {
      return;
    }

    const existingApproval: ManagerApprovalInput | undefined =
      localEmail.trim() && localPwd
        ? { method: "PASSWORD", email: localEmail.trim(), password: localPwd }
        : undefined;
    if (!existingApproval) {
      return;
    }

    setVerifiedManager({
      id: payload.managerId ?? 1,
      name: payload.managerName ?? "المدير (اعتماد لحظي)",
    });
    playAnnouncementChime("NORMAL");
    onApprove(existingApproval);
  });

  const setEmail = (val: string) => {
    isSubmittingRef.current = false;
    setLocalEmail(val);
    propSetEmail?.(val);
  };

  const setPwd = (val: string) => {
    isSubmittingRef.current = false;
    setLocalPwd(val);
    propSetPwd?.(val);
  };

  useEffect(() => {
    isSubmittingRef.current = false;
    if (activeTab === "BARCODE") {
      setTimeout(() => barcodeInputRef.current?.focus(), 50);
    } else if (activeTab === "PIN") {
      setTimeout(() => pinIdentInputRef.current?.focus(), 50);
    }
  }, [activeTab]);

  function submitApproval(approval: ManagerApprovalInput) {
    if (isSubmittingRef.current || isPending || verifyMutation.isPending) return;
    isSubmittingRef.current = true;
    setVerifyError(null);
    verifyMutation.mutate(
      { approval, branchId },
      {
        onSuccess: (data) => {
          setVerifiedManager({ id: data.managerId, name: data.name });
          onApprove(approval);
        },
        onError: (err) => {
          isSubmittingRef.current = false;
          setVerifyError(err.message);
          setVerifiedManager(null);
          barcodeInputRef.current?.select();
        },
      }
    );
  }

  function handleBarcodeSubmit() {
    if (isSubmittingRef.current) return;
    const cleanMatch = barcode.trim().match(/MGR-\d+-\d+/i);
    const code = cleanMatch ? cleanMatch[0].toUpperCase() : barcode.trim();
    if (!code) return;
    submitApproval({ barcode: code });
  }

  function handlePinSubmit() {
    if (isSubmittingRef.current) return;
    const p = pinCode.trim();
    const ident = pinIdentifier.trim();
    if (!p || !ident) return;
    submitApproval({ pin: p, identifier: ident });
  }

  function handlePasswordSubmit() {
    if (isSubmittingRef.current) return;
    const ident = localEmail.trim();
    const p = localPwd;
    if (!ident || !p) return;
    submitApproval({ identifier: ident, password: p });
  }

  function handlePreApprovalSubmit(explicitId?: number) {
    if (isSubmittingRef.current || isPending) return;
    const parsedId = explicitId ?? Number(preApprovalIdInput.replace(/[^\d]/g, ""));
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      setVerifyError("أدخل رقم موافقة ائتمان مسبقة صالحاً");
      return;
    }
    isSubmittingRef.current = true;
    setVerifyError(null);
    onApprove(undefined, parsedId);
  }

  const busy = isPending || verifyMutation.isPending;

  return (
    <div
      onClick={onCancel}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 100,
        background: "rgb(0 0 0/.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        direction: "rtl",
        fontFamily: "'Cairo', system-ui, sans-serif",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-label="موافقة مدير مطلوبة"
        style={{
          background: C.card,
          borderRadius: 16,
          padding: "24px 28px",
          width: "min(400px, calc(100vw - 2rem))",
          maxHeight: "calc(100dvh - 2rem)", overflowY: "auto",
          boxShadow: "0 20px 56px rgb(0 0 0/.3)",
          animation: "popIn .2s ease",
        }}
      >
        <div
          style={{
            fontWeight: 800,
            fontSize: 16,
            marginBottom: 4,
            color: C.amber,
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <AlertTriangle aria-hidden size={18} /> موافقة مدير مطلوبة
        </div>
        <div style={{ fontSize: 13, color: C.mutedFg, marginBottom: 14 }}>{message}</div>

        {/* أشرطة التبويب — كبسولة macOS Sequoia للمحطات اللمسية */}
        <div
          role="tablist"
          aria-label="طريقة موافقة المدير"
          className="[scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          style={{
            display: "flex",
            flexWrap: "nowrap",
            overflowX: "auto",
            background: "var(--macos-trough-bg, var(--muted))",
            border: `1px solid ${C.border}`,
            borderRadius: 12,
            padding: 4,
            marginBottom: 16,
            gap: 4,
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "BARCODE"}
            onClick={() => { setActiveTab("BARCODE"); setVerifyError(null); }}
            style={{
              flex: 1,
              minHeight: 44,
              whiteSpace: "nowrap",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 5,
              padding: "0 10px",
              fontSize: 12,
              fontWeight: activeTab === "BARCODE" ? 800 : 600,
              borderRadius: 8,
              border: "none",
              cursor: "pointer",
              background: activeTab === "BARCODE" ? C.card : "transparent",
              color: activeTab === "BARCODE" ? C.fg : C.mutedFg,
              boxShadow: activeTab === "BARCODE" ? "0 1px 3px rgba(0,0,0,0.12)" : "none",
            }}
          >
            <ScanLine size={14} aria-hidden /> مسح الشارة
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "PIN"}
            onClick={() => { setActiveTab("PIN"); setVerifyError(null); }}
            style={{
              flex: 1,
              minHeight: 44,
              whiteSpace: "nowrap",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 5,
              padding: "0 10px",
              fontSize: 12,
              fontWeight: activeTab === "PIN" ? 800 : 600,
              borderRadius: 8,
              border: "none",
              cursor: "pointer",
              background: activeTab === "PIN" ? C.card : "transparent",
              color: activeTab === "PIN" ? C.fg : C.mutedFg,
              boxShadow: activeTab === "PIN" ? "0 1px 3px rgba(0,0,0,0.12)" : "none",
            }}
          >
            <KeyRound size={14} aria-hidden /> رمز PIN
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "PASSWORD"}
            onClick={() => { setActiveTab("PASSWORD"); setVerifyError(null); }}
            style={{
              flex: 1,
              minHeight: 44,
              whiteSpace: "nowrap",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 5,
              padding: "0 10px",
              fontSize: 12,
              fontWeight: activeTab === "PASSWORD" ? 800 : 600,
              borderRadius: 8,
              border: "none",
              cursor: "pointer",
              background: activeTab === "PASSWORD" ? C.card : "transparent",
              color: activeTab === "PASSWORD" ? C.fg : C.mutedFg,
              boxShadow: activeTab === "PASSWORD" ? "0 1px 3px rgba(0,0,0,0.12)" : "none",
            }}
          >
            <Lock size={14} aria-hidden /> كلمة المرور
          </button>
          {customerId != null && Number(customerId) > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "PRE_APPROVED"}
              onClick={() => { setActiveTab("PRE_APPROVED"); setVerifyError(null); }}
              style={{
                flex: 1,
                minHeight: 44,
                whiteSpace: "nowrap",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                padding: "0 10px",
                fontSize: 12,
                fontWeight: activeTab === "PRE_APPROVED" ? 800 : 600,
                borderRadius: 8,
                border: "none",
                cursor: "pointer",
                background: activeTab === "PRE_APPROVED" ? C.card : "transparent",
                color: activeTab === "PRE_APPROVED" ? C.fg : C.mutedFg,
                boxShadow: activeTab === "PRE_APPROVED" ? "0 1px 3px rgba(0,0,0,0.12)" : "none",
              }}
            >
              <FileCheck2 size={14} aria-hidden />
              <span>موافقة مسبقة{usablePreApprovalsCount > 0 ? ` (${usablePreApprovalsCount})` : ""}</span>
            </button>
          )}
        </div>

        {/* عرض الخطأ إن وُجد */}
        {verifyError && (
          <div
            style={{
              background: C.dangerSoft,
              border: `1px solid ${C.danger}`,
              color: C.danger,
              padding: "8px 12px",
              borderRadius: 8,
              fontSize: 12,
              marginBottom: 12,
              display: "flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <AlertTriangle size={15} aria-hidden />
            <span>{verifyError}</span>
          </div>
        )}

        {/* رسالة نجاح التحقق المسبق */}
        {verifiedManager && (
          <div
            style={{
              background: "rgba(34, 197, 94, 0.1)",
              border: "1px solid rgb(34, 197, 94)",
              color: "rgb(22, 101, 52)",
              padding: "8px 12px",
              borderRadius: 8,
              fontSize: 12,
              marginBottom: 12,
              display: "flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <CheckCircle2 size={15} aria-hidden />
            <span>تم التحقق من المدير: {verifiedManager.name}</span>
          </div>
        )}

        {/* التبويب الأول: مسح الشارة */}
        {activeTab === "BARCODE" && (
          <div style={{ marginBottom: 12 }}>
            <label htmlFor="pos-credit-mgr-barcode" style={{ fontSize: 13, fontWeight: 700, display: "block", marginBottom: 5, color: C.fg }}>
              رمز باركود الشارة
            </label>
            <input
              id="pos-credit-mgr-barcode"
              ref={barcodeInputRef}
              type="text"
              dir="ltr"
              value={barcode}
              placeholder="امسح شارة المدير هنا أو اكتب الرمز"
              onFocus={(e) => e.target.select()}
              onChange={(e) => {
                const val = e.target.value;
                setBarcode(val);
                isSubmittingRef.current = false;
                const match = val.trim().match(/MGR-\d+-\d+/i);
                if (match && !isSubmittingRef.current) {
                  submitApproval({ barcode: match[0].toUpperCase() });
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && barcode.trim()) {
                  e.preventDefault();
                  handleBarcodeSubmit();
                }
              }}
              style={{
                width: "100%",
                height: 44,
                border: `1.5px solid ${C.border}`,
                borderRadius: 8,
                background: C.muted,
                color: C.fg,
                fontFamily: "inherit",
                fontSize: 14,
                padding: "0 12px",
                outline: "none",
                boxSizing: "border-box",
              }}
            />
            <div style={{ fontSize: 12, color: C.mutedFg, marginTop: 4 }}>
              وجّه الماسح الضوئي إلى شارة المدير لاعتماد البيع فوراً.
            </div>
          </div>
        )}

        {/* التبويب الثاني: رمز PIN */}
        {activeTab === "PIN" && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ marginBottom: 10 }}>
              <label htmlFor="pos-credit-mgr-pin-ident" style={{ fontSize: 13, fontWeight: 700, display: "block", marginBottom: 5, color: C.fg }}>
                اسم المستخدم أو البريد للمدير
              </label>
              <input
                id="pos-credit-mgr-pin-ident"
                ref={pinIdentInputRef}
                type="text"
                dir="ltr"
                value={pinIdentifier}
                placeholder="manager_username أو البريد"
                onChange={(e) => {
                  isSubmittingRef.current = false;
                  setPinIdentifier(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (pinCode.trim()) {
                      handlePinSubmit();
                    } else {
                      pinCodeInputRef.current?.focus();
                    }
                  }
                }}
                style={{
                  width: "100%",
                  height: 44,
                  border: `1.5px solid ${C.border}`,
                  borderRadius: 8,
                  background: C.muted,
                  color: C.fg,
                  fontFamily: "inherit",
                  fontSize: 14,
                  padding: "0 12px",
                  outline: "none",
                  boxSizing: "border-box",
                }}
              />
            </div>
            <div>
              <label htmlFor="pos-credit-mgr-pin-code" style={{ fontSize: 13, fontWeight: 700, display: "block", marginBottom: 5, color: C.fg }}>
                رمز PIN (4 - 8 أرقام)
              </label>
              <input
                id="pos-credit-mgr-pin-code"
                ref={pinCodeInputRef}
                type="password"
                inputMode="numeric"
                dir="ltr"
                maxLength={8}
                value={pinCode}
                placeholder="••••"
                onChange={(e) => {
                  isSubmittingRef.current = false;
                  setPinCode(e.target.value.replace(/\D/g, ""));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && pinIdentifier.trim() && pinCode.trim()) {
                    e.preventDefault();
                    handlePinSubmit();
                  }
                }}
                style={{
                  width: "100%",
                  height: 44,
                  border: `1.5px solid ${C.border}`,
                  borderRadius: 8,
                  background: C.muted,
                  color: C.fg,
                  fontFamily: "inherit",
                  fontSize: 16,
                  padding: "0 12px",
                  outline: "none",
                  boxSizing: "border-box",
                  letterSpacing: 4,
                }}
              />
            </div>
          </div>
        )}

        {/* التبويب الثالث: كلمة المرور */}
        {activeTab === "PASSWORD" && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ marginBottom: 10 }}>
              <label htmlFor="pos-credit-mgr-email" style={{ fontSize: 13, fontWeight: 700, display: "block", marginBottom: 5, color: C.fg }}>
                اسم مستخدم المدير (أو البريد)
              </label>
              <input
                id="pos-credit-mgr-email"
                type="text"
                dir="ltr"
                autoComplete="username"
                value={localEmail}
                placeholder="اسم المستخدم أو البريد"
                onChange={(e) => setEmail(e.target.value)}
                style={{
                  width: "100%",
                  height: 44,
                  border: `1.5px solid ${C.border}`,
                  borderRadius: 8,
                  background: C.muted,
                  color: C.fg,
                  fontFamily: "inherit",
                  fontSize: 14,
                  padding: "0 12px",
                  outline: "none",
                  boxSizing: "border-box",
                }}
              />
            </div>
            <div onKeyDown={(e) => { if (e.key === "Enter" && localEmail && localPwd) handlePasswordSubmit(); }}>
              <label style={{ fontSize: 13, fontWeight: 700, display: "block", marginBottom: 5, color: C.fg }}>
                كلمة المرور
              </label>
              <PasswordInput value={localPwd} onChange={setPwd} autoComplete="current-password" />
            </div>
          </div>
        )}

        {/* التبويب الرابع: موافقة ائتمان مسبقة (/credit-approvals) */}
        {activeTab === "PRE_APPROVED" && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6, color: C.fg }}>
                الموافقات النشطة لهذا العميل
              </div>
              {activePreApprovalsQ.isLoading ? (
                <div style={{ fontSize: 12, color: C.mutedFg }}>جاري جلب الموافقات النشطة...</div>
              ) : preApprovals.length === 0 ? (
                <div style={{ fontSize: 12, color: C.mutedFg, background: C.muted, padding: "8px 10px", borderRadius: 8 }}>
                  لا توجد موافقات مسبقة نشطة لهذا العميل في الفرع حاليا.
                </div>
              ) : (
                <div style={{ display: "grid", gap: 6, maxHeight: 170, overflowY: "auto" }}>
                  {preApprovals.map((row) => {
                    const selected = preApprovalIdInput === String(row.id);
                    return (
                      <button
                        key={row.id}
                        type="button"
                        disabled={row.isOwnApproval || busy}
                        onClick={() => {
                          setPreApprovalIdInput(String(row.id));
                          setVerifyError(null);
                        }}
                        style={{
                          textAlign: "right",
                          padding: "8px 10px",
                          borderRadius: 8,
                          border: `1.5px solid ${selected ? C.primary : C.border}`,
                          background: selected ? C.muted : C.card,
                          color: C.fg,
                          opacity: row.isOwnApproval ? 0.55 : 1,
                          cursor: row.isOwnApproval ? "not-allowed" : "pointer",
                          fontFamily: "inherit",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 800 }}>
                          <span dir="ltr">#{row.id}</span>
                          <span dir="ltr">{fmt(row.maxAmount)} د.ع</span>
                        </div>
                        <div style={{ fontSize: 11, color: C.mutedFg, marginTop: 2 }}>
                          أصدرها: {row.approvedByName ?? `#${row.approvedBy}`} · تنتهي: {fmtDateTime(row.expiresAt)}
                          {row.isOwnApproval ? " · أصدرتها أنت (يستهلكها كاشير آخر)" : ""}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div>
              <label htmlFor="pos-credit-pre-approval-id" style={{ fontSize: 13, fontWeight: 700, display: "block", marginBottom: 5, color: C.fg }}>
                رقم الموافقة المسبقة
              </label>
              <input
                id="pos-credit-pre-approval-id"
                type="text"
                inputMode="numeric"
                dir="ltr"
                value={preApprovalIdInput}
                placeholder="مثال: 42"
                onChange={(e) => {
                  isSubmittingRef.current = false;
                  setVerifyError(null);
                  setPreApprovalIdInput(e.target.value.replace(/[^\d]/g, ""));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && preApprovalIdInput.trim()) {
                    e.preventDefault();
                    handlePreApprovalSubmit();
                  }
                }}
                style={{
                  width: "100%",
                  height: 44,
                  border: `1.5px solid ${C.border}`,
                  borderRadius: 8,
                  background: C.muted,
                  color: C.fg,
                  fontFamily: "inherit",
                  fontSize: 14,
                  padding: "0 12px",
                  outline: "none",
                  boxSizing: "border-box",
                }}
              />
            </div>
          </div>
        )}

        {/* الأزرار */}
        <div style={{ display: "flex", gap: 10, marginTop: 8 }}>
          <button
            disabled={
              busy ||
              (activeTab === "BARCODE" && !barcode.trim()) ||
              (activeTab === "PIN" && (!pinIdentifier.trim() || !pinCode.trim())) ||
              (activeTab === "PASSWORD" && (!localEmail.trim() || !localPwd)) ||
              (activeTab === "PRE_APPROVED" && !preApprovalIdInput.trim())
            }
            onClick={() => {
              if (activeTab === "BARCODE") handleBarcodeSubmit();
              else if (activeTab === "PIN") handlePinSubmit();
              else if (activeTab === "PRE_APPROVED") handlePreApprovalSubmit();
              else handlePasswordSubmit();
            }}
            style={{
              flex: 1,
              height: 46,
              background:
                busy ||
                (activeTab === "BARCODE" && !barcode.trim()) ||
                (activeTab === "PIN" && (!pinIdentifier.trim() || !pinCode.trim())) ||
                (activeTab === "PASSWORD" && (!localEmail.trim() || !localPwd)) ||
                (activeTab === "PRE_APPROVED" && !preApprovalIdInput.trim())
                  ? C.muted
                  : C.primary,
              color:
                busy ||
                (activeTab === "BARCODE" && !barcode.trim()) ||
                (activeTab === "PIN" && (!pinIdentifier.trim() || !pinCode.trim())) ||
                (activeTab === "PASSWORD" && (!localEmail.trim() || !localPwd)) ||
                (activeTab === "PRE_APPROVED" && !preApprovalIdInput.trim())
                  ? C.mutedFg
                  : C.primaryFg,
              border: "none",
              borderRadius: 8,
              fontFamily: "inherit",
              fontSize: 14,
              fontWeight: 700,
              cursor:
                busy ||
                (activeTab === "BARCODE" && !barcode.trim()) ||
                (activeTab === "PIN" && (!pinIdentifier.trim() || !pinCode.trim())) ||
                (activeTab === "PASSWORD" && (!localEmail.trim() || !localPwd)) ||
                (activeTab === "PRE_APPROVED" && !preApprovalIdInput.trim())
                  ? "not-allowed"
                  : "pointer",
            }}
          >
            {busy ? "جارٍ الاعتماد…" : "اعتمد وأكمل البيع"}
          </button>
          <button
            onClick={onCancel}
            style={{
              height: 46,
              padding: "0 18px",
              background: C.card,
              border: `1.5px solid ${C.border}`,
              borderRadius: 8,
              fontFamily: "inherit",
              fontSize: 14,
              fontWeight: 700,
              cursor: "pointer",
              color: C.fg,
            }}
          >
            إلغاء
          </button>
        </div>
      </div>
    </div>
  );
}
