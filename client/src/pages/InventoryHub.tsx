// InventoryHub — صفحة وحدة «المخزون والبضاعة» بتبويبات ثانوية.
// يُوحِّد ٧ مَداخل كانت مَجموعة قابلة للطيّ (أرصدة + منتجات + حركات + تحويلات + جرد + فئات +
// باركود) في صفحة واحدة. التبويب الافتراضي = الأرصدة (يَحفظ مَعنى /inventory السابق).
// «الفئات» managerOnly (كان /categories محصوراً بـ admin/manager في App.tsx).
// مَسارات الإنشاء/التفصيل (‎/products/new، ‎/stocktakes/:id/*) تَبقى مُستقلّة خارج الـ hub.
import { lazyWithRetry as lazy } from "@/lib/lazyWithRetry";
import { PageTabs, type HubTab } from "@/components/PageTabs";
import { fmtInt } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import { AlertTriangle, GraduationCap } from "lucide-react";
import { Link, useLocation, useSearch } from "wouter";

const Inventory = lazy(() => import("@/pages/Inventory"));
const Products = lazy(() => import("@/pages/Products"));
const InventoryMovements = lazy(() => import("@/pages/InventoryMovements"));
const Transfers = lazy(() => import("@/pages/Transfers"));
const Stocktakes = lazy(() => import("@/pages/Stocktakes"));
const ReorderAlerts = lazy(() => import("@/pages/ReorderAlerts"));
const BackorderShortfall = lazy(() => import("@/pages/BackorderShortfall"));
const SeasonPlanning = lazy(() => import("@/pages/SeasonPlanning"));
const Categories = lazy(() => import("@/pages/Categories"));
const BarcodeLabels = lazy(() => import("@/pages/BarcodeLabels"));
const PriceWaves = lazy(() => import("@/pages/PriceWaves"));
const CostWaves = lazy(() => import("@/pages/CostWaves"));

const TABS: HubTab[] = [
  { value: "stock", label: "الأرصدة", Component: Inventory },
  { value: "products", label: "المنتجات", Component: Products },
  { value: "movements", label: "الحركات", Component: InventoryMovements },
  // التحويلات كتابة بحتة — بوّابة مرآة راوترها inventoryWarehouseProcedure (مخزن/مدير + منح inventory صريح بمستوى FULL)؛
  // أدوار قراءة المخزون كانت تهبط على نموذج كل نداءاته FORBIDDEN (بحث المتغيّرات والإرسال معاً).
  { value: "transfers", label: "التحويلات", gate: { roles: ["warehouse", "manager"], module: "inventory", level: "FULL" }, Component: Transfers },
  { value: "stocktakes", label: "الجرد والتسوية", Component: Stocktakes },
  { value: "reorder", label: "إعادة الطلب", Component: ReorderAlerts },
  // «المُسنَد المطلوب توريده» (0318): جارُ «إعادة الطلب» لأنّهما سؤالٌ واحد بمصدرين — هذه
  // تُتابع التزاماً **قائماً تجاه زبونٍ اشترى** (رصيدٌ سالب)، وتلك تُنبّه قبل النفاد.
  { value: "backorder", label: "المطلوب توريده", Component: BackorderShortfall },
  // تخطيط الموسم: أداة تجهيزٍ على مستوى العمل (seasonPlan/setSeasonTarget على inventoryWarehouseProcedure) —
  // بوّابة مرآة التحويلات تُخفيه عن الكاشير (كل نداءاته FORBIDDEN له).
  { value: "season", label: "تخطيط الموسم", gate: { roles: ["warehouse", "manager"], module: "inventory", level: "FULL" }, Component: SeasonPlanning },
  { value: "categories", label: "الفئات", gate: { managerOnly: true }, Component: Categories },
  // labels (٨/٧/٢٦): طباعة ملصقات الباركود مع بوّابة صريحة على وحدة المنتجات — الكاشير الذي لا يملك
  // access للمنتجات لا ينبغي أن يطبع ملصقات (يمكن تسريب أسماء منتجات/باركود لجهة خارجية).
  { value: "barcodes", label: "ملصقات الباركود", gate: { module: "products", level: "READ" }, Component: BarcodeLabels },
  // gstack B10 (٧/٧/٢٦): موجات الأسعار كتبويب ضمن المخزون (managerOnly — تُعدّل أسعاراً جماعياً).
  { value: "price-waves", label: "موجات الأسعار", gate: { managerOnly: true }, Component: PriceWaves },
  // التكلفة أصلٌ مالي: تبويب مستقلّ عن سعر البيع، بمعاينة واعتمادين وتطبيق ذري.
  { value: "cost-waves", label: "موجات التكلفة", gate: { roles: ["manager"], module: "inventory", level: "FULL" }, Component: CostWaves },
];

/**
 * مؤشّر التخطيط الحيّ (استباقيّ) — رقاقتان تظهران فقط عند وجود ما يحتاج فعلاً (لا ضجيج): عدد صفوف
 * إعادة الطلب (بنطاق فرع المستخدم) + عدد الأصناف الموسمية تحت الهدف. كل رقاقة رابطٌ لتبويبها.
 * محصورٌ بالمدير/المخزن (planningSummary على inventoryWarehouseProcedure) — الكاشير لا يستعلم أصلاً.
 */
function PlanningIndicator() {
  const [loc] = useLocation();
  const search = useSearch();
  const activeTab = new URLSearchParams(search).get("tab") || "stock";
  const me = trpc.auth.me.useQuery();
  const role = me.data?.role ?? "";
  const canSee = canLifecycleOperation(me.data, "inventory.planningSummary", role === "admin" || role === "manager" || role === "warehouse");
  const summary = trpc.inventory.planningSummary.useQuery(undefined, { enabled: canSee });
  if (!canSee || !summary.data) return null;
  const { reorderCount, seasonBelowTargetCount } = summary.data;
  const showReorderChip = reorderCount > 0 && activeTab !== "stock";
  if (!showReorderChip && seasonBelowTargetCount === 0) return null;

  const chip =
    "inline-flex items-center gap-1 rounded-full border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-1 " +
    "text-xs font-semibold text-[var(--sem-warn)] transition-colors hover:bg-[var(--sem-warn-bg)]/80";
  return (
    <div className="flex items-center gap-2">
      {showReorderChip && (
        <Link href={`${loc}?tab=reorder`} className={chip}>
          <AlertTriangle aria-hidden className="size-3.5" />
          إعادة الطلب: {fmtInt(reorderCount)}
        </Link>
      )}
      {seasonBelowTargetCount > 0 && (
        <Link href={`${loc}?tab=season`} className={chip}>
          <GraduationCap aria-hidden className="size-3.5" />
          تجهيز الموسم: {fmtInt(seasonBelowTargetCount)}
        </Link>
      )}
    </div>
  );
}

export default function InventoryHub() {
  return <PageTabs tabs={TABS} ariaLabel="أقسام المخزون" actions={<PlanningIndicator />} />;
}
