import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "@/components/data-table/DataTable";
// شاشة الهدايا والمجانيات — G-م١ الوارد (استلام مجّانيّ من مورّد، صفر تكلفة) + G-م٢ الصادر (منح للعميل،
// GIFT_OUT + حوكمة SOD: فوق العتبة/غير المدير ⇒ اعتماد مدير آخر). القراءة/الكتابة خلف مفتاح `gifts`.
import { useEffect, useMemo, useRef, useState } from "react";
import { confirm as confirmDialog } from "@/lib/confirm";
import { ArrowDownToLine, ArrowUpFromLine, BarChart3, Check, CreditCard, Gift, Megaphone, MessageCircle, Plus, Printer, RotateCcw, Trash2, X } from "lucide-react";
import { ReverseGiftDialog } from "@/components/gifts/ReverseGiftDialog";
import { DigitalQuickIssuanceDialog } from "@/components/digitalCards/DigitalQuickIssuanceDialog";
import { ACTION_LABELS } from "@shared/actionLabels";
import { canIssueDigitalGiftOrExpense, hasModuleAccess } from "@shared/permissions";
import { PageHeader } from "@/components/PageHeader";
import { RowActions } from "@/components/list/RowActions";
import { FilterField } from "@/components/list";
import { ListToolbar } from "@/components/list/ListToolbar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { fmtBaghdadDate } from "@/lib/date";
import { D, fmt, formatQuantity } from "@/lib/money";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { AppSelect } from "@/components/ui/AppSelect";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import SupplierPicker from "@/components/vouchers/SupplierPicker";
import CustomerPicker from "@/components/CustomerPicker";
import { ProductSearchBar } from "@/components/invoice/ProductSearchBar";
import type { InvoiceLine } from "@/components/invoice/types";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { printGiftVoucherA4 } from "@/lib/printing/giftVoucher";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printDoc } from "@/lib/printing/print";
import { buildGiftMessage, openWhatsApp } from "@/lib/whatsapp";

type Mode = "list" | "in" | "out" | "report" | "campaigns";
type DirFilter = "ALL" | "IN" | "OUT";
type GiftStatus = "DRAFT" | "PENDING_APPROVAL" | "APPROVED" | "DELIVERED" | "CANCELLED" | "REVERSED";
type StatusFilter = "ALL" | GiftStatus;
type GiftLine = { key: number; variantId: number; productUnitId: number; label: string; unit: string; quantity: string };
type GiftListRow = RouterOutputs["gifts"]["list"]["rows"][number];
/** حجم صفحة سجلّ السندات — الترقيم خادميّ حقيقيّ (لا اقتطاع صامت عند ٢٠٠). */
const PAGE_SIZE = 50;

const STATUS_AR: Record<string, string> = {
  DRAFT: "مسوّدة",
  PENDING_APPROVAL: "بانتظار اعتماد",
  APPROVED: "معتمد",
  DELIVERED: "مُنجَز",
  CANCELLED: "ملغى",
  REVERSED: "معكوس",
};

/**
 * صفُّ الحملة **اتّحادٌ** بقصد: `campaignList` يُرجع الصفوفَ كاملةً لمن يرى التكلفة،
 * ونسخةً بـ`budgetCost: null, spent: null` لغيره (حجبُ التكلفة، تدقيق Codex P1).
 * تثبيتُ أحد الفرعَين وحده يكسر البناء — والاتّحادُ يُبقي فحصَ `spent == null` صادقاً.
 */
type CampaignRow = RouterOutputs["gifts"]["campaignList"][number];
type CampaignColumn = ColumnDef<CampaignRow, unknown>;

