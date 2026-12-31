import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
// تعريف البطاقات والاشتراكات المعروضة للبيع. كل بطاقة تُنشئ منتجاً خدمياً تلقائياً (بلا مخزون)
// وتُربط بفرع أو أكثر. قواعد الهامش هنا تُستعمل لاحقاً لاشتقاق سعر اليوم — البطاقة لا تظهر
// في الكاشير قبل نشر سعر لها في شاشة أسعار اليوم.
import { PageHeader } from "@/components/PageHeader";
import { ListToolbar, RowActions } from "@/components/list";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MoneyInput } from "@/components/form/MoneyInput";
import { ImageUploader, type ImageItem } from "@/components/form/ImageUploader";
import {
  DigitalCardThumbnail,
  resolveImageFormSubmission,
  toExistingImageItems,
} from "@/components/digitalCards/DigitalCardImage";
import { AppSelect } from "@/components/ui/AppSelect";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { fmtAr } from "@/lib/money";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { ArrowDown, ArrowUp, Columns3, Plus, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useSearch } from "wouter";

type OfferingRow = RouterOutputs["digitalCards"]["offerings"]["list"][number];
type OfferingType = OfferingRow["offeringType"];
type PricingMode = OfferingRow["pricingMode"];
type OfferingAssignment = OfferingRow["assignments"][number];
type AssignmentField = "deviceCode" | "walletName";

const OFFERING_TYPE: Record<string, string> = {
  TELECOM_CARD: "كارت اتصالات",
  GLOBAL_CARD: "بطاقة عالمية",
  EDUCATIONAL_SUBSCRIPTION: "اشتراك تعليمي",
  OTHER: "أخرى",
};
const PRICING_MODE: Record<string, string> = {
  FIXED_MARGIN: "ربح ثابت",
  PERCENT_MARGIN: "نسبة من حصة المزوّد",
  FIXED_PLUS_PERCENT: "ثابت + نسبة",
  FIXED_SELL_PRICE: "سعر بيع محدّد إدارياً",
};

const OFFERING_COLUMNS = [
  { key: "product", label: "البطاقة", locked: true },
  { key: "provider", label: "المزوّد", locked: false },
  { key: "device", label: "الجهاز المسند", locked: false },
  { key: "wallet", label: "المحفظة المسندة", locked: false },
  { key: "type", label: "النوع", locked: false },
  { key: "faceValue", label: "القيمة الاسمية", locked: false },
  { key: "pricingMode", label: "طريقة حساب السعر", locked: false },
  { key: "minimumMargin", label: "أقل ربح مسموح", locked: false },
  { key: "studentData", label: "بيانات الطالب مطلوبة", locked: false },
  { key: "status", label: "الحالة", locked: false },
  { key: "actions", label: "إجراء", locked: true },
] as const;
type OfferingColumnKey = (typeof OFFERING_COLUMNS)[number]["key"];
type OfferingColumnVisibility = Record<OfferingColumnKey, boolean>;
const COLUMN_VISIBILITY_KEY = "digital-offerings:columns:v1";

function defaultColumnVisibility(): OfferingColumnVisibility {
  return Object.fromEntries(OFFERING_COLUMNS.map((column) => [column.key, true])) as OfferingColumnVisibility;
}

function loadColumnVisibility(): OfferingColumnVisibility {
  const defaults = defaultColumnVisibility();
  if (typeof window === "undefined") return defaults;
  try {
    const stored = JSON.parse(window.localStorage.getItem(COLUMN_VISIBILITY_KEY) ?? "{}") as Record<string, unknown>;
    for (const column of OFFERING_COLUMNS) {
      if (!column.locked && typeof stored[column.key] === "boolean") {
        defaults[column.key] = stored[column.key] as boolean;
      }
    }
  } catch {
    // التفضيل بصري فقط؛ فشل التخزين لا يمنع عرض الجدول كاملاً.
  }
  return defaults;
}

