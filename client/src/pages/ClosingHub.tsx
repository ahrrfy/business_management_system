// ClosingHub — وحدة «الإقفال والرقابة المالية» بتبويبات (الإقفال الشهري + تدقيق التوافق +
// موافقات الائتمان + WIP + إقفال الفترات + الإقفال السنوي). مُركَّبة على مسار /closing.
import { lazyWithRetry as lazy } from "@/lib/lazyWithRetry";
import { PageTabs, type HubTab } from "@/components/PageTabs";
import { CREDIT_APPROVAL_CREATE_GATE, RECONCILE_CONTROL_GATE } from "@/lib/navVisibility";

const MonthlyClosePack = lazy(() => import("@/pages/MonthlyClosePack"));
const Reconcile = lazy(() => import("@/pages/Reconcile"));
const CreditApprovals = lazy(() => import("@/pages/CreditApprovals"));
const WIPReport = lazy(() => import("@/pages/WIPReport"));
const PeriodLock = lazy(() => import("@/pages/PeriodLock"));
const YearEnd = lazy(() => import("@/pages/YearEnd"));

const TABS: HubTab[] = [
  // بند 11 (٧/٧): صورة الشهر المالية الموحّدة — أول تبويب (أكثرها استعمالاً للمالك).
  {
    value: "monthly",
    label: "الإقفال الشهري",
    gate: { operations: ["reports.monthlyClosePack"], roles: ["manager", "accountant", "auditor"], module: "reports", level: "READ" },
    Component: MonthlyClosePack,
  },
  { value: "reconcile", label: "تدقيق التوافق المالي", gate: RECONCILE_CONTROL_GATE, Component: Reconcile },
  { value: "credit", label: "موافقات الائتمان", gate: CREDIT_APPROVAL_CREATE_GATE, Component: CreditApprovals },
  { value: "wip", label: "الإنتاج تحت التنفيذ", gate: { operations: ["reports.wipReport"], managerOnly: true }, Component: WIPReport },
  { value: "period", label: "إقفال الفترات", gate: { operations: ["periodLock.list"], roles: ["admin", "manager", "accountant", "auditor"], module: "reports", level: "READ" }, Component: PeriodLock },
  { value: "yearend", label: "الإقفال السنوي", gate: { operations: ["yearEnd.list"], roles: ["admin", "manager"], module: "reports", level: "FULL" }, Component: YearEnd },
];

export default function ClosingHub() {
  return <PageTabs tabs={TABS} ariaLabel="أقسام الإقفال والرقابة" />;
}
