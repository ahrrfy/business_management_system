import { CASHIER_THEME as T, TileGroup, type Tile } from "./CashierHomeTiles";
export type { Tile } from "./CashierHomeTiles";
import { ACTION_LABELS } from "@shared/actionLabels";
import { ErrorState } from "@/components/PageState";
import type React from "react";
import { Link } from "wouter";
import { trpc } from "@/lib/trpc";
import { FinancialCellProvenanceHover } from "@/components/financial";
import type { WorkspaceNavItem } from "@/lib/workspaceProfiles";
import {
  cashierProfileActions,
  type CashierActionIcon,
} from "@/lib/cashierWorkspace";
import { visibleReceptionOperationTabs } from "@/lib/receptionOperationsHub";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import {
  hasModuleAccess,
  type PermissionMap,
  type PosStation,
} from "@shared/permissions";
import { useRealtimeEvent } from "@/lib/realtime";
import { REALTIME_EVENT_TYPES } from "@shared/realtimeEvents";
import {
  ArrowLeft,
  BadgeDollarSign,
  CalendarClock,
  CalendarDays,
  CheckCircle2,
  Clock,
  MapPinOff,
  MessageSquare,
  Package,
  ShoppingBag,
  Truck,
} from "lucide-react";

/* ═══════════ THEME — CSS variables in tokens.css ═══════════ */
function cashierActionIconSrc(icon: CashierActionIcon): string {
  switch (icon) {
    case "station": return "/icons/home/pos.webp";
    case "invoice": return "/icons/home/sales.webp";
    case "returns": return "/icons/home/returns.webp";
    case "workorders": return "/icons/home/workOrders.webp";
    case "price": return "/icons/home/priceChecker.webp";
  }
}

/* ═══════════ مساحة عمل الكاشير والاستقبال المركّزة (٢٤/٧) ═══════════ */

