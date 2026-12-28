import { lazyWithRetry as lazy } from "@/lib/lazyWithRetry";
import { type HubTab } from "@/components/PageTabs";
import { useLocation, useSearch } from "wouter";
import { useMemo, useState, useRef, useEffect, Suspense } from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { canSeeGate } from "@/lib/navVisibility";
import { cn } from "@/lib/utils";
import {
  HeartHandshake,
  TrendingUp,
  Megaphone,
  Wallet,
  LayoutDashboard,
  Star,
  CheckCircle2,
  Clock,
  User,
  Phone,
  MessageSquare,
  AlertCircle,
  Plus,
  Gift,
  RotateCcw,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { PageHeader, EmbeddedPageHeaderProvider } from "@/components/PageHeader";
import { FeedbackModal } from "@/components/crm/FeedbackModal";
import { CustomerDossierDrawer } from "@/components/crm/CustomerDossierDrawer";
import { InstantGiftModal } from "@/components/crm/InstantGiftModal";
import { openWhatsApp, buildGoogleReviewInviteWhatsAppMessage } from "@/lib/whatsapp";
import { notify } from "@/lib/notify";
import {
  FEEDBACK_CATEGORY_LABELS,
  ROOT_CAUSE_STATION_LABELS,
  ISSUE_STATUS_LABELS,
  type FeedbackCategory,
  type RootCauseStation,
  type IssueStatus,
} from "@shared/customerFeedback";
import { ACTION_LABELS } from "@shared/actionLabels";

const CrmOverview = lazy(() => import("@/pages/CrmOverview"));
const Customers = lazy(() => import("@/pages/Customers"));
const CustomerNotes = lazy(() => import("@/pages/CustomerNotes"));
const Inbox = lazy(() => import("@/pages/Inbox"));
const ContactsBank = lazy(() => import("@/pages/ContactsBank"));
const Quotations = lazy(() => import("@/pages/Quotations"));
const Campaigns = lazy(() => import("@/pages/Campaigns"));
const WaBroadcasts = lazy(() => import("@/pages/WaBroadcasts"));
const Offers = lazy(() => import("@/pages/Offers"));
const Coupons = lazy(() => import("@/pages/Coupons"));
const ARReminders = lazy(() => import("@/pages/ARReminders"));
const CustomerStatement = lazy(() => import("@/pages/CustomerStatement"));
const ARAging = lazy(() => import("@/pages/ARAging"));
const InstallmentPlans = lazy(() => import("@/pages/InstallmentPlans"));
const ContractPrices = lazy(() => import("@/pages/ContractPrices"));
const SalesPipeline = lazy(() => import("@/pages/SalesPipeline"));

const PRINTING_STATIONS: Array<{
  id: string;
  label: string;
  stations: readonly string[];
}> = [
  { id: "ALL", label: "كافة المحطات", stations: [] },
  { id: "PREPRESS", label: "ما قبل الطباعة والتصميم", stations: ["DESIGN"] },
  { id: "PRINTING", label: "الطباعة", stations: ["PRINTING"] },
  { id: "BINDING_LAMINATION", label: "التجليد والسلفنة", stations: ["LAMINATION", "CUTTING"] },
  { id: "DELIVERY", label: "الشحن والتسليم", stations: ["DELIVERY"] },
  { id: "OTHER", label: "أخرى واستقبال", stations: ["RECEPTION", "OTHER"] },
];

function getStationBadgeInfo(station: string | null | undefined): { label: string; className: string } {
  if (!station) return { label: "محطة غير محددة", className: "bg-muted text-muted-foreground" };
  if (station === "DESIGN") {
    return {
      label: "ما قبل الطباعة والتصميم",
      className: "bg-primary/10 text-primary border border-primary/20",
    };
  }
  if (station === "PRINTING") {
    return {
      label: "الطباعة",
      className: "bg-[var(--sem-info-bg)] text-[var(--sem-info)] border border-[var(--sem-info)]/20",
    };
  }
  if (station === "LAMINATION" || station === "CUTTING") {
    return {
      label: "التجليد والسلفنة",
      className: "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] border border-[var(--sem-warn)]/20",
    };
  }
  if (station === "DELIVERY") {
    return {
      label: "الشحن والتسليم",
      className: "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] border border-[var(--sem-pos)]/20",
    };
  }
  return {
    label: ROOT_CAUSE_STATION_LABELS[station as RootCauseStation] ?? station,
    className: "bg-accent text-muted-foreground",
  };
}

/**
 * مكون استعراض وإدارة الشكاوى ورضا الزبائن في جناح خدمة ورعاية الزبائن.
 */
function CustomerComplaintsView() {
  const [statusFilter, setStatusFilter] = useState<string>("ALL");
  const [stationFilter, setStationFilter] = useState<string>("ALL");
  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);
  const [editingFeedback, setEditingFeedback] = useState<any>(null);
  const [dossierCustomerId, setDossierCustomerId] = useState<number | null>(null);
  const [giftCustomer, setGiftCustomer] = useState<{
    customerId: number;
    customerName: string;
    feedbackId?: number;
  } | null>(null);

  const me = trpc.auth.me.useQuery();
  const role = me.data?.isOwner ? "admin" : me.data?.role;
  const permsOverride = (me.data?.isOwner ? null : me.data?.permissionsOverride ?? null) as
    | import("@shared/permissions").PermissionMap
    | null;
  const operationPolicy =
    me.data?.operationPolicyEnabled && !me.data.isOwner
      ? me.data.resolvedOperationPolicy
      : null;
  const canManageComplaints = canSeeGate(
    {
      roles: ["cashier", "manager", "sales_rep", "print_operator"],
      module: "crm",
      level: "FULL",
    },
    role,
    permsOverride,
    operationPolicy,
  );

  const feedbackQuery = trpc.customers.feedbackList.useQuery({ limit: 100 });
  const markGoogleInviteMut = trpc.customers.markGoogleReviewInviteSent.useMutation();
  const items = feedbackQuery.data ?? [];

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      if (statusFilter !== "ALL" && item.issueStatus !== statusFilter) {
        return false;
      }
      if (stationFilter !== "ALL") {
        const conf = PRINTING_STATIONS.find((s) => s.id === stationFilter);
        if (conf && conf.stations.length > 0) {
          if (
            !item.rootCauseStation ||
            !conf.stations.includes(item.rootCauseStation)
          ) {
            return false;
          }
        }
      }
      return true;
    });
  }, [items, statusFilter, stationFilter]);

  const metrics = useMemo(() => {
    if (items.length === 0) {
      return { total: 0, avgRating: "0.0", openCount: 0, resolvedCount: 0 };
    }
    const total = items.length;
    const sumRating = items.reduce((acc, curr) => acc + (curr.rating || 0), 0);
    const avgRating = (sumRating / total).toFixed(1);
    const openCount = items.filter(
      (i) => i.issueStatus === "NEW" || i.issueStatus === "IN_PROGRESS",
    ).length;
    const resolvedCount = items.filter(
      (i) => i.issueStatus === "RESOLVED" || i.issueStatus === "CLOSED",
    ).length;
    return { total, avgRating, openCount, resolvedCount };
  }, [items]);

  function handleSendGoogleReviewInvite(item: (typeof items)[number]) {
    if (!item.customerPhone) {
      notify.warn("لا يوجد رقم هاتف مسجل لهذا الزبون لارسال دعوة التقييم عبر واتساب");
      return;
    }
    const message = buildGoogleReviewInviteWhatsAppMessage({
      customerName: item.customerName || `زبون #${item.customerId}`,
    });
    openWhatsApp(item.customerPhone, message);
    markGoogleInviteMut.mutate(
      { customerId: item.customerId, feedbackId: item.id },
      {
        onSuccess: () => {
          notify.ok("تم فتح المحادثة وتسجيل ارسال دعوة التقييم بنجاح");
          feedbackQuery.refetch();
        },
      },
    );
  }

  return (
    <div className="mx-auto w-full min-w-0 max-w-7xl space-y-2.5 pb-4">
      <PageHeader
        embedded
        title="الشكاوى ومستوى رضا الزبائن"
        actions={
          canManageComplaints ? (
            <Button
              type="button"
              onClick={() => {
                setEditingFeedback(null);
                setFeedbackModalOpen(true);
              }}
              className="flex items-center gap-2"
            >
              <Plus className="size-4" aria-hidden />
              <span>تسجيل تقييم أو شكوى</span>
            </Button>
          ) : undefined
        }
      />

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl border border-border/80 bg-muted/20 px-3.5 py-2 text-xs">
        <div className="flex items-center gap-1.5">
          <Star className="size-3.5 fill-current text-primary" aria-hidden />
          <span className="text-muted-foreground">متوسط التقييم العام:</span>
          <span className="font-extrabold tabular-nums">
            {metrics.total > 0 ? `${metrics.avgRating} / 5` : "بلا تقييمات بعد"}
          </span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5">
          <MessageSquare className="size-3.5 text-primary" aria-hidden />
          <span className="text-muted-foreground">إجمالي التقييمات والشكاوى:</span>
          <span className="font-extrabold tabular-nums">{metrics.total}</span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5">
          <Clock className="size-3.5 text-[var(--sem-warn)]" aria-hidden />
          <span className="text-muted-foreground">شكاوى قيد المتابعة:</span>
          <span className="font-extrabold tabular-nums text-[var(--sem-warn)]">{metrics.openCount}</span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5">
          <CheckCircle2 className="size-3.5 text-[var(--sem-pos)]" aria-hidden />
          <span className="text-muted-foreground">شكاوى تم حلها بنجاح:</span>
          <span className="font-extrabold tabular-nums text-[var(--sem-pos)]">{metrics.resolvedCount}</span>
        </div>
      </div>

      {/* شريط الفلاتر: فلاتر محطات الطباعة وفلاتر حالات الشكاوى */}
      <Card className="border-border/70 shadow-xs">
        <CardContent className="space-y-3 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2.5">
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-muted-foreground">محطة الطباعة والعمل:</span>
              <div
                role="tablist"
                aria-label="محطة الطباعة والعمل"
                onKeyDown={(e) => {
                  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                  const idx = PRINTING_STATIONS.findIndex((s) => s.id === stationFilter);
                  if (idx < 0 || PRINTING_STATIONS.length < 2) return;
                  e.preventDefault();
                  const delta = e.key === "ArrowLeft" ? 1 : -1;
                  const nextIdx = (idx + delta + PRINTING_STATIONS.length) % PRINTING_STATIONS.length;
                  const next = PRINTING_STATIONS[nextIdx];
                  if (next) {
                    setStationFilter(next.id);
                    const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                    tabs[nextIdx]?.focus();
                  }
                }}
                className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                {PRINTING_STATIONS.map((station) => {
                  const isActive = stationFilter === station.id;
                  return (
                    <button
                      key={station.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => setStationFilter(station.id)}
                      onFocus={(e) =>
                        e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })
                      }
                      className={cn(
                        "inline-flex h-7 shrink-0 cursor-pointer select-none items-center whitespace-nowrap rounded-lg border px-2.5 text-xs font-bold transition-all duration-150 outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]",
                        isActive
                          ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                          : "border-transparent text-muted-foreground hover:bg-background/60 hover:text-foreground",
                      )}
                    >
                      {station.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-muted-foreground">حالة الشكوى:</span>
              <div
                role="tablist"
                aria-label="حالة الشكوى"
                onKeyDown={(e) => {
                  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                  const order = ["ALL", "NEW", "IN_PROGRESS", "RESOLVED", "CLOSED"] as const;
                  const idx = order.indexOf(statusFilter as (typeof order)[number]);
                  if (idx < 0) return;
                  e.preventDefault();
                  const delta = e.key === "ArrowLeft" ? 1 : -1;
                  const nextIdx = (idx + delta + order.length) % order.length;
                  setStatusFilter(order[nextIdx]!);
                  const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                  tabs[nextIdx]?.focus();
                }}
                className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                {[
                  { id: "ALL", label: "كافة الحالات" },
                  { id: "NEW", label: "جديدة" },
                  { id: "IN_PROGRESS", label: "قيد المعالجة" },
                  { id: "RESOLVED", label: "تم الحل والتعويض" },
                  { id: "CLOSED", label: "مغلقة" },
                ].map((status) => {
                  const isActive = statusFilter === status.id;
                  return (
                    <button
                      key={status.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => setStatusFilter(status.id)}
                      onFocus={(e) =>
                        e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })
                      }
                      className={cn(
                        "inline-flex h-7 shrink-0 cursor-pointer select-none items-center whitespace-nowrap rounded-lg border px-2.5 text-xs font-bold transition-all duration-150 outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]",
                        isActive
                          ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                          : "border-transparent text-muted-foreground hover:bg-background/60 hover:text-foreground",
                      )}
                    >
                      {status.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="text-xs text-muted-foreground">
              عدد السجلات المعروضة: {filteredItems.length}
            </div>
          </div>
        </CardContent>
      </Card>

      {feedbackQuery.isLoading ? (
        <div className="p-12 text-center text-sm text-muted-foreground">
          جارٍ تحميل سجلات الشكاوى والتقييمات...
        </div>
      ) : feedbackQuery.isError ? (
        <Card className="rounded-xl border border-destructive/30 bg-destructive/5 p-8 text-center">
          <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-destructive/10 text-destructive mb-3">
            <AlertCircle className="size-6" aria-hidden />
          </div>
          <div className="text-sm font-semibold text-destructive">تعذّر جلب سجلات الشكاوى والتقييمات</div>
          <p className="text-xs text-muted-foreground mt-1 max-w-md mx-auto">
            حدث خطأ أثناء الاتصال بالخادم. يرجى إعادة المحاولة للتأكد من عدم وجود شكاوى مفتوحة بحاجة لمتابعة.
          </p>
          <div className="mt-4 flex justify-center">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => feedbackQuery.refetch()}
              className="gap-1.5"
            >
              <RotateCcw className="size-3.5" aria-hidden /> إعادة المحاولة
            </Button>
          </div>
        </Card>
      ) : filteredItems.length === 0 ? (
        <Card className="rounded-xl border border-dashed p-10 text-center">
          <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground mb-3">
            <CheckCircle2 className="size-6" aria-hidden />
          </div>
          <div className="text-sm font-semibold">لا توجد شكاوى أو تقييمات مطابقة</div>
          <p className="text-xs text-muted-foreground mt-1">
            كافة تعاملات الزبائن مستقرة أو لم يتم تسجيل ملاحظات في هذا التصنيف.
          </p>
        </Card>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {filteredItems.map((item) => {
            const categoryLabel =
              FEEDBACK_CATEGORY_LABELS[item.category as FeedbackCategory] ?? item.category;
            const stationBadge = getStationBadgeInfo(item.rootCauseStation);
            const statusLabel =
              ISSUE_STATUS_LABELS[item.issueStatus as IssueStatus] ?? item.issueStatus;
            const isSatisfied = item.rating >= 4;

            return (
              <Card key={item.id} className="rounded-xl border border-border/80 shadow-xs transition hover:border-primary/40 flex flex-col justify-between">
                <CardContent className="p-4 space-y-3 flex-1 flex flex-col justify-between">
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div role="img" aria-label={`التقييم ${item.rating} من 5`} className="flex items-center gap-1">
                        {Array.from({ length: 5 }).map((_, i) => (
                          <Star
                            key={i}
                            className={cn(
                              "size-3.5",
                              i < item.rating
                                ? "fill-primary text-primary"
                                : "text-muted-foreground/50",
                            )}
                            aria-hidden
                          />
                        ))}
                      </div>
                      <Badge
                        variant={
                          item.issueStatus === "NEW"
                            ? "destructive"
                            : item.issueStatus === "IN_PROGRESS"
                              ? "secondary"
                              : "outline"
                        }
                        className="text-2xs"
                      >
                        {statusLabel}
                      </Badge>
                    </div>

                    <div>
                      <div className="font-semibold text-sm truncate">
                        {item.customerName || `زبون #${item.customerId}`}
                        {item.workOrderNumber ? ` • أمر شغل #${item.workOrderNumber}` : ""}
                      </div>
                      {item.customerPhone && (
                        <div className="text-xs text-muted-foreground font-mono text-right" dir="ltr">
                          {item.customerPhone}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap gap-1.5 text-2xs">
                      <span className="rounded-md bg-accent px-2 py-0.5 text-muted-foreground">
                        {categoryLabel}
                      </span>
                      <span className={cn("rounded-md px-2 py-0.5 font-medium", stationBadge.className)}>
                        {stationBadge.label}
                      </span>
                    </div>

                    {item.comment && (
                      <p className="text-xs text-muted-foreground line-clamp-2 bg-muted/40 p-2 rounded-lg">
                        {item.comment}
                      </p>
                    )}

                    {/* شارات إضافية: كوبون الترضية أو دعوة تقييم خرائط Google */}
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {item.giftCouponCode && (
                        <Badge variant="outline" className="text-2xs text-[var(--sem-warn)] border-[var(--sem-warn)]/30 gap-1 bg-[var(--sem-warn-bg)]">
                          <Gift className="size-3" aria-hidden />
                          <span>كوبون ترضية: #{item.giftCouponCode}</span>
                        </Badge>
                      )}
                      {item.googleReviewInviteSent && (
                        <Badge variant="outline" className="text-2xs text-[var(--sem-pos)] border-[var(--sem-pos)]/30 gap-1 bg-[var(--sem-pos-bg)]">
                          <CheckCircle2 className="size-3" aria-hidden />
                          <span>تم إرسال دعوة Google</span>
                        </Badge>
                      )}
                    </div>
                  </div>

                  {/* الإجراءات التشغيلية المباشرة */}
                  <div className="flex flex-wrap items-center justify-between gap-1 border-t border-border/60 pt-2.5 mt-3">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setDossierCustomerId(item.customerId)}
                      className="h-8 text-xs text-primary"
                    >
                      <User className="size-3.5 me-1" aria-hidden />
                      <span>ملف الزبون</span>
                    </Button>

                    {canManageComplaints && (
                      <div className="flex flex-wrap items-center gap-1">
                        {item.customerPhone && !isSatisfied && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              openWhatsApp(
                                item.customerPhone!,
                                `مرحباً ${item.customerName || "عميلنا العزيز"}، نتابع معكم ملاحظتكم الأخيرة لضمان رضاكم التام.`,
                              )
                            }
                            className="h-8 text-xs gap-1"
                            title="تواصل عبر واتساب لمتابعة الشكوى"
                          >
                            <Phone className="size-3.5" aria-hidden />
                            <span>واتساب</span>
                          </Button>
                        )}
                        {/* إجراء سريع: دعوة Google للزبون الراضي */}
                        {isSatisfied && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => handleSendGoogleReviewInvite(item)}
                            className="h-8 text-xs gap-1 border-[var(--sem-pos)]/40 text-[var(--sem-pos)] hover:bg-accent"
                            title="إرسال دعوة تقييم Google عبر واتساب"
                          >
                            <MessageSquare className="size-3.5" aria-hidden />
                            <span>دعوة Google</span>
                          </Button>
                        )}

                        {/* إجراء سريع: كوبون ترضية فوري في حالات الشكاوى أو التقييم المنخفض */}
                        {!isSatisfied && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setGiftCustomer({
                                customerId: item.customerId,
                                customerName: item.customerName || `زبون #${item.customerId}`,
                                feedbackId: item.id,
                              });
                            }}
                            className="h-8 text-xs gap-1 border-[var(--sem-warn)]/40 text-[var(--sem-warn)] hover:bg-accent"
                            title="إصدار قسيمة هدية فورية للترضية"
                          >
                            <Gift className="size-3.5" aria-hidden />
                            <span>{item.giftCouponCode ? "قسيمة إضافية" : "إهداء كوبون"}</span>
                          </Button>
                        )}

                        {/* متابعة أو تحديث حالة الشكوى */}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setEditingFeedback(item);
                            setFeedbackModalOpen(true);
                          }}
                          className="h-8 text-xs text-muted-foreground hover:text-foreground"
                          title="معالجة وتحديث حالة الشكوى"
                        >
                          <Clock className="size-3.5 me-1" aria-hidden />
                          <span>معالجة</span>
                        </Button>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <FeedbackModal
        open={feedbackModalOpen}
        onClose={() => {
          setFeedbackModalOpen(false);
          setEditingFeedback(null);
        }}
        customerId={editingFeedback?.customerId ?? null}
        customerName={editingFeedback ? (editingFeedback.customerName || `زبون #${editingFeedback.customerId}`) : undefined}
        existingFeedback={
          editingFeedback
            ? {
                id: editingFeedback.id,
                rating: editingFeedback.rating,
                category: editingFeedback.category,
                comment: editingFeedback.comment,
                issueStatus: editingFeedback.issueStatus,
                rootCauseStation: editingFeedback.rootCauseStation,
                resolutionAction: editingFeedback.resolutionAction,
              }
            : null
        }
        onSuccess={() => {
          feedbackQuery.refetch();
          setFeedbackModalOpen(false);
          setEditingFeedback(null);
        }}
      />

      {giftCustomer && (
        <InstantGiftModal
          open={Boolean(giftCustomer)}
          onClose={() => setGiftCustomer(null)}
          customerId={giftCustomer.customerId}
          customerName={giftCustomer.customerName}
          feedbackId={giftCustomer.feedbackId}
          onSuccess={() => {
            feedbackQuery.refetch();
          }}
        />
      )}

      {dossierCustomerId && (
        <CustomerDossierDrawer
          customerId={dossierCustomerId}
          open={Boolean(dossierCustomerId)}
          onClose={() => setDossierCustomerId(null)}
        />
      )}
    </div>
  );
}

// مرآة reportViewerProcedure: الدور خارج القائمة يحتاج منح reports صريحاً، لا قالباً افتراضياً.
const REPORT_VIEWER_GATE: NonNullable<HubTab["gate"]> = {
  roles: ["manager", "accountant", "auditor"],
  module: "reports",
  level: "READ",
};

// 1. جناح خدمة ورعاية الزبائن (Care)
const CARE_TABS: HubTab[] = [
  { value: "customers", label: "قائمة الزبائن", gate: { module: "crm", level: "READ" }, Component: Customers },
  { value: "complaints", label: "الشكاوى ورضا الزبائن", gate: { module: "crm", level: "READ" }, Component: CustomerComplaintsView },
  { value: "followups", label: "الملاحظات والمتابعات", gate: { module: "crm", level: "READ" }, Component: CustomerNotes },
  { value: "contacts", label: "دليل أرقام وهواتف الزبائن", gate: { module: "crm", level: "READ" }, Component: ContactsBank },
  { value: "inbox", label: "التواصل والوارد", gate: { module: "channels", level: "READ" }, Component: Inbox },
];

// 2. جناح المبيعات وعروض الأسعار (Sales)
const SALES_TABS: HubTab[] = [
  { value: "quotations", label: "عروض الأسعار والمقايسات", gate: { module: "sales", level: "READ" }, Component: Quotations },
  { value: "pipeline", label: "متابعة الصفقات والطلبات", gate: { module: "crm", level: "READ" }, Component: SalesPipeline },
  { value: "contracts", label: "أسعار خاصة وعقود الشركات", gate: { managerOnly: true }, Component: ContractPrices },
];

// 3. جناح التسويق والكوبونات والولاء (Marketing)
const MARKETING_TABS: HubTab[] = [
  { value: "campaigns", label: "الحملات الإعلانية", gate: { module: "campaigns", level: "READ" }, Component: Campaigns },
  { value: "broadcasts", label: "رسائل الواتساب الجماعية", gate: { module: "campaigns", level: "READ" }, Component: WaBroadcasts },
  { value: "offers", label: "العروض والتخفيضات", gate: { module: "campaigns", level: "READ" }, Component: Offers },
  { value: "coupons", label: "الكوبونات وقسائم الهدايا", gate: { module: "campaigns", level: "READ" }, Component: Coupons },
];

// 4. جناح الحسابات والديون والتحصيل (Finance)
const FINANCE_TABS: HubTab[] = [
  { value: "statement", label: "كشف حساب الزبون", gate: REPORT_VIEWER_GATE, Component: CustomerStatement },
  { value: "collections", label: "تذكيرات سداد الديون", gate: { module: "collections", level: "FULL" }, Component: ARReminders },
  { value: "aging", label: "متابعة الديون المتأخرة", gate: REPORT_VIEWER_GATE, Component: ARAging },
  { value: "installments", label: "الأقساط الشهرية", gate: { module: "treasury", level: "READ" }, Component: InstallmentPlans },
];

// 5. لوحة المتابعة العامة (Overview)
const OVERVIEW_TABS: HubTab[] = [
  { value: "overview", label: "لوحة المتابعة العامة", gate: { module: "campaigns", level: "READ" }, Component: CrmOverview },
];

// المصفوفة الكلية لحفظ عقود الاختبارات والرجوع
const TABS: HubTab[] = [
  ...OVERVIEW_TABS,
  ...CARE_TABS,
  ...SALES_TABS,
  ...MARKETING_TABS,
  ...FINANCE_TABS,
];

export type CrmWingId = "care" | "sales" | "marketing" | "finance" | "overview";

const WING_CONFIGS: readonly {
  id: CrmWingId;
  label: string;
  defaultTab: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: "care", label: "خدمة ورعاية الزبائن", defaultTab: "customers", icon: HeartHandshake },
  { id: "sales", label: "المبيعات وعروض الأسعار", defaultTab: "quotations", icon: TrendingUp },
  { id: "marketing", label: "التسويق والكوبونات والولاء", defaultTab: "campaigns", icon: Megaphone },
  { id: "finance", label: "الحسابات والديون والتحصيل", defaultTab: "statement", icon: Wallet },
  { id: "overview", label: "نظرة عامة", defaultTab: "overview", icon: LayoutDashboard },
] as const;

const TAB_TO_WING: Record<string, CrmWingId> = {
  customers: "care",
  complaints: "care",
  followups: "care",
  contacts: "care",
  inbox: "care",
  quotations: "sales",
  pipeline: "sales",
  contracts: "sales",
  campaigns: "marketing",
  broadcasts: "marketing",
  offers: "marketing",
  coupons: "marketing",
  statement: "finance",
  collections: "finance",
  aging: "finance",
  installments: "finance",
  overview: "overview",
};

function TabFallback() {
  return <div className="p-10 text-center text-muted-foreground">{ACTION_LABELS.loading}</div>;
}

const tabClass = cn(
  "inline-flex h-7.5 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-lg border border-transparent px-3",
  "text-xs font-bold whitespace-nowrap outline-none transition-all duration-150 ease-out",
  "text-muted-foreground hover:bg-background/60 hover:text-foreground",
  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
  "active:scale-[0.98]",
  "data-[state=active]:border-border/80 data-[state=active]:bg-[var(--macos-pill-bg,var(--card))] data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:shadow-[var(--macos-pill-shadow)] dark:data-[state=active]:border-[#2a3850]",
);

function CrmWingTabs({
  tabs,
  ariaLabel,
  activeWing,
  activeWingLabel,
  currentTab,
  onSelectWing,
  onSelectTab,
}: {
  tabs: HubTab[];
  ariaLabel?: string;
  activeWing: CrmWingId;
  activeWingLabel: string;
  currentTab: string | null;
  onSelectWing: (wing: CrmWingId) => void;
  onSelectTab: (tab: string) => void;
}) {
  const me = trpc.auth.me.useQuery();
  const role = me.data?.isOwner ? "admin" : me.data?.role;
  const permsOverride = (me.data?.isOwner ? null : me.data?.permissionsOverride ?? null) as
    | import("@shared/permissions").PermissionMap
    | null;
  const operationPolicy =
    me.data?.operationPolicyEnabled && !me.data.isOwner
      ? me.data.resolvedOperationPolicy
      : null;
  const canSeeOverview = OVERVIEW_TABS.some((t) =>
    canSeeGate(t.gate, role, permsOverride, operationPolicy),
  );
  const canSeeCare = CARE_TABS.some((t) =>
    canSeeGate(t.gate, role, permsOverride, operationPolicy),
  );

  const visible = tabs.filter((t) =>
    canSeeGate(t.gate, role, permsOverride, operationPolicy),
  );
  const active = visible.find((t) => t.value === currentTab) ?? visible[0];
  const activeTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      activeTriggerRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active?.value]);

  if (visible.length === 0) {
    return (
      <Card className="mx-auto max-w-2xl rounded-2xl border border-dashed border-border/80 bg-card/60 p-8 text-center shadow-xs">
        <CardContent className="flex flex-col items-center gap-4 p-0">
          <div className="flex size-14 items-center justify-center rounded-2xl bg-muted text-muted-foreground shadow-xs">
            <AlertCircle className="size-7" aria-hidden />
          </div>
          <div className="space-y-1.5">
            <h3 className="text-base font-bold text-foreground">
              لا تتوفر صلاحيات لعرض هذا القسم
            </h3>
            <p className="max-w-md text-xs sm:text-sm text-muted-foreground leading-relaxed">
              يتطلب قسم «{activeWingLabel}» صلاحيات وصول غير مفعّلة لحسابك الحالي. يمكنك الانتقال إلى الأقسام المتاحة أو العودة للوحة المتابعة.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
            {canSeeCare && (
              <Button
                type="button"
                variant="default"
                onClick={() => onSelectWing("care")}
                className="flex items-center gap-2 text-xs"
              >
                <HeartHandshake className="size-3.5" aria-hidden />
                <span>خدمة ورعاية الزبائن</span>
              </Button>
            )}
            {canSeeOverview && (
              <Button
                type="button"
                variant="outline"
                onClick={() => onSelectWing("overview")}
                className="flex items-center gap-2 text-xs"
              >
                <LayoutDashboard className="size-3.5" aria-hidden />
                <span>لوحة المتابعة</span>
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <TabsPrimitive.Root
      value={active.value}
      onValueChange={onSelectTab}
      dir="rtl"
      className="min-w-0 max-w-full space-y-2 overflow-x-clip"
    >
      <div className="mx-auto w-full min-w-0 max-w-7xl px-2 sm:px-4">
        <TabsPrimitive.List
          aria-label={ariaLabel}
          className="inline-flex min-w-0 max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg scroll-px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {visible.map((t) => (
            <TabsPrimitive.Trigger
              key={t.value}
              ref={t.value === active.value ? activeTriggerRef : undefined}
              value={t.value}
              className={tabClass}
            >
              {t.label}
            </TabsPrimitive.Trigger>
          ))}
        </TabsPrimitive.List>
      </div>
      <EmbeddedPageHeaderProvider>
        {visible.map((t) => {
          const Active = t.Component;
          return (
            <TabsPrimitive.Content key={t.value} value={t.value} className="outline-none">
              <Suspense fallback={<TabFallback />}>
                <Active />
              </Suspense>
            </TabsPrimitive.Content>
          );
        })}
      </EmbeddedPageHeaderProvider>
    </TabsPrimitive.Root>
  );
}

export default function CrmHub() {
  const [loc, navigate] = useLocation();
  const search = useSearch();
  const me = trpc.auth.me.useQuery();
  const role = me.data?.isOwner ? "admin" : me.data?.role;
  const permsOverride = (me.data?.isOwner ? null : me.data?.permissionsOverride ?? null) as
    | import("@shared/permissions").PermissionMap
    | null;
  const operationPolicy =
    me.data?.operationPolicyEnabled && !me.data.isOwner
      ? me.data.resolvedOperationPolicy
      : null;

  const wingTabsFor = (wingId: CrmWingId): HubTab[] => {
    switch (wingId) {
      case "care":
        return CARE_TABS;
      case "sales":
        return SALES_TABS;
      case "marketing":
        return MARKETING_TABS;
      case "finance":
        return FINANCE_TABS;
      default:
        return OVERVIEW_TABS;
    }
  };

  const visibleWingConfigs = useMemo(() => {
    if (!me.data) return WING_CONFIGS;
    const filtered = WING_CONFIGS.filter((w) =>
      wingTabsFor(w.id).some((t) =>
        canSeeGate(t.gate, role, permsOverride, operationPolicy),
      ),
    );
    return filtered.length > 0 ? filtered : WING_CONFIGS;
  }, [me.data, role, permsOverride, operationPolicy]);

  const canSeeOverview = useMemo(
    () =>
      Boolean(me.data) &&
      OVERVIEW_TABS.some((t) =>
        canSeeGate(t.gate, role, permsOverride, operationPolicy),
      ),
    [me.data, role, permsOverride, operationPolicy],
  );

  const canSeeCare = useMemo(
    () =>
      !me.data ||
      CARE_TABS.some((t) =>
        canSeeGate(t.gate, role, permsOverride, operationPolicy),
      ),
    [me.data, role, permsOverride, operationPolicy],
  );

  const queryParams = useMemo(() => new URLSearchParams(search), [search]);
  const rawWing = queryParams.get("wing") as CrmWingId | null;
  const rawTab = queryParams.get("tab");

  // حل الجناح التلقائي: عند فتح /crm بدون ?tab= أو ?wing= يُفتح جناح الرعاية وجدول الزبائن مباشرةً
  const activeWing: CrmWingId = useMemo(() => {
    if (rawTab && TAB_TO_WING[rawTab]) {
      return TAB_TO_WING[rawTab];
    }
    if (rawWing && (WING_CONFIGS.some((w) => w.id === rawWing))) {
      return rawWing;
    }
    if (me.data && !canSeeCare) {
      return visibleWingConfigs[0]?.id ?? "care";
    }
    return "care";
  }, [rawWing, rawTab, me.data, canSeeCare, visibleWingConfigs]);

  const activeWingConfig =
    WING_CONFIGS.find((w) => w.id === activeWing) ?? WING_CONFIGS[0];

  const handleSelectWing = (wingId: CrmWingId) => {
    const cur = new URLSearchParams(search);
    const params = new URLSearchParams();
    params.set("wing", wingId);
    const targetConfig = WING_CONFIGS.find((w) => w.id === wingId);
    if (wingId !== "overview" && targetConfig) {
      params.set("tab", targetConfig.defaultTab);
    }
    const branchId = cur.get("branchId");
    const branch = cur.get("branch");
    if (branchId && Number(branchId) > 0) params.set("branchId", branchId);
    if (branch && Number(branch) > 0) params.set("branch", branch);
    const qs = params.toString();
    navigate(qs ? `${loc}?${qs}` : loc);
  };

  const handleSelectTab = (tabValue: string) => {
    const cur = new URLSearchParams(search);
    const params = new URLSearchParams();
    params.set("wing", activeWing);
    params.set("tab", tabValue);
    const branchId = cur.get("branchId");
    const branch = cur.get("branch");
    if (branchId && Number(branchId) > 0) params.set("branchId", branchId);
    if (branch && Number(branch) > 0) params.set("branch", branch);
    const qs = params.toString();
    navigate(qs ? `${loc}?${qs}` : loc);
  };

  const activeWingTabs = useMemo(() => wingTabsFor(activeWing), [activeWing]);

  return (
    <div className="space-y-2">
      {/* المستوى الأول: مبدل الأجنحة الوظيفية الأربعة + لوحة المتابعة */}
      <div className="mx-auto w-full min-w-0 max-w-7xl px-2 sm:px-4">
        <div
          role="tablist"
          aria-label="أجنحة إدارة العملاء والعمليات"
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            const idx = visibleWingConfigs.findIndex((w) => w.id === activeWing);
            if (idx < 0 || visibleWingConfigs.length < 2) return;
            e.preventDefault();
            const delta = e.key === "ArrowLeft" ? 1 : -1;
            const nextIdx = (idx + delta + visibleWingConfigs.length) % visibleWingConfigs.length;
            const next = visibleWingConfigs[nextIdx];
            if (next) {
              handleSelectWing(next.id);
              const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
              tabs[nextIdx]?.focus();
            }
          }}
          className="flex flex-nowrap items-center gap-1 overflow-x-auto scrollbar-none rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {visibleWingConfigs.map((wing) => {
            const WingIcon = wing.icon;
            const isSelected = activeWing === wing.id;
            return (
              <button
                key={wing.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => handleSelectWing(wing.id)}
                onFocus={(e) =>
                  e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })
                }
                className={cn(
                  "inline-flex h-8 flex-1 shrink-0 min-w-[115px] sm:min-w-[130px] items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 text-xs font-bold transition-all duration-150 select-none cursor-pointer outline-none",
                  isSelected
                    ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                    : "border-transparent bg-transparent text-muted-foreground hover:text-foreground",
                  "focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]",
                )}
              >
                <WingIcon className="size-3.5 shrink-0" aria-hidden />
                <span className="truncate">{wing.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* المستوى الثاني: التبويبات المتخصصة الحصرية للجناح المختار */}
      {activeWing === "overview" ? (
        me.isLoading ? (
          <TabFallback />
        ) : canSeeOverview ? (
          <EmbeddedPageHeaderProvider>
            <CrmOverview />
          </EmbeddedPageHeaderProvider>
        ) : (
          <CrmWingTabs
            key="overview-denied"
            tabs={OVERVIEW_TABS}
            ariaLabel={`أقسام ${activeWingConfig.label}`}
            activeWing={activeWing}
            activeWingLabel={activeWingConfig.label}
            currentTab={rawTab}
            onSelectWing={handleSelectWing}
            onSelectTab={handleSelectTab}
          />
        )
      ) : (
        <CrmWingTabs
          key={activeWing}
          tabs={activeWingTabs}
          ariaLabel={`أقسام ${activeWingConfig.label}`}
          activeWing={activeWing}
          activeWingLabel={activeWingConfig.label}
          currentTab={rawTab}
          onSelectWing={handleSelectWing}
          onSelectTab={handleSelectTab}
        />
      )}
    </div>
  );
}
