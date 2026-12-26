// مجمّع تقارير المبيعات — يوحّد ٣ تقارير تحت تبويبات. السبب: تدقيق UX/IA كشف
// أن لـSalesReport و SalesRegister و SalesByDimension تداخلاً (كلها تقارير مبيعات
// بزوايا مختلفة) ⇒ صفحة موحّدة بتبويبات تستغني عن ٣ مداخل متفرّقة في الشريط.
// التطبيق خفيف بالتعمّد: lazy + Suspense للصفحات الكاملة بدل تكرار/استخراج كودها.

import { lazyWithRetry as lazy } from "@/lib/lazyWithRetry";
import { PageTabs, type HubTab } from "@/components/PageTabs";

const SalesReport = lazy(() => import("./SalesReport"));
const SalesRegister = lazy(() => import("./SalesRegister"));
const SalesByDimension = lazy(() => import("./SalesByDimension"));
const WorkOrderProfitability = lazy(() => import("./WorkOrderProfitability"));

const TABS: HubTab[] = [
  { value: "summary", label: "ملخّص", Component: SalesReport },
  { value: "detailed", label: "تفصيلي (بنداً-بنداً)", Component: SalesRegister },
  { value: "dimension", label: "حسب البُعد", Component: SalesByDimension },
  { value: "wo-profitability", label: "ربحية أوامر الشغل", Component: WorkOrderProfitability },
];

export default function SalesReportsHub() {
  return (
    <div className="mx-auto max-w-7xl space-y-2.5">
      <PageTabs
        tabs={TABS}
        defaultTab="summary"
        ariaLabel="تقارير المبيعات"
        header={
          <span className="ps-1 text-sm font-extrabold tracking-tight text-foreground">
            تقارير المبيعات
          </span>
        }
      />
    </div>
  );
}