export function CashierHome({
  station,
  defaultAction,
  primaryNav,
}: {
  station: PosStation;
  defaultAction: WorkspaceNavItem;
  primaryNav: readonly WorkspaceNavItem[];
}) {
  const me = trpc.auth.me.useQuery();
  const role = me.data?.role ?? "";
  const override = (me.data?.permissionsOverride ?? null) as PermissionMap | null;
  const roleLabel = me.data?.customRoleLabel ?? "كاشير";
  const branchId = me.data?.branchId ?? null;

  const can = (mod: string, lvl: "READ" | "FULL" = "READ") =>
    Boolean(role && hasModuleAccess(role, override, mod, lvl));
  const isReception = station === "RECEPTION";
  const isPrintServices = station === "PRINT_SERVICES";
  const canViewShift =
    can("treasury", "READ") &&
    Boolean(me.data && canLifecycleOperation(me.data, "shifts.current", true));
  const canViewStore =
    can("store", "READ") &&
    Boolean(me.data && canLifecycleOperation(me.data, "storeAdmin.orders.counts", true));
  const visibleReceptionTabs = new Set(visibleReceptionOperationTabs({
    hasBranch: branchId != null,
    role,
    permissionsOverride: override,
    operationPolicy:
      me.data?.operationPolicyEnabled && !me.data?.isOwner
        ? me.data?.resolvedOperationPolicy
        : null,
  }));
  const stationTitle = isReception
    ? "محطة خدمة العملاء"
    : isPrintServices
      ? "كاشير خدمات الطباعة"
      : "نقطة البيع";
  const stationBadge = isReception
    ? "الاستقبال والأوامر"
    : isPrintServices
      ? "النسخ والطباعة الفورية"
      : "كاشير التجزئة والقرطاسية";
  const stationSubtitle = isReception
    ? "استلام طلبات العملاء، التسليم بالباركود، وتحصيل العرابين والمستحقات"
    : isPrintServices
      ? "تنفيذ خدمات النسخ والتجليد والطباعة السريعة بدرج نقدي مستقل"
      : "البيع المباشر بالباركود، إدارة السلة المتعددة، وطباعة الإيصالات الفورية";
  const stationHeroIcon = isPrintServices
    ? "/icons/home/workOrders.webp"
    : "/icons/home/pos.webp";
  const stationHref = station === "RETAIL" ? "/pos" : defaultAction.href;
  const dateLabel = new Intl.DateTimeFormat("ar-IQ-u-nu-latn", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "Asia/Baghdad",
  }).format(new Date());

  // عدّادات التشغيل الحيّة
  const woCounts = trpc.workOrders.counts.useQuery(
    branchId != null ? { branchId } : {},
    { enabled: isReception && branchId != null, staleTime: 30_000 },
  );

  const deliveryReadyCountQ = trpc.delivery.readyForDispatchCount.useQuery(undefined, {
    enabled: isReception && visibleReceptionTabs.has("workflow"),
    staleTime: 30_000,
  });

  const utils = trpc.useUtils?.();
  useRealtimeEvent(REALTIME_EVENT_TYPES.STOREFRONT_ORDER_PLACED, () => {
    void utils?.storeAdmin?.orders?.counts?.invalidate?.();
  });

  const storeOrderCountsQ = trpc.storeAdmin.orders.counts.useQuery(undefined, {
    enabled: canViewStore,
    staleTime: 30_000,
  });
  const pendingStoreOrders =
    (storeOrderCountsQ.data?.PENDING ?? 0) +
    (storeOrderCountsQ.data?.CONFIRMED ?? 0);

  const convs = trpc.conversations.list.useQuery(
    branchId != null ? { branchId, limit: 50 } : { limit: 50 },
    { enabled: isReception && can("channels") && branchId != null, staleTime: 30_000 },
  );
  const unread = (convs.data?.rows ?? []).reduce((n, c) => n + (c.unreadCount ?? 0), 0);

  // الوردية الحالية
  const shiftQ = trpc.shifts.current.useQuery(
    { branchId: branchId ?? 0, shiftType: station },
    { enabled: canViewShift && branchId != null, staleTime: 30_000 },
  );
  const shift = shiftQ.data ?? null;

  /**
   * ① عمليات المنضدة والتسليم المباشر:
   * قلب العمل اليومي لموظف الاستقبال (التسليم المباشر بالباركود، الإسناد والتوصيل، وطوابير المتابعة).
   */
  const counterTiles: Tile[] = isReception
    ? [
          ...(visibleReceptionTabs.has("handover")
            ? [{
                href: "/reception/handover",
                name: "تسليم للعميل",
                badge: woCounts.data?.ready ?? 0,
                badgeHint: "أمر عمل جاهز للتسليم الآن",
                badgeVariant: "success" as const,
                iconSrc: "/icons/home/myDeliveries.webp",
                icon: CheckCircle2,
              }]
            : []),
          ...(visibleReceptionTabs.has("workflow")
            ? [{
                href: "/reception/workflow",
                name: "التوصيل والإسناد",
                badge: deliveryReadyCountQ.data ?? 0,
                badgeHint: "طرد جاهز للإسناد لمندوب",
                badgeVariant: "info" as const,
                iconSrc: "/icons/home/delivery.webp",
                icon: Truck,
              }]
            : []),
          ...(visibleReceptionTabs.has("orders")
            ? [{
                href: "/reception/orders",
                name: "سجل الطلبات",
                iconSrc: "/icons/home/workOrders.webp",
                icon: Package,
              }]
            : []),
          ...(visibleReceptionTabs.has("invoices")
            ? [{
                href: "/reception/invoices",
                name: "فواتير المبيعات",
                iconSrc: "/icons/home/sales.webp",
                icon: BadgeDollarSign,
              }]
            : []),
          ...(visibleReceptionTabs.has("drafts")
            ? [{
                href: "/reception/drafts",
                name: "الطلبات المحفوظة والمسودات",
                iconSrc: "/icons/home/contentDrafts.webp",
                icon: Package,
              }]
            : []),
      ]
    : [];

  /**
   * ② خدمة وقنوات العملاء:
   * المحادثات والتواصل والحجوزات الإلكترونية.
   */
  const channelTiles: Tile[] = isReception && branchId != null
    ? [
        ...(can("channels")
          ? [{
              href: "/crm?tab=inbox",
              name: "رسائل العملاء",
              badge: unread,
              badgeHint: "رسالة لم تُقرأ",
              badgeVariant: "warn" as const,
              iconSrc: "/icons/home/crm.webp",
              icon: MessageSquare,
            }]
          : []),
        ...(can("reservations")
          ? [{
              href: "/reservations",
              name: "الحجوزات",
              iconSrc: "/icons/home/reservations.webp",
              icon: CalendarClock,
            }]
          : []),
        ...(canViewStore
          ? [{
              href: "/store-admin?tab=orders",
              name: "طلبات الموقع",
              badge: pendingStoreOrders > 0 ? pendingStoreOrders : undefined,
              badgeHint: "طلبات متجر بانتظار التجهيز",
              badgeVariant: "warn" as const,
              iconSrc: "/icons/home/store.webp",
              icon: ShoppingBag,
            }]
          : []),
      ]
    : [];

  // ما بعد بطاقة المحطة يأتي حصراً من profile المحلول؛ لا إعادة تخمين للصلاحية بحسب sales
  // ولا فقد لمحطات الطباعة/الاستقبال أو الفواتير ذات النطاق المقصور.
  const profileTiles: Tile[] = cashierProfileActions(
    primaryNav,
    defaultAction.id,
    { hasBranch: branchId != null },
  ).map((item) => ({
    href: item.href,
    name: item.name,
    iconSrc: cashierActionIconSrc(item.icon),
  }));

  // المستخدم التشغيلي بلا فرع لا يستطيع عبور branchScopedProcedure. نوقف المحطة وكل
  // المسارات التشغيلية هنا بدلاً من إرساله إلى صفحات تنتهي بـFORBIDDEN؛ قارئ الأسعار
  // وحده غير مقصور بفرع ويمكن أن يبقى إن كان ضمن profile المصرح به.
  if (branchId == null) {
    return (
      <div
        style={{
          minHeight: "auto",
          background: T.bg,
          direction: "rtl",
          fontFamily: "'Cairo', sans-serif",
          margin: "0",
          padding: "clamp(24px, 4vw, 44px) clamp(20px, 4vw, 48px) 56px",
        }}
      >
        <div style={{ width: "100%", maxWidth: 760, margin: "0 auto", display: "flex", flexDirection: "column", gap: 24 }}>
          <section
            role="status"
            aria-live="polite"
            style={{
              background: T.cardBg,
              border: `1px solid ${T.cardBord}`,
              borderRadius: 16,
              padding: "28px 24px",
              display: "flex",
              alignItems: "flex-start",
              gap: 14,
            }}
          >
            <MapPinOff aria-hidden style={{ width: 24, height: 24, color: "var(--sem-warn)", flexShrink: 0 }} />
            <div>
              <h1 style={{ fontSize: "1.25rem", fontWeight: 800, color: T.text, margin: 0 }}>
                {me.isLoading ? "جارٍ تحميل مساحة العمل" : "لا يوجد فرع مسند لهذا الحساب"}
              </h1>
              <p style={{ fontSize: "0.875rem", color: T.sub, lineHeight: 1.8, margin: "8px 0 0" }}>
                {me.isLoading
                  ? "انتظر لحظة حتى يكتمل تحميل بيانات الحساب."
                  : "لا يمكن فتح محطة البيع أو المسارات التشغيلية قبل إسناد فرع. راجع مدير النظام لتحديد فرعك ثم أعد تحميل الصفحة."}
              </p>
            </div>
          </section>

          {!me.isLoading && (
            <TileGroup
              label="أدوات متاحة دون فرع"
              hint="لا تتطلب نطاقاً تشغيلياً"
              tiles={profileTiles}
            />
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        minHeight: "100%",
        background: T.bg,
        direction: "rtl",
        fontFamily: "'Cairo', sans-serif",
        padding: "clamp(16px, 2.5vw, 28px) clamp(16px, 3vw, 32px) 32px",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 20,
      }}
    >
      <div style={{ width: "100%", maxWidth: 1180, display: "flex", flexDirection: "column", gap: 20 }}>
        {/* الترويسة الترحيبية المتناغمة مع الشاشة الرئيسية */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
            <h1 style={{ fontSize: "clamp(18px, 1.8vw, 22px)", fontWeight: 900, color: T.text, margin: 0, letterSpacing: "-0.01em" }}>
              أهلاً {me.data?.name ?? ""}
            </h1>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: "0.75rem", fontWeight: 700, color: T.sub }}>
              <CalendarDays aria-hidden size={13} />
              {dateLabel}
            </span>
            <span aria-hidden style={{ color: T.cardBord }}>•</span>
            <span
              style={{
                fontSize: "0.75rem",
                fontWeight: 800,
                color: "#0A6B53",
                background: "color-mix(in oklch, #0A6B53 11%, var(--dash-card-bg))",
                border: "1px solid color-mix(in oklch, #0A6B53 26%, transparent)",
                borderRadius: 999,
                padding: "2px 10px",
              }}
            >
              {roleLabel}
            </span>
          </div>

          {/* مؤشر الوردية المباشر في الرأس */}
          {canViewShift && <div>
            {shiftQ.isLoading ? <span>{ACTION_LABELS.loading}</span> : shiftQ.isError && !shift ? <ErrorState message={shiftQ.error.message} onRetry={() => void shiftQ.refetch()} /> : shift ? (
              <FinancialCellProvenanceHover data={(shift as any).provenance}>
                <div
                  className="cursor-pointer hover:opacity-90 transition-opacity"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 7,
                    padding: "6px 13px",
                    borderRadius: 999,
                    background: "var(--sem-pos-bg)",
                    border: "1px solid color-mix(in oklch, var(--sem-pos) 45%, transparent)",
                    color: "var(--sem-pos)",
                    fontSize: "0.75rem",
                    fontWeight: 800,
                    boxShadow: "0 2px 8px -2px color-mix(in oklch, var(--sem-pos) 25%, transparent)",
                  }}
                >
                  <span className="animate-pulse motion-reduce:animate-none" style={{ width: 7, height: 7, borderRadius: "50%", background: "var(--sem-pos)", display: "inline-block" }} />
                  <span>الوردية مفتوحة #{shift.id}</span>
                </div>
              </FinancialCellProvenanceHover>
            ) : (
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "6px 13px",
                  borderRadius: 999,
                  background: "var(--sem-warn-bg)",
                  border: "1px solid color-mix(in oklch, var(--sem-warn) 45%, transparent)",
                  color: "var(--sem-warn)",
                  fontSize: "0.75rem",
                  fontWeight: 800,
                }}
              >
                <Clock style={{ width: 13, height: 13 }} />
                <span>لا توجد وردية مفتوحة</span>
              </div>
            )}
          </div>}
        </div>

        {/* شريط تنبيه عاجل لطلبات المتجر الواردة */}
        {canViewStore && pendingStoreOrders > 0 && (
          <Link
            href="/store-admin?tab=orders"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              padding: "10px 16px",
              borderRadius: 14,
              background: "var(--sem-warn-bg)",
              border: "1px solid color-mix(in oklch, var(--sem-warn) 50%, transparent)",
              color: "var(--sem-warn)",
              textDecoration: "none",
              fontSize: "0.8125rem",
              fontWeight: 800,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <ShoppingBag style={{ width: 16, height: 16, flexShrink: 0 }} />
              <span>
                تنبيه: يوجد {pendingStoreOrders.toLocaleString("ar-IQ-u-nu-latn")} طلب متجر إلكتروني بحاجة للمتابعة والتجهيز
              </span>
            </div>
            <span style={{ fontSize: "0.75rem", textDecoration: "underline" }}>
              فتح شاشة التجهيز
            </span>
          </Link>
        )}

        {/* بطاقة المحطة الرئيسية بنمط macOS (Hero Station Card) */}
        <Link
          href={stationHref}
          className="group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0A6B53]/40 hover:-translate-y-0.5 hover:shadow-[0_18px_38px_-12px_rgba(10,107,83,0.22)] active:scale-[0.995]"
          style={{
            position: "relative",
            overflow: "hidden",
            display: "block",
            background:
              "linear-gradient(135deg, color-mix(in oklch, #0A6B53 10%, var(--dash-card-bg)) 0%, var(--dash-featured-bg) 55%, color-mix(in oklch, #C8940A 6%, var(--dash-card-bg)) 100%)",
            border: "1.5px solid color-mix(in oklch, #0A6B53 32%, var(--dash-featured-bd))",
            borderRadius: 20,
            padding: "clamp(18px, 2.2vw, 24px) clamp(18px, 2.5vw, 28px)",
            textDecoration: "none",
            boxShadow:
              "0 8px 24px -8px rgba(15, 23, 42, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.55)",
            transition: "transform 0.18s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.18s ease, border-color 0.18s ease",
          }}
        >
          <span
            aria-hidden
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              height: 3.5,
              background: "linear-gradient(90deg, #0A6B53 0%, #0E8A6B 65%, #C8940A 100%)",
            }}
          />
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 18, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 16, minWidth: 0 }}>
              <span
                aria-hidden
                className="grid size-16 shrink-0 place-items-center rounded-2xl border border-white/60 dark:border-white/10 bg-gradient-to-b from-background/95 to-muted/60 shadow-[0_8px_20px_-6px_rgba(10,107,83,0.22),inset_0_1px_0_rgba(255,255,255,0.85)] transition-transform duration-200 group-hover:scale-105"
              >
                <img
                  src={stationHeroIcon}
                  alt=""
                  aria-hidden
                  draggable={false}
                  style={{
                    width: 48,
                    height: 48,
                    objectFit: "contain",
                    filter: "drop-shadow(0 5px 10px rgba(15, 23, 42, 0.16))",
                  }}
                />
              </span>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 4 }}>
                  <span
                    style={{
                      fontSize: "0.6875rem",
                      fontWeight: 800,
                      color: "#0A6B53",
                      background: "color-mix(in oklch, #0A6B53 13%, var(--dash-card-bg))",
                      border: "1px solid color-mix(in oklch, #0A6B53 28%, transparent)",
                      borderRadius: 999,
                      padding: "2px 9px",
                    }}
                  >
                    {stationBadge}
                  </span>
                </div>
                <div style={{ fontSize: "clamp(19px, 2vw, 24px)", fontWeight: 900, color: T.text, letterSpacing: "-0.01em", lineHeight: 1.25 }}>
                  {stationTitle}
                </div>
                <div style={{ fontSize: "0.8125rem", color: T.sub, marginTop: 3, lineHeight: 1.5 }}>
                  {stationSubtitle}
                </div>
              </div>
            </div>

            <div style={{ alignSelf: "center" }}>
              <span
                className="transition-all duration-200 group-hover:brightness-105"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "10px 18px",
                  borderRadius: 12,
                  background: "#0A6B53",
                  color: "#FFFFFF",
                  fontSize: "0.8125rem",
                  fontWeight: 800,
                  boxShadow: "0 6px 16px -4px rgba(10, 107, 83, 0.42)",
                }}
              >
                <span>
                  {canViewShift && !shift ? "فتح وردية جديدة" : "دخول المحطة"}
                </span>
                <ArrowLeft aria-hidden style={{ width: 15, height: 15 }} />
              </span>
            </div>
          </div>
        </Link>

        {/* المجموعة 1: عمليات المنضدة والتسليم المباشر */}
        {counterTiles.length > 0 && (
          <TileGroup
            label="عمليات المنضدة والتسليم"
            tiles={counterTiles}
          />
        )}

        {/* المجموعة 2: قنوات وخدمة العملاء */}
        {channelTiles.length > 0 && (
          <TileGroup
            label="قنوات وخدمة العملاء"
            tiles={channelTiles}
          />
        )}

        {/* المجموعة 3: بقية إجراءات profile المصرح بها (المحطة الافتراضية ممثلة بالبطاقة الكبرى). */}
        <TileGroup
          label="مسارات العمل"
          tiles={profileTiles}
        />
      </div>
    </div>
  );
}
