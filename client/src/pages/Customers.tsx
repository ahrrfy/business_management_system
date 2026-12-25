import { PRICE_TIER_LABELS as TIER_LABEL } from "@shared/terms";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { CopyInline } from "@/components/CopyButton";
import { FILTER_LABELS } from "@shared/uiContracts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { BalanceCell } from "@/components/BalanceBadge";
import { CustomerCodBalanceBadges } from "@/components/customers/CustomerCodBalanceBadges";
import { ImportDialog } from "@/components/import/ImportDialog";
import { FilterField, ListToolbar, RowActions } from "@/components/list";
import { SelectionBar, useRowSelection } from "@/components/list/SelectionBar";
import { DataTable } from "@/components/data-table/DataTable";
import { StackedEntityCell } from "@/components/data-table/StackedEntityCell";
import type { ColumnDef } from "@tanstack/react-table";
import { useFocusHighlight } from "@/components/search/useFocusHighlight";
import { CustomerFollowUpDialog, type FollowUpValue } from "@/components/customers/CustomerFollowUpDialog";
import { Badge } from "@/components/ui/badge";
import { useClipboard } from "@/hooks/useClipboard";
import { confirm } from "@/lib/confirm";
import { formatCustomerCard, formatTableAsTSV } from "@/lib/copy/formatters";
import { CUSTOMER_FIELDS, CUSTOMER_IMPORT_META } from "@/lib/importFields";
import type { CustomerImportRow } from "@/lib/importTypes";
import { D, fmtAr as fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { Phone, User, Gift, MessageSquarePlus } from "lucide-react";
import { buildOperationalContactMessage, toIraqiIntl, sanitizeForWhatsApp } from "@/lib/whatsapp";
import { WhatsAppShare } from "@/components/WhatsAppShare";
import { selectClsSm } from "@/lib/ui/formStyles";
import { cn } from "@/lib/utils";
import { CustomerDossierDrawer } from "@/components/crm/CustomerDossierDrawer";
import { InstantGiftModal } from "@/components/crm/InstantGiftModal";
import { FeedbackModal } from "@/components/crm/FeedbackModal";
import { QuickVoucherSheet } from "@/components/vouchers/QuickVoucherSheet";

// صفّ نتيجة البحث — صريح لأنّ الإجراء يُعيد اتحاداً (تقنيع التكلفة) يُفشل استدلال T في fetchAllPaged.
type CustomerRow = RouterOutputs["customers"]["search"]["rows"][number];
type OperationsRow = RouterOutputs["customers"]["operations"]["rows"][number];
type DisplayRow = CustomerRow | OperationsRow;

const TYPE_OPTIONS = ["فرد", "تاجر", "مؤسسة", "شركة", "حكومي"] as const;
const customerTypeLabel = (t: string | null | undefined) =>
  t === "حكومي" ? "مؤسسات ودوائر" : (t ?? "");


const COLLECTION_STATUS: Record<string, { label: string; variant: "neutral" | "success" | "danger" | "warning" | "info" | "secondary" }> = {
  CREDIT: { label: "رصيد دائن", variant: "success" },
  CLEAR: { label: "مسوّى", variant: "neutral" },
  OVER_LIMIT: { label: "تجاوز الحد", variant: "danger" },
  PROMISE_BROKEN: { label: "أخلف الوعد", variant: "danger" },
  PROMISE_DUE: { label: "وعد اليوم", variant: "warning" },
  PROMISE_FUTURE: { label: "وعد قادم", variant: "secondary" },
  SEVERELY_OVERDUE: { label: "متأخر بشدة", variant: "danger" },
  OVERDUE: { label: "متأخر", variant: "warning" },
  DUE_SOON: { label: "يستحق قريباً", variant: "info" },
  REGULAR: { label: "منتظم", variant: "success" },
};

function isOperationsRow(row: DisplayRow): row is OperationsRow {
  return "collectionStatus" in row;
}

/** الرقم القديم (legacyCode) من صف القائمة — null إن فارغاً (العمود يظهر فقط حين توجد قيم).
 *  select القائمة في customerService يعيده ويُدخله البحث (شريحة تكامل الاستيراد). */
function legacyCodeOf(r: { legacyCode?: string | null }): string | null {
  const v = r.legacyCode;
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

export default function Customers() {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  // للكاشير يُحجب سقف الائتمان خادمياً (maskCustomerSensitive ⇒ null) — فـnull عنده ليس «بلا حدّ»
  // بل «مخفي»؛ لذا لا نعرض «بلا حدّ» إلا للمدير/الإدمن حيث null=ائتمان غير محدود فعلاً.
  const me = trpc.auth.me.useQuery();
  const isElevated = me.data?.role === "admin" || me.data?.role === "manager";
  const usesOperations = can("customers.operations", isElevated);
  // ٢٤/٨ (Codex P2 على PR #744): كشف الحساب تحت `reports=READ` — البقيّة يُعاد توجيهها بلا نتيجة.
  const canOpenStatement = can("reports.customerStatement", !!me.data?.role && moduleAccessAllowed(
    me.data.role as RoleKey,
    (me.data.permissionsOverride ?? null) as PermissionMap | null,
    "reports",
    "READ",
    ["admin", "manager", "accountant", "auditor"],
  ));
  // فلاتر الشاشة محفوظة في الرابط (useUrlFilters) — تعيش مع فتح التفاصيل والرجوع، وقابلة للمشاركة.
  // كل القيم نصوص (اتفاقية useUrlFilters)؛ نشتقّ الأنواع الفعلية أدناه ونُعرّف مُغلِّفات setters
  // بتوقيع مطابق لِـuseState القديم كي تبقى كل مواقع الاستدعاء أدناه بلا تغيير.
  const [f, setF, resetAllFilters] = useUrlFilters({
    q: "",
    type: "",
    tier: "",
    city: "",
    inactive: "",
    balance: "",
    collection: "",
    credit: "",
    inactivity: "",
    sort: "NAME",
    page: "0",
  });
  const q = f.q;
  const customerType = f.type as "" | (typeof TYPE_OPTIONS)[number];
  const priceTier = f.tier as "" | "RETAIL" | "WHOLESALE" | "GOVERNMENT";
  const city = f.city;
  const includeInactive = f.inactive === "1";
  const balanceFilter = f.balance as "" | "RECEIVABLE" | "CREDIT" | "ZERO";
  const collectionFilter = f.collection as "" | "OVERDUE" | "PROMISE_DUE" | "PROMISE_FUTURE" | "NO_FOLLOWUP";
  const creditFilter = f.credit as "" | "CASH_ONLY" | "NEAR_LIMIT" | "OVER_LIMIT" | "UNLIMITED";
  const inactivityDays = (f.inactivity ? Number(f.inactivity) : "") as "" | 30 | 60 | 90;
  const sort = f.sort as "NAME" | "BALANCE_DESC" | "OLDEST_DUE" | "LAST_PURCHASE";
  const page = Number(f.page) || 0;
  function setQ(v: string) { setF({ q: v }); }
  function setCustomerType(v: string) { setF({ type: v }); }
  function setPriceTier(v: string) { setF({ tier: v }); }
  function setCity(v: string) { setF({ city: v }); }
  function setIncludeInactive(v: boolean) { setF({ inactive: v ? "1" : "" }); }
  function setBalanceFilter(v: string) { setF({ balance: v }); }
  function setCollectionFilter(v: string) { setF({ collection: v }); }
  function setCreditFilter(v: string) { setF({ credit: v }); }
  function setInactivityDays(v: number | "") { setF({ inactivity: v ? String(v) : "" }); }
  function setSort(v: string) { setF({ sort: v }); }
  function setPage(updater: number | ((p: number) => number)) {
    const next = typeof updater === "function" ? updater(page) : updater;
    setF({ page: String(Math.max(0, next)) });
  }
  const hasAnyFilter = !!(
    q || customerType || priceTier || city || includeInactive ||
    balanceFilter || collectionFilter || creditFilter || inactivityDays || sort !== "NAME"
  );

  const [importOpen, setImportOpen] = useState(false);
  const [followTarget, setFollowTarget] = useState<DisplayRow | null>(null);
  const [selectedDossierCustomerId, setSelectedDossierCustomerId] = useState<number | null>(null);
  const [quickVoucher, setQuickVoucher] = useState<{ id: number; name: string; balance?: string | null; type: "PAYMENT" | "RECEIPT" } | null>(null);
  const [instantGiftCustomer, setInstantGiftCustomer] = useState<{ id: number; name: string; phone?: string | null } | null>(null);
  const [feedbackCustomer, setFeedbackCustomer] = useState<{ id: number; name: string; phone?: string | null } | null>(null);
  const importMut = trpc.imports.customers.useMutation();
  const limit = 50;

  // فرع مهام المتابعة (follow-up): الأدمن/المدير بلا فرع مُسنَد يختار الفرع صراحةً بدل التثبيت
  // الصامت على الفرع ١ (نمط PR #288 محظور — §٤ ق١١). لا يمسّ مستخدماً له فرع (يبقى فرعه).
  const [pickedBranch, setPickedBranch] = useState<number | null>(null);
  const needsBranchChoice = isElevated && me.data != null && me.data.branchId == null;
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: can("branches.list") && (needsBranchChoice) });
  const effectiveFollowUpBranchId = me.data?.branchId != null ? Number(me.data.branchId) : pickedBranch;

  // الميل الأخير للبحث الشامل: عند الوصول بـ?q=&focus= نبذر البحث (يُحمِّل العميل) ثمّ نُبرز صفّه.
  const { seedQuery, rowProps } = useFocusHighlight();
  useEffect(() => {
    if (seedQuery) { setQ(seedQuery); setPage(0); }
  }, [seedQuery]);

  const input = useMemo(
    () => ({
      q: q.trim() || undefined,
      customerType: customerType || undefined,
      priceTier: priceTier || undefined,
      // city مدعومة في customers.search فقط — للمستخدم غير المرتفع (basicList أدناه). تُتجاهَل
      // خادمياً في customers.operations (لا تكسر شيئاً)، فنُخفي عنصر الواجهة المقابل للمرتفعين.
      city: city.trim() || undefined,
      includeInactive,
      limit,
      offset: page * limit,
    }),
    [q, customerType, priceTier, city, includeInactive, page],
  );

  const operationsInput = useMemo(
    () => ({
      ...input,
      balance: balanceFilter || undefined,
      collection: collectionFilter || undefined,
      credit: creditFilter || undefined,
      inactivityDays: inactivityDays || undefined,
      sort,
    }),
    [input, balanceFilter, collectionFilter, creditFilter, inactivityDays, sort],
  );
  const basicList = trpc.customers.search.useQuery(input, { enabled: can("customers.search") && (!usesOperations) });
  const operations = trpc.customers.operations.useQuery(operationsInput, { enabled: usesOperations });
  const list = usesOperations ? operations : basicList;
  const invalidateCustomers = () => {
    void utils.customers.search.invalidate();
    void utils.customers.list.invalidate();
    void utils.customers.operations.invalidate();
  };
  const deactivate = trpc.customers.deactivate.useMutation({
    onSuccess: () => {
      invalidateCustomers();
      notify.ok("تم تعطيل العميل");
    },
    onError: (e) => notify.err(e),
  });
  const activate = trpc.customers.activate.useMutation({
    onSuccess: () => {
      invalidateCustomers();
      notify.ok("تم تفعيل العميل");
    },
    onError: (e) => notify.err(e),
  });
  // الحذف النهائيّ: customers.delete = managerProcedure (أدمن/مدير) — لتنظيف أخطاء الإدخال الأوّليّ،
  // والحارس الخادميّ يرفض أيّ عميلٍ له نشاط (فواتير/أوامر شغل/…) فيوجّه للتعطيل.
  const del = trpc.customers.delete.useMutation({
    onSuccess: () => {
      invalidateCustomers();
      notify.ok("تم حذف العميل نهائياً");
    },
    onError: (e) => notify.err(e),
  });
  const createNote = trpc.customerNotes.create.useMutation();

  const total = list.data?.total ?? 0;
  const rows = (list.data?.rows ?? []) as DisplayRow[];
  const summary = operations.data?.summary;
  // عمود «الرقم القديم» يظهر فقط إن وُجدت قيم فعلية في الصفحة الحالية (مخفيّ إن فارغ).
  const hasLegacy = rows.some((r) => legacyCodeOf(r) !== null);

  // التحديد المُتعدِّد + النسخ الجماعي — TSV للصق في Excel، وملخّص واتساب لقائمة العملاء.
  const sel = useRowSelection<number>();
  const { copy } = useClipboard({ successMessage: null });
  useEffect(() => {
    sel.clear();
  }, [operationsInput, sel.clear]);
  // «تحديد كل المرئي» صار من مسؤولية DataTable (عمود الاختيار في ترويسته).
  const selectedRows = useMemo(
    () => rows.filter((r) => sel.isSelected(Number(r.id))),
    [rows, sel],
  );

  async function copySelectedAsTSV() {
    if (selectedRows.length === 0) return;
    // أعمدة مُطابِقة لعرض الجدول — تَنسيق Excel-friendly.
    const headers = [
      "الاسم",
      "الرقم القديم",
      "النوع",
      "الهاتف",
      "المدينة/المنطقة",
      "فئة السعر",
      "سقف الائتمان",
      "الرصيد الحالي",
      "نشط",
    ];
    const tsvRows = selectedRows.map((r) => ({
      "الاسم": r.name ?? "",
      "الرقم القديم": legacyCodeOf(r) ?? "",
      "النوع": customerTypeLabel(r.customerType),
      "الهاتف": r.phone ?? "",
      "المدينة/المنطقة": [r.city, r.district].filter(Boolean).join(" / "),
      "فئة السعر": TIER_LABEL[r.defaultPriceTier as keyof typeof TIER_LABEL] ?? r.defaultPriceTier ?? "",
      // للمدير null=«بلا حدّ» (لا يُعرَض كصفر)؛ للكاشير null=محجوب فيبقى كالسابق.
      "سقف الائتمان": isElevated && r.creditLimit == null ? "بلا حدّ" : Number(r.creditLimit ?? 0),
      "الرصيد الحالي": Number(r.currentBalance ?? 0),
      "نشط": r.isActive ? "نعم" : "لا",
    }));
    const text = formatTableAsTSV(headers, tsvRows);
    const ok = await copy(text);
    if (ok) notify.ok(`تم نسخ ${selectedRows.length} عميلاً كَـTSV (الصق في Excel)`);
  }

  async function copySelectedAsWhatsAppSummary() {
    if (selectedRows.length === 0) return;
    // ملخّص قائمة: بطاقة لكل عميل مفصولة بسطر فارغ — قابلة للّصق في واتساب.
    const cards = selectedRows.map((r) =>
      formatCustomerCard({
        name: r.name ?? "",
        phone: r.phone,
        balance: r.currentBalance,
        legacyCode: legacyCodeOf(r),
      }),
    );
    const text = `قائمة العملاء (${selectedRows.length})\n\n${cards.join("\n\n")}`;
    const ok = await copy(text);
    if (ok) notify.ok(`تم نسخ ملخّص ${selectedRows.length} عميلاً لواتساب`);
  }

  function printSelectedCollectionList() {
    if (selectedRows.length === 0) return;
    const totalBalance = selectedRows.reduce((sum, row) => {
      const val = D(row.currentBalance ?? 0);
      return val.gt(0) ? sum.plus(val) : sum;
    }, D(0));
    const opened = printReportDoc({
      title: "قائمة متابعة التحصيل",
      headerExtra: [
        { label: "عدد العملاء", value: String(selectedRows.length) },
        { label: "النطاق", value: "المحدد من شاشة العملاء" },
      ],
      note: "قائمة تشغيلية للمتابعة؛ الرصيد الحالي لا يساوي المتأخرات إلا بعد الرجوع إلى تاريخ استحقاق الفواتير.",
      columns: [
        { key: "name", label: "العميل" },
        { key: "phone", label: "الهاتف" },
        { key: "balance", label: "الرصيد", align: "left" },
        { key: "status", label: "حالة التحصيل" },
      ],
      rows: selectedRows.map((row) => ({
        name: row.name ?? "—",
        phone: row.phone ?? "—",
        balance: `${fmt(row.currentBalance)} د.ع`,
        status: isOperationsRow(row) ? (COLLECTION_STATUS[row.collectionStatus]?.label ?? row.collectionStatus) : "—",
      })),
      summary: [{ label: "إجمالي المطلوب متابعته", value: `${fmt(totalBalance.toFixed(2))} د.ع`, bold: true, large: true }],
    });
    if (!opened) notify.err("حجب المتصفح نافذة الطباعة");
  }

  async function saveFollowUp(value: FollowUpValue) {
    if (!followTarget) return;
    if (effectiveFollowUpBranchId == null) {
      notify.err("اختر الفرع أولاً قبل تسجيل المتابعة");
      return;
    }
    try {
      await createNote.mutateAsync({
        customerId: Number(followTarget.id),
        note: value.note,
        followUpDate: value.followUpDate,
        kind: value.kind,
        outcome: value.outcome,
        branchId: effectiveFollowUpBranchId,
      });
      await Promise.all([
        utils.customerNotes.list.invalidate({ customerId: Number(followTarget.id) }),
        utils.customerNotes.dueToday.invalidate(),
        utils.customers.operations.invalidate(),
        utils.arReminders.queue.invalidate(),
        utils.arReminders.history.invalidate(),
      ]);
      notify.ok("حُفظت المتابعة");
      setFollowTarget(null);
    } catch (error) {
      notify.err(error);
    }
  }

  function handlePrintCustomersPdf() {
    const opened = printReportDoc({
      title: "دليل وقائمة الزبائن",
      headerExtra: [
        { label: "إجمالي الزبائن", value: String(total) },
        { label: "الفلاتر النشطة", value: hasAnyFilter ? "مفلترة" : "كافة الزبائن" },
      ],
      note: "دليل تشغيلي رسمي لبيانات الزبائن صادر من نظام إدارة العملاء والعمليات (Customer Hub).",
      columns: [
        { key: "name", label: "اسم الزبون" },
        { key: "phone", label: "الهاتف" },
        { key: "type", label: "النوع والفئة" },
        { key: "city", label: "المدينة" },
        { key: "balance", label: "الرصيد الحالي", align: "left" },
        { key: "status", label: "الحالة" },
      ],
      rows: rows.map((r) => ({
        name: r.name ?? "—",
        phone: r.phone ?? "—",
        type: `${customerTypeLabel(r.customerType)} · ${TIER_LABEL[r.defaultPriceTier as keyof typeof TIER_LABEL] ?? r.defaultPriceTier ?? ""}`,
        city: [r.city, r.district].filter(Boolean).join(" / ") || "—",
        balance: `${fmt(r.currentBalance)} د.ع`,
        status: r.isActive ? "مفعّل" : "معطّل",
      })),
      summary: [
        {
          label: "إجمالي أرصدة الزبائن المعروضة",
          value: `${fmt(rows.reduce((sum, r) => sum.plus(D(r.currentBalance ?? 0)), D(0)).toFixed(2))} د.ع`,
          bold: true,
          large: true,
        },
      ],
    });
    if (!opened) notify.err("حجب المتصفح نافذة الطباعة");
  }

  function resetOperationalFilters() {
    setBalanceFilter("");
    setCollectionFilter("");
    setCreditFilter("");
    setInactivityDays("");
    setSort("NAME");
    setPage(0);
  }

  async function toggle(id: number, isActive: boolean, name: string) {
    if (isActive) {
      if (!(await confirm({
        variant: "danger",
        title: "تعطيل العميل",
        description: `سيُستثنى «${name}» من قوائم البيع. الفواتير المسوّاة تبقى. هل تتابع؟`,
        confirmText: "تعطيل",
      }))) return;
      deactivate.mutate({ customerId: id });
    } else {
      activate.mutate({ customerId: id });
    }
  }

  async function remove(id: number, name: string) {
    if (!(await confirm({
      variant: "danger",
      title: "حذف العميل نهائياً",
      description: `سيُحذف «${name}» نهائياً مع رصيده الافتتاحي — لا يمكن التراجع. الحذف مسموح فقط لعميلٍ بلا أي نشاط (فواتير/أوامر شغل/طلبات…)؛ إن كان له نشاط استعمل «تعطيل» بدلاً منه.`,
      confirmText: "حذف نهائي",
    }))) return;
    del.mutate({ customerId: id });
  }

  // أعمدة الجدول — تقرأ الصلاحيات وحالات الطفرات وإبراز الصفّ المُركَّز، فتُبنى في جسم المكوّن.
  const columns: ColumnDef<DisplayRow, unknown>[] = [
    {
      id: "name",
      header: "العميل / الهاتف",
      accessorFn: (c) => [c.name, c.phone, legacyCodeOf(c)].filter(Boolean).join(" · "),
      meta: { width: "stacked" },
      cell: ({ row }) => {
        const c = row.original;
        const id = Number(c.id);
        const fr = rowProps(id);
        const legacy = legacyCodeOf(c);
        return (
          <span ref={fr.ref} className="block w-full">
            <StackedEntityCell
              primary={
                canOpenStatement ? (
                  <Link href={`/customers-statement?id=${id}`} className="text-primary hover:underline" title="فتح كشف حساب العميل">
                    {c.name}
                  </Link>
                ) : (
                  c.name
                )
              }
              primaryTitle={c.name ?? undefined}
              secondary={c.phone || (legacy ? `#${legacy}` : undefined)}
              secondaryTitle={c.phone ? "رقم الهاتف" : legacy ? `الرقم القديم: ${legacy}` : undefined}
              copyValue={c.phone}
              copyTitle="نسخ رقم الهاتف"
              secondaryBadge={
                legacy && c.phone ? (
                  <span className="text-[10px] text-muted-foreground font-mono" title={`الرقم القديم: ${legacy}`}>
                    ({legacy})
                  </span>
                ) : undefined
              }
            />
          </span>
        );
      },
    },
    {
      id: "typeTierAndCity",
      header: "الفئة والنوع / المدينة",
      accessorFn: (c) =>
        [TIER_LABEL[c.defaultPriceTier as keyof typeof TIER_LABEL] ?? c.defaultPriceTier, customerTypeLabel(c.customerType), c.city, c.district]
          .filter(Boolean)
          .join(" · "),
      cell: ({ row }) => {
        const c = row.original;
        const cityDistrict = [c.city, c.district].filter(Boolean).join(" / ");
        return (
          <div className="flex flex-col items-start gap-0.5 text-xs">
            <div className="flex items-center gap-1">
              <span className="font-medium">{TIER_LABEL[c.defaultPriceTier as keyof typeof TIER_LABEL] ?? c.defaultPriceTier}</span>
              {c.customerType && (
                <span className="text-muted-foreground text-[11px]">({customerTypeLabel(c.customerType)})</span>
              )}
            </div>
            {cityDistrict ? (
              <span className="text-[11px] text-muted-foreground">{cityDistrict}</span>
            ) : null}
          </div>
        );
      },
    },
    {
      id: "balanceAndCreditLimit",
      header: "الرصيد / سقف الائتمان",
      accessorFn: (c) =>
        `رصيد: ${fmt(c.currentBalance ?? 0)} · سقف: ${isElevated && c.creditLimit == null ? "بلا حدّ" : fmt(c.creditLimit)}`,
      meta: { kind: "money" },
      sortDescFirst: true,
      sortingFn: (a, b) => D(a.original.currentBalance || 0).cmp(D(b.original.currentBalance || 0)),
      cell: ({ row }) => {
        const c = row.original as typeof row.original & {
          realCreditBalance?: string | null;
          inTransitCodAmount?: string | null;
          overdueInTransitCod?: string | null;
          overdueInTransitCount?: number | null;
        };
        return (
          <div className="flex flex-col items-end gap-0.5">
            <BalanceCell amount={c.currentBalance} entityType="customer" />
            <span
              className="text-[11px] text-muted-foreground tabular-nums"
              title="سقف الائتمان المسموح به"
            >
              سقف: {isElevated && c.creditLimit == null ? "بلا حدّ" : fmt(c.creditLimit)}
            </span>
            <CustomerCodBalanceBadges
              compact
              currentBalance={c.currentBalance}
              realCreditBalance={c.realCreditBalance}
              inTransitCodAmount={c.inTransitCodAmount}
              overdueInTransitCod={c.overdueInTransitCod}
              overdueInTransitCount={c.overdueInTransitCount}
            />
          </div>
        );
      },
    },
    ...(usesOperations
      ? [{
          id: "collection",
          header: "حالة التحصيل",
          accessorFn: (c: DisplayRow) =>
            isOperationsRow(c) ? (COLLECTION_STATUS[c.collectionStatus]?.label ?? c.collectionStatus) : "—",
          meta: { kind: "status" as const },
          cell: ({ row }) => {
            const c = row.original;
            if (!isOperationsRow(c)) return "—";
            return (
              <div className="flex flex-col items-center gap-1">
                <Badge variant={COLLECTION_STATUS[c.collectionStatus]?.variant ?? "neutral"}>
                  {COLLECTION_STATUS[c.collectionStatus]?.label ?? c.collectionStatus}
                </Badge>
                {c.daysOverdue > 0 && <span className="text-[10px] text-muted-foreground">{c.daysOverdue} يوم</span>}
              </div>
            );
          },
        } as ColumnDef<DisplayRow, unknown>]
      : []),
    {
      id: "status",
      header: "الحالة",
      accessorFn: (c) => (c.isActive ? "مفعّل" : "معطّل"),
      meta: { kind: "status" },
      cell: ({ row }) => {
        const isActive = !!row.original.isActive;
        return (
          <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${isActive ? "badge-status-active" : "badge-stock-out"}`}>
            {isActive ? "مفعّل" : "معطّل"}
          </span>
        );
      },
    },
    {
      id: "actions",
      header: "إجراء",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => {
        const c = row.original;
        const id = Number(c.id);
        const isActive = !!c.isActive;
        const phone = c.phone?.trim() || null;
        return (
          <div className="flex items-center justify-end gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-7 text-primary hover:bg-primary/10"
              onClick={() => setSelectedDossierCustomerId(id)}
              title="ملف الزبون"
              aria-label={`ملف الزبون ${c.name}`}
            >
              <User className="size-3.5" aria-hidden />
            </Button>
            {phone && (
              <Button
                asChild
                variant="ghost"
                size="icon-sm"
                className="size-7 text-[var(--sem-pos)] hover:bg-accent"
                title={`اتصال مباشر: ${phone}`}
                aria-label={`اتصال بالزبون ${c.name}`}
              >
                <a href={`tel:${phone}`}>
                  <Phone className="size-3.5" aria-hidden />
                </a>
              </Button>
            )}
            {phone && (
              <WhatsAppShare
                phone={phone}
                whatsapp={(c as { whatsapp?: string | null }).whatsapp}
                alternativePhones={[
                  (c as { phone2?: string | null }).phone2,
                  (c as { phone3?: string | null }).phone3,
                ]}
                message={buildOperationalContactMessage({
                  partyName: c.name,
                  entityLabel: "حساب العميل",
                  nextAction: "نتواصل معكم لمتابعة طلبكم أو حسابكم. يرجى الرد عند الملاءمة.",
                })}
                iconOnly
                size="icon-sm"
                className="size-7"
                label={`واتساب ${c.name}`}
              />
            )}
            <RowActions
              contact={{
                phone: c.phone,
                whatsapp: (c as { whatsapp?: string | null }).whatsapp,
                alternativePhones: [
                  (c as { phone2?: string | null }).phone2,
                  (c as { phone3?: string | null }).phone3,
                ],
                label: `واتساب ${c.name}`,
                message: buildOperationalContactMessage({
                  partyName: c.name,
                  entityLabel: "حساب العميل",
                  nextAction: "نتواصل معكم لمتابعة طلبكم أو حسابكم. يرجى الرد عند الملاءمة.",
                }),
                gate: { module: "crm", level: "READ" },
              }}
              actions={[
                {
                  key: "dossier360",
                  kind: "view",
                  label: "ملف الزبون",
                  icon: User,
                  onSelect: () => setSelectedDossierCustomerId(id),
                  gate: { operations: ["customers.dossier360"], module: "crm", level: "READ" },
                },
                {
                  key: "gift",
                  kind: "create",
                  label: "إهداء كوبون فوري",
                  icon: Gift,
                  onSelect: () => setInstantGiftCustomer({ id, name: c.name ?? "", phone: c.phone }),
                  gate: { operations: ["customers.issueInstantGift"], roles: ["cashier", "manager", "sales_rep", "print_operator"], module: "crm", level: "FULL" },
                },
                {
                  key: "feedback",
                  kind: "create",
                  label: "تسجيل تقييم أو شكوى",
                  icon: MessageSquarePlus,
                  onSelect: () => setFeedbackCustomer({ id, name: c.name ?? "", phone: c.phone }),
                  gate: { operations: ["customers.createFeedback"], roles: ["cashier", "manager", "sales_rep", "print_operator"], module: "crm", level: "FULL" },
                },
                {
                  key: "edit",
                  kind: "edit",
                  label: "تعديل",
                  href: `/customers/${id}/edit`,
                  gate: { operations: ["customers.update"], roles: ["manager"], module: "crm", level: "FULL" },
                },
                // كشف الحساب يقرأ ?id= من URL (نمط CustomerStatement)
                {
                  key: "stmt",
                  kind: "view",
                  label: "كشف حساب",
                  href: `/customers-statement?id=${id}`,
                  gate: { operations: ["reports.customerStatement"], module: "crm", level: "READ" },
                },
                {
                  key: "receipt",
                  kind: "pay",
                  label: "سند قبض سريع",
                  onSelect: () => setQuickVoucher({ id, name: c.name ?? "", balance: c.currentBalance, type: "RECEIPT" }),
                  hidden: !can("vouchers.create", isElevated),
                  gate: { operations: ["vouchers.create"], roles: ["manager", "accountant"], module: "treasury", level: "FULL" },
                },
                {
                  key: "follow",
                  kind: "create",
                  label: "تسجيل متابعة",
                  hidden: !can("customerNotes.create", isElevated),
                  onSelect: () => setFollowTarget(c),
                  gate: { operations: ["customerNotes.create"], roles: ["manager"], module: "crm", level: "FULL" },
                },
                {
                  key: "notes",
                  kind: "view",
                  label: "سجل المتابعة",
                  href: `/crm?tab=followups&id=${id}`,
                  gate: { operations: ["customerNotes.list"], module: "crm", level: "READ" },
                },
                {
                  key: "reminder",
                  kind: "create",
                  label: "تذكير واتساب",
                  href: "/reports/ar-reminders",
                  hidden: !can("arReminders.queue", isElevated),
                  gate: { operations: ["arReminders.queue"], roles: ["manager", "accountant"], module: "collections", level: "FULL" },
                },
                {
                  key: "toggle",
                  kind: "approve",
                  label: isActive ? "تعطيل" : "تفعيل",
                  variant: isActive ? "destructive" : "default",
                  disabled: deactivate.isPending || activate.isPending,
                  disabledReason: "توجد عملية تحديث قيد التنفيذ",
                  onSelect: () => void toggle(id, isActive, c.name ?? ""),
                  gate: { operations: [isActive ? "customers.deactivate" : "customers.activate"], roles: ["manager"], module: "crm", level: "FULL" },
                },
                {
                  key: "delete",
                  kind: "delete",
                  label: "حذف نهائي",
                  variant: "destructive",
                  disabled: del.isPending,
                  disabledReason: "توجد عملية حذف قيد التنفيذ",
                  hidden: !can("customers.delete", isElevated),
                  onSelect: () => void remove(id, c.name ?? ""),
                  gate: { operations: ["customers.delete"], managerOnly: true },
                },
              ]}
            />
          </div>
        );
      },
    },
  ];

  return (
    <div className="space-y-2.5">

      {/* الأدمن/المدير بلا فرع مُسنَد يختار الفرع صراحةً قبل تسجيل متابعة/إنشاء مهمة (نمط PR #288). */}
      {needsBranchChoice && effectiveFollowUpBranchId == null && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] p-2 text-sm text-[var(--sem-warn)]">
          <span>اختر الفرع لإسناد ملاحظات/مهام المتابعة إليه:</span>
          <AppSelect
            className="h-8 w-48"
            value=""
            onValueChange={(v) => setPickedBranch(v ? Number(v) : null)}
            aria-label="فرع مهام المتابعة"
            placeholder="— اختر الفرع —"
          >
            {(branchesQ.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </AppSelect>
        </div>
      )}

      <ImportDialog<CustomerImportRow>
        open={importOpen}
        onOpenChange={setImportOpen}
        title="استيراد عملاء من Excel/CSV"
        entityName="عميل"
        fields={CUSTOMER_FIELDS}
        meta={CUSTOMER_IMPORT_META}
        onImport={async (rows, ctx) => {
          // خيارات الحوار (dryRun/usdRate/skipFailed/balanceSign) تُمرَّر للخادم فعلياً —
          // كائن مبنيّ لا literal كي تبقى الأنواع سليمة قبل توسعة مخطط الراوتر (W3) وبعدها.
          const options = { onExisting: "skip" as const, ...(ctx.options ?? {}) };
          const res = await importMut.mutateAsync({
            rows: rows.map((r) => ({ ...r, rowNumber: r.rowNumber })),
            options,
          });
          return res;
        }}
        onDone={(s) => {
          // الإبطال متى كُتب شيء فعلاً: ملف متعدد الدفعات قد يتوقّف عند دفعة فاشلة بعد دفعات
          // التزمت (committed المُدمَج = false) بينما القائمة تغيّرت في القاعدة فعلاً.
          if (s.created > 0 || s.updated > 0) {
            if (s.committed) notify.ok(`تم: ${s.created} مُنشأ، ${s.updated} مُحدَّث، ${s.skipped} متخطّى`);
            utils.customers.list.invalidate();
            utils.customers.search.invalidate();
            utils.customers.operations.invalidate();
          }
        }}
      />

      {usesOperations && (
        <div
          aria-label="ملخص الزبائن والتحصيل"
          className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border/75 bg-muted/40 px-2.5 py-1 text-xs"
        >
          <button
            type="button"
            onClick={resetOperationalFilters}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-border/70 bg-background px-2.5 font-medium transition-colors hover:bg-accent/60"
            title={`${summary?.active ?? 0} مفعّل · ${summary?.inactive ?? 0} معطّل`}
          >
            <span className="text-muted-foreground">الكل:</span>
            <strong className="font-bold tabular-nums text-foreground">
              {operations.isLoading ? "…" : (summary?.total ?? 0).toLocaleString("ar-IQ-u-nu-latn")}
            </strong>
          </button>

          <button
            type="button"
            onClick={() => { setBalanceFilter(balanceFilter === "RECEIVABLE" ? "" : "RECEIVABLE"); setPage(0); }}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 font-medium transition-colors hover:bg-accent/60",
              balanceFilter === "RECEIVABLE"
                ? "border-[var(--sem-neg)] bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]"
                : "border-border/70 bg-card",
            )}
            title={`${summary?.debtors ?? 0} زبوناً مديناً`}
          >
            <span className="text-muted-foreground">لنا عليهم:</span>
            <strong className="font-bold tabular-nums text-[var(--sem-neg)]">
              {operations.isLoading ? "…" : `${fmt(summary?.receivable ?? 0)} د.ع`}
            </strong>
          </button>

          <button
            type="button"
            onClick={() => { setBalanceFilter(balanceFilter === "CREDIT" ? "" : "CREDIT"); setPage(0); }}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 font-medium transition-colors hover:bg-accent/60",
              balanceFilter === "CREDIT"
                ? "border-[var(--sem-pos)] bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]"
                : "border-border/70 bg-card",
            )}
            title={`${summary?.creditors ?? 0} زبوناً دائناً`}
          >
            <span className="text-muted-foreground">لهم علينا:</span>
            <strong className="font-bold tabular-nums text-[var(--sem-pos)]">
              {operations.isLoading ? "…" : `${fmt(summary?.customerCredit ?? 0)} د.ع`}
            </strong>
          </button>

          <button
            type="button"
            onClick={() => { setCollectionFilter(collectionFilter === "OVERDUE" ? "" : "OVERDUE"); setPage(0); }}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 font-medium transition-colors hover:bg-accent/60",
              collectionFilter === "OVERDUE"
                ? "border-[var(--sem-warn)] bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
                : "border-border/70 bg-card",
            )}
            title={`${summary?.overdueCustomers ?? 0} زبوناً متأخراً`}
          >
            <span className="text-muted-foreground">متأخرات:</span>
            <strong className="font-bold tabular-nums text-[var(--sem-warn)]">
              {operations.isLoading ? "…" : `${fmt(summary?.overdueAmount ?? 0)} د.ع`}
            </strong>
          </button>

          <button
            type="button"
            onClick={() => { setCreditFilter(creditFilter === "OVER_LIMIT" ? "" : "OVER_LIMIT"); setPage(0); }}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 font-medium transition-colors hover:bg-accent/60",
              creditFilter === "OVER_LIMIT"
                ? "border-[var(--sem-neg)] bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]"
                : "border-border/70 bg-card",
            )}
            title={`${summary?.nearLimit ?? 0} بلغوا 80% من الحد`}
          >
            <span className="text-muted-foreground">تجاوز الحد:</span>
            <strong className="font-bold tabular-nums text-foreground">
              {operations.isLoading ? "…" : (summary?.overLimit ?? 0).toLocaleString("ar-IQ-u-nu-latn")}
            </strong>
          </button>

          <button
            type="button"
            onClick={() => { setCollectionFilter(collectionFilter === "PROMISE_DUE" ? "" : "PROMISE_DUE"); setPage(0); }}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 font-medium transition-colors hover:bg-accent/60",
              collectionFilter === "PROMISE_DUE"
                ? "border-[var(--sem-warn)] bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
                : "border-border/70 bg-card",
            )}
          >
            <span className="text-muted-foreground">وعود مستحقة:</span>
            <strong className="font-bold tabular-nums text-foreground">
              {operations.isLoading ? "…" : (summary?.promiseDue ?? 0) + (summary?.promiseBroken ?? 0)}
            </strong>
          </button>

          <button
            type="button"
            onClick={() => { setInactivityDays(inactivityDays === 30 ? "" : 30); setPage(0); }}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 font-medium transition-colors hover:bg-accent/60",
              inactivityDays === 30
                ? "border-[var(--sem-info)] bg-[var(--sem-info-bg)] text-[var(--sem-info)]"
                : "border-border/70 bg-card",
            )}
            title="عملاء لم يشتروا خلال آخر 30 يوماً"
          >
            <span className="text-muted-foreground">منقطعون 30ي:</span>
            <strong className="font-bold tabular-nums text-foreground">
              {operations.isLoading ? "…" : (summary?.noRecentPurchase30 ?? 0).toLocaleString("ar-IQ-u-nu-latn")}
            </strong>
          </button>

          {!operations.isLoading && summary && (
            <span className="ms-auto inline-flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
              <span>صافي الذمم: <strong className="text-foreground">{fmt(summary.net ?? 0)} د.ع</strong></span>
              {summary.highestDebtor ? (
                <span>· أعلى مديونية: <strong className="text-foreground">{summary.highestDebtor.customerName} ({fmt(summary.highestDebtor.amount)} د.ع)</strong></span>
              ) : null}
              {summary.topFiveConcentrationPct != null ? (
                <span>· تركّز أعلى 5: <strong className="text-foreground">{summary.topFiveConcentrationPct}%</strong></span>
              ) : null}
              {Array.isArray(summary.collectorActivity30d) && summary.collectorActivity30d.length > 0 ? (
                <span title={summary.collectorActivity30d.map((c) => `${c.userName}: ${c.sent + c.promisesRecorded}`).join(" · ")}>
                  · متابعات 30ي: <strong className="text-foreground">{summary.collectorActivity30d.reduce((s, c) => s + c.sent + c.promisesRecorded, 0)}</strong>
                </span>
              ) : null}
            </span>
          )}
        </div>
      )}

      <Card>
        <CardHeader>
          <ListToolbar
            title="العملاء"
            pageTitle
            count={total}
            loading={list.isLoading}
            search={{
              value: q,
              onChange: (v) => { setQ(v); setPage(0); },
              placeholder: "بحث (اسم/هاتف/رقم قديم)",
              // ٢٤/٨ (تدقيق): البحث الفوريّ عن عميل هو غالب الاستعمال — تركيزٌ تلقائيّ يمنع
              // ضياع الحرف الأوّل عند فتح الشاشة.
              autoFocus: true,
            }}
            filters={
              <>
                {/* E (١٢/٨): تسميات صريحة بدل placeholder — يختفي عند الاختيار فيضيع معنى الحقل.
                    شكوى المالك الأصلية «الفلاتر مبعثرة» تسبب رئيسيّ لها هو غياب التسميات. */}
                <FilterField label="النوع">
                  <AppSelect
                    className="h-9"
                    value={customerType}
                    onValueChange={(value) => { setCustomerType(value as any); setPage(0); }}
                  >
                    <option value="">كل الأنواع</option>
                    {TYPE_OPTIONS.map((t) => <option key={t} value={t}>{customerTypeLabel(t)}</option>)}
                  </AppSelect>
                </FilterField>
                <FilterField label="فئة السعر">
                  <AppSelect
                    className="h-9"
                    value={priceTier}
                    onValueChange={(value) => { setPriceTier(value as any); setPage(0); }}
                  >
                    <option value="">كل الفئات</option>
                    <option value="RETAIL">مفرد</option>
                    <option value="WHOLESALE">جملة</option>
                    <option value="GOVERNMENT">مؤسسات ودوائر</option>
                  </AppSelect>
                </FilterField>
                {/* فلتر مدينة — مدعوم خادمياً في customers.search فقط (المستخدم غير المرتفع)؛
                    لوحة العمليات (operations) للمرتفعين لا تدعمه فنُخفيه عنهم بدل عرض فلتر معطَّل. */}
                {!usesOperations && (
                  <FilterField label="المدينة">
                    <UnifiedSearchInput
                      value={city}
                      onChange={(v) => { setCity(v); setPage(0); }}
                      placeholder="اكتب اسم المدينة…"
                      barcode={false}
                      debounceMs={0}
                      size="compact"
                      className="w-36"
                    />
                  </FilterField>
                )}
                {usesOperations && (
                  <>
                    <FilterField label="حالة الرصيد">
                      <AppSelect className="h-9" value={balanceFilter} onValueChange={(value) => { setBalanceFilter(value as typeof balanceFilter); setPage(0); }}>
                        <option value="">كل الأرصدة</option>
                        <option value="RECEIVABLE">لنا عليهم</option>
                        <option value="CREDIT">لهم علينا</option>
                        <option value="ZERO">رصيد صفر</option>
                      </AppSelect>
                    </FilterField>
                    <FilterField label="حالة التحصيل">
                      <AppSelect className="h-9" value={collectionFilter} onValueChange={(value) => { setCollectionFilter(value as typeof collectionFilter); setPage(0); }}>
                        <option value="">كل حالات التحصيل</option>
                        <option value="OVERDUE">فواتير متأخرة</option>
                        <option value="PROMISE_DUE">وعد مستحق/متأخر</option>
                        <option value="PROMISE_FUTURE">وعد قادم</option>
                        <option value="NO_FOLLOWUP">بلا متابعة</option>
                      </AppSelect>
                    </FilterField>
                    <FilterField label="الحالة الائتمانية">
                      <AppSelect className="h-9" value={creditFilter} onValueChange={(value) => { setCreditFilter(value as typeof creditFilter); setPage(0); }}>
                        <option value="">كل الحالات الائتمانية</option>
                        <option value="CASH_ONLY">نقدي فقط</option>
                        <option value="NEAR_LIMIT">بلغ 80% من الحد</option>
                        <option value="OVER_LIMIT">تجاوز الحد</option>
                        <option value="UNLIMITED">بلا حد</option>
                      </AppSelect>
                    </FilterField>
                    <FilterField label="نشاط الشراء">
                      <AppSelect className="h-9" value={String(inactivityDays)} onValueChange={(value) => { setInactivityDays(value ? Number(value) as 30 | 60 | 90 : ""); setPage(0); }}>
                        <option value="">كل نشاطات الشراء</option>
                        <option value="30">لم يشترِ منذ 30 يوماً</option>
                        <option value="60">لم يشترِ منذ 60 يوماً</option>
                        <option value="90">لم يشترِ منذ 90 يوماً</option>
                      </AppSelect>
                    </FilterField>
                    <FilterField label="الترتيب">
                      <AppSelect className="h-9" value={sort} onValueChange={(value) => { setSort(value as typeof sort); setPage(0); }}>
                        <option value="NAME">ترتيب بالاسم</option>
                        <option value="BALANCE_DESC">أعلى مديونية</option>
                        <option value="OLDEST_DUE">أقدم استحقاق</option>
                        <option value="LAST_PURCHASE">الأطول بلا شراء</option>
                      </AppSelect>
                    </FilterField>
                    {(balanceFilter || collectionFilter || creditFilter || inactivityDays || sort !== "NAME") && (
                      <Button type="button" variant="ghost" size="sm" onClick={resetOperationalFilters}>مسح فلاتر التشغيل</Button>
                    )}
                  </>
                )}
                <FilterField label="خيارات">
                  <label className="flex items-center gap-2 h-8 text-sm">
                    <input
                      type="checkbox"
                      className="size-4"
                      checked={includeInactive}
                      onChange={(e) => { setIncludeInactive(e.target.checked); setPage(0); }}
                    />
                    <span className="text-muted-foreground">عرض المعطّلين</span>
                  </label>
                </FilterField>
                {hasAnyFilter && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => resetAllFilters()}>{FILTER_LABELS.reset}</Button>
                )}
              </>
            }
            exportSpec={{
              filename: "دليل_الزبائن",
              rows,
              formats: ["xlsx", "csv"],
              // تصدير شامل: يجلب كل النتائج المطابقة للفلاتر الحالية (لا الصفحة المعروضة فقط).
              // نفس مدخلات الاستعلام بدون limit/offset — يُمرّرهما fetchAllPaged.
              fetchAll: () =>
                fetchAllPaged<DisplayRow>(
                  (offset, limit) =>
                    usesOperations
                      ? utils.customers.operations
                          .fetch({ ...operationsInput, limit, offset })
                          .then((r) => ({ rows: (r.rows ?? []) as DisplayRow[], total: r.total }))
                      : utils.customers.search
                          .fetch({
                            q: q.trim() || undefined,
                            customerType: customerType || undefined,
                            priceTier: priceTier || undefined,
                            city: city.trim() || undefined,
                            includeInactive,
                            limit,
                            offset,
                          })
                          .then((r) => ({ rows: (r.rows ?? []) as DisplayRow[], total: r.total })),
                  { pageSize: 500 },
                ),
              columns: [
                { key: "name", header: "الاسم" },
                { key: "legacyCode", header: "الرقم القديم", map: (r) => legacyCodeOf(r) ?? "" },
                { key: "customerType", header: "النوع" },
                { key: "phone", header: "الهاتف" },
                { key: "city", header: "المدينة", map: (r) => [r.city, r.district].filter(Boolean).join(" / ") || "" },
                { key: "defaultPriceTier", header: "فئة السعر" },
                { key: "creditLimit", header: "سقف الائتمان", money: true, map: (r) => (isElevated && r.creditLimit == null ? "بلا حدّ" : Number(r.creditLimit ?? 0)) },
                { key: "currentBalance", header: "الرصيد الحالي", money: true, map: (r) => Number(r.currentBalance ?? 0) },
                { key: "isActive", header: "نشط", map: (r) => (r.isActive ? "نعم" : "لا") },
              ],
            }}
            onPrint={handlePrintCustomersPdf}
            printLabel="طباعة تقرير PDF"
            // imports.customers = managerProcedure خادمياً — زرّ الاستيراد للمدير/الأدمن فقط.
            onImport={can("imports.customers", isElevated) ? () => setImportOpen(true) : undefined}
            importLabel="استيراد Excel"
            add={can("customers.create") ? { href: "/customers/new", label: "عميل جديد" } : undefined}
          />
        </CardHeader>
        <CardContent className="p-0">
          {/* البحث والفلاتر في ListToolbar أعلاه (تغذّي الاستعلام الخادميّ) ⇒ `searchable={false}`
              وإلّا ظهر حقلا بحثٍ متجاوران. والترقيم خادميّ يُصيّره DataTable — فزال شريط
              «السابق/التالي» اليدويّ تحته (شريطان يقفزان بمقدارَين مختلفَين يتخطّيان صفوفاً)،
              وعدّاد «N عميل» يبقى في ListToolbar (`count={total}`) وفي شريط الترقيم معاً.
              التحديد المتعدّد يُصيّره DataTable نفسه (عمود اختيار + «تحديد كل المرئي»). */}
          <DataTable<DisplayRow, number>
            columns={columns}
            data={rows}
            searchable={false}
            externalFiltersActive={hasAnyFilter}
            selection={sel}
            getRowId={(c) => Number(c.id)}
            getRowSelectionLabel={(c) => `تحديد ${c.name}`}
            loading={list.isLoading}
            errorState={{
              isError: list.isError,
              message: list.error?.message,
              // `list` اتحادُ استعلامَين (المرتفع/العاديّ) — نُعيد الجلب على المُفعَّل منهما صراحةً.
              onRetry: () => void (usesOperations ? operations.refetch() : basicList.refetch()),
            }}
            getRowClassName={(c) =>
              [c.isActive ? "" : "opacity-60", rowProps(Number(c.id)).className].filter(Boolean).join(" ") || undefined
            }
            serverPagination={{
              page,
              onPageChange: (next) => setPage(next),
              pageSize: limit,
              total,
              isFetching: list.isFetching,
            }}
            emptyState={
              <div className="flex flex-col items-center gap-2">
                <span>لا عملاء مطابقين.</span>
                <span className="text-xs">أضِف عميلاً جديداً أو غيّر البحث.</span>
              </div>
            }
            emptyFilteredState={
              /* ٢٤/٨ (تدقيق): زرّ «مسح كل الفلاتر» داخل الرسالة نفسها — لا حاجةَ لتتبّع
                 الفلاتر أعلى الصفحة عند خطأ فلترة. */
              <div className="flex flex-col items-center gap-2">
                <span>لا عملاء مطابقين.</span>
                <Button type="button" variant="outline" size="sm" onClick={() => { resetAllFilters(); setPage(0); }}>
                  {FILTER_LABELS.reset}
                </Button>
              </div>
            }
          />
        </CardContent>
      </Card>


      <CustomerFollowUpDialog
        open={followTarget != null}
        onOpenChange={(open) => { if (!open) setFollowTarget(null); }}
        customerName={followTarget?.name ?? ""}
        defaultAmount={followTarget?.currentBalance ?? null}
        submitting={createNote.isPending}
        onSubmit={(value) => void saveFollowUp(value)}
      />

      <CustomerDossierDrawer
        customerId={selectedDossierCustomerId}
        open={selectedDossierCustomerId != null}
        onClose={() => setSelectedDossierCustomerId(null)}
      />

      {instantGiftCustomer && (
        <InstantGiftModal
          open={Boolean(instantGiftCustomer)}
          onClose={() => setInstantGiftCustomer(null)}
          customerId={instantGiftCustomer.id}
          customerName={instantGiftCustomer.name}
          customerPhone={instantGiftCustomer.phone}
          onSuccess={() => {
            invalidateCustomers();
          }}
        />
      )}

      {feedbackCustomer && (
        <FeedbackModal
          open={Boolean(feedbackCustomer)}
          onClose={() => setFeedbackCustomer(null)}
          customerId={feedbackCustomer.id}
          customerName={feedbackCustomer.name}
          customerPhone={feedbackCustomer.phone}
          onSuccess={() => {
            invalidateCustomers();
            setFeedbackCustomer(null);
          }}
        />
      )}

      {/* شريط التحديد الجماعي: TSV لـExcel + ملخّص واتساب لقائمة العملاء. */}
      <SelectionBar
        count={sel.count}
        onClear={sel.clear}
        onExport={copySelectedAsTSV}
        exportLabel="نَسخ المُحَدَّد كَـTSV"
        onPrint={printSelectedCollectionList}
        printLabel="طباعة قائمة التحصيل"
        actions={
          <Button size="sm" variant="outline" onClick={() => void copySelectedAsWhatsAppSummary()}>
            معاينة واتساب
          </Button>
        }
      />

      {quickVoucher && (
        <QuickVoucherSheet
          open={!!quickVoucher}
          onOpenChange={(o) => !o && setQuickVoucher(null)}
          defaultType={quickVoucher.type}
          defaultPartyType="CUSTOMER"
          defaultPartyId={quickVoucher.id}
          defaultPartyName={quickVoucher.name}
          currentBalance={quickVoucher.balance ?? undefined}
          onSuccess={() => invalidateCustomers()}
        />
      )}
    </div>
  );
}
