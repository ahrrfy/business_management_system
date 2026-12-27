import { FulfillmentShortcuts } from "@/components/fulfillment/FulfillmentShortcuts";
import React, { useEffect, useState } from "react";
import { Link } from "wouter";
import {
  Printer,
  Search,
  Sun,
  Moon,
  Power,
  Globe,
  X,
  Vault,
  User,
  Phone,
  MessageCircle,
  Send,
  Clock,
  FileText,
  Maximize2,
  Minimize2,
} from "lucide-react";
import { CopyButton } from "@/components/CopyButton";
import { OfflineSyncChip } from "@/components/offline/OfflineSyncChip";
import { openCashDrawer, isWebUsbSupported } from "@/lib/printing/print";
import { notify } from "@/lib/notify";
import { PrintCustomerPhoneSection } from "./PrintCustomerPhoneSection";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";

export type OrderChannel = "WALK_IN" | "WHATSAPP" | "TELEGRAM" | "PHONE";

const SHOP = "مكتبة ومطبعة العربية";
const DEPT = "قسم الطباعة والاستنساخ";
const fmt = (n: number) => Number(n || 0).toLocaleString("en-US");

export interface PrintPosHeaderActionsProps {
  C: Record<string, string>;
  shiftId: number;
  userRole?: string | null;
  onCloseShift: () => void;
  printerReady: boolean;
  onConnectPrinter: () => void;
  bridgeEnabled: boolean;
  bridgeDesc: string;
  onTestPrint: () => void;
}

export function PrintPosHeaderActions({
  C,
  shiftId,
  userRole,
  onCloseShift,
  printerReady,
  onConnectPrinter,
  bridgeEnabled,
  bridgeDesc,
  onTestPrint,
}: PrintPosHeaderActionsProps) {
  const [isFullscreen, setIsFullscreen] = useState<boolean>(() => typeof document !== "undefined" && Boolean(document.fullscreenElement));
  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);
  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      void document.documentElement.requestFullscreen?.().catch(() => undefined);
    } else {
      void document.exitFullscreen?.().catch(() => undefined);
    }
  };
  return (
    <>
      <span className="inline-flex h-[var(--ui-control)] shrink-0 items-center rounded-lg border bg-muted/40 px-2.5 text-xs font-bold text-muted-foreground">
        <span aria-hidden className="me-1.5 size-2 rounded-full bg-[var(--sem-pos)]" />
        وردية #{shiftId}
      </span>
      <Link
        href="/invoices"
        title="سجل الفواتير"
        className="inline-flex h-[var(--ui-control)] shrink-0 items-center gap-1.5 rounded-lg border bg-muted/40 px-2.5 text-xs font-bold text-foreground hover:bg-muted"
      >
        <FileText aria-hidden size={15} />
        <span>الفواتير</span>
      </Link>
      <button
        type="button"
        onClick={toggleFullscreen}
        title={isFullscreen ? "إنهاء ملء الشاشة" : "ملء الشاشة لشاشة الكاشير اللمسية"}
        aria-label={isFullscreen ? "إنهاء ملء الشاشة" : "ملء الشاشة"}
        className="inline-flex size-[var(--ui-control)] shrink-0 items-center justify-center rounded-lg border bg-muted/40"
      >
        {isFullscreen ? <Minimize2 aria-hidden size={15} /> : <Maximize2 aria-hidden size={15} />}
      </button>
      {bridgeEnabled && (
        <button
          type="button"
          onClick={onTestPrint}
          title={`جسر طباعة صامت: ${bridgeDesc} — اضغط لطباعة تذكرة اختبار`}
          aria-label="اختبار جسر الطباعة"
          className="inline-flex size-[var(--ui-control)] shrink-0 items-center justify-center rounded-lg border border-[var(--sem-pos)] text-[var(--sem-pos)]"
        >
          <Globe aria-hidden size={16} />
        </button>
      )}
      {isWebUsbSupported() && (
        <button
          type="button"
          onClick={onConnectPrinter}
          title={printerReady ? "الطابعة الافتراضية مربوطة — اضغط لتبديلها" : "ربط الطابعة الحرارية"}
          aria-label={printerReady ? "الطابعة الافتراضية مربوطة" : "ربط الطابعة الحرارية"}
          className="inline-flex size-[var(--ui-control)] shrink-0 items-center justify-center rounded-lg border"
          style={{ color: printerReady ? C.success : C.mutedFg, borderColor: printerReady ? C.success : C.border }}
        >
          <Printer aria-hidden size={16} />
        </button>
      )}
      <button
        type="button"
        onClick={() => {
          void openCashDrawer().then((res) => {
            if (res.ok) notify.ok("تم فتح درج النقود");
            else notify.err("تعذّر فتح الدرج", "تأكد من توصيل الطابعة الحرارية وربطها");
          });
        }}
        aria-label="فتح درج النقود"
        title="فتح درج النقود يدوياً (F10)"
        className="inline-flex h-[var(--ui-control)] shrink-0 items-center gap-1.5 rounded-lg border bg-muted/40 px-2.5 text-xs font-bold active:scale-[0.98] transition-transform"
      >
        <Vault aria-hidden size={16} />
        <span className="hidden 2xl:inline">فتح الدرج</span>
      </button>
      <button
        type="button"
        onClick={onCloseShift}
        aria-label="إغلاق الوردية"
        title="إغلاق الوردية"
        className="inline-flex h-[var(--ui-control)] shrink-0 items-center gap-1.5 rounded-lg border bg-muted/40 px-2.5 text-xs font-bold"
      >
        <Power aria-hidden size={16} />
        <span className="hidden 2xl:inline">إغلاق الوردية</span>
      </button>
      <OfflineSyncChip userRole={userRole} placement="inline" />
    </>
  );
}

