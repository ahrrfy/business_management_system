// AdminHub — وحدة «الإدارة» بتبويبات (الإعدادات + الفروع + التكاملات + المستخدمون + الأدوار + الأجهزة + التدقيق).
// تبويبات admin‑فقط (مرآة adminProcedure خادمياً): الفروع والتكاملات والمستخدمون والأدوار والتدقيق؛ والباقي manager+. مسارات الإنشاء/التعديل تبقى مستقلّة.
import { lazyWithRetry as lazy } from "@/lib/lazyWithRetry";
import { PageTabs, type HubTab } from "@/components/PageTabs";
import { AUDIT_LOGS_GATE } from "@/lib/navVisibility";

const CompanyProfile = lazy(() => import("@/pages/CompanyProfile"));
const Settings = lazy(() => import("@/pages/Settings"));
const IntegrationsSettings = lazy(() => import("@/pages/IntegrationsSettings"));
const Branches = lazy(() => import("@/pages/Branches"));
const Users = lazy(() => import("@/pages/Users"));
const Roles = lazy(() => import("@/pages/Roles"));
const KioskDevices = lazy(() => import("@/pages/KioskDevices"));
const ShelfQrLabels = lazy(() => import("@/pages/ShelfQrLabels"));
const AuditLogs = lazy(() => import("@/pages/AuditLogs"));
const LegacyDataRepair = lazy(() => import("@/pages/LegacyDataRepair"));
const SystemHealth = lazy(() => import("@/pages/SystemHealth"));

const TABS: HubTab[] = [
  { value: "profile", label: "بيانات المنشأة", gate: { managerOnly: true }, Component: CompanyProfile },
  { value: "settings", label: "الإعدادات", gate: { managerOnly: true }, Component: Settings },
  { value: "branches", label: "الفروع", gate: { adminOnly: true }, Component: Branches },
  { value: "integrations", label: "تكاملات القنوات", gate: { adminOnly: true }, Component: IntegrationsSettings },
  { value: "users", label: "المستخدمون", gate: { adminOnly: true }, Component: Users },
  { value: "roles", label: "الأدوار والصلاحيات", gate: { adminOnly: true }, Component: Roles },
  { value: "devices", label: "أجهزة قارئ الأسعار", gate: { adminOnly: true }, Component: KioskDevices },
  { value: "shelf-qr", label: "ملصقات QR للرفوف", gate: { managerOnly: true }, Component: ShelfQrLabels },
  { value: "audit", label: "سجل التدقيق", gate: AUDIT_LOGS_GATE, Component: AuditLogs },
  { value: "system-health", label: "صحة النظام", gate: { adminOnly: true }, Component: SystemHealth },
  { value: "delivery-data-repair", label: "معالجة بيانات التوصيل", gate: { adminOnly: true }, Component: LegacyDataRepair },
];

export default function AdminHub() {
  return <PageTabs tabs={TABS} ariaLabel="أقسام الإدارة" />;
}
