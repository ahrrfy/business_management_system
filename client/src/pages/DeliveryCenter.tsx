// DeliveryCenter — المداخل اليومية الثلاثة لدورة التوصيل، مع الأدوات الإدارية تحت «المزيد».
import { lazyWithRetry as lazy } from "@/lib/lazyWithRetry";
import { PageTabs, type HubTab } from "@/components/PageTabs";
import { trpc } from "@/lib/trpc";
import { useSearch } from "wouter";

const DeliveryFollowup = lazy(async () => ({
  default: (await import("@/pages/DeliveryHub")).DeliveryFollowupHub,
}));
const DeliverySettlement = lazy(async () => ({
  default: (await import("@/pages/DeliveryHub")).DeliverySettlementHub,
}));
const DeliveryMore = lazy(() => import("@/pages/DeliveryMore"));
const DeliveryParties = lazy(() => import("@/pages/DeliveryParties"));
const DeliveryPricingZones = lazy(() => import("@/pages/DeliveryPricingZones"));
const FulfillmentHub = lazy(() => import("@/pages/FulfillmentHub"));
const ReceptionWorkflowPage = lazy(
  () => import("@/pages/reception/ReceptionWorkflowPage"),
);

const TABS: HubTab[] = [
  {
    value: "workflow",
    label: "التنفيذ بالباركود",
    gate: {
      roles: ["admin", "manager", "accountant", "cashier", "auditor"],
      module: "store",
    },
    Component: ReceptionWorkflowPage,
  },
  {
    value: "followup",
    label: "المتابعة والاستثناءات",
    gate: {
      roles: ["admin", "manager", "accountant", "cashier", "auditor"],
      module: "store",
    },
    Component: DeliveryFollowup,
  },
  {
    value: "settlement",
    label: "تصفية المناديب والشركات",
    gate: {
      roles: ["admin", "manager", "accountant", "cashier", "auditor"],
      module: "store",
    },
    Component: DeliverySettlement,
  },
  {
    value: "parties-hub",
    label: "جهات التوصيل والعهد",
    gate: {
      roles: ["admin", "manager", "accountant", "cashier", "auditor"],
      module: "store",
    },
    Component: DeliveryParties,
  },
  {
    value: "pricing-zones",
    label: "تسعير المناطق",
    gate: {
      roles: ["admin", "manager"],
      module: "store",
      operations: ["delivery.listZones", "delivery.listPricingRules"],
    },
    Component: DeliveryPricingZones,
  },
  {
    value: "more",
    label: "تقارير التوصيل",
    gate: {
      roles: ["admin", "manager", "accountant", "cashier", "auditor"],
      module: "store",
    },
    Component: DeliveryMore,
  },
];

const LEGACY_TAB_ALIASES = {
  dispatch: "followup",
  transit: "followup",
  board: "followup",
  settle: "settlement",
  parties: "parties-hub",
  pricing: "pricing-zones",
  "commission-comparison": "more",
  performance: "more",
  aging: "more",
} as const;

export default function DeliveryCenter() {
  const search = useSearch();
  const me = trpc.auth.me.useQuery();
  if (new URLSearchParams(search).get("tab") === "fulfillment")
    return <FulfillmentHub />;
  const defaultTab = me.data?.role === "accountant" ? "settlement" : undefined;
  return (
    <PageTabs
      tabs={TABS}
      ariaLabel="محطات التوصيل"
      tabAliases={LEGACY_TAB_ALIASES}
      defaultTab={defaultTab}
    />
  );
}