export interface PrintPosHeaderProps {
  branchId?: number | null;
  offline?: boolean;
  C: Record<string, string>;
  dark: boolean;
  toggleDark: () => void;
  search: string;
  setSearch: (s: string) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
  lastInv: { num: string; total: number } | null;
  canReprintLast?: boolean;
  onReprintLast?: () => void;
  channel: OrderChannel;
  setChannel: (c: OrderChannel) => void;
  tabId?: string | number;
  customerId: number | null;
  setCustomerId: (id: number | null) => void;
  contactName: string;
  setContactName: (name: string) => void;
  contactPhone: string;
  setContactPhone: (phone: string) => void;
  heldCount: number;
  onOpenHeldDrawer: () => void;
}

export function PrintPosHeader({
  branchId,
  offline,
  tabId,
  C,
  dark,
  toggleDark,
  search,
  setSearch,
  searchRef,
  lastInv,
  canReprintLast,
  onReprintLast,
  channel,
  setChannel,
  customerId,
  setCustomerId,
  contactName,
  setContactName,
  contactPhone,
  setContactPhone,
  heldCount,
  onOpenHeldDrawer,
}: PrintPosHeaderProps) {
  const channels: Array<{ id: OrderChannel; label: string; icon: React.ComponentType<{ className?: string; size?: number }> }> = [
    { id: "WALK_IN", label: "حاضر", icon: User },
    { id: "WHATSAPP", label: "واتساب", icon: MessageCircle },
    { id: "TELEGRAM", label: "تليغرام", icon: Send },
    { id: "PHONE", label: "هاتف", icon: Phone },
  ];

  return (
    <div
      style={{
        display: "flex",
        flexWrap: "nowrap",
        alignItems: "center",
        gap: 6,
        padding: "4px 10px",
        minHeight: 48,
        flexShrink: 0,
        background: C.card,
        borderBottom: `1px solid ${C.border}`,
        position: "relative",
        zIndex: 40,
        direction: "rtl",
        boxSizing: "border-box",
        overflowX: "auto",
        scrollbarWidth: "none",
      }}
    >
      {/* ── الشعار واسم القسم ── */}
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <div
          style={{
            width: 30,
            height: 30,
            borderRadius: 8,
            background: C.primary,
            color: C.primaryFg,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
          aria-hidden
        >
          <Printer size={16} />
        </div>
        <div className="hidden xl:block">
          <div style={{ fontSize: 12.5, fontWeight: 800, lineHeight: 1.15, color: C.fg, whiteSpace: "nowrap" }}>{SHOP}</div>
          <div style={{ fontSize: "var(--text-2xs)", color: C.mutedFg, lineHeight: 1.15, whiteSpace: "nowrap" }}>{DEPT}</div>
        </div>
      </div>

      {/* فاصل */}
      <div style={{ width: 1, height: 26, background: C.border, flexShrink: 0 }} />

      <FulfillmentShortcuts branchId={branchId} offline={offline} />

      {/* ── حقل البحث الموحد لكاشير الطباعة (طراز POS الموحد) ── */}
      <UnifiedSearchInput
        ref={searchRef}
        autoFocus
        value={search}
        onChange={setSearch}
        placeholder="ابحث عن خدمة أو امسح الباركود… (F2)"
        variant="pos"
        size="compact"
        className="flex-1 max-w-[340px] min-w-[160px]"
      />

      {/* فاصل */}
      <div style={{ width: 1, height: 26, background: C.border, flexShrink: 0 }} />

      {/* ── قنوات العميل ── */}
      <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
        <span style={{ fontSize: "var(--text-xs)", fontWeight: 700, color: C.mutedFg, whiteSpace: "nowrap" }}>
          القناة:
        </span>
        <div
          role="tablist"
          aria-label="قناة العميل"
          className="[scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          style={{ display: "flex", flexWrap: "nowrap", overflowX: "auto", gap: 2, background: "var(--macos-trough-bg, " + C.muted + ")", border: `1px solid ${C.border}`, padding: 2, borderRadius: 9 }}
        >
          {channels.map((ch) => {
            const Icon = ch.icon;
            const active = channel === ch.id;
            return (
              <button
                key={ch.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setChannel(ch.id)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3.5,
                  height: 28,
                  minHeight: 0,
                  padding: "0 8px",
                  borderRadius: 7,
                  border: "none",
                  background: active ? C.primary : "transparent",
                  color: active ? "#fff" : C.fg,
                  boxShadow: active ? "0 1px 2px rgba(0,0,0,0.12)" : "none",
                  fontSize: "var(--text-xs)",
                  fontWeight: 700,
                  cursor: "pointer",
                  fontFamily: "inherit",
                  transition: "all 0.15s cubic-bezier(0.22, 1, 0.36, 1)",
                  whiteSpace: "nowrap",
                }}
              >
                <Icon aria-hidden size={12} />
                <span>{ch.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* فاصل */}
      <div style={{ width: 1, height: 26, background: C.border, flexShrink: 0 }} />

      {/* ── العميل ورقم الهاتف (حقل لكل رقم + كود دولي ثابت + حفظ تلقائي) ── */}
      <PrintCustomerPhoneSection
        key={tabId != null ? String(tabId) : undefined}
        C={C}
        customerId={customerId}
        setCustomerId={setCustomerId}
        contactName={contactName}
        setContactName={setContactName}
        contactPhone={contactPhone}
        setContactPhone={setContactPhone}
      />

      {/* فاصل */}
      <div style={{ width: 1, height: 26, background: C.border, flexShrink: 0 }} />

      {/* ── زر المحجوزات ── */}
      <button
        type="button"
        onClick={onOpenHeldDrawer}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          height: 28,
          minHeight: 0,
          padding: "0 8px",
          borderRadius: 6,
          border: `1.5px solid ${heldCount > 0 ? "var(--sem-warn, #f59e0b)" : C.border}`,
          background: heldCount > 0 ? "rgba(245, 158, 11, 0.12)" : C.muted,
          color: heldCount > 0 ? "var(--sem-warn, #d97706)" : C.fg,
          fontSize: "var(--text-xs)",
          fontWeight: 800,
          cursor: "pointer",
          fontFamily: "inherit",
          flexShrink: 0,
          whiteSpace: "nowrap",
          transition: "all 0.15s ease",
        }}
        title="عرض الطلبات المحجوزة والمعلقة"
      >
        <Clock aria-hidden size={13} />
        <span>المحجوزات</span>
        {heldCount > 0 && (
          <span
            style={{
              background: "var(--sem-warn, #f59e0b)",
              color: "#fff",
              borderRadius: 10,
              padding: "0 5px",
              fontSize: "var(--text-2xs)",
              fontWeight: 900,
              lineHeight: "15px",
            }}
          >
            {heldCount}
          </span>
        )}
      </button>

      {/* مساحة مرنة تفصل العناصر اليمنى عن اليسرى */}
      <div style={{ flex: 1, minWidth: 10 }} />

      {/* ── آخر فاتورة ── */}
      {lastInv && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            background: C.primarySoft,
            border: `1px solid ${C.primary}`,
            borderRadius: 7,
            padding: "2px 6px 2px 10px",
            flexShrink: 0,
            lineHeight: 1.2,
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
            <span style={{ fontSize: "var(--text-2xs)", color: C.mutedFg, fontWeight: 600 }}>آخر فاتورة</span>
            <span style={{ fontSize: 13.5, fontWeight: 900, direction: "ltr", color: C.primary }}>
              {fmt(lastInv.total)} د.ع
            </span>
            <span style={{ fontSize: "var(--text-2xs)", color: C.mutedFg }}>{lastInv.num}</span>
          </div>
          {canReprintLast && onReprintLast && (
            <button
              type="button"
              onClick={onReprintLast}
              title="إعادة طباعة آخر وصل فوراً (F9)"
              aria-label="إعادة طباعة آخر وصل"
              style={{
                height: 28,
                padding: "0 7px",
                borderRadius: 6,
                border: `1px solid ${C.primary}`,
                background: C.card,
                color: C.primary,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: "var(--text-xs)",
                fontWeight: 800,
                fontFamily: "inherit",
              }}
            >
              <Printer size={12} aria-hidden />
              <span className="hidden xl:inline">إعادة طباعة</span>
            </button>
          )}
          <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
            <CopyButton value={lastInv.num} title="نسخ رقم آخر فاتورة" successMessage="تم نسخ رقم الفاتورة" />
            <CopyButton value={lastInv.total} title="نسخ إجمالي آخر فاتورة" successMessage="تم نسخ الإجمالي" />
          </div>
        </div>
      )}

      {/* ── تبديل الوضع الليلي ── */}
      <button
        onClick={toggleDark}
        title="تبديل الوضع الليلي"
        aria-label="تبديل الوضع الليلي"
        style={{
          width: 34,
          height: 34,
          borderRadius: 8,
          background: "none",
          border: `1.5px solid ${C.border}`,
          cursor: "pointer",
          color: C.fg,
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {dark ? <Sun size={16} aria-hidden /> : <Moon size={16} aria-hidden />}
      </button>
    </div>
  );
}