function todayYmd(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function assignmentFallback(
  settlementMode: OfferingRow["settlementMode"],
  field: AssignmentField,
) {
  return settlementMode === "POSTPAID" && field === "walletName"
    ? "الدفع للمزوّد لاحقاً — لا يوجد رصيد جهاز"
    : "غير مسند";
}

function assignmentExport(
  assignments: OfferingAssignment[],
  settlementMode: OfferingRow["settlementMode"],
  field: AssignmentField,
) {
  if (assignments.length === 0) return "غير مسند";
  return assignments
    .map((assignment) =>
      `${assignment[field] ?? assignmentFallback(settlementMode, field)} — ${assignment.branchName}`,
    )
    .join("، ");
}

function OfferingAssignmentsCell({
  assignments,
  settlementMode,
  field,
}: {
  assignments: OfferingAssignment[];
  settlementMode: OfferingRow["settlementMode"];
  field: AssignmentField;
}) {
  if (assignments.length === 0) {
    return (
      <span className="inline-flex rounded-full px-2 py-0.5 text-xs badge-stock-out">
        غير مسند
      </span>
    );
  }

  return (
    <div className="min-w-36 space-y-1.5">
      {assignments.map((assignment) => {
        const value = assignment[field];
        const postpaidWithoutWallet =
          settlementMode === "POSTPAID" && field === "walletName" && value == null;
        return (
          <div key={assignment.branchId} className="space-y-0.5">
            {value ? (
              <div
                className={field === "deviceCode" ? "font-mono text-xs font-medium" : "font-medium"}
                dir={field === "deviceCode" ? "ltr" : "auto"}
              >
                {value}
              </div>
            ) : (
              <span
                className={`inline-flex rounded-full px-2 py-0.5 text-xs ${postpaidWithoutWallet ? "badge-status-neutral" : "badge-stock-out"}`}
              >
                {assignmentFallback(settlementMode, field)}
              </span>
            )}
            <div className="text-xs text-muted-foreground">{assignment.branchName}</div>
          </div>
        );
      })}
    </div>
  );
}

export default function DigitalOfferings() {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const canManageCentralCatalog =
    me.data?.role === "admin" || me.data?.isOwner === true;
  const list = digitalAccess.query("digitalCards.offerings.list", trpc.digitalCards.offerings.list.useQuery(undefined, { enabled: digitalAccess.can("digitalCards.offerings.list") }));
  const providers = digitalAccess.query("digitalCards.providers.list", trpc.digitalCards.providers.list.useQuery(undefined, { enabled: digitalAccess.can("digitalCards.providers.list") }));
  const branches = digitalAccess.query("branches.list", trpc.branches.list.useQuery(undefined, { enabled: digitalAccess.can("branches.list") }));
  const wallets = digitalAccess.query("digitalCards.wallets.list", trpc.digitalCards.wallets.list.useQuery({ isActive: true }, { enabled: digitalAccess.can("digitalCards.wallets.list") }));
  const search = useSearch();
  const [filterProviderId, setFilterProviderId] = useState<string>("");
  const [filterOfferingId, setFilterOfferingId] = useState<string>("");
  const [unlinkedOnly, setUnlinkedOnly] = useState<boolean>(false);
  const [orderBranchId, setOrderBranchId] = useState<number | null>(null);
  useEffect(() => {
    const sp = new URLSearchParams(search);
    const b = sp.get("branchId");
    const p = sp.get("providerId") ?? sp.get("provider");
    const oId = sp.get("offeringId");
    const f = sp.get("filter");
    if (b && /^\d+$/.test(b)) setOrderBranchId(Number(b));
    if (p && /^\d+$/.test(p)) setFilterProviderId(p);
    setFilterOfferingId(oId && /^\d+$/.test(oId) ? oId : "");
    setUnlinkedOnly(f === "unlinked");
  }, [search]);
  useEffect(() => {
    if (orderBranchId == null && (branches.data?.length ?? 0) > 0) {
      const defaultBranch = me.data?.branchId ?? branches.data?.[0]?.id ?? null;
      if (defaultBranch != null) setOrderBranchId(Number(defaultBranch));
    }
  }, [orderBranchId, branches.data, me.data?.branchId]);

  const rows = list.data ?? [];
  const [query, setQuery] = useState("");
  const [visibleColumns, setVisibleColumns] = useState<OfferingColumnVisibility>(loadColumnVisibility);
  const visibleColumnCount = OFFERING_COLUMNS.filter((column) => visibleColumns[column.key]).length;
  const columnVisible = (key: OfferingColumnKey) => visibleColumns[key];

  useEffect(() => {
    try {
      window.localStorage.setItem(COLUMN_VISIBILITY_KEY, JSON.stringify(visibleColumns));
    } catch {
      // وضع الخصوصية أو امتلاء التخزين لا يمنع اختيار الأعمدة في الجلسة الحالية.
    }
  }, [visibleColumns]);

  function setColumnVisible(key: OfferingColumnKey, visible: boolean) {
    if (OFFERING_COLUMNS.find((column) => column.key === key)?.locked) return;
    setVisibleColumns((current) => ({ ...current, [key]: visible }));
  }

  const visibleRows = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("ar");
    const activeWalletsById = new Map(
      (wallets.data ?? []).map((w) => [Number(w.id), w]),
    );
    const filtered = rows.filter((o) => {
      if (filterOfferingId && String(o.id) !== filterOfferingId) return false;
      if (filterProviderId && String(o.providerId) !== filterProviderId) return false;
      if (unlinkedOnly && !filterOfferingId) {
        const hasUnlinkedOrMismatch =
          o.assignments.length === 0 ||
          (o.settlementMode === "PREPAID" &&
            o.assignments.some((a) => {
              if (a.walletId == null) return true;
              const w = activeWalletsById.get(Number(a.walletId));
              return !w || Number(w.providerId) !== Number(o.providerId) || Number(w.branchId) !== Number(a.branchId);
            }));
        if (!hasUnlinkedOrMismatch) return false;
      }
      if (!q) return true;
      return [
        o.productName,
        o.supplierName,
        OFFERING_TYPE[o.offeringType],
        PRICING_MODE[o.pricingMode],
        ...o.assignments.flatMap((assignment) => [
          assignment.deviceCode,
          assignment.walletName,
          assignment.branchName,
        ]),
      ].some((v) =>
        String(v ?? "")
          .toLocaleLowerCase("ar")
          .includes(q),
      );
    });
    if (orderBranchId == null) return filtered;
    return [...filtered].sort((a, b) => {
      const oa = a.assignments.find((x) => x.branchId === orderBranchId)?.displayOrder ?? 9999;
      const ob = b.assignments.find((x) => x.branchId === orderBranchId)?.displayOrder ?? 9999;
      return oa !== ob ? oa - ob : a.id - b.id;
    });
  }, [rows, query, filterProviderId, unlinkedOnly, orderBranchId]);

  const activeProviders = (providers.data ?? []).filter((p) => p.isActive);

  const [formOpen, setFormOpen] = useState(false);
  const [editId, setEditId] = useState<number | null>(null);
  const [fProviderId, setFProviderId] = useState("");
  const [fName, setFName] = useState("");
  const [fType, setFType] = useState<OfferingType>("TELECOM_CARD");
  const [fRequiresStudent, setFRequiresStudent] = useState(false);
  const [fSubscriptionDurationDays, setFSubscriptionDurationDays] = useState("");
  const [fFaceValue, setFFaceValue] = useState("");
  const [fPricingMode, setFPricingMode] = useState<PricingMode>("FIXED_MARGIN");
  const [fFixedMargin, setFFixedMargin] = useState("0");
  const [fMarginPercent, setFMarginPercent] = useState("0");
  const [fMinimumMargin, setFMinimumMargin] = useState("0");
  const [fMarginsRedacted, setFMarginsRedacted] = useState(false);
  const [fRoundingStep, setFRoundingStep] = useState("250");
  const [fBranchIds, setFBranchIds] = useState<number[]>([]);
  const [fWalletByBranch, setFWalletByBranch] = useState<Record<number, string>>({});
  const [fInitialCost, setFInitialCost] = useState("");
  const [fInitialSellPrice, setFInitialSellPrice] = useState("");
  const [fImageItems, setFImageItems] = useState<ImageItem[]>([]);

  function invalidate() {
    void utils.digitalCards.offerings.list.invalidate();
    void utils.digitalCards.offerings.get.invalidate();
    void utils.digitalCards.pos.listCards.invalidate();
    void utils.digitalCards.pos.confirmCard.invalidate();
  }

  const createMut = trpc.digitalCards.offerings.create.useMutation({
    onSuccess: () => {
      invalidate();
      void utils.digitalCards.pricing.getMorningSheet.invalidate();
      setFormOpen(false);
      notify.ok(
        "حفظت البطاقة واسعارها كمسودة",
        "راجعها ثم ثبتها وانشرها من شاشة اسعار اليوم.",
      );
    },
    onError: (e) => notify.err(e),
  });
  const updateMut = trpc.digitalCards.offerings.update.useMutation({
    onSuccess: () => {
      invalidate();
      setFormOpen(false);
      notify.ok("حُفظت التعديلات");
    },
    onError: (e) => notify.err(e),
  });
  const toggleMut = trpc.digitalCards.offerings.toggle.useMutation({
    onSuccess: () => invalidate(),
    onError: (e) => notify.err(e),
  });
  const reorderMut = trpc.digitalCards.offerings.reorder.useMutation({
    onSuccess: () => {
      invalidate();
      notify.ok("حفظ ترتيب عرض البطاقات في الفرع");
    },
    onError: (e) => notify.err(e),
  });

  function moveOffering(offeringId: number, direction: -1 | 1) {
    if (orderBranchId == null || !digitalAccess.can("digitalCards.offerings.reorder")) return;
    const branchAssigned = visibleRows.filter((r) =>
      r.assignments.some((a) => a.branchId === orderBranchId),
    );
    const idx = branchAssigned.findIndex((r) => r.id === offeringId);
    const targetIdx = idx + direction;
    if (idx < 0 || targetIdx < 0 || targetIdx >= branchAssigned.length) return;
    const reordered = [...branchAssigned];
    const [moved] = reordered.splice(idx, 1);
    reordered.splice(targetIdx, 0, moved);
    reorderMut.mutate({
      branchId: orderBranchId,
      order: reordered.map((r, i) => ({ offeringId: r.id, displayOrder: i })),
    });
  }
  const initialPriceMut = trpc.digitalCards.pricing.saveDraft.useMutation({
    onError: (e) => notify.err(e),
  });

  const detail = digitalAccess.query("digitalCards.offerings.get", trpc.digitalCards.offerings.get.useQuery(
    { id: editId ?? 0 },
    { enabled: digitalAccess.can("digitalCards.offerings.get") && (formOpen && editId != null) },
  ));

  function openAdd() {
    setEditId(null);
    setFProviderId("");
    setFName("");
    setFType("TELECOM_CARD");
    setFRequiresStudent(false);
    setFSubscriptionDurationDays("");
    setFFaceValue("");
    setFPricingMode("FIXED_MARGIN");
    setFFixedMargin("0");
    setFMarginPercent("0");
    setFMinimumMargin("0");
    setFMarginsRedacted(false);
    setFRoundingStep("250");
    setFBranchIds([]);
    setFWalletByBranch({});
    setFInitialCost("");
    setFInitialSellPrice("");
    setFImageItems([]);
    setFormOpen(true);
  }

  function openEdit(o: OfferingRow) {
    setEditId(o.id);
    setFProviderId(String(o.providerId));
    setFName(o.productName);
    setFType(o.offeringType);
    setFRequiresStudent(o.requiresStudentData);
    setFSubscriptionDurationDays(o.subscriptionDurationDays != null ? String(o.subscriptionDurationDays) : "");
    setFFaceValue(o.faceValue ?? "");
    setFPricingMode(o.pricingMode);
    const marginsHidden =
      o.fixedMargin == null &&
      o.marginPercent == null &&
      o.minimumMargin == null;
    setFMarginsRedacted(marginsHidden);
    setFFixedMargin(o.fixedMargin ?? "");
    setFMarginPercent(o.marginPercent ?? "");
    setFMinimumMargin(o.minimumMargin ?? "");
    setFRoundingStep(o.roundingStep);
    setFImageItems(toExistingImageItems(o.ownImageUrl));
    // الفروع تصل من استعلام التفاصيل (get) لأن قائمة العرض لا تحملها.
    setFBranchIds([]);
    setFWalletByBranch({});
    setFormOpen(true);
  }

  // فروع البطاقة تصل من استعلام التفاصيل (قائمة العرض لا تحملها) ⇒ تُزامَن عند وصولها.
  const detailForId = detail.data?.id;
  useEffect(() => {
    if (editId != null && detailForId === editId) {
      if (detail.data?.subscriptionDurationDays !== undefined) {
        setFSubscriptionDurationDays(detail.data.subscriptionDurationDays != null ? String(detail.data.subscriptionDurationDays) : "");
      }
      setFBranchIds(detail.data?.branches.map((b) => b.branchId) ?? []);
      setFWalletByBranch(Object.fromEntries(
        (detail.data?.branches ?? []).map((b) => [b.branchId, b.walletId != null ? String(b.walletId) : ""]),
      ));
    }
  }, [editId, detailForId, detail.data]);

  function toggleBranch(id: number) {
    setFBranchIds((prev) => {
      if (!prev.includes(id)) return [...prev, id];
      setFWalletByBranch((walletsByBranch) => {
        const next = { ...walletsByBranch };
        delete next[id];
        return next;
      });
      return prev.filter((x) => x !== id);
    });
  }

  function submitForm() {
    if (!digitalAccess.can(`digitalCards.offerings.${editId != null ? "update" : "create"}`) || (editId == null && !digitalAccess.can("digitalCards.pricing.saveDraft"))) return;
    const name = fName.trim();
    if (!name) return notify.err("اسم البطاقة مطلوب");
    if (fBranchIds.length === 0)
      return notify.err("اختر فرعاً واحداً على الأقل");

    const selectedProvider = (providers.data ?? []).find((p) => p.id === Number(fProviderId));
    if (selectedProvider?.settlementMode === "PREPAID") {
      const missingWalletBranch = fBranchIds.find((branchId) => !Number(fWalletByBranch[branchId]));
      if (missingWalletBranch != null) {
        const branchName = (branches.data ?? []).find((b) => b.id === missingWalletBranch)?.name;
        return notify.err(`اختر حساب رصيد جهاز المزوّد لفرع ${branchName ?? missingWalletBranch}`);
      }
    }

    const parsedDuration = fSubscriptionDurationDays.trim() ? Number(fSubscriptionDurationDays.trim()) : null;
    if (parsedDuration != null && (!Number.isInteger(parsedDuration) || parsedDuration < 1 || parsedDuration > 3650)) {
      return notify.err("مدة الاشتراك بالايام يجب ان تكون رقما صحيحا بين 1 و 3650");
    }
    const baseFields = {
      name,
      offeringType: fType,
      requiresStudentData: fRequiresStudent,
      subscriptionDurationDays: fType === "EDUCATIONAL_SUBSCRIPTION" ? parsedDuration : null,
      faceValue: fFaceValue.trim() || null,
      branches: fBranchIds.map((branchId) => ({
        branchId,
        walletId: selectedProvider?.settlementMode === "PREPAID"
          ? Number(fWalletByBranch[branchId])
          : null,
      })),
    };
    const pricingFields = {
      pricingMode: fPricingMode,
      fixedMargin: fFixedMargin || "0",
      marginPercent: fMarginPercent || "0",
      minimumMargin: fMinimumMargin || "0",
      roundingStep: fRoundingStep || "250",
    };

    const imageUrl = resolveImageFormSubmission(fImageItems);

    if (editId != null) {
      updateMut.mutate({
        id: editId,
        ...baseFields,
        ...(canManageCentralCatalog && !fMarginsRedacted ? pricingFields : {}),
        ...(imageUrl !== undefined ? { imageUrl } : {}),
      });
      return;
    }
    const providerId = Number(fProviderId);
    if (!providerId) return notify.err("اختر المزوّد");
    if (!fInitialCost.trim() || !fInitialSellPrice.trim()) {
      return notify.err("أدخل تكلفة الشراء وسعر البيع الأول للبطاقة");
    }
    createMut.mutate({
      providerId,
      ...baseFields,
      ...pricingFields,
      ...(imageUrl ? { imageUrl } : {}),
      initialPrice: {
        businessDate: todayYmd(),
        providerShare: fInitialCost,
        sellPrice: fInitialSellPrice,
      },
    });
  }

  async function toggle(o: OfferingRow) {
    if (
      o.isActive &&
      !(await confirm({
        variant: "danger",
        title: "تعطيل البطاقة",
        description: `لن تظهر «${o.productName}» في شبكة بطاقات الكاشير. المبيعات السابقة وأسعارها التاريخية تبقى كما هي. متابعة؟`,
        confirmText: "تعطيل",
      }))
    )
      return;
    toggleMut.mutate({ id: o.id, isActive: !o.isActive });
  }

  const saving =
    createMut.isPending || updateMut.isPending || initialPriceMut.isPending;
  const editing = editId != null;
  const selectedProvider = (providers.data ?? []).find(
    (p) => p.id === Number(fProviderId),
  );

  /*
   * طباعة A4 بهوية المستند بدل `window.print()` (كان يطبع الشاشة بشريط الأدوات ومنتقي
   * الأعمدة والأزرار). الأعمدة تتبع **منتقي أعمدة الشاشة نفسه** (`columnVisible`) كما كانت
   * طباعة الشاشة تتبعه، والصفوف هي `visibleRows` المعروضة بعد البحث ⇒ توحيد ناقلٍ لا تغيير
   * لما يُطبَع. أفقيّ لأنّ الأعمدة تبلغ عشرة بنصوص إسنادٍ طويلة.
   */
  function printOfferings() {
    const columns = [
      { key: "productName", label: "البطاقة" },
      ...(columnVisible("provider") ? [{ key: "supplierName", label: "المزوّد" }] : []),
      ...(columnVisible("device") ? [{ key: "device", label: "الجهاز المسند" }] : []),
      ...(columnVisible("wallet") ? [{ key: "wallet", label: "المحفظة المسندة" }] : []),
      ...(columnVisible("type") ? [{ key: "offeringType", label: "النوع" }] : []),
      ...(columnVisible("faceValue") ? [{ key: "faceValue", label: "القيمة الاسمية", align: "left" as const }] : []),
      ...(columnVisible("pricingMode") ? [{ key: "pricingMode", label: "طريقة حساب السعر" }] : []),
      ...(columnVisible("minimumMargin") ? [{ key: "minimumMargin", label: "أقل ربح مسموح", align: "left" as const }] : []),
      ...(columnVisible("studentData") ? [{ key: "requiresStudentData", label: "بيانات الطالب مطلوبة", align: "center" as const }] : []),
      ...(columnVisible("status") ? [{ key: "isActive", label: "الحالة", align: "center" as const }] : []),
    ];
    printReportDoc({
      title: "البطاقات والاشتراكات",
      orientation: "landscape",
      headerExtra: [
        { label: "عدد البطاقات", value: visibleRows.length.toLocaleString("ar-IQ-u-nu-latn") },
        { label: "البحث", value: query.trim() || "بلا بحث" },
      ],
      columns,
      rows: visibleRows.map((o) => ({
        productName: o.productName,
        supplierName: o.supplierName,
        device: assignmentExport(o.assignments, o.settlementMode, "deviceCode"),
        wallet: assignmentExport(o.assignments, o.settlementMode, "walletName"),
        offeringType: OFFERING_TYPE[o.offeringType] ?? o.offeringType,
        faceValue: o.faceValue ? fmtAr(o.faceValue) : "—",
        pricingMode: PRICING_MODE[o.pricingMode] ?? o.pricingMode,
        minimumMargin: o.minimumMargin == null ? "مخفي" : fmtAr(o.minimumMargin),
        requiresStudentData: o.requiresStudentData ? "نعم" : "لا",
        isActive: o.isActive ? "مفعّلة" : "معطّلة",
      })),
      emptyText: "لا بطاقات مطابقة.",
    });
  }

  /*
   * أعمدة قائمة البطاقات — الإظهار/الإخفاء يبقى بيد منتقي الأعمدة الخاصّ بالشاشة
   * (`columnVisible`)، فالعمود المخفيّ لا يُبنى أصلاً كما كان في الجدول الخامّ.
   */
  const offeringColumns: ColumnDef<OfferingRow, unknown>[] = [
    {
      id: "productName",
      header: "البطاقة",
      accessorFn: (o) => o.productName,
      meta: { width: "wide" },
      cell: ({ row }) => {
        const o = row.original;
        return (
          <div className="flex items-center gap-2.5">
            <DigitalCardThumbnail
              src={o.effectiveImageUrl}
              alt={o.productName}
              fallback="card"
              className="size-9 shrink-0"
            />
            <div className="min-w-0">
              <div className="font-medium">{o.productName}</div>
              {o.hasCustomImage && (
                <span className="inline-block rounded-full bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                  صورة مخصّصة
                </span>
              )}
              {!o.hasCustomImage && o.inheritsProviderLogo && (
                <span className="inline-block rounded-full bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                  شعار المزوّد
                </span>
              )}
            </div>
          </div>
        );
      },
    },
    ...(columnVisible("provider")
      ? ([{ id: "supplierName", header: "المزوّد", accessorFn: (o) => o.supplierName, cell: ({ row }) => row.original.supplierName }] as ColumnDef<OfferingRow, unknown>[])
      : []),
    ...(columnVisible("device")
      ? ([
          {
            id: "device",
            header: "الجهاز المسند",
            accessorFn: (o) => assignmentExport(o.assignments, o.settlementMode, "deviceCode"),
            meta: { wrap: true },
            cell: ({ row }) => (
              <OfferingAssignmentsCell assignments={row.original.assignments} settlementMode={row.original.settlementMode} field="deviceCode" />
            ),
          },
        ] as ColumnDef<OfferingRow, unknown>[])
      : []),
    ...(columnVisible("wallet")
      ? ([
          {
            id: "wallet",
            header: "المحفظة المسندة",
            accessorFn: (o) => assignmentExport(o.assignments, o.settlementMode, "walletName"),
            meta: { wrap: true },
            cell: ({ row }) => (
              <OfferingAssignmentsCell assignments={row.original.assignments} settlementMode={row.original.settlementMode} field="walletName" />
            ),
          },
        ] as ColumnDef<OfferingRow, unknown>[])
      : []),
    ...(columnVisible("type")
      ? ([
          {
            id: "offeringType",
            header: "النوع",
            accessorFn: (o) => OFFERING_TYPE[o.offeringType] ?? o.offeringType,
            cell: ({ row }) => <span className="text-muted-foreground">{OFFERING_TYPE[row.original.offeringType] ?? row.original.offeringType}</span>,
          },
        ] as ColumnDef<OfferingRow, unknown>[])
      : []),
    ...(columnVisible("faceValue")
      ? ([
          {
            id: "faceValue",
            header: "القيمة الاسمية",
            accessorFn: (o) => (o.faceValue ? fmtAr(o.faceValue) : "—"),
            meta: { kind: "money" },
            cell: ({ row }) => (row.original.faceValue ? fmtAr(row.original.faceValue) : "—"),
          },
        ] as ColumnDef<OfferingRow, unknown>[])
      : []),
    ...(columnVisible("pricingMode")
      ? ([
          {
            id: "pricingMode",
            header: "طريقة حساب السعر",
            accessorFn: (o) => PRICING_MODE[o.pricingMode] ?? o.pricingMode,
            cell: ({ row }) => <span className="text-muted-foreground">{PRICING_MODE[row.original.pricingMode] ?? row.original.pricingMode}</span>,
          },
        ] as ColumnDef<OfferingRow, unknown>[])
      : []),
    ...(columnVisible("minimumMargin")
      ? ([
          {
            id: "minimumMargin",
            header: "أقل ربح مسموح",
            accessorFn: (o) => (o.minimumMargin == null ? "مخفي" : fmtAr(o.minimumMargin)),
            meta: { kind: "money" },
            cell: ({ row }) =>
              row.original.minimumMargin == null ? (
                <span className="text-xs text-muted-foreground">مخفي</span>
              ) : (
                fmtAr(row.original.minimumMargin)
              ),
          },
        ] as ColumnDef<OfferingRow, unknown>[])
      : []),
    ...(columnVisible("studentData")
      ? ([
          {
            id: "requiresStudentData",
            header: "بيانات الطالب مطلوبة",
            accessorFn: (o) => (o.requiresStudentData ? "نعم" : "لا"),
            meta: { align: "center" },
            cell: ({ row }) => (row.original.requiresStudentData ? "نعم" : "لا"),
          },
        ] as ColumnDef<OfferingRow, unknown>[])
      : []),
    ...(columnVisible("status")
      ? ([
          {
            id: "isActive",
            header: "الحالة",
            accessorFn: (o) => (o.isActive ? "مفعّلة" : "معطّلة"),
            meta: { kind: "status" },
            cell: ({ row }) => (
              <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${row.original.isActive ? "badge-status-active" : "badge-stock-out"}`}>
                {row.original.isActive ? "مفعّلة" : "معطّلة"}
              </span>
            ),
          },
        ] as ColumnDef<OfferingRow, unknown>[])
      : []),
    {
      id: "actions",
      header: "إجراء",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => (
        <RowActions
          actions={[
            {
              key: "moveUp",
              kind: "other",
              label: "تحريك لاعلى",
              icon: ArrowUp,
              disabled: reorderMut.isPending,
              onSelect: () => moveOffering(row.original.id, -1),
              hidden: orderBranchId == null || !digitalAccess.can("digitalCards.offerings.reorder") || !row.original.assignments.some((a) => a.branchId === orderBranchId),
            },
            {
              key: "moveDown",
              kind: "other",
              label: "تحريك لاسفل",
              icon: ArrowDown,
              disabled: reorderMut.isPending,
              onSelect: () => moveOffering(row.original.id, 1),
              hidden: orderBranchId == null || !digitalAccess.can("digitalCards.offerings.reorder") || !row.original.assignments.some((a) => a.branchId === orderBranchId),
            },
            {
              key: "edit",
              kind: "edit",
              label: "تعديل",
              onSelect: () => openEdit(row.original),
              hidden: !digitalAccess.can("digitalCards.offerings.update"),
              gate: digitalAccess.canonical ? undefined : { roles: ["manager"], module: "digital_cards", level: "FULL" },
            },
            {
              key: "toggle",
              kind: "approve",
              label: row.original.isActive ? "تعطيل" : "تفعيل",
              variant: row.original.isActive ? "destructive" : "default",
              disabled: toggleMut.isPending,
              disabledReason: "توجد عملية تحديث قيد التنفيذ",
              onSelect: () => void toggle(row.original),
              hidden: !canManageCentralCatalog || !digitalAccess.can("digitalCards.offerings.toggle"),
              gate: digitalAccess.canonical ? undefined : { roles: ["manager"], module: "digital_cards", level: "FULL" },
            },
          ]}
        />
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title="البطاقات والاشتراكات"
        description="تعريف البطاقات والاشتراكات وربط كل منها بالمزوّد ومحفظة البيع."
        actions={
          <Button
            size="sm"
            onClick={openAdd}
            disabled={!canManageCentralCatalog || !digitalAccess.can("digitalCards.offerings.create") || !digitalAccess.can("digitalCards.pricing.saveDraft") || activeProviders.length === 0}
          >
            <Plus className="size-4" /> بطاقة جديدة
          </Button>
        }
      />

      {activeProviders.length === 0 && !providers.isLoading && (
        <Card>
          <CardContent className="p-4 text-sm text-muted-foreground">
            لا مزوّدين مفعّلين — عرّف مزوّداً من تبويب المزوّدين قبل إضافة
            بطاقات.
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <ListToolbar
            title="قائمة البطاقات"
            count={visibleRows.length}
            loading={list.isLoading}
            search={{
              value: query,
              onChange: setQuery,
              placeholder: "البطاقة، المزوّد، النوع أو قاعدة التسعير…",
            }}
            onResetFilters={() => { setQuery(""); setFilterProviderId(""); setUnlinkedOnly(false); }}
            onRefresh={() => void list.refetch()}
            refreshing={list.isFetching}
            onPrint={printOfferings}
            exportSpec={{
              filename: "البطاقات-والاشتراكات",
              rows: visibleRows,
              formats: ["xlsx", "csv"],
              columns: [
                { key: "productName", header: "البطاقة" },
                { key: "supplierName", header: "المزوّد" },
                {
                  key: "assignments",
                  header: "الجهاز المسند",
                  map: (o) => assignmentExport(o.assignments, o.settlementMode, "deviceCode"),
                },
                {
                  key: "assignments",
                  header: "المحفظة المسندة",
                  map: (o) => assignmentExport(o.assignments, o.settlementMode, "walletName"),
                },
                {
                  key: "offeringType",
                  header: "النوع",
                  map: (o) => OFFERING_TYPE[o.offeringType] ?? o.offeringType,
                },
                { key: "faceValue", header: "القيمة الاسمية", money: true },
                {
                  key: "pricingMode",
                  header: "قاعدة التسعير",
                  map: (o) => PRICING_MODE[o.pricingMode] ?? o.pricingMode,
                },
                {
                  key: "minimumMargin",
                  header: "أقل هامش",
                  money: true,
                  map: (o) => (o.minimumMargin == null ? "مخفي" : o.minimumMargin),
                },
                {
                  key: "isActive",
                  header: "الحالة",
                  map: (o) => (o.isActive ? "مفعّلة" : "معطّلة"),
                },
              ],
            }}
          >
            {(branches.data?.length ?? 0) > 0 && (
              <div className="w-44">
                <AppSelect
                  aria-label="فرع ترتيب العرض"
                  value={orderBranchId == null ? "" : String(orderBranchId)}
                  onValueChange={(v) => setOrderBranchId(v ? Number(v) : null)}
                >
                  {(branches.data ?? []).map((b) => (
                    <option key={b.id} value={String(b.id)}>
                      ترتيب: {b.name}
                    </option>
                  ))}
                </AppSelect>
              </div>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="outline" size="sm">
                  <Columns3 aria-hidden className="size-4" />
                  الأعمدة {visibleColumnCount}/{OFFERING_COLUMNS.length}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-h-80 min-w-56 overflow-y-auto text-right">
                <DropdownMenuLabel>اختيار معلومات الجدول</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {OFFERING_COLUMNS.map((column) => (
                  <DropdownMenuCheckboxItem
                    key={column.key}
                    checked={visibleColumns[column.key]}
                    disabled={column.locked}
                    onCheckedChange={(value) => setColumnVisible(column.key, Boolean(value))}
                    onSelect={(event) => event.preventDefault()}
                  >
                    {column.label}
                  </DropdownMenuCheckboxItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => setVisibleColumns(defaultColumnVisibility())}>
                  <RotateCcw aria-hidden className="size-4" />
                  إظهار كل الأعمدة
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </ListToolbar>
        </CardHeader>
        <CardContent className="p-0">
          {/*
           * `embedded` هنا مقصودٌ لسببٍ إضافيّ فوق كتم شريط الحالة: هذه الشاشة تملك
           * **منتقيَ أعمدةٍ خاصاً بها** في شريط الأدوات أعلاه (بأعمدةٍ مقفلة وحفظٍ في
           * localStorage) — ومنتقي DataTable المدمج كان سيظهر بجانبه فيصير منتقيان
           * متنازعان على نفس الجدول. و`pageSize=Infinity` لازمٌ مع `embedded` وإلّا
           * حُبست الصفوف بعد الخمسين بلا شريط ترقيم.
           */}
          <DataTable<OfferingRow>
            embedded
            searchable={false}
            pageSize={Infinity}
            data={visibleRows}
            columns={offeringColumns}
            externalFiltersActive={query.trim() !== ""}
            loading={list.isLoading}
            errorState={{ isError: list.isError, message: list.error?.message, onRetry: () => void list.refetch() }}
            getRowClassName={(o) => (o.isActive ? undefined : "opacity-60")}
            emptyText="لا بطاقات بعد — عرّف أوّل بطاقة لمزوّد مفعّل."
            /* بلا هذه يبقى `externalFiltersActive` بلا أثر، فيُقال «عرّف أوّل بطاقة» بينما
               البطاقات موجودةٌ ومحجوبةٌ بالبحث وحده. */
            emptyFilteredState="لا بطاقات مطابقة للبحث."
          />
        </CardContent>
      </Card>

      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{editing ? "تعديل بطاقة" : "إضافة بطاقة"}</DialogTitle>
            <DialogDescription>
              أدخِل بيانات البطاقة الأساسية ثم تكلفة الشراء وسعر البيع الأول
              بعبارات واضحة. الربح والقيود والمحفظة تُرحّل تلقائياً في الخلفية.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-sm font-medium" htmlFor="do-provider">
                  المزوّد
                </label>
                <AppSelect
                  id="do-provider"
                  value={fProviderId}
                  disabled={editing}
                  onValueChange={(next) => { setFProviderId(next); setFWalletByBranch({}); }}
                >
                  <option value="">— اختر المزوّد —</option>
                  {activeProviders.map((p) => (
                    <option key={p.id} value={String(p.id)}>
                      {p.supplierName}
                    </option>
                  ))}
                </AppSelect>
              </div>
              <div className="space-y-1">
                <label className="text-sm font-medium" htmlFor="do-type">
                  النوع
                </label>
                <AppSelect
                  id="do-type"
                  value={fType}
                  onValueChange={(next) => {
                    const type = next as OfferingType;
                    setFType(type);
                    if (type === "EDUCATIONAL_SUBSCRIPTION") {
                      setFRequiresStudent(true);
                    }
                  }}
                >
                  {Object.entries(OFFERING_TYPE).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </AppSelect>
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="do-offering-name" className="text-sm font-medium">اسم البطاقة</label>
              <Input
                id="do-offering-name"
                aria-label="اسم البطاقة"
                value={fName}
                onChange={(e) => setFName(e.target.value)}
                placeholder="كارت آسياسيل 10 آلاف"
                dir="auto"
                autoFocus
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-sm font-medium">
                  القيمة الاسمية (اختياري)
                </label>
                <MoneyInput
                  value={fFaceValue}
                  onChange={setFFaceValue}
                  ariaLabel="القيمة الاسمية"
                />
                <p className="text-xs text-muted-foreground">
                  القيمة المطبوعة على الكرت — للعرض والتمييز فقط، لا تُسعّر بها.
                </p>
              </div>
              <div className="space-y-1">
                <label className="text-sm font-medium" htmlFor="do-pricing-mode">
                  قاعدة التسعير والهامش
                </label>
                <AppSelect
                  id="do-pricing-mode"
                  value={fPricingMode}
                  disabled={!canManageCentralCatalog}
                  onValueChange={(v) => setFPricingMode(v as PricingMode)}
                >
                  {Object.entries(PRICING_MODE).map(([k, v]) => (
                    <option key={k} value={k}>{v}</option>
                  ))}
                </AppSelect>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-4">
              <div className="space-y-1">
                <label className="text-xs font-medium">الربح الثابت</label>
                <MoneyInput value={fFixedMargin} onChange={setFFixedMargin} ariaLabel="الربح الثابت" disabled={!canManageCentralCatalog || fMarginsRedacted} />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium">نسبة الهامش (%)</label>
                <MoneyInput value={fMarginPercent} onChange={setFMarginPercent} ariaLabel="نسبة الهامش" disabled={!canManageCentralCatalog || fMarginsRedacted} />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium">اقل ربح مسموح</label>
                <MoneyInput value={fMinimumMargin} onChange={setFMinimumMargin} ariaLabel="اقل ربح مسموح" disabled={!canManageCentralCatalog || fMarginsRedacted} />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium">خطوة التقريب</label>
                <MoneyInput value={fRoundingStep} onChange={setFRoundingStep} ariaLabel="خطوة التقريب" disabled={!canManageCentralCatalog} />
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-sm font-medium">صورة البطاقة (اختياري)</label>
                {fImageItems.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setFImageItems([])}
                  >
                    <RotateCcw aria-hidden className="size-3.5" />
                    استعادة شعار المزوّد
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                يُترك فارغاً لوراثة شعار المزوّد تلقائياً
              </p>
              {fImageItems.length === 0 && selectedProvider?.logoUrl && (
                <div className="flex items-center gap-2.5 rounded-md border bg-muted/20 p-2 text-xs text-muted-foreground">
                  <DigitalCardThumbnail
                    src={selectedProvider.logoUrl}
                    alt={selectedProvider.supplierName}
                    fallback="provider"
                    className="size-8 shrink-0"
                  />
                  <span>ترث هذه البطاقة شعار «{selectedProvider.supplierName}» تلقائياً.</span>
                </div>
              )}
              <ImageUploader
                value={fImageItems}
                onChange={setFImageItems}
                maxItems={1}
                singlePrimary={false}
                hint="PNG · JPG · WEBP — يُترك فارغاً لوراثة شعار المزوّد تلقائياً"
              />
            </div>

            {!editing && (
              <div className="rounded-lg border bg-muted/20 p-3 space-y-3">
                <div>
                  <p className="font-medium">سعر اليوم الأول</p>
                  <p className="text-xs text-muted-foreground">
                    يُحفظ كمسوّدة لكل فرع محدد أدناه، ثم تثبّته وتنشره من «أسعار
                    اليوم».
                  </p>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label className="text-sm font-medium">
                      تكلفة الشراء علينا
                    </label>
                    <MoneyInput
                      value={fInitialCost}
                      onChange={setFInitialCost}
                      ariaLabel="تكلفة الشراء علينا"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-sm font-medium">
                      سعر البيع للعميل
                    </label>
                    <MoneyInput
                      value={fInitialSellPrice}
                      onChange={setFInitialSellPrice}
                      ariaLabel="سعر البيع للعميل"
                    />
                  </div>
                </div>
              </div>
            )}

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="size-4"
                checked={fRequiresStudent}
                disabled={fType === "EDUCATIONAL_SUBSCRIPTION"}
                onChange={(e) => setFRequiresStudent(e.target.checked)}
              />
              تتطلّب اسم الطالب ورقم هاتفه عند البيع
            </label>

            {fType === "EDUCATIONAL_SUBSCRIPTION" && (
              <div className="rounded-lg border bg-muted/20 p-3 space-y-2">
                <div className="space-y-1">
                  <label className="text-xs font-medium" htmlFor="do-sub-days">
                    مدة الاشتراك المرجعية بالايام (اختياري)
                  </label>
                  <Input
                    id="do-sub-days"
                    type="number"
                    min={1}
                    max={3650}
                    dir="ltr"
                    disabled={!canManageCentralCatalog}
                    value={fSubscriptionDurationDays}
                    onChange={(e) => setFSubscriptionDurationDays(e.target.value)}
                    placeholder="مثال: 30 او 365"
                  />
                </div>
                <p className="text-xs text-muted-foreground">
                  النظام يسجل البيع ورقم الاشتراك وبيانات الطالب ومدة الاشتراك المرجعية للعرض والتدقيق.
                </p>
              </div>
            )}

            <div className="space-y-1">
              <span className="text-sm font-medium">
                الفروع التي تُعرض فيها
              </span>
              <div className="space-y-2 rounded-md border p-3">
                {(branches.data ?? []).map((b) => (
                  <div key={b.id} className="grid items-center gap-2 sm:grid-cols-[minmax(10rem,1fr)_minmax(14rem,2fr)]">
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="size-4"
                        checked={fBranchIds.includes(b.id)}
                        onChange={() => toggleBranch(b.id)}
                      />
                      {b.name}
                    </label>
                    {fBranchIds.includes(b.id) && (providers.data ?? []).find((p) => p.id === Number(fProviderId))?.settlementMode === "PREPAID" && (
                      <AppSelect
                        aria-label={`محفظة ${b.name}`}
                        value={fWalletByBranch[b.id] ?? ""}
                        onValueChange={(next) => setFWalletByBranch((prev) => ({ ...prev, [b.id]: next }))}
                      >
                        <option value="">— اختر حساب رصيد الجهاز لهذا الفرع —</option>
                        {(wallets.data ?? [])
                          .filter((w) => w.providerId === Number(fProviderId) && w.branchId === b.id && w.isActive)
                          .map((w) => (
                            <option key={w.id} value={String(w.id)}>
                              {w.currentBalance == null || w.reservedBalance == null
                                ? `${w.name} — الرصيد مخفي`
                                : `${w.name} — المتاح ${fmtAr(String(Number(w.currentBalance) - Number(w.reservedBalance)))}`}
                            </option>
                          ))}
                      </AppSelect>
                    )}
                  </div>
                ))}
              </div>
              {(providers.data ?? []).find((p) => p.id === Number(fProviderId))?.settlementMode === "PREPAID" && (
                <p className="text-xs text-muted-foreground">اختر حساب رصيد جهاز المزوّد في كل فرع؛ منه يُحجز ويُخصم مبلغ الكرت تلقائياً.</p>
              )}
            </div>
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setFormOpen(false)}
            >
              إلغاء
            </Button>
            <Button size="sm" onClick={submitForm} disabled={!digitalAccess.can(`digitalCards.offerings.${editing ? "update" : "create"}`) || (!editing && !digitalAccess.can("digitalCards.pricing.saveDraft")) || saving}>
              {saving ? ACTION_LABELS.saving : "حفظ"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
