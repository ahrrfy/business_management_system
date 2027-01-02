import { isQuantity } from "@shared/quantity";
import { RowActions, SearchField } from "@/components/list";
import { PageHeader } from "@/components/PageHeader";
import { ProductScanIdentityCard } from "@/components/scan/ProductScanIdentityCard";
import { CameraScanner } from "@/components/scan/CameraScanner";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { confirm } from "@/lib/confirm";
import { fmtDate } from "@/lib/date";
import { exportRows } from "@/lib/export";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { D, fmt, fmtInt, formatQuantity } from "@/lib/money";
import { Input } from "@/components/ui/input";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { groupCategoriesTree } from "@/lib/categoryTree";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useBarcodeScanner } from "@/hooks/useBarcodeScanner";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { FILTER_LABELS } from "@shared/uiContracts";
import { ACTION_LABELS } from "@shared/actionLabels";
import { variantDisplayName, variantDescriptor } from "@shared/variantDisplay";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import { Camera, CheckCircle2, RotateCcw, XCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { InventoryModals } from "@/components/inventory/InventoryModals";
import { LowStockReorderBanner } from "@/components/inventory/LowStockReorderBanner";
import { MakerPendingWithdrawButton } from "@/components/inventory/MakerPendingWithdrawButton";



/** حجم صفحة الأرصدة — onHand يعيد مصفوفة صرفة؛ صفحة مكتملة = «هناك المزيد» (نفس تقريب paginateKeyset). */
const PAGE_SIZE = 50;

type OnHandRow = RouterOutputs["inventory"]["onHand"][number];

function variantLabel(r: { variantName: string | null; color: string | null; size: string | null; sku: string; variantKind?: string | null }): string {
  return variantDescriptor({ productName: "", ...r }) || r.sku;
}

function isSkuRedundantLabel(label: string, sku: string): boolean {
  return !label.trim() || label.trim().toLowerCase() === sku.trim().toLowerCase();
}

/** جداولُ هذه الشاشة كلٌّ داخل بطاقةٍ تحمل عنوانَه وعدَّه — بلا شريطِ حالةٍ لكلّ جدول. */
const PANEL_TABLE = { embedded: true, searchable: false, bounded: false, pageSize: Infinity } as const;

export default function Inventory() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const role = me.data?.role ?? "";
  const canPickBranch = role === "admin"; // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يختاران فرعاً
  const canAdjust = canLifecycleOperation(me.data, "stocktakes.create", role === "admin" || role === "manager" || role === "warehouse");
  // التسوية المضمّنة سطر-بسطر للمدير فقط — المسار المعتمد للجميع صار جلسة جرد موثّقة.
  const canInlineAdjust = canLifecycleOperation(me.data, "inventory.adjust", role === "admin" || role === "manager");
  const myBranch = me.data?.branchId ?? 1;

  const branches = trpc.branches.list.useQuery(undefined, { enabled: canPickBranch });
  const categoriesQ = trpc.catalog.categories.useQuery();

  // الفلاتر في querystring — تنجو من فتح التفاصيل والرجوع وتُشارَك رابطاً.
  // cat: "all" = الكل، "0" = بلا فئة، "<id>" = فئة محدّدة (sentinel لأن AppSelect يعامل "" كـplaceholder).
  const [f, setF, resetF] = useUrlFilters({ q: "", cat: "all", low: "", neg: "", branch: "" });
  const [page, setPage] = useState(0);
  const [lastScannedBarcode, setLastScannedBarcode] = useState<string | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const patchF = (patch: Partial<typeof f>) => {
    setLastScannedBarcode(null);
    setF(patch);
    setPage(0);
  };

  const branchId = canPickBranch && f.branch ? Number(f.branch) : myBranch;
  const lowOnly = f.low === "1";
  const negativeOnly = f.neg === "1";
  const categoryId = f.cat === "all" ? undefined : Number(f.cat);
  const dq = useDebouncedValue(f.q, 200);

  const [err, setErr] = useState("");
  const stockTableRef = useRef<HTMLDivElement>(null);
  const scanIdentityRef = useRef<HTMLDivElement>(null);

  const onHandInput = {
    branchId,
    q: dq.trim() || undefined,
    lowOnly,
    negativeOnly,
    categoryId,
  };
  const onHand = trpc.inventory.onHand.useQuery(
    { ...onHandInput, limit: PAGE_SIZE, offset: page * PAGE_SIZE },
    { enabled: me.data != null },
  );

  // تسوية مضمّنة (سطر واحد في كل مرة)
  const [editing, setEditing] = useState<number | null>(null);
  const [target, setTarget] = useState("");
  const [notes, setNotes] = useState("");
  // P2-#3 (٢٥/٨): سبب التسوية + مرفق إثبات. الأسبابُ الحسّاسة (DAMAGE/LOSS/THEFT) تُلزم المرفق
  // خادمياً؛ الشاشة تُظهر البادج توضيحاً وتضغط الصورة إلى ~600px قبل الإرسال (يوفّر ~90%).
  const ADJUSTMENT_REASONS = [
    { key: "STOCK_TAKE", label: "جرد" },
    { key: "DAMAGE", label: "تالف", requiresProof: true },
    { key: "LOSS", label: "فقد", requiresProof: true },
    { key: "THEFT", label: "سرقة", requiresProof: true },
    { key: "SAMPLE", label: "عيّنة" },
    { key: "INTERNAL_USE", label: "استخدام داخليّ" },
    { key: "GIFT", label: "إهداء" },
    { key: "CORRECTION", label: "تصحيح" },
    { key: "OTHER", label: "أخرى" },
  ] as const;
  type AdjReason = typeof ADJUSTMENT_REASONS[number]["key"];
  const [reason, setReason] = useState<AdjReason | "">("");
  const [attachmentUrl, setAttachmentUrl] = useState<string | null>(null);
  // معاينةُ مرفق الإثبات لطلبٍ معلَّق — يُقرأ عند الفتح (data URL خارج القائمة تخفيفاً).
  const [attachmentPreviewId, setAttachmentPreviewId] = useState<number | null>(null);
  const attachmentPreview = trpc.inventory.adjustmentAttachment.useQuery(
    { id: attachmentPreviewId ?? 0 },
    { enabled: attachmentPreviewId != null },
  );
  const reasonMeta = ADJUSTMENT_REASONS.find((r) => r.key === reason);
  const attachmentRequired = Boolean(reasonMeta && "requiresProof" in reasonMeta && reasonMeta.requiresProof);

  async function handleAttachmentChange(file: File | null) {
    if (!file) { setAttachmentUrl(null); return; }
    if (!/^image\/(jpeg|jpg|png|webp|gif)$/.test(file.type)) {
      setErr("المرفق يجب أن يكون صورة (JPEG/PNG/WebP/GIF)");
      return;
    }
    // ضغطُ الصورة إلى ≤600px عرضاً/طولاً بـcanvas قبل ترميزها base64 — يُخفض الحمولة ~10× ويبقى
    // الدليلُ البصريّ واضحاً. لا نُرسل الصورة الأصلية إذ يحتقن المخطّطُ بلا حاجة.
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 600 / Math.max(bitmap.width, bitmap.height));
    const w = Math.round(bitmap.width * scale);
    const h = Math.round(bitmap.height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) { setErr("تعذّر ضغط الصورة (canvas غير متاح)"); return; }
    ctx.drawImage(bitmap, 0, 0, w, h);
    setAttachmentUrl(canvas.toDataURL("image/jpeg", 0.72));
    setErr("");
  }

  // فصل مهام #٦: التسوية صارت طلباً معلَّقاً يعتمده مديرٌ آخر ⇒ لا تغيير مخزون فوريّ.
  // مراجعة Codex P1 (٢٥/٨): مفتاحُ تكرارٍ مستقرّ لكل جلسة تحرير — نقرٌ مضاعف أو انقطاعُ شبكة يُعيد
  // نفس المفتاح ⇒ الخادمُ يُرجع الطلب الأوّل بدل إنشاء ثانٍ (يمنع الاعتمادَ المزدوج). يُدوَّر عند
  // بدء تحريرٍ جديد أو بعد نجاح الطلب — إعادةُ المحاولة ضمن نفس الجلسة تظلّ بالمفتاح نفسه.
  const adjustKeyRef = useRef<string | null>(null);
  const adjust = trpc.inventory.adjust.useMutation({
    onSuccess: async (result) => {
      adjustKeyRef.current = null; // rotate for next attempt
      setEditing(null);
      setTarget("");
      setNotes("");
      setReason("");
      setAttachmentUrl(null);
      notify.ok(
        result.status === "APPROVED"
          ? "اعتُمدت التسوية تلقائيا وطُبِّقت على المخزون."
          : "سُجِّل طلب تسوية معلَّق — يعتمده مديرٌ آخر (فصل مهام).",
      );
      await Promise.all([
        utils.inventory.pendingAdjustments.invalidate(),
        ...(result.status === "APPROVED"
          ? [
              utils.inventory.onHand.invalidate(),
              utils.inventory.movements.invalidate(),
              utils.inventory.movementsRich.invalidate(),
            ]
          : []),
      ]);
    },
    onError: (e) => setErr(e.message),
  });

  // اعتماد/رفض طلبات التسوية المعلَّقة (للمدير/الأدمن — على طلبات غيره، SOD-04).
  const legacyApprove = role === "admin" || role === "manager";
  const canApprove = canLifecycleOperation(me.data, "inventory.pendingAdjustments", legacyApprove || role === "warehouse");
  const canApproveAdjustment = canLifecycleOperation(me.data, "inventory.approveAdjustment", legacyApprove);
  const canRejectAdjustment = canLifecycleOperation(me.data, "inventory.rejectAdjustment", legacyApprove);
  const canReadRevaluations = canLifecycleOperation(me.data, "inventory.costRevaluations", legacyApprove);
  const canRequestRevaluation = canLifecycleOperation(me.data, "inventory.requestCostRevaluation", legacyApprove);
  const canApproveRevaluation = canLifecycleOperation(me.data, "inventory.approveCostRevaluation", legacyApprove);
  const canRejectRevaluation = canLifecycleOperation(me.data, "inventory.rejectCostRevaluation", legacyApprove);
  const pending = trpc.inventory.pendingAdjustments.useQuery(
    { status: "PENDING_APPROVAL" },
    { enabled: canApprove && me.data != null },
  );
  const pendingRows = pending.data ?? [];
  const approveAdj = trpc.inventory.approveAdjustment.useMutation({
    onSuccess: async () => {
      notify.ok("اعتُمدت التسوية وطُبِّقت على المخزون.");
      await Promise.all([
        utils.inventory.pendingAdjustments.invalidate(),
        utils.inventory.onHand.invalidate(),
        utils.inventory.movements.invalidate(),
        utils.inventory.movementsRich.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });
  // حوار النظام بدل window.prompt — سبب الرفض إلزامي للسجل التدقيقي.
  const [rejectTarget, setRejectTarget] = useState<number | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const rejectAdj = trpc.inventory.rejectAdjustment.useMutation({
    onSuccess: async () => {
      notify.ok("رُفض طلب التسوية.");
      setRejectTarget(null);
      await utils.inventory.pendingAdjustments.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  async function approveFlow(id: number) {
    if (!(await confirm({ title: "اعتماد التسوية", description: "ستُطبَّق التسوية على المخزون ويُرحَّل قيد ADJUST. متابعة؟", confirmText: "اعتماد" }))) return;
    approveAdj.mutate({ id });
  }
  function rejectFlow(id: number) {
    setRejectReason("");
    setRejectTarget(id);
  }

  /* ── إعادة تقييم التكلفة (حوكمة التكلفة — تدقيق ٢٧/٧) ────────────────────────────────
   * تعديل التكلفة من محرّر المنتج مُغلقٌ بنيوياً على صنفٍ له رصيد (يحرّك أصل المخزون بلا قيد).
   * هنا مسارُه المحكوم: طلبٌ بغرضٍ وسببٍ يعتمده مديرٌ ثانٍ فيُرحَّل القيد لكل فرعٍ له رصيد.
   */
  const [revalFor, setRevalFor] = useState<{ variantId: number; label: string } | null>(null);
  const [revalCost, setRevalCost] = useState("");
  const [revalPurpose, setRevalPurpose] = useState<"CORRECTION" | "IMPAIRMENT">("CORRECTION");
  const [revalReason, setRevalReason] = useState("");
  const revalPreview = trpc.inventory.costRevaluationPreview.useQuery(
    { variantId: revalFor?.variantId ?? 0 },
    { enabled: revalFor != null },
  );
  const [revalTab, setRevalTab] = useState<"PENDING_APPROVAL" | "APPROVED" | "REJECTED">("PENDING_APPROVAL");
  const pendingRevals = trpc.inventory.costRevaluations.useQuery(
    { status: revalTab },
    { enabled: canReadRevaluations && me.data != null },
  );
  const revalRows = pendingRevals.data ?? [];
  const requestReval = trpc.inventory.requestCostRevaluation.useMutation({
    onSuccess: async (res) => {
      if (res.status === "APPROVED") {
        notify.ok("اعتُمِدت إعادة التقييم وتحدّثت التكلفة مباشرةً بصلاحية المالك.");
        setRevalFor(null);
        await Promise.all([
          utils.inventory.costRevaluations.invalidate(),
          utils.inventory.onHand.invalidate(),
        ]);
      } else {
        notify.ok("سُجِّل طلب إعادة تقييم معلَّق — يعتمده مديرٌ آخر (فصل مهام).");
        setRevalFor(null);
        await utils.inventory.costRevaluations.invalidate();
      }
    },
    onError: (e) => notify.err(e),
  });
  const approveReval = trpc.inventory.approveCostRevaluation.useMutation({
    onSuccess: async (res) => {
      notify.ok(`اعتُمدت إعادة التقييم — ${fmtInt(res.postedEntries)} قيداً بأثرٍ إجماليّ ${fmt(res.totalValueDelta)}.`);
      await Promise.all([
        utils.inventory.costRevaluations.invalidate(),
        utils.inventory.onHand.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });
  const [revalRejectTarget, setRevalRejectTarget] = useState<number | null>(null);
  const [revalRejectReason, setRevalRejectReason] = useState("");
  const rejectReval = trpc.inventory.rejectCostRevaluation.useMutation({
    onSuccess: async () => {
      notify.ok("رُفض طلب إعادة التقييم.");
      setRevalRejectTarget(null);
      await utils.inventory.costRevaluations.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  // أثر القيمة يُحسب في الشاشة قبل الإرسال بنفس معادلة الخادم (Δالتكلفة × إجمالي الكمية).
  const revalDelta =
    revalPreview.data && revalCost.trim() !== ""
      ? D(revalCost).minus(D(revalPreview.data.costPrice)).times(revalPreview.data.totalQuantity)
      : null;
  const revalReasonOk = revalReason.trim().length >= 10;
  const revalCostOk =
    revalCost.trim() !== "" &&
    revalPreview.data != null &&
    !D(revalCost).isNegative() &&
    !D(revalCost).equals(D(revalPreview.data.costPrice)) &&
    (revalPurpose !== "IMPAIRMENT" || D(revalCost).lt(D(revalPreview.data.costPrice)));

  function startReval(r: { variantId: number; productName: string; sku: string }) {
    setRevalCost("");
    setRevalPurpose("CORRECTION");
    setRevalReason("");
    setRevalFor({ variantId: r.variantId, label: `${r.productName} — ${r.sku}` });
  }
  async function approveRevalFlow(id: number, delta: string) {
    if (
      !(await confirm({
        variant: "danger",
        title: "اعتماد إعادة التقييم",
        description: `ستُحدَّث تكلفة الصنف ويُرحَّل قيد ADJUST بأثرٍ قدره ${fmt(delta)} على أصل المخزون. متابعة؟`,
        confirmText: "اعتماد",
      }))
    )
      return;
    approveReval.mutate({ id });
  }

  function startAdjust(r: { variantId: number; quantity: number }) {
    setErr("");
    adjustKeyRef.current = null; // جلسةُ تحريرٍ جديدة ⇒ مفتاحٌ جديد عند أوّل نقرِ حفظ.
    setEditing(r.variantId);
    setTarget(formatQuantity(r.quantity, { useGrouping: false }));
    setNotes("");
    setReason("");
    setAttachmentUrl(null);
  }
  async function saveAdjust(variantId: number) {
    setErr("");
    const t = Number(target);
    if (!isQuantity(t) || t < 0 || target.trim() === "") {
      setErr("أدخل رصيداً غير سالب بأربع منازل عشرية أو أقل.");
      return;
    }
    // ⭐ P2-#3: السببُ إلزاميّ على الشاشات الجديدة (الخادم يقبل NULL للتوافق الخلفيّ فقط).
    if (!reason) {
      setErr("اختر سببَ التسوية.");
      return;
    }
    if (attachmentRequired && !attachmentUrl) {
      setErr(`السبب «${reasonMeta?.label}» يستلزم مرفقَ إثبات بصريّ — التقط أو ارفع صورة.`);
      return;
    }
    if (
      !(await confirm({
        variant: "danger",
        title: "طلب تسوية الرصيد",
        description: `يُسجَّل طلبٌ لتعديل الرصيد إلى ${t.toLocaleString("ar-IQ-u-nu-latn")} — لا يُطبَّق حتى يعتمده مديرٌ آخر (فصل مهام). متابعة؟`,
        confirmText: "إرسال الطلب",
      }))
    )
      return;
    // نُوَلِّد المفتاح مرّةً فقط لكل جلسة تحرير؛ إعادةُ المحاولة (شبكة/نقر مضاعف) تظلّ بنفس المفتاح
    // ⇒ الخادم يُرجع الطلب الأوّل بدل إنشاء ثانٍ. onSuccess يُصفّره لدورةٍ جديدة.
    if (!adjustKeyRef.current) {
      adjustKeyRef.current = typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `adj-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
    adjust.mutate({
      variantId,
      branchId,
      targetQuantity: t,
      notes: notes.trim() || undefined,
      reason,
      attachmentUrl: attachmentUrl ?? undefined,
      clientRequestId: adjustKeyRef.current,
    });
  }

  /**
   * المسح بحثٌ قاطع لا فلترٌ تراكميّ: نزيل فلاتر الفئة/الحالة التي قد تُخفي مالك الباركود،
   * ونُبقي الفرع فقط لأنه نطاق الرصيد والتسوية الفعلي. الخادم يحل الأساسي والبديل بنفس العقد.
   */
  const handleInventoryBarcode = useCallback((code: string) => {
    setLastScannedBarcode(code);
    setF({ q: code, cat: "all", low: "", neg: "" });
    setPage(0);
  }, [setF]);
  useBarcodeScanner(handleInventoryBarcode, {
    enabled:
      editing == null &&
      rejectTarget == null &&
      revalFor == null &&
      revalRejectTarget == null &&
      attachmentPreviewId == null &&
      !cameraOpen,
  });

  const rows = onHand.data ?? [];
  const scannedSearchActive =
    lastScannedBarcode != null && f.q.trim() === lastScannedBarcode;
  const scannedLookupLoading =
    scannedSearchActive &&
    (dq.trim() !== lastScannedBarcode || onHand.isLoading || onHand.isFetching);
  const scannedRow =
    scannedSearchActive && !scannedLookupLoading
      ? rows.find((row) => row.scanMatch != null) ?? null
      : null;
  useEffect(() => {
    if (!scannedSearchActive) return;
    const frame = window.requestAnimationFrame(() => {
      const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      scanIdentityRef.current?.scrollIntoView({
        behavior: reduceMotion ? "auto" : "smooth",
        block: "center",
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [lastScannedBarcode, scannedSearchActive]);
  // مصفوفة صرفة بلا COUNT — صفحة مكتملة تعني غالباً وجود المزيد (تقريب paginateKeyset في وضع offset).
  const hasMore = rows.length === PAGE_SIZE;
  const lowStockSummary = trpc.inventory.lowStock.useQuery(f.branch ? { branchId: Number(f.branch) } : undefined);
  const canManagePurchases = canLifecycleOperation(me.data, "purchases.createOrder", role === "admin" || role === "manager" || role === "purchasing");
  const activeFilterCount =
    (f.cat !== "all" ? 1 : 0) + (f.low ? 1 : 0) + (f.neg ? 1 : 0) + (f.branch ? 1 : 0) + (f.q ? 1 : 0);

  const exportColumns = [
    { key: "productName" as const, header: "المنتج" },
    {
      key: "sku" as const,
      header: "المتغيّر / رمز الصنف",
      map: (r: OnHandRow) => {
        const lbl = variantLabel(r);
        const sku = r.sku.trim();
        return isSkuRedundantLabel(lbl, sku) ? sku : `${lbl} (${sku})`;
      },
    },
    { key: "quantity" as const, header: "الرصيد", map: (r: OnHandRow) => r.quantity },
    { key: "minStock" as const, header: "الحد الأدنى", map: (r: OnHandRow) => r.minStock ?? 0 },
    {
      key: "isLow" as const,
      header: "الحالة",
      map: (r: OnHandRow) => (D(r.quantity).lte(0) ? "نفد المخزون" : r.isLow ? "منخفض" : "متوفّر"),
    },
  ];

  /*
   * أعمدة «الأرصدة الحالية» — تُبنى في العَرض لأنّها تُغلِق على حالة التسوية المضمّنة
   * (`editing`/`target`/`reason`/`notes`/المرفق) وعلى الصلاحيات. التحرير سطرٌ واحدٌ في
   * كل مرّة، فالجدولُ يبقى جدولَ عرضٍ لا شبكةَ تحرير.
   */
  const stockColumns: ColumnDef<OnHandRow, unknown>[] = [
    {
      id: "productName",
      header: "المنتج",
      accessorFn: (r) => r.productName,
      meta: { width: "wide" },
      cell: ({ row }) => <span className="font-medium">{row.original.productName}</span>,
    },
    {
      id: "variant",
      header: "المتغيّر / رمز الصنف",
      accessorFn: (r) => {
        const lbl = variantLabel(r);
        const sku = r.sku.trim();
        return isSkuRedundantLabel(lbl, sku) ? sku : `${lbl} (${sku})`;
      },
      cell: ({ row }) => {
        const lbl = variantLabel(row.original);
        const sku = row.original.sku.trim();
        if (isSkuRedundantLabel(lbl, sku)) {
          return <span className="text-xs font-mono text-muted-foreground" dir="ltr">{sku}</span>;
        }
        return (
          <span className="text-xs">
            {lbl} <span className="text-muted-foreground font-mono" dir="ltr">({sku})</span>
          </span>
        );
      },
    },
    {
      id: "quantity",
      header: "الرصيد",
      accessorFn: (r) => formatQuantity(r.quantity),
      meta: { kind: "number", align: "center" },
      cell: ({ row }) =>
        editing === row.original.variantId ? (
          <Input
            dir="ltr"
            aria-label={`الرصيد الجديد للصنف ${row.original.productName}`}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            className="h-8 w-24 mx-auto text-center"
            autoFocus
          />
        ) : (
          <span className="font-semibold">{formatQuantity(row.original.quantity)}</span>
        ),
    },
    {
      id: "minStock",
      header: "الحد الأدنى",
      accessorFn: (r) => formatQuantity(r.minStock ?? 0),
      meta: { kind: "number", align: "center" },
      cell: ({ row }) => <span className="text-muted-foreground">{formatQuantity(row.original.minStock ?? 0)}</span>,
    },
    {
      id: "isLow",
      header: "الحالة",
      accessorFn: (r) => (D(r.quantity).lte(0) ? "نفد المخزون" : r.isLow ? "منخفض" : "متوفّر"),
      meta: { kind: "status" },
      cell: ({ row }) => {
        const isOut = D(row.original.quantity).lte(0);
        const label = isOut ? "نفد المخزون" : row.original.isLow ? "منخفض" : "متوفّر";
        const cls = isOut ? "badge-status-cancelled" : row.original.isLow ? "badge-stock-low" : "badge-status-active";
        return <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${cls}`}>{label}</span>;
      },
    },
    {
      id: "lastCountedAt",
      header: "آخر جرد",
      accessorFn: (r) => (r.lastCountedAt ? fmtDate(r.lastCountedAt) : "لم يُجرَد"),
      meta: { kind: "date" },
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground" title="آخر جرد معتمد شمل هذا المنتج">
          {row.original.lastCountedAt ? fmtDate(row.original.lastCountedAt) : "لم يُجرَد"}
        </span>
      ),
    },
    {
      // العمود لكل الأدوار (تحويل/حركات روابط قراءة)، والتسوية تبقى لمن يملكها.
      id: "actions",
      header: "إجراء",
      enableSorting: false,
      meta: { kind: "actions", width: "wide", stickyActions: true },
      cell: ({ row }) => {
        const r = row.original;
        if (canInlineAdjust && editing === r.variantId) {
          return (
            <div className="flex flex-col gap-1 items-stretch min-w-[220px]">
              <AppSelect
                value={reason}
                onValueChange={(v) => setReason(v as AdjReason | "")}
                placeholder="السبب (إلزاميّ)"
                size="sm"
              >
                {ADJUSTMENT_REASONS.map((rr) => (
                  <option key={rr.key} value={rr.key}>
                    {"requiresProof" in rr && rr.requiresProof ? `${rr.label} · يستلزم مرفقاً` : rr.label}
                  </option>
                ))}
              </AppSelect>
              <Input
                aria-label="ملاحظة تعديل الرصيد"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="ملاحظة اختيارية"
                className="h-8 text-xs"
              />
              <label className="text-2xs flex items-center gap-1 justify-center cursor-pointer text-muted-foreground hover:text-primary">
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => handleAttachmentChange(e.target.files?.[0] ?? null)}
                />
                {attachmentUrl
                  ? "صورة مرفقة — اضغط للتغيير"
                  : attachmentRequired
                    ? "التقط/ارفع صورة إثبات (إلزاميّ)"
                    : "إرفاق صورة (اختياريّ)"}
              </label>
              <div className="flex gap-1 justify-center">
                <Button size="sm" onClick={() => saveAdjust(r.variantId)} disabled={adjust.isPending}>
                  {adjust.isPending ? "…" : "حفظ"}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditing(null)} disabled={adjust.isPending}>
                  إلغاء
                </Button>
              </div>
            </div>
          );
        }
        return (
          // menu صريح: عدد الإجراءات الظاهرة يتفاوت بالدور — نثبّت ⋯ لاتساق الصفوف
          <RowActions
            mode="menu"
            actions={[
              {
                key: "stocktake",
                kind: "create",
                label: "جلسة جرد للمنتج",
                hidden: !canAdjust,
                href: `/stocktakes/new?variants=${r.variantId}&name=${encodeURIComponent(`جرد تحقّق — ${r.productName}`)}`,
                gate: { roles: ["warehouse", "manager"], module: "inventory", level: "FULL", operations: ["stocktakes.create"] },
              },
              {
                key: "adjust",
                kind: "edit",
                label: "تسوية مباشرة (مدير)",
                hidden: !canInlineAdjust,
                onSelect: () => startAdjust(r),
                gate: { roles: ["manager"], module: "inventory", level: "FULL", operations: ["inventory.adjust"] },
              },
              {
                key: "revalue",
                kind: "edit",
                label: "إعادة تقييم التكلفة",
                hidden: !canRequestRevaluation,
                onSelect: () => startReval(r),
                gate: { roles: ["manager"], module: "inventory", level: "FULL", operations: ["inventory.requestCostRevaluation"] },
              },
              {
                key: "transfer",
                kind: "create",
                label: "تحويل بين الفروع",
                href: `/inventory?tab=transfers&variantId=${r.variantId}${branchId ? `&fromBranchId=${branchId}` : ""}`,
                gate: { roles: ["warehouse", "manager"], module: "inventory", level: "FULL" },
              },
              {
                key: "moves",
                kind: "view",
                label: "حركات المنتج",
                href: `/inventory-movements?variantId=${r.variantId}`,
                gate: { module: "inventory", level: "READ" },
              },
            ]}
          />
        );
      },
    },
  ];

  return (
    <div className="space-y-2">
      <PageHeader title="المخزون" />

      <div
        role="search"
        aria-label="تصفية وبحث المخزون"
        className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-card/90 px-2.5 py-1.5 shadow-2xs"
      >
        <div className="flex min-w-[220px] flex-1 items-center gap-1.5">
          <SearchField
            className="min-w-0 flex-1"
            value={f.q}
            barcode
            placeholder="ابحث بالاسم أو رمز الصنف أو امسح الباركود…"
            onChange={(value) => {
              setLastScannedBarcode(null);
              patchF({ q: value });
            }}
            onScan={handleInventoryBarcode}
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8 shrink-0"
            onClick={() => setCameraOpen(true)}
            aria-label="مسح باركود المخزون بالكاميرا"
            title="مسح بالكاميرا"
          >
            <Camera aria-hidden className="size-4" />
          </Button>
        </div>

        {canPickBranch && (
          <AppSelect
            id="inv-branch"
            aria-label="الفرع"
            size="sm"
            className="h-8 w-36"
            value={String(branchId)}
            onValueChange={(v) => patchF({ branch: v })}
          >
            {(branches.data ?? []).map((b) => (
              <option key={Number(b.id)} value={String(Number(b.id))}>{b.name}</option>
            ))}
          </AppSelect>
        )}

        <AppSelect
          id="inv-category"
          aria-label="الفئة"
          size="sm"
          className="h-8 w-40"
          value={f.cat}
          onValueChange={(v) => patchF({ cat: v })}
        >
          <option value="all">كل الفئات</option>
          <option value="0">— بلا فئة —</option>
          {groupCategoriesTree(categoriesQ.data ?? []).map(({ top, children }) =>
            children.length ? (
              <optgroup key={top.id} label={top.name}>
                <option value={String(top.id)}>{top.name} (عام)</option>
                {children.map((c) => (
                  <option key={c.id} value={String(c.id)}>{c.name}</option>
                ))}
              </optgroup>
            ) : (
              <option key={top.id} value={String(top.id)}>{top.name}</option>
            ),
          )}
        </AppSelect>

        <div
          role="group"
          aria-label="تصفية سريعة لحالة الرصيد"
          className="inline-flex flex-nowrap items-center gap-1 rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)]"
        >
          <button
            type="button"
            aria-pressed={lowOnly}
            onClick={() => patchF({ low: lowOnly ? "" : "1" })}
            className={`whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] ${
              lowOnly
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-semibold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            تحت الحد الأدنى
          </button>
          <button
            type="button"
            aria-pressed={negativeOnly}
            onClick={() => patchF({ neg: negativeOnly ? "" : "1" })}
            className={`whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] ${
              negativeOnly
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-semibold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            السوالب
          </button>
        </div>

        {activeFilterCount > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => {
              setLastScannedBarcode(null);
              resetF();
              setPage(0);
            }}
          >
            <RotateCcw aria-hidden className="size-3.5" />
            {FILTER_LABELS.reset}
          </Button>
        )}
      </div>

      <LowStockReorderBanner
        branchId={f.branch ? Number(f.branch) : undefined}
        lowCount={lowStockSummary.data?.lowCount ?? 0}
        outOfStockCount={lowStockSummary.data?.outOfStockCount ?? 0}
        lowVariantIds={lowStockSummary.data?.lowVariantIds ?? []}
        canManagePurchases={canManagePurchases}
      />

      {scannedSearchActive && scannedLookupLoading && (
        <div ref={scanIdentityRef}>
          <ProductScanIdentityCard
            productName="المادة"
            sku={lastScannedBarcode}
            barcode={lastScannedBarcode}
            scanned
            loading
          />
        </div>
      )}

      {scannedSearchActive && !scannedLookupLoading && scannedRow && (
        <div ref={scanIdentityRef}>
          <ProductScanIdentityCard
            productName={scannedRow.productName}
            variantName={
              isSkuRedundantLabel(variantLabel(scannedRow), scannedRow.sku)
                ? null
                : variantLabel(scannedRow)
            }
            sku={scannedRow.sku}
            barcode={lastScannedBarcode}
            imageUrl={scannedRow.imageUrl}
            scanMatch={scannedRow.scanMatch}
            scanned
            actionLabel={canInlineAdjust ? "تأكيد المادة وفتح التسوية" : undefined}
            onAction={
              canInlineAdjust
                ? () => {
                    startAdjust(scannedRow);
                    window.requestAnimationFrame(() =>
                      stockTableRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
                    );
                  }
                : undefined
            }
          />
        </div>
      )}

      {scannedSearchActive && !scannedLookupLoading && !scannedRow && (
        <div ref={scanIdentityRef}>
          <Card className="border-destructive/40 bg-destructive/[0.04] py-2.5" role="alert">
            <CardContent className="flex items-start gap-2.5">
              <XCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
              <div>
                <p className="font-bold text-sm text-destructive">الباركود غير مرتبط بأي مادة</p>
                <p className="mt-0.5 text-xs text-muted-foreground" dir="auto">
                  لم يُعثر على باركود أساسي أو بديل مطابق: {lastScannedBarcode}
                </p>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {err && <p className="text-sm text-destructive">{err}</p>}

      {canApprove && pendingRows.length > 0 && (
        <Card>
          <CardHeader><CardTitle className="text-base">طلبات تسوية معلَّقة ({fmtInt(pendingRows.length)})</CardTitle></CardHeader>
          <CardContent className="p-0">
            <DataTable
              {...PANEL_TABLE}
              data={pendingRows}
              columns={[
                {
                  id: "product",
                  header: "المنتج",
                  meta: { width: "wide" },
                  cell: ({ row }) => variantDisplayName({ ...row.original, productName: row.original.productName ?? "" }),
                },
                {
                  id: "change",
                  header: "التغيير",
                  meta: { align: "center" },
                  cell: ({ row }) =>
                    `من ${formatQuantity(row.original.currentQuantity ?? 0)} إلى ${formatQuantity(row.original.targetQuantity)}`,
                },
                {
                  id: "reason",
                  header: "السبب",
                  cell: ({ row }) => {
                    const label = ADJUSTMENT_REASONS.find((x) => x.key === row.original.reason)?.label;
                    return label ? <span className="text-xs">{label}</span> : <span className="text-muted-foreground">—</span>;
                  },
                },
                {
                  id: "notes",
                  header: "ملاحظات + إثبات",
                  meta: { wrap: true },
                  cell: ({ row }) => (
                    <span className="text-muted-foreground text-xs">
                      {row.original.notes || <span>—</span>}
                      {row.original.hasAttachment && (
                        <button
                          type="button"
                          className="ms-2 text-primary underline underline-offset-2"
                          onClick={() => setAttachmentPreviewId(row.original.id)}
                        >
                          عرض الإثبات
                        </button>
                      )}
                    </span>
                  ),
                },
                { id: "requestedBy", header: "طلبها", meta: { width: "actor" }, cell: ({ row }) => row.original.createdByName ?? "—" },
                {
                  id: "action",
                  header: "إجراء",
                  meta: { kind: "actions", width: "wide" },
                  cell: ({ row }) => {
                    const r = row.original;
                    const mine = r.createdBy != null && Number(r.createdBy) === Number(me.data?.id);
                    if (r.status !== "PENDING_APPROVAL") {
                      return (
                        <span className="text-xs text-muted-foreground">
                          {r.status === "APPROVED" ? "اعتُمد" : "رُفض"}
                          {r.approvedAt ? ` — ${fmtDate(r.approvedAt)}` : ""}
                          {r.rejectionReason ? ` (${r.rejectionReason})` : ""}
                        </span>
                      );
                    }
                    // فصلُ المهام: المُنشئ لا يعتمد طلبَه — يظهر له زر سحب الطلب قبل الاعتماد.
                    if (mine) return <MakerPendingWithdrawButton kind="adjustment" requestId={r.id} />;
                    if (!canApproveAdjustment && !canRejectAdjustment) {
                      return <span className="text-xs text-muted-foreground">بانتظار اعتماد مدير الفرع</span>;
                    }
                    return (
                      <div className="flex items-center justify-center gap-2">
                        <Button size="sm" onClick={() => approveFlow(r.id)} disabled={!canApproveAdjustment || approveAdj.isPending}>
                          <CheckCircle2 aria-hidden className="size-4 ml-1" /> اعتماد
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => rejectFlow(r.id)} disabled={!canRejectAdjustment || rejectAdj.isPending}>
                          <XCircle aria-hidden className="size-4 ml-1" /> رفض
                        </Button>
                      </div>
                    );
                  },
                },
              ]}
            />
          </CardContent>
        </Card>
      )}

      {/* P2-#3: معاينةُ مرفق الإثبات — يُقرأ data URL بشكلٍ مستقلٍّ عن قائمة الطلبات. */}
      <Dialog open={attachmentPreviewId != null} onOpenChange={(v) => !v && setAttachmentPreviewId(null)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>مرفق إثبات — طلب #{attachmentPreviewId}</DialogTitle>
            <DialogDescription>
              الصورة مُقدَّمة من مُنشئ الطلب لتوثيق سببٍ حسّاس (تالف/فقد/سرقة). يعتمدها المُعتمِد ضمن الأدلّة.
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-40 flex items-center justify-center">
            {attachmentPreview.isLoading ? (
              <span className="text-sm text-muted-foreground">جارٍ تحميل الصورة…</span>
            ) : attachmentPreview.data?.attachmentUrl ? (
              <img
                src={attachmentPreview.data.attachmentUrl}
                alt="مرفق إثبات التسوية"
                className="max-h-[60vh] max-w-full rounded-md"
              />
            ) : (
              <span className="text-sm text-muted-foreground">لا مرفق مسجّل لهذا الطلب.</span>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {canReadRevaluations && (revalRows.length > 0 || revalTab !== "PENDING_APPROVAL") && (
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle className="text-base">
              إعادة تقييم التكلفة ({fmtInt(revalRows.length)})
            </CardTitle>
            {/* المعتمَد لا يختفي: حركةُ قيمةٍ بلا نقد يلزمها سجلٌّ يُظهرها بمستندها وفاعلها. */}
            <div className="w-56">
              <AppSelect
                value={revalTab}
                onValueChange={(v) => setRevalTab(v as "PENDING_APPROVAL" | "APPROVED" | "REJECTED")}
                size="sm"
                aria-label="حالة طلبات إعادة التقييم"
              >
                <option value="PENDING_APPROVAL">معلَّقة</option>
                <option value="APPROVED">معتمَدة</option>
                <option value="REJECTED">مرفوضة</option>
              </AppSelect>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            <DataTable
              {...PANEL_TABLE}
              data={revalRows}
              emptyText="لا طلبات في هذه الحالة."
              columns={[
                {
                  id: "product",
                  header: "المنتج",
                  meta: { width: "wide" },
                  cell: ({ row }) => `${row.original.productName} — ${row.original.variantLabel}`,
                },
                {
                  id: "cost",
                  header: "التكلفة",
                  meta: { kind: "number", align: "center" },
                  cell: ({ row }) => `${fmt(row.original.oldCost)} ← ${fmt(row.original.newCost)}`,
                },
                { id: "qty", header: "الكمية", meta: { kind: "number", align: "center" }, cell: ({ row }) => formatQuantity(row.original.expectedQuantity) },
                {
                  id: "delta",
                  header: "أثر القيمة",
                  meta: { kind: "number", align: "center" },
                  cell: ({ row }) => (
                    <span className={D(row.original.expectedValueDelta).isNegative() ? "text-money-negative" : "text-money-positive"}>
                      {fmt(row.original.expectedValueDelta)}
                    </span>
                  ),
                },
                {
                  id: "purpose",
                  header: "الغرض والسبب",
                  meta: { wrap: true },
                  cell: ({ row }) => (
                    <span className="text-muted-foreground">
                      {row.original.purpose === "IMPAIRMENT" ? "هبوط قيمة" : "تصحيح تكلفة"} — {row.original.reason}
                    </span>
                  ),
                },
                { id: "requestedBy", header: "طلبها", meta: { width: "actor" }, cell: ({ row }) => row.original.createdByName ?? "—" },
                {
                  id: "action",
                  header: revalTab === "PENDING_APPROVAL" ? "إجراء" : "الحسم",
                  meta: { kind: "actions", width: "wide" },
                  cell: ({ row }) => {
                    const r = row.original;
                    if (r.status !== "PENDING_APPROVAL") {
                      return (
                        <span className="text-xs text-muted-foreground">
                          {r.status === "APPROVED" ? "اعتمد" : "رفض"}
                          {r.approvedAt ? ` — ${fmtDate(r.approvedAt)}` : ""}
                          {r.rejectionReason ? ` (${r.rejectionReason})` : ""}
                        </span>
                      );
                    }
                    // فصلُ المهام كما في طلبات التسوية أعلاه.
                    if (Number(r.createdBy) === Number(me.data?.id)) {
                      return <MakerPendingWithdrawButton kind="costRevaluation" requestId={r.id} />;
                    }
                    return (
                      <div className="flex items-center justify-center gap-2">
                        <Button size="sm" onClick={() => approveRevalFlow(r.id, r.expectedValueDelta)} disabled={!canApproveRevaluation || approveReval.isPending}>
                          <CheckCircle2 aria-hidden className="size-4 ml-1" /> اعتماد
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => { setRevalRejectReason(""); setRevalRejectTarget(r.id); }}
                          disabled={!canRejectRevaluation || rejectReval.isPending}
                        >
                          <XCircle aria-hidden className="size-4 ml-1" /> رفض
                        </Button>
                      </div>
                    );
                  },
                },
              ]}
            />
          </CardContent>
        </Card>
      )}

      <Card ref={stockTableRef}>
        <CardHeader className="flex-row items-center justify-between py-2.5">
          <CardTitle className="text-base">الأرصدة الحالية</CardTitle>
          <div className="flex items-center gap-3">
            <span className="text-xs text-muted-foreground">
              {onHand.isLoading ? ACTION_LABELS.loading : `${fmtInt(rows.length)} في الصفحة`}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={onHand.isLoading}
              onClick={() =>
                // تصدير شامل لكل النتائج المطابقة للفلاتر (لا الصفحة المعروضة فقط) — onHand مصفوفة صرفة.
                exportRows<OnHandRow>(
                  () =>
                    fetchAllPaged<OnHandRow>(
                      (offset, fetchLimit) =>
                        utils.inventory.onHand
                          .fetch({ ...onHandInput, limit: fetchLimit, offset })
                          .then((arr) => ({ rows: arr })),
                      { pageSize: 500 },
                    ),
                  { filename: "المخزون", columns: exportColumns },
                )
              }
            >
              تصدير Excel
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <DataTable<OnHandRow>
            columns={stockColumns}
            data={rows}
            searchable={false}
            externalFiltersActive={activeFilterCount > 0}
            loading={onHand.isLoading}
            errorState={{ isError: onHand.isError, message: onHand.error?.message, onRetry: () => void onHand.refetch() }}
            getRowClassName={(r) => (r.isLow ? "!bg-[var(--sem-warn-bg)]" : undefined)}
            emptyText={page > 0 ? "لا صفوف في هذه الصفحة — ارجع للصفحة السابقة." : "لا منتجات برصيد في هذا الفرع. أضف رصيداً افتتاحياً أو سجّل استلام شراء."}
            emptyFilteredState={(
              <div className="space-y-2">
                <div>لا منتجات مطابقة للبحث أو الفلاتر الحالية.</div>
                <Button variant="outline" size="sm" onClick={resetF}>
                  {FILTER_LABELS.reset}
                </Button>
              </div>
            )}
            serverPagination={{ page, onPageChange: setPage, pageSize: PAGE_SIZE, hasMore, isFetching: onHand.isFetching }}
          />
        </CardContent>
      </Card>

      <InventoryModals
        rejectTarget={rejectTarget}
        setRejectTarget={setRejectTarget}
        rejectReason={rejectReason}
        setRejectReason={setRejectReason}
        rejectAdjIsPending={rejectAdj.isPending}
        onRejectAdj={() => {
          if (rejectTarget == null || !rejectReason.trim()) return;
          rejectAdj.mutate({ id: rejectTarget, reason: rejectReason.trim() });
        }}
        revalFor={revalFor}
        setRevalFor={setRevalFor}
        revalPreview={revalPreview}
        revalCost={revalCost}
        setRevalCost={setRevalCost}
        revalPurpose={revalPurpose}
        setRevalPurpose={setRevalPurpose}
        revalDelta={revalDelta}
        revalReason={revalReason}
        setRevalReason={setRevalReason}
        revalCostOk={revalCostOk}
        revalReasonOk={revalReasonOk}
        requestRevalIsPending={requestReval.isPending}
        onRequestReval={() => {
          if (revalFor == null) return;
          requestReval.mutate({
            variantId: revalFor.variantId,
            newCost: D(revalCost).toFixed(2),
            purpose: revalPurpose,
            reason: revalReason.trim(),
          });
        }}
        revalRejectTarget={revalRejectTarget}
        setRevalRejectTarget={setRevalRejectTarget}
        revalRejectReason={revalRejectReason}
        setRevalRejectReason={setRevalRejectReason}
        rejectRevalIsPending={rejectReval.isPending}
        onRejectReval={() => {
          if (revalRejectTarget == null || !revalRejectReason.trim()) return;
          rejectReval.mutate({ id: revalRejectTarget, reason: revalRejectReason.trim() });
        }}
      />

      <CameraScanner
        open={cameraOpen}
        onClose={() => setCameraOpen(false)}
        onDetect={(barcode) => {
          setCameraOpen(false);
          handleInventoryBarcode(barcode);
        }}
      />
    </div>
  );
}