export default function GiftsHub() {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const role = me.data?.role ?? "";
  const override = (me.data as { permissionsOverride?: Record<string, "NONE" | "READ" | "FULL"> | null } | undefined)?.permissionsOverride ?? null;
  const elevated = role === "admin" || role === "manager";
  const canCrossBranches = role === "admin" || me.data?.isOwner === true;
  const legacyWrite = hasModuleAccess(role, override, "gifts", "FULL");
  const canReceive = digitalAccess.can("gifts.receiveInbound", legacyWrite);
  const canGive = digitalAccess.can("gifts.createOutbound", legacyWrite);
  const canGiveDigital = digitalAccess.can(
    "gifts.createDigitalOutbound",
    Boolean(me.data?.isOwner) || canIssueDigitalGiftOrExpense(role, override),
  );
  const canWrite = canReceive || canGive || canGiveDigital;
  const canApprove = digitalAccess.can("gifts.approveGift", elevated) && digitalAccess.can("gifts.get");
  const canCampaigns = digitalAccess.can("gifts.campaignList", legacyWrite);
  const canCreateCampaign = digitalAccess.can("gifts.campaignCreate", elevated);
  const canCloseCampaign = digitalAccess.can("gifts.campaignClose", elevated);

  const [mode, setMode] = useState<Mode>("list");
  const [allowBudgetOverride, setAllowBudgetOverride] = useState(false);
  const [budgetOverrideRequired, setBudgetOverrideRequired] = useState(false);

  // ── فلاتر سجلّ السندات (list) — كلّها خادمية عبر gifts.list؛ لا فلترة محلية تُخفي صفحات الخادم ──
  // فلاتر في querystring — تعيش مع فتح تفاصيل السند والرجوع، ويمكن مشاركتها رابطاً (نمط بقيّة القاعدة).
  const [listFilters, setListFilters, resetListFilters] = useUrlFilters({
    dir: "ALL", status: "ALL", branch: "", from: "", to: "", q: "", page: "0",
  });
  // تصحيح قيم URL (Codex P2): querystring يمكن أن يحمل قيماً باطلة (مشاركة/تعديل يدوي).
  // enum غير معروف أو رقم غير صالح ⇒ رجوع للافتراضي بدل تمرير قيمة تكسر Zod schema في gifts.list.
  const dirFilter: DirFilter =
    listFilters.dir === "IN" || listFilters.dir === "OUT" || listFilters.dir === "ALL" ? listFilters.dir : "ALL";
  const statusFilter: StatusFilter =
    listFilters.status === "ALL" || listFilters.status in STATUS_AR ? (listFilters.status as StatusFilter) : "ALL";
  const branchNum = Number(listFilters.branch);
  const listBranchId: number | "" =
    listFilters.branch !== "" && Number.isFinite(branchNum) && branchNum > 0 ? branchNum : "";
  const listFrom = listFilters.from;
  const listTo = listFilters.to;
  const query = listFilters.q;
  const qDebounced = useDebouncedValue(query.trim(), 300);
  const pageNum = Number(listFilters.page);
  const page = Number.isFinite(pageNum) && pageNum >= 0 ? Math.floor(pageNum) : 0;
  const setDirFilter = (v: DirFilter) => setListFilters({ dir: v, page: "0" });
  const setStatusFilter = (v: StatusFilter) => setListFilters({ status: v, page: "0" });
  const setListBranchId = (v: number | "") => setListFilters({ branch: v === "" ? "" : String(v), page: "0" });
  const setListFrom = (v: string) => setListFilters({ from: v, page: "0" });
  const setListTo = (v: string) => setListFilters({ to: v, page: "0" });
  const setQuery = (v: string) => setListFilters({ q: v, page: "0" });
  const setPage = (updater: number | ((p: number) => number)) =>
    setListFilters({ page: String(typeof updater === "function" ? updater(page) : updater) });

  // ── حالة النموذج (مشتركة بين الوارد والصادر) ──
  const [formBranchId, setFormBranchId] = useState<number | null>(null);
  const branchId = canCrossBranches ? formBranchId : me.data?.branchId ?? null;
  const branches = digitalAccess.query("branches.list", trpc.branches.list.useQuery(undefined, { enabled: digitalAccess.can("branches.list") && canCrossBranches }));
  const [supplierId, setSupplierId] = useState<number | null>(null); // وارد
  const [customerId, setCustomerId] = useState<number | null>(null); // صادر
  const [giftType, setGiftType] = useState("");
  const [reason, setReason] = useState("");
  const [supplierRef, setSupplierRef] = useState(""); // وارد
  const [estimatedValue, setEstimatedValue] = useState(""); // وارد
  const [notes, setNotes] = useState("");
  const [sellable, setSellable] = useState(true); // وارد: قابل للبيع؟ (false = استخدام داخليّ/عيّنة)
  const [campaignId, setCampaignId] = useState<number | null>(null); // صادر: ربط حملة (اختياري)
  const [lines, setLines] = useState<GiftLine[]>([]);
  const keyRef = useRef(1);
  // مفتاح حماية الازدواج — يُولَّد لكل فتح نموذجٍ جديد؛ إعادة الإرسال بنفسه لا تُنشئ سنداً ثانياً (Codex P1).
  const [reqId, setReqId] = useState("");

  const listInput = useMemo(
    () => ({
      direction: dirFilter === "ALL" ? undefined : dirFilter,
      status: statusFilter === "ALL" ? undefined : statusFilter,
      branchId: canCrossBranches && listBranchId !== "" ? Number(listBranchId) : undefined,
      from: listFrom || undefined,
      to: listTo || undefined,
      q: qDebounced || undefined,
    }),
    [dirFilter, statusFilter, canCrossBranches, listBranchId, listFrom, listTo, qDebounced],
  );
  const list = digitalAccess.query("gifts.list", trpc.gifts.list.useQuery({ ...listInput, limit: PAGE_SIZE, offset: page * PAGE_SIZE }, { enabled: digitalAccess.can("gifts.list") }));
  const listRows = list.data?.rows ?? [];
  const listTotal = list.data?.total ?? 0;

  // حملات الهدايا (G-م٧): للاختيار في نموذج الصادر (النشطة فقط) ولإدارتها في وضع «الحملات».
  const activeCampaigns = digitalAccess.query("gifts.campaignList", trpc.gifts.campaignList.useQuery({ status: "ACTIVE" }, { enabled: digitalAccess.can("gifts.campaignList") && (canWrite) }));
  const allCampaigns = digitalAccess.query("gifts.campaignList", trpc.gifts.campaignList.useQuery(undefined, { enabled: digitalAccess.can("gifts.campaignList") && (mode === "campaigns") }));
  const [campName, setCampName] = useState("");
  const [campBudget, setCampBudget] = useState("");
  const [campStart, setCampStart] = useState("");
  const [campEnd, setCampEnd] = useState("");
  const createCampaign = trpc.gifts.campaignCreate.useMutation({
    onSuccess: () => {
      notify.ok("تم إنشاء الحملة");
      setCampName("");
      setCampBudget("");
      setCampStart("");
      setCampEnd("");
      utils.gifts.campaignList.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const closeCampaign = trpc.gifts.campaignClose.useMutation({
    onSuccess: () => {
      notify.ok("أُغلقت الحملة");
      utils.gifts.campaignList.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  // تقرير الهدايا (خلف بوّابة التقارير) — كشف إساءة + أثر ماليّ.
  const canReports = digitalAccess.can("gifts.report", hasModuleAccess(role, override, "reports", "READ"));
  const todayStr = new Date().toISOString().slice(0, 10);
  const [repFrom, setRepFrom] = useState(`${todayStr.slice(0, 8)}01`);
  const [repTo, setRepTo] = useState(todayStr);
  const report = digitalAccess.query("gifts.report", trpc.gifts.report.useQuery({ from: repFrom, to: repTo }, { enabled: digitalAccess.can("gifts.report") && (mode === "report" && canReports) }));
  /**
   * جداولُ تبويب التقرير الأربعة تتشارك هذا البناء: عمودُ تسميةٍ ثمّ أعمدةٌ رقمية.
   * تحويلُه هنا وحدَه يوحّد المواضعَ الأربعة (٢/٩/٢٦، موجة الجداول ٧).
   * الأعمدة غير الأولى `kind: "number"` ⇒ محاذاةُ نهايةٍ وأرقامٌ جدوليّة وعزلُ اتّجاه.
   */
  const reportTable = (title: string, headers: string[], rows: string[][]) => (
    <div className="rounded-lg border">
      <div className="bg-muted/50 px-3 py-2 text-sm font-medium">{title}</div>
      <DataTable
        embedded
        searchable={false}
        bounded={false}
        pageSize={Infinity}
        data={rows}
        emptyText="لا بيانات"
        columns={headers.map((h, i) => ({
          id: `c${i}`,
          header: h,
          meta: i === 0 ? undefined : { kind: "number" as const },
          cell: ({ row }: { row: { original: string[] } }) => row.original[i],
        }))}
      />
    </div>
  );

  function resetForm() {
    setSupplierId(null);
    setCustomerId(null);
    setGiftType("");
    setReason("");
    setSupplierRef("");
    setEstimatedValue("");
    setNotes("");
    setSellable(true);
    setCampaignId(null);
    setLines([]);
    setFormBranchId(null);
  }
  function backToList() {
    resetForm();
    setMode("list");
    utils.gifts.list.invalidate();
  }
  function openForm(m: "in" | "out") {
    resetForm();
    setReqId(crypto.randomUUID()); // مفتاح idempotency جديد لكل عملية إنشاء
    setMode(m);
  }

  const inbound = trpc.gifts.receiveInbound.useMutation({
    onSuccess: (res) => {
      notify.ok(`تم استلام الهدية الواردة — ${res.giftNumber}`);
      backToList();
    },
    onError: (e) => notify.err(e),
  });
  const outbound = trpc.gifts.createOutbound.useMutation({
    onSuccess: (res) => {
      if (res.status === "DELIVERED") notify.ok(`تم منح الهدية — ${res.giftNumber}`);
      else if (res.status === "PENDING_APPROVAL") notify.ok(`الهدية بانتظار اعتماد مدير — ${res.giftNumber}`);
      else if (res.status === "CANCELLED") notify.warn(`أُلغي طلب الهدية — ${res.giftNumber}`, "لم تُمنح الهدية. افتح طلباً جديداً إذا أردت منحها.");
      else notify.warn(`عُكس سند الهدية — ${res.giftNumber}`, "راجع السند الأصلي وحالته قبل إنشاء طلب آخر.");
      backToList();
      // إنجازٌ فوريّ يغيّر مُنفَق الحملة المرتبطة (إن وُجدت) — حدّث الحملات (تدقيق Codex P2) وإلا
      // يبقى منتقي الصادر/جدول الإدارة يعرض رقماً قديماً حتى إعادة جلبٍ عرَضية أخرى.
      utils.gifts.campaignList.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  // حوار «عرض قبل الاعتماد» — يعرض بنود السند للمعتمِد قبل تنفيذ الاعتماد الفعليّ (بلا تكلفة، نفس
  // نطاق gifts.get المستعمَل للطباعة/الإشعار — سند الهدية لا يحمل حقول تكلفة أصلاً).
  const [approvingId, setApprovingId] = useState<number | null>(null);
  const [reversingGift, setReversingGift] = useState<{ id: number; giftNumber: string; direction: "OUT" | "IN" } | null>(null);
  const [digitalGiftOpen, setDigitalGiftOpen] = useState(false);
  const approvePreviewQ = digitalAccess.query("gifts.get", trpc.gifts.get.useQuery({ giftId: approvingId! }, { enabled: digitalAccess.can("gifts.get") && (approvingId != null) }));
  // و-١: إلغاء طلبٍ معلَّق — المخرج الثاني الذي كان مفقوداً (كان الاعتماد وحده). صفر أثرٍ ماليّ.
  const cancelGift = trpc.gifts.cancelGift.useMutation({
    onSuccess: () => {
      notify.ok("أُلغي طلب الهدية");
      utils.gifts.list.invalidate();
      utils.gifts.campaignList.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  const approve = trpc.gifts.approveGift.useMutation({
    onSuccess: () => {
      notify.ok("تم اعتماد الهدية");
      setApprovingId(null);
      setAllowBudgetOverride(false);
      setBudgetOverrideRequired(false);
      utils.gifts.list.invalidate();
      utils.gifts.campaignList.invalidate();
    },
    onError: (e) => {
      if (e.message.includes("ميزانية") || e.message.includes("allowBudgetOverride")) {
        setBudgetOverrideRequired(true);
      }
      notify.err(e);
    },
  });

  async function printGift(giftId: number) {
    reservePrintWindow();
    try {
      const g = await utils.gifts.get.fetch({ giftId });
      const ok = printGiftVoucherA4({
        giftNumber: g.giftNumber,
        direction: g.direction,
        createdAt: fmtBaghdadDate(g.createdAt),
        status: g.status,
        statusLabel: STATUS_AR[g.status] ?? g.status,
        giftType: g.giftType,
        reason: g.reason,
        partyName: g.partyName,
        lines: g.lines.map((l) => ({
          productName: l.productName,
          sku: l.sku,
          unit: l.unitName,
          quantity: Number(l.quantity),
          providerReference: (l as { providerReference?: string | null }).providerReference ?? null,
          studentName: (l as { studentName?: string | null }).studentName ?? null,
          studentPhone: (l as { studentPhone?: string | null }).studentPhone ?? null,
          subscriptionDurationDays: (l as { subscriptionDurationDays?: number | null }).subscriptionDurationDays ?? null,
          expiresAt: (l as { expiresAt?: string | null }).expiresAt ?? null,
        })),
      });
      if (!ok) {
        releaseReservedPrintWindow();
        notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
      }
    } catch (e) {
      releaseReservedPrintWindow();
      notify.err(e);
    }
  }

  async function printGiftThermal(giftId: number) {
    reservePrintWindow("width=420,height=760");
    try {
      const g = await utils.gifts.get.fetch({ giftId });
      const isIn = g.direction === "IN";
      const isApprovedOrDelivered = g.status === "APPROVED" || g.status === "DELIVERED";
      const statusLabel = STATUS_AR[g.status] ?? g.status;
      const res = await printDoc({
        kind: "opening",
        title: isIn ? "إيصال هدية واردة" : "إيصال هدية مجانية",
        ...(!isApprovedOrDelivered ? { subtitle: `${statusLabel} — غير نافذ للتسليم` } : {}),
        meta: [
          `رقم السند: ${g.giftNumber}`,
          `التاريخ: ${fmtBaghdadDate(g.createdAt)}`,
          `الحالة: ${statusLabel}`,
          `${isIn ? "المورّد" : "العميل"}: ${g.partyName || "—"}`,
          ...(g.giftType ? [`النوع: ${g.giftType}`] : []),
          ...(g.reason ? [`السبب: ${g.reason}`] : []),
        ],
        columns: ["الصنف", "الوحدة", "الكمية"],
        rows: g.lines.map((l) => [l.productName, l.unitName, formatQuantity(l.quantity)]),
        footer: isApprovedOrDelivered
          ? `هدية مجانية — بلا قيمة بيعية ولا يترتّب عليها أي دفع.\n${isIn ? "توقيع أمين المخزن المستلم" : "توقيع المستلم"}: ____________________`
          : `حالة السند: ${statusLabel} — لا يُعدّ سند تسليم أو استلام نافذاً.`,
      });
      if (!res.ok) {
        releaseReservedPrintWindow();
        notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
      }
    } catch (e) {
      releaseReservedPrintWindow();
      notify.err(e);
    }
  }

  function printGiftsCampaigns() {
    const campRows = allCampaigns.data ?? [];
    if (campRows.length === 0) return;
    const ok = printReportDoc({
      title: "حملات الهدايا الترويجية",
      notifyOnBlock: false,
      columns: [
        { key: "name", label: "الاسم" },
        { key: "status", label: "الحالة", align: "center" },
        { key: "range", label: "المدى" },
        ...(digitalAccess.costVisible() ? [{ key: "budget", label: "المُنفق / الميزانية", align: "left" as const, numeric: true }] : []),
      ],
      rows: campRows.map((c) => ({
        name: c.name,
        status: c.status === "ACTIVE" ? "نشطة" : "مغلقة",
        range: `${fmtBaghdadDate(c.startDate)} → ${fmtBaghdadDate(c.endDate)}`,
        budget: c.spent == null ? "—" : `${fmt(c.spent)}${c.budgetCost ? ` / ${fmt(c.budgetCost)}` : " (بلا سقف)"}`,
      })),
      emptyText: "لا حملات مسجّلة.",
    });
    if (!ok) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
  }

  function printGiftsSummaryReport() {
    const d = report.data;
    if (!d) return;
    const ok = printReportDoc({
      title: "تقرير الهدايا والمجانيات",
      headerExtra: [{ label: "الفترة", value: `${repFrom || "البداية"} — ${repTo || "اليوم"}` }],
      columns: [
        { key: "section", label: "البُعد" },
        { key: "label", label: "البند" },
        { key: "count", label: "العدد", align: "center", numeric: true },
        { key: "cost", label: "التكلفة", align: "left", numeric: true },
      ],
      rows: [
        ...d.summary.map((x) => ({ section: "الملخّص", label: x.direction === "IN" ? "وارد" : "صادر", count: String(x.count), cost: fmt(x.totalCost) })),
        ...d.byType.map((x) => ({ section: "حسب النوع", label: x.giftType || "—", count: String(x.count), cost: fmt(x.totalCost) })),
        ...d.byCreator.map((x) => ({ section: "حسب المُنشئ", label: x.userName || "—", count: String(x.count), cost: fmt(x.totalCost) })),
        ...d.byCustomer.map((x) => ({ section: "حسب العميل", label: x.customerName || "—", count: String(x.count), cost: fmt(x.totalCost) })),
      ],
      emptyText: "لا بيانات في هذه الفترة.",
    });
    if (!ok) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
  }

  async function shareGift(giftId: number) {
    try {
      const g = await utils.gifts.get.fetch({ giftId });
      if (!g.partyPhone) {
        notify.warn("لا هاتف مسجّل للطرف — أضِفه في ملفّه أولاً");
        return;
      }
      openWhatsApp(
        g.partyPhone,
        buildGiftMessage({
          direction: g.direction,
          giftNumber: g.giftNumber,
          partyName: g.partyName,
          lines: g.lines.map((l) => ({ productName: l.productName, unit: l.unitName, quantity: Number(l.quantity) })),
        }),
      );
    } catch (e) {
      notify.err(e);
    }
  }

  function addLine(l: InvoiceLine) {
    setLines((prev) => {
      const hit = prev.find((x) => x.variantId === l.variantId && x.productUnitId === l.productUnitId);
      if (hit) return prev.map((x) => (x === hit ? { ...x, quantity: String(Number(x.quantity) + l.qty) } : x));
      return [...prev, { key: keyRef.current++, variantId: l.variantId, productUnitId: l.productUnitId, label: l.name, unit: l.unit, quantity: String(l.qty) }];
    });
  }
  const setLineQty = (key: number, q: string) => setLines((prev) => prev.map((x) => (x.key === key ? { ...x, quantity: q } : x)));
  const removeLine = (key: number) => setLines((prev) => prev.filter((x) => x.key !== key));

  const busy = inbound.isPending || outbound.isPending;
  const canSubmit = (mode === "in" ? canReceive : canGive) && branchId != null && lines.length > 0 && lines.every((l) => Number(l.quantity) > 0) && !busy;
  const linePayload = () => lines.map((l) => ({ variantId: l.variantId, productUnitId: l.productUnitId, quantity: Number(l.quantity), refSalePrice: null }));

  function submitInbound() {
    if (!canSubmit) return;
    inbound.mutate({
      branchId: canCrossBranches ? (branchId ?? undefined) : undefined,
      supplierId: supplierId ?? undefined,
      giftType: giftType.trim() || undefined,
      reason: reason.trim() || undefined,
      supplierRef: supplierRef.trim() || undefined,
      estimatedValue: estimatedValue.trim() || undefined,
      notes: notes.trim() || undefined,
      sellable,
      clientRequestId: reqId,
      lines: linePayload(),
    });
  }
  function submitOutbound() {
    if (!canSubmit) return;
    outbound.mutate({
      branchId: canCrossBranches ? (branchId ?? undefined) : undefined,
      customerId: customerId ?? undefined,
      giftType: giftType.trim() || undefined,
      reason: reason.trim() || undefined,
      notes: notes.trim() || undefined,
      campaignId: campaignId ?? undefined,
      clientRequestId: reqId,
      lines: linePayload(),
    });
  }
  function submitCampaign() {
    if (!canCreateCampaign || !campName.trim()) return;
    createCampaign.mutate({
      name: campName.trim(),
      budgetCost: campBudget.trim() || undefined,
      startDate: campStart || undefined,
      endDate: campEnd || undefined,
    });
  }

  // طباعة A4 بهوية المستند بدل window.print() (كان يطبع الشاشة بأشرطتها وأزرار الإجراءات).
  // الصفوف هي المعروضة نفسها (صفحة الخادم الحالية) بلا استعلامٍ جديد — والنطاق مُعلَنٌ في الرأس
  // لأنّ الترقيم خادميّ: الورقة تحمل الصفحة لا كلّ المطابقات.
  function printGiftsList() {
    const branchName = (branches.data ?? []).find((b) => String(b.id) === String(listBranchId))?.name;
    printReportDoc({
      title: "سندات الهدايا",
      headerExtra: [
        { label: "النطاق", value: `الصفحة المعروضة — ${listRows.length.toLocaleString("ar-IQ-u-nu-latn")} من ${listTotal.toLocaleString("ar-IQ-u-nu-latn")}` },
        { label: "الفترة", value: listFrom || listTo ? `${listFrom || "البداية"} — ${listTo || "اليوم"}` : "كل الفترات" },
        { label: "الاتجاه", value: dirFilter === "ALL" ? "الكل" : dirFilter === "IN" ? "واردة" : "صادرة" },
        { label: "الحالة", value: statusFilter === "ALL" ? "كل الحالات" : (STATUS_AR[statusFilter] ?? statusFilter) },
        // البحث يُضيّق الصفوف **خادمياً** (`q` في filterInput) ⇒ إسقاطه من الرأس يُنتج ورقةً
        // تدّعي أنّ التضييق كان بالفلاتر المذكورة وحدها. بقيّةُ شاشات الموجة تذكره — وهذه مثلها.
        { label: "البحث", value: query.trim() || "بلا بحث" },
        ...(elevated ? [{ label: "الفرع", value: branchName ?? "كل الفروع" }] : []),
      ],
      columns: [
        { key: "giftNumber", label: "رقم السند" },
        { key: "direction", label: "الاتجاه" },
        { key: "date", label: "التاريخ" },
        { key: "party", label: "الطرف" },
        { key: "status", label: "الحالة", align: "center" },
        { key: "value", label: "القيمة التقديرية", align: "left" },
      ],
      rows: listRows.map((r) => ({
        giftNumber: r.giftNumber,
        direction: r.direction === "IN" ? "وارد" : "صادر",
        date: r.createdAt ? new Date(r.createdAt as unknown as string).toISOString().slice(0, 10) : "",
        party: r.supplierName ?? r.customerName ?? "—",
        status: STATUS_AR[r.status] ?? r.status,
        value: r.estimatedValue ?? "—",
      })),
      emptyText: "لا توجد سندات هدايا مطابقة.",
    });
  }

  return (
    <div className="mx-auto max-w-6xl space-y-2.5 p-4">
      <PageHeader
        title="الهدايا والمجانيات"
        description="تسجيل الهدايا الواردة من الموردين والصادرة للعملاء وحملاتها."
        actions={
          mode === "list" ? (
            <div className="flex gap-2">
              {canWrite ? (
                <>
                  <Button size="sm" onClick={() => openForm("in")} disabled={!canReceive}>
                    <ArrowDownToLine aria-hidden className="me-1 size-4" />
                    استلام وارد
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => openForm("out")} disabled={!canGive}>
                    <ArrowUpFromLine aria-hidden className="me-1 size-4" />
                    منح هدية صادرة
                  </Button>
                </>
              ) : null}
              {canGiveDigital ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    resetForm();
                    setReqId(crypto.randomUUID());
                    setDigitalGiftOpen(true);
                  }}
                >
                  <CreditCard aria-hidden className="me-1 size-4" />
                  إهداء كرت / اشتراك رقمي
                </Button>
              ) : null}
              {canReports ? (
                <Button size="sm" variant="outline" onClick={() => setMode("report")}>
                  <BarChart3 aria-hidden className="me-1 size-4" />
                  تقرير الهدايا
                </Button>
              ) : null}
              {canCampaigns || canCreateCampaign || canCloseCampaign ? (
                <Button size="sm" variant="outline" onClick={() => setMode("campaigns")}>
                  <Megaphone aria-hidden className="me-1 size-4" />
                  الحملات
                </Button>
              ) : null}
            </div>
          ) : (
            <Button size="sm" variant="outline" onClick={backToList}>
              رجوع للقائمة
            </Button>
          )
        }
      />

      {mode === "list" ? (
        <>
          <ListToolbar
            title="سندات الهدايا"
            count={listTotal}
            loading={list.isLoading}
            search={{ value: query, onChange: setQuery, placeholder: "رقم السند، السبب أو رقم عرض المورّد…" }}
            activeFilterCount={[dirFilter !== "ALL", statusFilter !== "ALL", listBranchId !== "", listFrom, listTo].filter(Boolean).length}
            onResetFilters={resetListFilters}
            onRefresh={() => void list.refetch()}
            refreshing={list.isFetching}
            onPrint={printGiftsList}
            exportSpec={{
              filename: "سندات-الهدايا",
              rows: listRows,
              formats: ["xlsx", "csv"],
              // يجلب **كل** السندات المطابقة للفلاتر (لا الصفحة المعروضة فقط) — نفس نمط Invoices.tsx.
              fetchAll: () =>
                fetchAllPaged<GiftListRow>(
                  (offset, limit) => utils.gifts.list.fetch({ ...listInput, limit, offset }).then((r) => ({ rows: r.rows, total: r.total })),
                  { pageSize: 200 },
                ),
              columns: [
                { key: "giftNumber", header: "رقم السند" },
                { key: "direction", header: "الاتجاه", map: (r) => r.direction === "IN" ? "وارد" : "صادر" },
                { key: "createdAt", header: "التاريخ" },
                { key: "party", header: "الطرف", map: (r) => r.supplierName ?? r.customerName ?? "" },
                { key: "status", header: "الحالة", map: (r) => STATUS_AR[r.status] ?? r.status },
                { key: "estimatedValue", header: "القيمة التقديرية", money: true },
              ],
            }}
            filters={
              <>
                {/* FilterField يُظهر التسمية بصرياً — aria-label وحده لا يُرى (نمط PR #559/#566). */}
                <FilterField label="الاتجاه" asGroup>
                  <div className="flex gap-1">
                    {([
                      ["ALL", "الكل"],
                      ["IN", "واردة"],
                      ["OUT", "صادرة"],
                    ] as [DirFilter, string][]).map(([k, lbl]) => (
                      <Button key={k} size="sm" variant={dirFilter === k ? "default" : "outline"} onClick={() => setDirFilter(k)}>
                        {lbl}
                      </Button>
                    ))}
                  </div>
                </FilterField>
                <FilterField label="الحالة">
                  <AppSelect value={statusFilter} onValueChange={(v) => setStatusFilter(v as StatusFilter)} className="h-8 w-40" size="sm" aria-label="فلتر الحالة">
                    <option value="ALL">كل الحالات</option>
                    {Object.entries(STATUS_AR).map(([k, lbl]) => (
                      <option key={k} value={k}>{lbl}</option>
                    ))}
                  </AppSelect>
                </FilterField>
                {canCrossBranches && (
                  <FilterField label="الفرع">
                    <AppSelect value={listBranchId === "" ? "" : String(listBranchId)} onValueChange={(v) => setListBranchId(v === "" ? "" : Number(v))} className="h-8 w-36" size="sm" aria-label="فلتر الفرع">
                      <option value="">كل الفروع</option>
                      {(branches.data ?? []).map((b) => (
                        <option key={b.id} value={b.id}>{b.name}</option>
                      ))}
                    </AppSelect>
                  </FilterField>
                )}
                <FilterField label="من تاريخ">
                  <Input type="date" value={listFrom} onChange={(e) => setListFrom(e.target.value)} className="h-8 w-36" />
                </FilterField>
                <FilterField label="إلى تاريخ">
                  <Input type="date" value={listTo} onChange={(e) => setListTo(e.target.value)} className="h-8 w-36" />
                </FilterField>
              </>
            }
          />

          <DataTable
            searchable={false}
            data={listRows}
            loading={list.isLoading}
            errorState={{ isError: list.isError, message: list.error?.message, onRetry: () => list.refetch() }}
            emptyText="لا توجد سندات هدايا مطابقة."
            /* المُرقِّم صار داخل الجدول — كان `TablePager` منفصلاً تحته. */
            serverPagination={{ page, onPageChange: setPage, pageSize: PAGE_SIZE, total: listTotal }}
            columns={[
              { id: "number", header: "رقم السند", meta: { kind: "code" }, cell: ({ row }) => <span className="font-medium whitespace-nowrap">{row.original.giftNumber}</span> },
              {
                id: "direction",
                header: "الاتجاه",
                cell: ({ row }) => (
                  <span className={row.original.direction === "IN" ? "text-money-positive" : "text-[var(--sem-info)]"}>
                    {row.original.direction === "IN" ? "وارد" : "صادر"}
                  </span>
                ),
              },
              {
                id: "date",
                header: "التاريخ",
                meta: { kind: "date" },
                cell: ({ row }) =>
                  row.original.createdAt ? new Date(row.original.createdAt as unknown as string).toISOString().slice(0, 10) : "",
              },
              { id: "party", header: "الطرف", cell: ({ row }) => row.original.supplierName ?? row.original.customerName ?? "—" },
              { id: "status", header: "الحالة", meta: { kind: "status" }, cell: ({ row }) => STATUS_AR[row.original.status] ?? row.original.status },
              { id: "value", header: "القيمة التقديرية", meta: { kind: "money" }, cell: ({ row }) => row.original.estimatedValue != null ? fmt(row.original.estimatedValue) : "—" },
              {
                id: "actions",
                header: "إجراء",
                meta: { kind: "actions", stickyActions: false },
                cell: ({ row }) => {
                  const r = row.original;
                  return (
                    <RowActions
                      mode="auto"
                      align="start"
                      actions={[
                        {
                          key: "approve",
                          kind: "approve",
                          label: "اعتماد",
                          icon: Check,
                          hidden: !digitalAccess.can("gifts.approveGift") || (r.direction !== "OUT" || r.status !== "PENDING_APPROVAL" || !canApprove),
                          gate: digitalAccess.canonical ? undefined : { roles: ["manager"], module: "gifts", level: "FULL" },
                          disabled: approve.isPending,
                          disabledReason: `${ACTION_LABELS.approving} — السند`,
                          // يفتح حواراً يعرض بنود السند أوّلاً — لا اعتماد مباشر بلا مراجعة.
                          onSelect: () => {
                            setAllowBudgetOverride(false);
                            setBudgetOverrideRequired(false);
                            setApprovingId(Number(r.id));
                          },
                        },
                        {
                          key: "cancelRequest",
                          kind: "other",
                          label: "إلغاء الطلب",
                          icon: X,
                          // المعلَّق فقط: المُنجَز يُعالَج بعكسٍ محاسبيّ لا بإلغاء حالة.
                          hidden: !digitalAccess.can("gifts.cancelGift") || (r.direction !== "OUT" || r.status !== "PENDING_APPROVAL"),
                          gate: digitalAccess.canonical ? undefined : { module: "gifts", level: "FULL" },
                          disabled: cancelGift.isPending,
                          disabledReason: ACTION_LABELS.cancelling,
                          onSelect: async () => {
                            if (
                              !(await confirmDialog({
                                variant: "warning",
                                title: "إلغاء طلب الهدية؟",
                                description: `سيُلغى الطلب «${r.giftNumber}» المعلَّق. لم يُنفَّذ بعد — الإلغاء لا يمسّ المخزون ولا الحسابات.`,
                                confirmText: "إلغاء الطلب",
                              }))
                            )
                              return;
                            cancelGift.mutate({ giftId: Number(r.id) });
                          },
                        },
                        {
                          key: "reverseGift",
                          kind: "reverse",
                          label: "عكس الهدية",
                          icon: RotateCcw,
                          hidden: !digitalAccess.can("gifts.reverseGift", elevated) || r.status !== "DELIVERED",
                          gate: digitalAccess.canonical ? undefined : { roles: ["manager"], module: "gifts", level: "FULL" },
                          onSelect: () => setReversingGift({ id: Number(r.id), giftNumber: String(r.giftNumber), direction: r.direction as "OUT" | "IN" }),
                        },
                        { key: "print", kind: "print", label: "سند A4", icon: Printer, hidden: !digitalAccess.can("gifts.get"),
                        gate: digitalAccess.canonical ? undefined : { module: "gifts", level: "READ" }, onSelect: () => void printGift(Number(r.id)) },
                        { key: "print-80mm", kind: "print", label: "إيصال 80مم", icon: Printer, hidden: !digitalAccess.can("gifts.get"),
                        gate: digitalAccess.canonical ? undefined : { module: "gifts", level: "READ" }, onSelect: () => void printGiftThermal(Number(r.id)) },
                        { key: "share", kind: "other", label: "إشعار واتساب", icon: MessageCircle, hidden: !digitalAccess.can("gifts.get") || (!r.supplierName && !r.customerName), gate: digitalAccess.canonical ? undefined : { module: "gifts", level: "READ" }, onSelect: () => shareGift(Number(r.id)) },
                      ]}
                    />
                  );
                },
              },
            ]}
          />

          <ReverseGiftDialog
            gift={reversingGift}
            onClose={() => setReversingGift(null)}
            onSuccess={() => {
              void utils.gifts.list.invalidate();
              void utils.gifts.campaignList.invalidate();
            }}
          />
          <Dialog open={approvingId != null} onOpenChange={(open) => { if (!open) { setApprovingId(null); setAllowBudgetOverride(false); setBudgetOverrideRequired(false); } }}>
            <DialogContent className="sm:max-w-lg">
              <DialogHeader>
                <DialogTitle>مراجعة السند قبل الاعتماد</DialogTitle>
                <DialogDescription>
                  {/* عند فشل المعاينة كان الوصف يبقى «جارٍ التحميل…» بينما الجسد يقول «تعذّر
                    * تحميل السند» — رأسٌ يناقض جسده. الانتظارُ يُشتقّ من `isLoading` لا من غياب البيانات. */}
                  {approvePreviewQ.data
                    ? `سند ${approvePreviewQ.data.giftNumber} — ${approvePreviewQ.data.partyName ?? "بلا طرف"}`
                    : approvePreviewQ.isLoading
                      ? ACTION_LABELS.loading
                      : "تعذّر تحميل السند."}
                </DialogDescription>
              </DialogHeader>
              {approvePreviewQ.isLoading ? (
                <div className="py-6 text-center text-sm text-muted-foreground">{ACTION_LABELS.loading}</div>
              ) : approvePreviewQ.data ? (
                <div className="space-y-3">
                  {approvePreviewQ.data.reason && (
                    <div className="text-sm text-muted-foreground">السبب: {approvePreviewQ.data.reason}</div>
                  )}
                  {(approvePreviewQ.data.totalCost != null || approvePreviewQ.data.campaignName) && (
                    <div className="rounded-md border bg-muted/30 p-3 text-xs space-y-1.5">
                      {approvePreviewQ.data.totalCost != null && (
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">التكلفة التقديرية للسند</span>
                          <span className="font-semibold tabular-nums">{fmt(approvePreviewQ.data.totalCost)} د.ع</span>
                        </div>
                      )}
                      {approvePreviewQ.data.campaignName && (
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">الحملة الترويجية</span>
                          <span className="font-medium">{approvePreviewQ.data.campaignName}</span>
                        </div>
                      )}
                      {approvePreviewQ.data.campaignBudgetCost != null && (
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">ميزانية الحملة / المتبقي قبل السند</span>
                          <span className="tabular-nums">
                            {fmt(approvePreviewQ.data.campaignBudgetCost)} د.ع / {fmt(approvePreviewQ.data.campaignRemaining ?? "0")} د.ع
                          </span>
                        </div>
                      )}
                      {(Boolean(approvePreviewQ.data.wouldExceedCampaignBudget) ||
                        budgetOverrideRequired ||
                        (approvePreviewQ.data.totalCost != null &&
                          approvePreviewQ.data.campaignRemaining != null &&
                          D(approvePreviewQ.data.totalCost).gt(D(approvePreviewQ.data.campaignRemaining)))) && (
                          <label className="flex items-center gap-2 pt-1 text-destructive font-medium cursor-pointer">
                            <Checkbox
                              checked={allowBudgetOverride}
                              onCheckedChange={(checked) => setAllowBudgetOverride(checked === true)}
                            />
                            <span>أقرّ بتجاوز سقف ميزانية الحملة واعتماد السند على مسؤوليتي</span>
                          </label>
                        )}
                    </div>
                  )}
                  <DataTable
                    embedded
                    searchable={false}
                    pageSize={Infinity}
                    bounded
                    maxHeightClass="max-h-64"
                    data={approvePreviewQ.data.lines}
                    columns={[
                      { id: "product", header: "المنتج", meta: { width: "wide" }, cell: ({ row }) => row.original.productName },
                      { id: "sku", header: "رمز الصنف", meta: { kind: "code" }, cell: ({ row }) => <span className="text-xs text-muted-foreground">{row.original.sku}</span> },
                      { id: "unit", header: "الوحدة", cell: ({ row }) => row.original.unitName },
                      { id: "qty", header: "الكمية", meta: { kind: "number" }, cell: ({ row }) => formatQuantity(row.original.quantity) },
                    ]}
                  />
                </div>
              ) : (
                <div className="py-6 text-center text-sm text-muted-foreground">تعذّر تحميل السند.</div>
              )}
              <DialogFooter>
                <Button variant="outline" onClick={() => { setApprovingId(null); setAllowBudgetOverride(false); setBudgetOverrideRequired(false); }} disabled={approve.isPending}>إلغاء</Button>
                <Button onClick={() => approvingId != null && approve.mutate({ giftId: approvingId, allowBudgetOverride: allowBudgetOverride || undefined })} disabled={!digitalAccess.can("gifts.approveGift") || approve.isPending || !approvePreviewQ.data || Boolean((Boolean(approvePreviewQ.data.wouldExceedCampaignBudget) || budgetOverrideRequired || (approvePreviewQ.data.totalCost != null && approvePreviewQ.data.campaignRemaining != null && D(approvePreviewQ.data.totalCost).gt(D(approvePreviewQ.data.campaignRemaining)))) && !allowBudgetOverride && role !== "admin")}>
                  {/* القاموس الموحَّد بدل نصٍّ يدويّ — «جارٍ» بألف واحدة وشرطة عمودية عربية في مكانٍ واحد. */}
                  {approve.isPending ? ACTION_LABELS.approving : "اعتماد السند"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      ) : mode === "report" ? (
        <div className="space-y-4 rounded-lg border p-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="gift-rep-from">من</Label>
              <Input id="gift-rep-from" type="date" value={repFrom} onChange={(e) => setRepFrom(e.target.value)} className="h-9 w-40" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="gift-rep-to">إلى</Label>
              <Input id="gift-rep-to" type="date" value={repTo} onChange={(e) => setRepTo(e.target.value)} className="h-9 w-40" />
            </div>
            {report.data && canReports && digitalAccess.costVisible() && (
              <Button variant="outline" size="sm" onClick={printGiftsSummaryReport}>
                <Printer aria-hidden className="size-4" /> طباعة التقرير A4
              </Button>
            )}
          </div>
          {report.isLoading ? (
            <div className="py-6 text-center text-muted-foreground">{ACTION_LABELS.loading}</div>
          ) : report.data && canReports && digitalAccess.costVisible() ? (
            <div className="grid gap-4 md:grid-cols-2">
              {reportTable("الملخّص (مُنجَز)", ["الاتجاه", "عدد", "التكلفة"], report.data.summary.map((x) => [x.direction === "IN" ? "وارد" : "صادر", String(x.count), fmt(x.totalCost)]))}
              {reportTable("حسب النوع/السبب (صادر)", ["النوع", "عدد", "التكلفة"], report.data.byType.map((x) => [x.giftType || "—", String(x.count), fmt(x.totalCost)]))}
              {reportTable("تركّز حسب المُنشئ (كشف إساءة)", ["الموظف", "عدد", "التكلفة"], report.data.byCreator.map((x) => [x.userName || "—", String(x.count), fmt(x.totalCost)]))}
              {reportTable("تركّز حسب العميل (كشف إساءة)", ["العميل", "عدد", "التكلفة"], report.data.byCustomer.map((x) => [x.customerName || "—", String(x.count), fmt(x.totalCost)]))}
            </div>
          ) : null}
        </div>
      ) : mode === "campaigns" ? (
        <div className="space-y-4 rounded-lg border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Megaphone aria-hidden className="size-4" />
              حملة بميزانيّة (اختياريّة) تُفرَض تلقائياً: تجاوزها يُعلِّق الهدية لاعتماد مدير آخر حتى لو كان المُنشئ مديراً.
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={(allCampaigns.data ?? []).length === 0}
              onClick={printGiftsCampaigns}
            >
              <Printer aria-hidden className="size-4" /> طباعة الحملات A4
            </Button>
          </div>

          {canCreateCampaign ? (
            <div className="grid gap-3 sm:grid-cols-4">
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="gift-camp-name">اسم الحملة *</Label>
                <Input id="gift-camp-name" value={campName} onChange={(e) => setCampName(e.target.value)} maxLength={120} placeholder="مثال: حملة العودة للمدارس ٢٠٢٦" />
              </div>
              <div className="space-y-1">
                <Label htmlFor="gift-camp-budget">الميزانيّة (اختياري)</Label>
                <MoneyInput id="gift-camp-budget" value={campBudget} onChange={setCampBudget} placeholder="بلا سقف" ariaLabel="ميزانية الحملة" />
              </div>
              <div className="space-y-1">
                <Label htmlFor="gift-camp-start">تبدأ (اختياري)</Label>
                <Input id="gift-camp-start" type="date" value={campStart} onChange={(e) => setCampStart(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="gift-camp-end">تنتهي (اختياري)</Label>
                <Input id="gift-camp-end" type="date" value={campEnd} onChange={(e) => setCampEnd(e.target.value)} />
              </div>
              <div className="flex items-end">
                <Button size="sm" onClick={submitCampaign} disabled={!digitalAccess.can("gifts.campaignCreate") || (!campName.trim() || createCampaign.isPending)}>
                  <Plus aria-hidden className="me-1 size-4" />
                  إنشاء حملة
                </Button>
              </div>
            </div>
          ) : null}

          <DataTable<CampaignRow>
            embedded
            searchable={false}
            bounded={false}
            pageSize={Infinity}
            data={allCampaigns.data ?? []}
            loading={allCampaigns.isLoading}
            emptyText="لا حملات بعد."
            columns={[
              { id: "name", header: "الاسم", meta: { width: "wide" }, cell: ({ row }) => <span className="font-medium">{row.original.name}</span> },
              {
                id: "status",
                header: "الحالة",
                meta: { kind: "status" },
                cell: ({ row }) => (
                  <span className={row.original.status === "ACTIVE" ? "text-money-positive" : "text-muted-foreground"}>
                    {row.original.status === "ACTIVE" ? "نشطة" : "مغلقة"}
                  </span>
                ),
              },
              {
                id: "range",
                header: "المدى",
                meta: { kind: "date", width: "wide" },
                cell: ({ row }) => (
                  <span className="text-muted-foreground">
                    {row.original.startDate ? new Date(row.original.startDate as unknown as string).toISOString().slice(0, 10) : "—"}
                    {" → "}
                    {row.original.endDate ? new Date(row.original.endDate as unknown as string).toISOString().slice(0, 10) : "—"}
                  </span>
                ),
              },
              {
                id: "budget",
                header: "المُنفَق / الميزانيّة",
                meta: { kind: "money" },
                // budgetCost/spent يُحجَبان (null) خادمياً عمّن لا يرى التكلفة — نمط بقية الشاشة.
                cell: ({ row }) =>
                  !digitalAccess.costVisible() || row.original.spent == null
                    ? "—"
                    : `${fmt(row.original.spent)}${row.original.budgetCost ? ` / ${fmt(row.original.budgetCost)}` : " (بلا سقف)"}`,
              },
              // عمود الإجراء لمن يملك الصلاحية وحده — كما كان `elevated ? <td/> : null`.
              ...(canCloseCampaign
                ? [{
                    id: "actions",
                    header: "إجراء",
                    meta: { kind: "actions" as const },
                    cell: ({ row }: { row: { original: { id: number | string; status: string } } }) => (
                      <RowActions
                        mode="inline"
                        align="start"
                        actions={[{
                          key: "close",
                          kind: "edit",
                          label: "إغلاق",
                          icon: X,
                          hidden: !digitalAccess.can("gifts.campaignClose") || (row.original.status !== "ACTIVE"),
                          gate: digitalAccess.canonical ? undefined : { roles: ["manager"], module: "gifts", level: "FULL" },
                          disabled: closeCampaign.isPending,
                          disabledReason: `${ACTION_LABELS.closing} — الحملة`,
                          onSelect: () => closeCampaign.mutate({ campaignId: Number(row.original.id) }),
                        }]}
                      />
                    ),
                  } as CampaignColumn]
                : []),
            ]}
          />
        </div>
      ) : (
        <div className="space-y-4 rounded-lg border p-4">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Gift aria-hidden className="size-4" />
            {mode === "in"
              ? "استلام بضاعة مجانية من مورد بصفر تكلفة دون قيد شراء أو ذمة."
              : "منح هدية للعميل كمصروف ترويجي (يخضع للاعتماد عند تجاوز العتبة)."}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            {canCrossBranches ? (
              <div className="space-y-1">
                <Label htmlFor="gift-form-branch">الفرع *</Label>
                <AppSelect
                  id="gift-form-branch"
                  aria-label="الفرع"
                  className="h-9 px-2 text-sm"
                  value={String(formBranchId ?? "")}
                  onValueChange={(value) => setFormBranchId(value ? Number(value) : null)}
                >
                  <option value="">— اختر الفرع —</option>
                  {(branches.data ?? []).map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </AppSelect>
              </div>
            ) : null}

            {mode === "in" ? (
              <div className="space-y-1">
                <Label>المورّد (اختياري)</Label>
                <SupplierPicker supplierId={supplierId} onSupplierChange={setSupplierId} label="" />
              </div>
            ) : (
              <div className="space-y-1">
                <Label>العميل (اختياري)</Label>
                <CustomerPicker customerId={customerId} onCustomerChange={setCustomerId} />
              </div>
            )}

            <div className="space-y-1">
              <Label htmlFor="gift-type-input">نوع الهدية (اختياري)</Label>
              <Input id="gift-type-input" value={giftType} onChange={(e) => setGiftType(e.target.value)} placeholder={mode === "in" ? "مثال: عيّنة، اشترِ واحصل" : "مثال: مجاملة، تعويض، حملة"} maxLength={32} />
            </div>

            {mode === "in" ? (
              <>
                <div className="space-y-1">
                  <Label htmlFor="gift-supplier-ref">رقم عرض المورّد (اختياري)</Label>
                  <Input id="gift-supplier-ref" value={supplierRef} onChange={(e) => setSupplierRef(e.target.value)} maxLength={64} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="gift-estimated-val">القيمة التقديرية (اختياري)</Label>
                  <Input id="gift-estimated-val" value={estimatedValue} onChange={(e) => setEstimatedValue(e.target.value)} inputMode="decimal" placeholder="للتقارير فقط — لا تدخل الدفتر" />
                </div>
              </>
            ) : null}

            <div className="space-y-1">
              <Label htmlFor="gift-reason-input">السبب (اختياري)</Label>
              <Input id="gift-reason-input" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={255} />
            </div>

            {mode === "out" ? (
              <div className="space-y-1">
                <Label htmlFor="gift-campaign-select">الحملة (اختياري)</Label>
                <AppSelect
                  id="gift-campaign-select"
                  aria-label="الحملة"
                  className="h-9 px-2 text-sm"
                  value={String(campaignId ?? "")}
                  onValueChange={(value) => setCampaignId(value ? Number(value) : null)}
                >
                  <option value="">— بلا حملة —</option>
                  {(activeCampaigns.data ?? []).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                      {digitalAccess.costVisible() && c.budgetCost ? ` (${fmt(c.spent)}/${fmt(c.budgetCost)} د.ع)` : ""}
                    </option>
                  ))}
                </AppSelect>
              </div>
            ) : null}
          </div>

          {mode === "in" ? (
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <Checkbox checked={sellable} onCheckedChange={(checked) => setSellable(checked === true)} />
              <span>قابل للبيع (يدخل مخزون البيع ويخفّف متوسّط الكلفة)</span>
              {!sellable ? <span className="text-muted-foreground">— للاستخدام الداخليّ/عيّنة: يُوثَّق بلا رفع مخزون</span> : null}
            </label>
          ) : null}

          <div className="space-y-2">
            <Label>المنتجات *</Label>
            {branchId == null ? (
              <div className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">اختر الفرع أولاً لإضافة المنتجات.</div>
            ) : (
              <ProductSearchBar
                invoiceType={mode === "in" ? "PURCHASE" : "SALE"}
                branchId={branchId}
                tier="RETAIL"
                onAddProduct={addLine}
                onNotify={(msg, kind) => (kind === "error" ? notify.err(msg) : notify.info(msg))}
              />
            )}

            {lines.length > 0 ? (
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/50 text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 text-start">المنتج</th>
                      <th className="px-3 py-2 text-start">الوحدة</th>
                      <th className="px-3 py-2 text-start">الكمية</th>
                      <th className="px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((l) => (
                      <tr key={l.key} className="border-t">
                        <td className="px-3 py-2">{l.label}</td>
                        <td className="px-3 py-2">{l.unit}</td>
                        <td className="px-3 py-2">
                          <Input aria-label={`كمية ${l.label}`} value={l.quantity} onChange={(e) => setLineQty(l.key, e.target.value)} inputMode="numeric" className="h-8 w-24" />
                        </td>
                        <td className="px-3 py-2 text-end">
                          <Button size="icon" variant="ghost" onClick={() => removeLine(l.key)} aria-label="حذف السطر">
                            <Trash2 aria-hidden className="size-4" />
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>

          <div className="space-y-1">
            <Label htmlFor="gift-notes-textarea">ملاحظات (اختياري)</Label>
            <Textarea id="gift-notes-textarea" aria-label="ملاحظات" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={500} />
          </div>

          <div className="flex justify-end gap-2 border-t pt-3">
            <Button variant="outline" onClick={backToList}>
              إلغاء
            </Button>
            <Button onClick={mode === "in" ? submitInbound : submitOutbound} disabled={!canSubmit}>
              <Plus aria-hidden className="me-1 size-4" />
              {busy ? ACTION_LABELS.saving : mode === "in" ? "استلام" : "منح الهدية"}
            </Button>
          </div>
        </div>
      )}

      <DigitalQuickIssuanceDialog
        open={digitalGiftOpen}
        onOpenChange={setDigitalGiftOpen}
        initialMode="GIFT"
        hideModeSelector
      />
    </div>
  );
}
