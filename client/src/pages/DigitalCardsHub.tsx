import { lazyWithRetry as lazy } from "@/lib/lazyWithRetry";
import { PageTabs, type HubTab } from "@/components/PageTabs";
import { DigitalQuickIssuanceDialog } from "@/components/digitalCards/DigitalQuickIssuanceDialog";
import { Button } from "@/components/ui/button";
import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
import { trpc } from "@/lib/trpc";
import { canIssueDigitalGiftOrExpense } from "@shared/permissions";
import { Plus } from "lucide-react";
import { useState } from "react";

const DigitalDashboard = lazy(() => import("@/pages/digitalCards/DigitalDashboard"));
const DigitalOfferings = lazy(() => import("@/pages/digitalCards/DigitalOfferings"));
const DigitalPricing = lazy(() => import("@/pages/digitalCards/DigitalPricing"));
const DigitalProviders = lazy(() => import("@/pages/digitalCards/DigitalProviders"));
const DigitalReview = lazy(() => import("@/pages/digitalCards/DigitalReview"));
const DigitalSubscriptionsLog = lazy(() => import("@/pages/digitalCards/DigitalSubscriptionsLog"));
const DigitalWallets = lazy(() => import("@/pages/digitalCards/DigitalWallets"));

// Each tab summarizes its own operations; action controls still check their exact path.
const TABS: HubTab[] = [
  { value: "dashboard", label: "ملخص التشغيل", Component: DigitalDashboard },
  // التسعير ثانياً: هو العمل اليوميّ المتكرّر، وما بعده تعريفٌ يُضبط مرّة.
  { value: "pricing", label: "الأسعار", gate: { managerOnly: true }, Component: DigitalPricing },
  // المراجعة قبل التعريفات: عملياتٌ عالقة تنتظر قراراً، وتأخيرها يُجمّد رصيد محفظة.
  { value: "review", label: "عمليات تحتاج معالجة", Component: DigitalReview },
  { value: "subscriptions", label: "سجل الاشتراكات والتجديد", Component: DigitalSubscriptionsLog },
  { value: "offerings", label: "البطاقات والاشتراكات", Component: DigitalOfferings },
  { value: "providers", label: "المزوّدون", Component: DigitalProviders },
  { value: "wallets", label: "أرصدة أجهزة المزوّدين", Component: DigitalWallets },
];

export default function DigitalCardsHub() {
  const digitalAccess = useDigitalGiftOperationAccess();
  const me = trpc.auth.me.useQuery();
  const [quickOpen, setQuickOpen] = useState(false);

  const canQuickIssue =
    Boolean(me.data?.isOwner) ||
    digitalAccess.can("digitalCards.sales.prepare") ||
    canIssueDigitalGiftOrExpense(
      me.data?.role ?? "user",
      (me.data?.permissionsOverride as Record<string, "NONE" | "READ" | "FULL"> | null) ?? null,
    );

  const tabOperations: Record<string, string[]> = {
    dashboard: ["dashboard.summary", "dashboard.providerBalances", "dashboard.postpaidDues", "dashboard.priceHealth", "dashboard.pendingExecutions", "dashboard.topOfferings", "dashboard.reconciliationStatus"],
    pricing: ["pricing.getMorningSheet", "pricing.mismatchReports", "pricing.saveDraft", "pricing.publish", "pricing.copyPrevious", "pricing.approveMismatch", "pricing.rejectMismatch", "pricing.cancelDraft", "pricing.approveBigChange"],
    review: ["sales.needsReview", "sales.reviewDetails", "sales.requestReviewResolution", "sales.approveReviewResolution", "sales.rejectReviewResolution", "wallets.reconciliations", "wallets.pendingAdjustments", "sales.expireStale"],
    subscriptions: ["sales.listSubscriptions"],
    offerings: ["offerings.list", "offerings.get", "offerings.create", "offerings.update", "offerings.toggle"],
    providers: ["providers.list", "providers.create", "providers.update", "providers.toggle", "providers.applyLogoToOfferings"],
    wallets: ["wallets.list", "wallets.statement", "wallets.create", "wallets.update", "wallets.deposit", "wallets.withdraw", "wallets.reconcile", "wallets.requestAdjustment", "wallets.approveAdjustment", "wallets.rejectAdjustment", "wallets.withdrawAdjustment"],
  };
  const tabs = digitalAccess.canonical
    ? TABS.filter((tab) => tabOperations[tab.value]?.some((operation) => digitalAccess.can(`digitalCards.${operation}`))).map((tab) => ({ ...tab, gate: undefined }))
    : TABS;
  return (
    <>
      <PageTabs
        tabs={tabs}
        ariaLabel="أقسام البطاقات الرقمية"
        actions={
          canQuickIssue ? (
            <Button
              type="button"
              size="sm"
              onClick={() => setQuickOpen(true)}
            >
              <Plus aria-hidden className="me-1 size-4" />
              <span>إصدار سريع (بيع · هدية · نثرية)</span>
            </Button>
          ) : null
        }
      />
      <DigitalQuickIssuanceDialog
        open={quickOpen}
        onOpenChange={setQuickOpen}
      />
    </>
  );
}
