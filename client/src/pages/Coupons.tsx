import { useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import { ArrowUpLeft, Download, FileText, Pencil, Phone, Plus, Printer, Sparkles, Ticket, UserCheck, XCircle } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { Field } from "@/components/product/variantBits";
import { AppSelect } from "@/components/ui/AppSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { confirm } from "@/lib/confirm";
import { exportRows, exportSheets, type SheetSpec } from "@/lib/export";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { D, fmtAr, formatIqd } from "@/lib/money";
import { notify } from "@/lib/notify";
import { printCouponCards, type CouponPrintLayout } from "@/lib/printing/couponCard";
import { printGiftVoucherDoc } from "@/lib/printing/giftVoucherPrint";
import { downloadPdfFromBase64 } from "@/lib/printing/couponCardPdf";
import { formatPromotionSummary } from "@shared/promotionEngine";
import { formatActiveDays, todayYmdBaghdad, type PromotionDesignMeta } from "@shared/promotionScheduling";
import {
  COUPON_PROGRAM_STATUS_LABELS,
  COUPON_VOUCHER_STATUS_LABELS,
} from "@shared/terms";
import { storefrontUrl } from "@/lib/siteHosts";
import { CustomerDossierDrawer } from "@/components/crm/CustomerDossierDrawer";
import { WhatsAppShare } from "@/components/WhatsAppShare";
import { toIraqiIntl } from "@/lib/whatsapp";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { RowActions } from "@/components/list/RowActions";
import { PromotionBuilder } from "@/components/promotions/PromotionBuilder";
import { dateOnly } from "@/components/salesPipeline/pipelineFormSession";

type IssuedCoupon = RouterOutputs["crm"]["coupons"]["listIssued"]["rows"][number];
type ProgramRow = RouterOutputs["crm"]["coupons"]["programs"][number];
type BatchRow = RouterOutputs["crm"]["coupons"]["batches"][number];
type CouponStatusFilter = "ALL" | "ACTIVE" | "REDEEMED" | "VOID";
type LastIssue = { codes: string[]; batchReference: string; issuedAt: Date };

const PAGE_SIZE = 50;
const PROGRAM_STATUS_AR: Record<string, string> = COUPON_PROGRAM_STATUS_LABELS;
const COUPON_STATUS_AR: Record<string, string> = COUPON_VOUCHER_STATUS_LABELS;

const PROGRAM_STATUS_CLASSES: Record<string, string> = {
  DRAFT: "bg-muted text-muted-foreground border-border",
  ACTIVE: "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] border-[var(--sem-pos)]/30",
  PAUSED: "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] border-[var(--sem-warn)]/30",
  ENDED: "bg-muted text-muted-foreground border-border",
};

const COUPON_STATUS_CLASSES: Record<string, string> = {
  ACTIVE: "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] border-[var(--sem-pos)]/30",
  REDEEMED: "bg-[var(--sem-info-bg)] text-[var(--sem-info)] border-[var(--sem-info)]/30",
  VOID: "bg-[var(--sem-neg-bg)] text-[var(--sem-neg)] border-[var(--sem-neg)]/30",
};

function today() { return todayYmdBaghdad(); }
function displayDate(value: unknown) {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("ar-IQ-u-nu-latn", { dateStyle: "short", timeStyle: "short" });
}
/** معدّل استخدام كوبونات البرنامج نسبةً مئوية (نصّاً) — بلا قسمةٍ على صفر. */
function redemptionRate(program: { issued: number; redeemed: number }): string {
  return program.issued ? D(program.redeemed).div(program.issued).times(100).toDecimalPlaces(1).toString() : "0";
}
function clampInt(value: string, min: number, max: number) {
  const parsed = Math.trunc(Number(value));
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : min;
}
function Kpi({ label, value, note }: { label: string; value: string | number; note?: string }) {
  return <Card><CardContent className="p-4"><div className="text-xs text-muted-foreground">{label}</div><div className="mt-1 text-xl font-bold tabular-nums">{value}</div>{note && <div className="mt-1 text-xs text-muted-foreground">{note}</div>}</CardContent></Card>;
}

export default function Coupons() {
  const [, setLocation] = useLocation();
  const utils = trpc.useUtils();
  const programs = trpc.crm.coupons.programs.useQuery();
  const campaigns = trpc.crm.campaigns.list.useQuery();
  const offers = trpc.salesPromotions.list.useQuery({ includeInactive: true });
  const couponOffers = useMemo(
    () => (offers.data ?? []).filter((offer) => offer.applicationMode === "COUPON" && offer.isActive !== false),
    [offers.data],
  );
  const directAutoOffers = useMemo(
    () => (offers.data ?? []).filter((offer) => offer.applicationMode === "AUTO"),
    [offers.data],
  );
  const offerById = useMemo(() => new Map((offers.data ?? []).map((offer) => [offer.id, offer])), [offers.data]);

  const [showForm, setShowForm] = useState(false);
  const [showUnifiedBuilder, setShowUnifiedBuilder] = useState(false);
  const [promotionId, setPromotionId] = useState("");
  const [campaignId, setCampaignId] = useState("");
  const [name, setName] = useState("");
  const [validFrom, setValidFrom] = useState(today());
  const [validTo, setValidTo] = useState("");
  const [prefix, setPrefix] = useState("CRM");
  const [perCouponLimit, setPerCouponLimit] = useState("1");
  const [perCustomerLimit, setPerCustomerLimit] = useState("1");
  const [isFirstOrderSelfService, setIsFirstOrderSelfService] = useState(false);
  const [title, setTitle] = useState("هدية خاصة لك");
  const [subtitle, setSubtitle] = useState("");
  const [terms, setTerms] = useState("");
  const [color, setColor] = useState("#0D6B52");

  const [selected, setSelected] = useState<number | null>(null);
  const selectedProgram = programs.data?.find((program) => program.id === selected) ?? null;
  const [count, setCount] = useState("10");
  const [customerQuery, setCustomerQuery] = useState("");
  const [customerId, setCustomerId] = useState<number | null>(null);
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const customerSearch = trpc.customers.search.useQuery(
    { q: customerQuery.trim(), limit: 20, offset: 0 },
    { enabled: customerId == null && customerQuery.trim().length >= 2 },
  );
  const [lastIssue, setLastIssue] = useState<LastIssue | null>(null);
  const [printing, setPrinting] = useState(false);
  const [dossierCustomerId, setDossierCustomerId] = useState<number | null>(null);
  const [editingProgram, setEditingProgram] = useState<{ id: number; name: string; validTo: string; campaignId: string } | null>(null);
  const updateProgramM = trpc.crm.coupons.updateProgram.useMutation({
    onSuccess: async () => {
      notify.ok("تم تحديث بيانات برنامج الكوبونات");
      setEditingProgram(null);
      await utils.crm.coupons.programs.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  const [page, setPage] = useState(0);
  const [codeQuery, setCodeQuery] = useState("");
  const [debouncedCodeQuery, setDebouncedCodeQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<CouponStatusFilter>("ALL");
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedCodeQuery(codeQuery.trim()), 300);
    return () => clearTimeout(timer);
  }, [codeQuery]);
  useEffect(() => {
    setPage(0); setCodeQuery(""); setDebouncedCodeQuery(""); setStatusFilter("ALL");
    setLastIssue(null); setCustomerId(null); setCustomerName(""); setCustomerPhone(""); setCustomerQuery("");
  }, [selected]);
  useEffect(() => setPage(0), [debouncedCodeQuery, statusFilter]);

  const issuedInput = selected == null ? null : {
    programId: selected,
    limit: PAGE_SIZE,
    offset: page * PAGE_SIZE,
    q: debouncedCodeQuery || undefined,
    status: statusFilter === "ALL" ? undefined : statusFilter,
  };
  const issued = trpc.crm.coupons.listIssued.useQuery(issuedInput!, { enabled: issuedInput != null });
  const batches = trpc.crm.coupons.batches.useQuery({ programId: selected!, limit: 50 }, { enabled: selected != null });
  const issuedRows = issued.data?.rows ?? [];
  const issuedTotal = issued.data?.total ?? 0;
  const activeCount = issued.data?.activeCount ?? selectedProgram?.activeCoupons ?? 0;

  const totals = useMemo(() => (programs.data ?? []).reduce((acc, program) => ({
    issued: acc.issued + program.issued,
    active: acc.active + program.activeCoupons,
    redeemed: acc.redeemed + program.redeemed,
    discount: acc.discount.plus(program.redeemedDiscount),
    sales: acc.sales.plus(program.linkedNetSales),
    profit: acc.profit.plus(program.linkedGrossProfit),
  }), { issued: 0, active: 0, redeemed: 0, discount: D(0), sales: D(0), profit: D(0) }), [programs.data]);

  const create = trpc.crm.coupons.createProgram.useMutation({
    onSuccess: async () => { await programs.refetch(); setShowForm(false); notify.ok("تم إنشاء برنامج الكوبونات كمسوّدة"); },
    onError: (error) => notify.err(error),
  });
  const createUnified = trpc.crm.coupons.createUnified.useMutation({
    onSuccess: async () => { await programs.refetch(); setShowForm(false); notify.ok("تم إنشاء برنامج الكوبونات والعرض بنجاح"); },
    onError: (error) => notify.err(error),
  });
  const status = trpc.crm.coupons.setProgramStatus.useMutation({
    onSuccess: async () => { await programs.refetch(); await utils.crm.dashboard.invalidate(); notify.ok("تم تحديث حالة البرنامج"); },
    onError: (error) => notify.err(error),
  });
  const issue = trpc.crm.coupons.issue.useMutation({
    onSuccess: async (result) => {
      setLastIssue(result);
      await Promise.all([issued.refetch(), batches.refetch(), programs.refetch()]);
      notify.ok(`أُصدرت دفعة ${result.batchReference} بعدد ${result.codes.length} كوبون`);
    },
    onError: (error) => notify.err(error),
  });
  const voidCoupon = trpc.crm.coupons.void.useMutation({
    onSuccess: async () => { await Promise.all([issued.refetch(), programs.refetch()]); notify.ok("أُبطل الكوبون"); },
    onError: (error) => notify.err(error),
  });

  const exportPdf = trpc.crm.coupons.exportPdf.useMutation({
    onSuccess: (res) => {
      downloadPdfFromBase64(res.base64, res.filename);
      notify.ok("تم إنشاء وتنزيل ملف PDF بنجاح", `${res.pageCount} بطاقة بقياس 54×84 مم (صفحة لكل بطاقة)`);
    },
    onError: (error) => notify.err(error),
  });

  async function downloadPdf(codes?: string[]) {
    if (!selected) return;
    exportPdf.mutate({
      programId: selected,
      codes: codes && codes.length > 0 ? codes : undefined,
    });
  }

  function couponCards(codes: string[]) {
    const design = (selectedProgram?.designJson ?? {}) as PromotionDesignMeta;
    const baseStoreUrl = storefrontUrl();
    const activeDaysText = design.activeDays && design.activeDays.length > 0 && design.activeDays.length < 7
      ? `متاح: ${formatActiveDays(design.activeDays)}`
      : null;
    return codes.map((code) => {
      const trimmed = code.trim();
      return {
        code: trimmed,
        title: design.title ?? selectedProgram?.name,
        subtitle: design.subtitle,
        terms: design.terms,
        validTo: selectedProgram?.validTo,
        activeDaysText,
        color: design.color,
        storeUrl: `${baseStoreUrl}?coupon=${encodeURIComponent(trimmed)}`,
      };
    });
  }
  async function printCodes(codes: string[], layout: CouponPrintLayout) {
    if (!codes.length) return;
    const ok = await printCouponCards(couponCards(codes), { layout });
    if (!ok) notify.err("اسمح بنافذة الطباعة؛ ومنها يمكن الطباعة أو الحفظ PDF");
  }
  async function printActive() {
    if (!selected) return;
    setPrinting(true);
    try {
      const all = await fetchAllPaged<IssuedCoupon>((offset, limit) => utils.crm.coupons.listIssued.fetch({ programId: selected, limit, offset, status: "ACTIVE" }).then((result) => ({ rows: result.rows, total: result.total })), { pageSize: 500 });
      await printCodes(all.map((coupon) => coupon.code), "A4");
    } catch (error) { notify.err(error); } finally { setPrinting(false); }
  }
  async function endProgram(programId: number, programName: string) {
    const ok = await confirm({ variant: "danger", title: "إنهاء برنامج الكوبونات", description: `إنهاء «${programName}» نهائي ولا يمكن إعادة فتحه.`, confirmText: "إنهاء" });
    if (ok) status.mutate({ programId, status: "ENDED" });
  }
  async function doVoid(couponId: number, code: string) {
    const ok = await confirm({ variant: "danger", title: "إبطال الكوبون", description: `سيصبح الرمز «${code}» غير صالح نهائياً.`, confirmText: "إبطال" });
    if (ok) voidCoupon.mutate({ couponId });
  }
  async function printCouponThermal(coupon: IssuedCoupon) {
    const offer = selectedProgram ? offerById.get(selectedProgram.promotionId) : null;
    const isPercent = offer?.type === "PERCENT";
    const isAmountPerUnit = offer?.type === "AMOUNT";
    const amount = isAmountPerUnit ? Number(offer.discountAmount || 0) : 0;
    const discountPercent = isPercent && offer?.discountPercent ? Number(offer.discountPercent) : undefined;
    const custPhone = coupon.assignedCustomerPhone;
    const design = (selectedProgram?.designJson ?? {}) as { title?: string; subtitle?: string; terms?: string };
    const baseTitle = design.title || selectedProgram?.name || "قسيمة خصم";
    const offerSummary = offer ? formatPromotionSummary(offer as any) : "";
    const discountSuffix = isPercent && offer?.discountPercent
      ? ` (خصم ${offer.discountPercent}%)`
      : isAmountPerUnit && offer?.discountAmount
      ? ` (خصم ${fmtAr(offer.discountAmount)} د.ع/وحدة)`
      : offerSummary
      ? ` (${offerSummary})`
      : "";
    const terms = [
      design.subtitle,
      design.terms,
      isAmountPerUnit
        ? `خصم ترويجي بقيمة ${fmtAr(offer.discountAmount)} د.ع لكل قطعة أو وحدة مؤهلة مشمولة بالعرض.`
        : !isPercent && offerSummary
        ? `ميزة القسيمة: ${offerSummary}`
        : undefined,
    ].filter(Boolean).join(" • ");
    try {
      const res = await printGiftVoucherDoc({
        code: coupon.code,
        couponCode: coupon.code,
        amount,
        discountPercent,
        discountScope: isAmountPerUnit ? "per_unit" : "fixed_credit",
        totalLabel: isAmountPerUnit ? "قيمة الخصم للوحدة" : undefined,
        itemDescription: isAmountPerUnit ? "خصم ترويجي لكل قطعة/وحدة مؤهلة" : undefined,
        customerName: coupon.assignedCustomerName || "زبون مكرّم",
        customerPhone: custPhone || undefined,
        reason: `${baseTitle}${discountSuffix}`,
        validUntil: selectedProgram?.validTo ?? undefined,
        terms: terms || undefined,
      });
      if (res && !res.ok) {
        if (res.reason === "popup-blocked") {
          notify.err("تم حظر نافذة الطباعة من قبل المتصفح، يرجى السماح بالنوافذ المنبثقة");
        } else {
          notify.err("تعذر إرسال القسيمة إلى الطابعة");
        }
      } else {
        notify.ok("تم إرسال القسيمة للطباعة");
      }
    } catch {
      notify.err("تعذر إرسال القسيمة إلى الطابعة");
    }
  }
  async function printLastIssueThermal(issueData: LastIssue) {
    const firstCode = issueData.codes[0];
    if (!firstCode) return;
    const offer = selectedProgram ? offerById.get(selectedProgram.promotionId) : null;
    const isPercent = offer?.type === "PERCENT";
    const isAmountPerUnit = offer?.type === "AMOUNT";
    const amount = isAmountPerUnit ? Number(offer.discountAmount || 0) : 0;
    const discountPercent = isPercent && offer?.discountPercent ? Number(offer.discountPercent) : undefined;
    const custPhone = customerPhone || undefined;
    const design = (selectedProgram?.designJson ?? {}) as { title?: string; subtitle?: string; terms?: string };
    const baseTitle = design.title || selectedProgram?.name || "قسيمة خصم";
    const offerSummary = offer ? formatPromotionSummary(offer as any) : "";
    const discountSuffix = isPercent && offer?.discountPercent
      ? ` (خصم ${offer.discountPercent}%)`
      : isAmountPerUnit && offer?.discountAmount
      ? ` (خصم ${fmtAr(offer.discountAmount)} د.ع/وحدة)`
      : offerSummary
      ? ` (${offerSummary})`
      : "";
    const terms = [
      design.subtitle,
      design.terms,
      isAmountPerUnit
        ? `خصم ترويجي بقيمة ${fmtAr(offer.discountAmount)} د.ع لكل قطعة أو وحدة مؤهلة مشمولة بالعرض.`
        : !isPercent && offerSummary
        ? `ميزة القسيمة: ${offerSummary}`
        : undefined,
    ].filter(Boolean).join(" • ");
    try {
      const res = await printGiftVoucherDoc({
        code: firstCode,
        couponCode: firstCode,
        amount,
        discountPercent,
        discountScope: isAmountPerUnit ? "per_unit" : "fixed_credit",
        totalLabel: isAmountPerUnit ? "قيمة الخصم للوحدة" : undefined,
        itemDescription: isAmountPerUnit ? "خصم ترويجي لكل قطعة/وحدة مؤهلة" : undefined,
        customerName: customerName || "زبون مكرّم",
        customerPhone: custPhone,
        reason: `${baseTitle}${discountSuffix}`,
        validUntil: selectedProgram?.validTo ?? undefined,
        terms: terms || undefined,
      });
      if (res && !res.ok) {
        if (res.reason === "popup-blocked") {
          notify.err("تم حظر نافذة الطباعة من قبل المتصفح، يرجى السماح بالنوافذ المنبثقة");
        } else {
          notify.err("تعذر إرسال القسيمة إلى الطابعة");
        }
      } else {
        notify.ok("تم إرسال القسيمة للطباعة");
      }
    } catch {
      notify.err("تعذر إرسال القسيمة إلى الطابعة");
    }
  }
  function exportPrograms(format: "xlsx" | "csv" = "xlsx") {
    const list = programs.data ?? [];
    if (!list.length) return;
    exportRows(list, {
      filename: "برامج-الكوبونات",
      format,
      title: "برامج الكوبونات وقسائم الهدايا",
      columns: [
        { key: "name", header: "البرنامج" },
        { key: "status", header: "الحالة", map: (r) => PROGRAM_STATUS_AR[r.status] ?? r.status },
        { key: "isFirstOrderSelfService", header: "طريقة الإصدار", map: (r) => r.isFirstOrderSelfService ? "طلب العميل الأول" : "إصدار إداري" },
        { key: "issued", header: "الصادر" },
        { key: "activeCoupons", header: "النشط" },
        { key: "redeemed", header: "المستخدم" },
        { key: "redemptionRate", header: "معدل الاستخدام", map: (r) => `${redemptionRate(r)}٪` },
        { key: "redeemedDiscount", header: "الخصم المستخدم", money: true, map: (r) => D(r.redeemedDiscount).toNumber() },
        { key: "linkedNetSales", header: "المبيعات المرتبطة", money: true, map: (r) => D(r.linkedNetSales).toNumber() },
        { key: "linkedGrossProfit", header: "الربح الإجمالي المرتبط", money: true, map: (r) => D(r.linkedGrossProfit).toNumber() },
      ],
    });
  }
  async function exportCoupons(format: "xlsx" | "csv" = "xlsx") {
    if (!selected || !selectedProgram) return;
    if (format === "xlsx") {
      exportWorkbook();
      return;
    }
    const q = debouncedCodeQuery || undefined;
    const filterStatus = statusFilter === "ALL" ? undefined : statusFilter;
    exportRows(
      () =>
        fetchAllPaged<IssuedCoupon>(
          (offset, limit) =>
            utils.crm.coupons.listIssued.fetch({ programId: selected, limit, offset, q, status: filterStatus }).then((result) => ({ rows: result.rows, total: result.total })),
          { pageSize: 500 }
        ),
      {
        filename: `كوبونات-${selectedProgram.name}`,
        format: "csv",
        title: `سجل كوبونات — ${selectedProgram.name}`,
        meta: [{ label: "الحالة", value: statusFilter === "ALL" ? "كل الحالات" : COUPON_STATUS_AR[statusFilter] }, { label: "البحث", value: q || "بلا فلتر" }],
        columns: [
          { key: "code", header: "الرمز" },
          { key: "status", header: "الحالة", map: (row) => COUPON_STATUS_AR[row.status] ?? row.status },
          { key: "assignedCustomerName", header: "العميل المخصص", map: (row) => row.assignedCustomerName ?? "عام" },
          { key: "issuedAt", header: "تاريخ الإصدار", map: (row) => displayDate(row.issuedAt) },
          { key: "lastInvoiceNumber", header: "آخر فاتورة", map: (row) => row.lastInvoiceNumber ?? "—" },
          { key: "lastRedeemedAt", header: "آخر استخدام", map: (row) => displayDate(row.lastRedeemedAt) },
          { key: "redeemedDiscount", header: "الخصم المستخدم", money: true, map: (row) => D(row.redeemedDiscount).toNumber() },
        ],
      }
    );
  }
  function exportWorkbook() {
    if (!selected || !selectedProgram) return;
    const q = debouncedCodeQuery || undefined;
    const filterStatus = statusFilter === "ALL" ? undefined : statusFilter;
    exportSheets(`كوبونات-${selectedProgram.name}`, async () => {
      const all = await fetchAllPaged<IssuedCoupon>((offset, limit) => utils.crm.coupons.listIssued.fetch({ programId: selected, limit, offset, q, status: filterStatus }).then((result) => ({ rows: result.rows, total: result.total })), { pageSize: 500 });
      const batchRows = await fetchAllPaged<BatchRow>(
        (offset, limit) => utils.crm.coupons.batches.fetch({ programId: selected, limit, offset }).then((rows) => ({ rows })),
        { pageSize: 200 },
      );
      return [
        {
          sheetName: "الكوبونات", title: `سجل كوبونات — ${selectedProgram.name}`,
          meta: [{ label: "الحالة", value: statusFilter === "ALL" ? "كل الحالات" : COUPON_STATUS_AR[statusFilter] }, { label: "البحث", value: q || "بلا فلتر" }],
          rows: all,
          columns: [
            { key: "code", header: "الرمز" },
            { key: "status", header: "الحالة", map: (row) => COUPON_STATUS_AR[row.status] ?? row.status },
            { key: "assignedCustomerName", header: "العميل المخصص" },
            { key: "issuedAt", header: "تاريخ الإصدار", map: (row) => displayDate(row.issuedAt) },
            { key: "lastInvoiceNumber", header: "آخر فاتورة" },
            { key: "lastRedeemedAt", header: "آخر استخدام", map: (row) => displayDate(row.lastRedeemedAt) },
            { key: "redeemedDiscount", header: "الخصم المستخدم", money: true, map: (row) => D(row.redeemedDiscount).toNumber() },
          ],
        },
        {
          sheetName: "دفعات الإصدار", title: `دفعات الإصدار — ${selectedProgram.name}`,
          rows: batchRows,
          columns: [
            { key: "batchReference", header: "مرجع الدفعة" },
            { key: "count", header: "العدد" },
            { key: "customerId", header: "رقم العميل" },
            { key: "issuedAt", header: "وقت الإصدار", map: (row) => displayDate(row.issuedAt) },
            { key: "issuedBy", header: "أصدرها" },
          ],
        },
      ] as SheetSpec<any>[];
    });
  }

  // أعمدة جدول البرامج — تُبنى في جسم المكوّن لأنّها تقرأ العرض المرتبط والبرنامج المحدَّد والطفرات.
  const programColumns: ColumnDef<ProgramRow, unknown>[] = [
    {
      id: "program",
      header: "البرنامج / العرض",
      accessorFn: (r) => r.name,
      meta: { width: "wide", wrap: true },
      cell: ({ row }) => {
        const offer = offerById.get(row.original.promotionId);
        return <button type="button" className="text-right" onClick={() => setSelected(row.original.id)}><div className="font-medium text-primary">{row.original.name}</div><div className="text-xs text-muted-foreground">{offer?.name ?? `عرض #${row.original.promotionId}`} · {offer ? formatPromotionSummary(offer as any) : "—"}</div></button>;
      },
    },
    {
      id: "status",
      header: "الحالة",
      // التسمية العربية لا الرمز الخامّ — «نسخ القيمة» يجب أن يطابق ما يقرأه المستعمِل.
      accessorFn: (r) => PROGRAM_STATUS_AR[r.status] ?? r.status,
      meta: { kind: "status" },
      cell: ({ row }) => (
        <Badge variant="outline" className={PROGRAM_STATUS_CLASSES[row.original.status] ?? "bg-muted text-muted-foreground border-border"}>
          {PROGRAM_STATUS_AR[row.original.status] ?? row.original.status}
        </Badge>
      ),
    },
    {
      id: "issuance",
      header: "طريقة الإصدار",
      accessorFn: (r) => r.isFirstOrderSelfService ? "طلب العميل الأول" : "إصدار إداري",
      cell: ({ row }) => row.original.isFirstOrderSelfService
        ? <Badge variant="outline">طلب العميل الأول</Badge>
        : <span className="text-muted-foreground">إصدار إداري</span>,
    },
    {
      id: "counts",
      header: "صادر / صالح / مستخدم",
      accessorFn: (r) => `${r.issued} / ${r.activeCoupons} / ${r.redeemed}`,
      meta: { kind: "number" },
      cell: ({ row }) => `${row.original.issued} / ${row.original.activeCoupons} / ${row.original.redeemed}`,
    },
    {
      id: "rate",
      header: "معدل الاستخدام",
      accessorFn: (r) => `${redemptionRate(r)}٪`,
      meta: { kind: "number" },
      cell: ({ row }) => `${redemptionRate(row.original)}٪`,
    },
    { id: "discount", header: "الخصم", accessorFn: (r) => formatIqd(r.redeemedDiscount), meta: { kind: "money" }, cell: ({ row }) => formatIqd(row.original.redeemedDiscount) },
    { id: "sales", header: "المبيعات", accessorFn: (r) => formatIqd(r.linkedNetSales), meta: { kind: "money" }, cell: ({ row }) => formatIqd(row.original.linkedNetSales) },
    {
      id: "profit",
      header: "الربح الإجمالي",
      accessorFn: (r) => formatIqd(r.linkedGrossProfit),
      meta: { kind: "money" },
      cell: ({ row }) => <span className={D(row.original.linkedGrossProfit).isNegative() ? "text-destructive" : undefined}>{formatIqd(row.original.linkedGrossProfit)}</span>,
    },
    {
      id: "actions",
      header: "الإجراء",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => {
        const program = row.original;
        return <RowActions mode="auto" actions={[...(program.status === "DRAFT" ? [{ key: "activate", kind: "approve" as const, label: "تفعيل", gate: { module: "crm" as const, level: "FULL" as const }, onSelect: () => status.mutate({ programId: program.id, status: "ACTIVE" }) }] : []), ...(program.status === "ACTIVE" ? [{ key: "pause", kind: "other" as const, label: "إيقاف", gate: { module: "crm" as const, level: "FULL" as const }, onSelect: () => status.mutate({ programId: program.id, status: "PAUSED" }) }] : []), ...(program.status === "PAUSED" ? [{ key: "resume", kind: "approve" as const, label: "استئناف", gate: { module: "crm" as const, level: "FULL" as const }, onSelect: () => status.mutate({ programId: program.id, status: "ACTIVE" }) }] : []), ...(program.status !== "ENDED" ? [{ key: "edit", kind: "edit" as const, label: "تعديل البرنامج", icon: Pencil, gate: { module: "crm" as const, level: "FULL" as const }, onSelect: () => setEditingProgram({ id: program.id, name: program.name, validTo: dateOnly(program.validTo), campaignId: program.campaignId ? String(program.campaignId) : "" }) }, { key: "end", kind: "cancel" as const, label: "إنهاء", variant: "destructive" as const, gate: { module: "crm" as const, level: "FULL" as const }, onSelect: () => void endProgram(program.id, program.name) }] : []), { key: "open", kind: "view", label: "فتح", gate: { module: "crm", level: "READ" }, onSelect: () => setSelected(program.id) }]} />;
      },
    },
  ];

  // أعمدة دفعات الإصدار — جدولٌ مُضمَّن صغير في بطاقةٍ تحمل عنوانه.
  const batchColumns: ColumnDef<BatchRow, unknown>[] = [
    { id: "reference", header: "المرجع", accessorFn: (r) => r.batchReference, meta: { kind: "code" }, cell: ({ row }) => row.original.batchReference },
    { id: "count", header: "العدد", accessorFn: (r) => r.count, meta: { kind: "number" }, cell: ({ row }) => row.original.count },
    {
      id: "issuedAt",
      header: "الوقت / المستخدم",
      accessorFn: (r) => displayDate(r.issuedAt),
      meta: { width: "wide" },
      cell: ({ row }) => <div className="text-xs">{displayDate(row.original.issuedAt)}<div className="text-muted-foreground">{row.original.issuedBy}</div></div>,
    },
  ];

  // أعمدة سجلّ الكوبونات الصادرة — الترقيم خادميّ (offset/limit) والبحث في شريط الشاشة أعلاه.
  const issuedColumns: ColumnDef<IssuedCoupon, unknown>[] = [
    { id: "code", header: "الرمز", accessorFn: (r) => r.code, meta: { kind: "code" }, cell: ({ row }) => <span className="font-bold">{row.original.code}</span> },
    {
      id: "status",
      header: "الحالة",
      accessorFn: (r) => COUPON_STATUS_AR[r.status] ?? r.status,
      meta: { kind: "status" },
      cell: ({ row }) => (
        <Badge variant="outline" className={COUPON_STATUS_CLASSES[row.original.status] ?? "bg-muted text-muted-foreground border-border"}>
          {COUPON_STATUS_AR[row.original.status] ?? row.original.status}
        </Badge>
      ),
    },
    {
      id: "customer",
      header: "العميل",
      accessorFn: (r) => r.assignedCustomerName ?? "عام",
      cell: ({ row }) => {
        const custId = row.original.customerId;
        const custName = row.original.assignedCustomerName;
        const phone = row.original.assignedCustomerPhone;
        const intlPhone = phone ? toIraqiIntl(phone) : null;
        if (!custId) return <span className="text-muted-foreground">عام</span>;
        return (
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="font-medium text-primary hover:underline text-right"
                onClick={() => setDossierCustomerId(custId)}
              >
                {custName ?? `عميل #${custId}`}
              </button>
              <Button
                size="icon"
                variant="ghost"
                className="size-6 text-muted-foreground hover:text-foreground"
                title="الملف الشامل 360"
                onClick={() => setDossierCustomerId(custId)}
              >
                <UserCheck className="size-3.5" />
              </Button>
            </div>
            {phone && (
              <div className="flex items-center gap-2">
                <a
                  href={`tel:${intlPhone ?? phone}`}
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                  dir="ltr"
                >
                  <Phone className="size-3" />
                  {phone}
                </a>
                <WhatsAppShare
                  phone={phone}
                  message={`مرحباً ${custName ?? ""}، نهديك رمز الكوبون «${row.original.code}» من ${selectedProgram?.name ?? "متجرنا"}، صالح لغاية ${selectedProgram?.validTo || "إشعار آخر"}.`}
                  label="مشاركة عبر واتساب"
                  size="icon-sm"
                  iconOnly
                />
              </div>
            )}
          </div>
        );
      },
    },
    { id: "issuedAt", header: "الإصدار", accessorFn: (r) => displayDate(r.issuedAt), meta: { kind: "datetime" }, cell: ({ row }) => <span className="text-xs">{displayDate(row.original.issuedAt)}</span> },
    {
      id: "redemption",
      header: "الاستخدام / الفاتورة",
      // استبدالٌ حيٌّ أوّلاً؛ فإن لم يوجد وكان ثمّة استبدالٌ أُلغيت فاتورتُه أظهرناه «ملغى» كي
      // يتتبّع الموظّف الإلغاء بدل رؤية الكوبون كأنّه لم يُستبدَل قطّ (Codex P2).
      accessorFn: (r) => (r.lastInvoiceNumber
        ? `${r.lastInvoiceNumber} · ${displayDate(r.lastRedeemedAt)}`
        : r.reversedRedemptionCount ? `${r.lastReversedInvoiceNumber ?? "—"} · مُلغاة` : "—"),
      meta: { width: "wide" },
      cell: ({ row }) => row.original.lastInvoiceNumber
        ? <div className="text-xs"><div>{row.original.lastInvoiceNumber}</div><div className="text-muted-foreground">{displayDate(row.original.lastRedeemedAt)}</div></div>
        : row.original.reversedRedemptionCount
          ? <div className="text-xs"><div>{row.original.lastReversedInvoiceNumber ?? "—"}</div><div className="text-muted-foreground">استُبدل ثمّ أُلغي · {displayDate(row.original.lastReversedRedeemedAt)}</div></div>
          : "—",
    },
    { id: "discount", header: "الخصم", accessorFn: (r) => formatIqd(r.redeemedDiscount), meta: { kind: "money" }, cell: ({ row }) => formatIqd(row.original.redeemedDiscount) },
    {
      id: "actions",
      header: "",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => (
        <RowActions
          mode="inline"
          actions={[
            ...(row.original.status === "ACTIVE"
              ? [
                  {
                    key: "thermal",
                    kind: "other" as const,
                    label: "قسيمة حرارية 80 مم",
                    icon: Printer,
                    gate: { module: "crm" as const, level: "READ" as const },
                    onSelect: () => void printCouponThermal(row.original),
                  },
                  {
                    key: "void",
                    kind: "cancel" as const,
                    label: "إبطال",
                    icon: XCircle,
                    variant: "destructive" as const,
                    gate: { module: "crm" as const, level: "FULL" as const },
                    onSelect: () => void doVoid(row.original.id, row.original.code),
                  },
                ]
              : []),
          ]}
        />
      ),
    },
  ];

  return <div className="mx-auto max-w-7xl space-y-4 pb-8">
    <PageHeader
      title="الكوبونات وقسائم الهدايا"
      description="برامج وإصدارات قابلة للتدقيق، مرتبطة بعرض مالي حقيقي، مع Excel وطباعة 54×84 مم أو A4/PDF أو إيصال حراري 80 مم."
      actions={
        <div className="flex items-center gap-2">
          <Button onClick={() => setShowUnifiedBuilder(true)} className="gap-1.5">
            <Sparkles className="size-4" /> المحرر الموحد
          </Button>
          <Button variant="outline" onClick={() => setShowForm((value) => !value)}>
            <Plus className="size-4" /> برنامج جديد
          </Button>
        </div>
      }
    />

    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-6">
      <Kpi label="البرامج" value={programs.data?.length ?? 0} />
      <Kpi label="الكوبونات الصادرة" value={totals.issued} note={`${totals.active} صالحة الآن`} />
      <Kpi label="الكوبونات المستخدمة" value={totals.redeemed} note={totals.issued ? `${D(totals.redeemed).div(totals.issued).times(100).toDecimalPlaces(1)}٪ استخدام` : "لا إصدار بعد"} />
      <Kpi label="الخصم المسترد" value={formatIqd(totals.discount.toString())} />
      <Kpi label="مبيعات مرتبطة" value={formatIqd(totals.sales.toString())} />
      <Kpi label="ربح إجمالي مرتبط" value={formatIqd(totals.profit.toString())} note="بعد تكلفة البضاعة" />
    </div>

    {showForm && <Card>
      <CardHeader><CardTitle className="text-base">برنامج كوبونات جديد</CardTitle></CardHeader>
      <CardContent className="grid gap-4 md:grid-cols-4">
        <Field label="اسم البرنامج" required className="md:col-span-2"><Input value={name} onChange={(event) => setName(event.target.value)} placeholder="كوبونات العملاء العائدين" /></Field>
        <Field label="عرض بنمط كوبون" required className="md:col-span-2"><AppSelect className="h-9 px-3" value={promotionId} onValueChange={(next) => setPromotionId(next)}><option value="">اختر العرض المالي</option>{couponOffers.map((offer) => <option key={offer.id} value={offer.id}>{offer.name} — {formatPromotionSummary(offer as any)}</option>)}</AppSelect></Field>
        <Field label="الحملة"><AppSelect className="h-9 px-3" value={campaignId} onValueChange={(next) => setCampaignId(next)}><option value="">من العرض / بلا حملة</option>{(campaigns.data ?? []).map((campaign) => <option key={campaign.id} value={campaign.id}>{campaign.name}</option>)}</AppSelect></Field>
        <Field label="صالح من" required><Input type="date" value={validFrom} onChange={(event) => setValidFrom(event.target.value)} /></Field>
        <Field label="صالح إلى"><Input type="date" value={validTo} onChange={(event) => setValidTo(event.target.value)} /></Field>
        <Field label="بادئة الرمز"><Input dir="ltr" maxLength={12} value={prefix} onChange={(event) => setPrefix(event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))} /></Field>
        <Field label="مرات استخدام الكوبون"><Input type="number" min={1} max={1000} disabled={isFirstOrderSelfService} value={perCouponLimit} onChange={(event) => setPerCouponLimit(event.target.value)} /></Field>
        <Field label="حد الاستخدام لكل عميل"><Input type="number" min={1} max={1000} disabled={isFirstOrderSelfService} value={perCustomerLimit} onChange={(event) => setPerCustomerLimit(event.target.value)} /></Field>
        <div className="md:col-span-4 flex items-start gap-3 rounded-md border bg-muted/30 p-3">
          <Checkbox
            id="first-order-self-service"
            checked={isFirstOrderSelfService}
            onCheckedChange={(checked) => {
              const enabled = checked === true;
              setIsFirstOrderSelfService(enabled);
              if (enabled) {
                setPerCouponLimit("1");
                setPerCustomerLimit("1");
              }
            }}
          />
          <label htmlFor="first-order-self-service" className="cursor-pointer text-sm leading-6">
            <span className="font-medium">كوبون الطلب الأول — طلب ذاتي</span>
            <span className="block text-xs text-muted-foreground">يطلبه العميل الموثق بنفسه قبل أول طلب متجر. لا تُصدر له الإدارة دفعات يدوية، ويُفرض استخدام واحد فقط.</span>
          </label>
        </div>
        <Field label="عنوان البطاقة" className="md:col-span-2"><Input value={title} maxLength={80} onChange={(event) => setTitle(event.target.value)} /></Field>
        <Field label="عبارة قصيرة" className="md:col-span-2"><Input value={subtitle} maxLength={140} onChange={(event) => setSubtitle(event.target.value)} /></Field>
        <Field label="لون الهوية"><Input type="color" value={color} onChange={(event) => setColor(event.target.value)} /></Field>
        <Field label="شروط مختصرة" className="md:col-span-3"><Input value={terms} maxLength={500} onChange={(event) => setTerms(event.target.value)} placeholder="لا يجمع مع سعر تعاقدي" /></Field>
        <div className="md:col-span-4 flex items-center justify-between gap-3 border-t pt-4"><div className="text-xs text-muted-foreground">يُنشأ البرنامج مسوّدة، ثم يُفعّل بعد مراجعة العرض والحملة.</div><Button disabled={!name.trim() || !promotionId || !validFrom || (!!validTo && validTo < validFrom) || create.isPending} onClick={() => create.mutate({ name: name.trim(), promotionId: Number(promotionId), campaignId: campaignId ? Number(campaignId) : null, validFrom, validTo: validTo || null, codePrefix: prefix || "CRM", perCouponLimit: isFirstOrderSelfService ? 1 : clampInt(perCouponLimit, 1, 1000), perCustomerLimit: isFirstOrderSelfService ? 1 : clampInt(perCustomerLimit, 1, 1000), isFirstOrderSelfService, design: { title: title || undefined, subtitle: subtitle || undefined, terms: terms || undefined, color } })}>حفظ كمسوّدة</Button></div>
      </CardContent>
    </Card>}

    <Card><CardHeader className="flex flex-row items-center justify-between"><CardTitle className="text-base">البرامج والأثر المالي</CardTitle><div className="flex items-center gap-2"><Button size="sm" variant="outline" onClick={() => exportPrograms("xlsx")}><Download className="size-4" /> Excel</Button><Button size="sm" variant="outline" onClick={() => exportPrograms("csv")}><FileText className="size-4" /> CSV</Button></div></CardHeader><CardContent>
      {/* قائمة البرامج كاملةً بلا ترقيم (كما كانت) — والبحث المحلّي يعمل على كل الصفوف. */}
      <DataTable<ProgramRow>
        columns={programColumns}
        data={programs.data ?? []}
        bounded={false}
        pageSize={Infinity}
        searchPlaceholder="بحث في البرامج…"
        loading={programs.isLoading}
        errorState={{ isError: programs.isError, message: programs.error?.message, onRetry: () => void programs.refetch() }}
        getRowClassName={(program) => (selected === program.id ? "bg-primary/5" : undefined)}
        emptyText="لا برامج بعد. أنشئ عرضاً بنمط كوبون أولاً، ثم أنشئ البرنامج."
      />
    </CardContent></Card>

    {directAutoOffers.length > 0 && (
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">العروض المباشرة التلقائية (بدون كود)</CardTitle>
            <p className="mt-0.5 text-xs text-muted-foreground">
              العروض المنشأة بنمط الخصم المباشر التلقائي من المحرر الموحد وتدار تفصيليا في تبويب العروض والتخفيضات.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-1.5"
            onClick={() => setLocation("/crm?tab=offers")}
          >
            <ArrowUpLeft className="size-4" />
            ادارة العروض المباشرة
          </Button>
        </CardHeader>
        <CardContent>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {directAutoOffers.slice(0, 12).map((offer) => (
              <div
                key={offer.id}
                className="flex items-center justify-between gap-2 rounded-lg border p-3 text-xs"
              >
                <div className="min-w-0">
                  <div className="truncate font-semibold">{offer.name}</div>
                  <div className="mt-0.5 truncate text-muted-foreground">
                    {formatPromotionSummary(offer as any)}
                  </div>
                </div>
                <Badge
                  variant="outline"
                  className={
                    offer.isActive
                      ? "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] border-[var(--sem-pos)]/30"
                      : "bg-muted text-muted-foreground border-border"
                  }
                >
                  {offer.isActive ? "نشط" : "موقوف"}
                </Badge>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    )}

    {selectedProgram && <div className="grid gap-4 xl:grid-cols-[0.8fr_1.5fr]">
      <div className="space-y-4">
        {selectedProgram.isFirstOrderSelfService ? <Card><CardHeader><CardTitle className="text-base">إصدار ذاتي للطلب الأول</CardTitle></CardHeader><CardContent className="space-y-2 text-sm"><Badge variant="outline">طلب العميل الأول</Badge><p>يصدر الرمز الشخصي للطلب الأول للعميل في المتجر الإلكتروني قبل إنشاء أول طلب له.</p><p className="text-xs text-muted-foreground">لا توجد دفعات يدوية أو بطاقات مطبوعة لهذا البرنامج؛ لكل عميل رمز واحد واستخدام واحد فقط.</p></CardContent></Card> : <><Card><CardHeader><CardTitle className="text-base">إصدار دفعة متعددة — {selectedProgram.name}</CardTitle></CardHeader><CardContent className="space-y-4"><div className="space-y-2"><div className="flex items-center justify-between"><span className="text-xs font-bold text-foreground">الكمية السريعة</span><div className="flex gap-1">{[10, 25, 50, 100, 200].map((c) => (<Button key={c} type="button" size="sm" variant={count === String(c) ? "default" : "outline"} className="h-6 text-[11px] px-2 font-mono" onClick={() => setCount(String(c))}>{c}</Button>))}</div></div><div className="grid grid-cols-2 gap-3"><Field label="عدد الكوبونات"><Input type="number" min={1} max={500} value={count} onChange={(event) => setCount(event.target.value)} /></Field><Field label="تخصيص لعميل (اختياري)"><UnifiedSearchInput barcode={false} debounceMs={0} value={customerId == null ? customerQuery : customerName} onChange={(v) => { setCustomerId(null); setCustomerName(""); setCustomerQuery(v); }} placeholder="ابحث بالاسم أو الهاتف" /></Field></div></div>
          {customerId == null && customerQuery.trim().length >= 2 && <div className="max-h-36 overflow-auto rounded-md border">{(customerSearch.data?.rows ?? []).map((customer) => <button type="button" key={customer.id} className="block w-full border-b px-3 py-2 text-right text-sm last:border-0 hover:bg-muted" onClick={() => { setCustomerId(customer.id); setCustomerName(customer.name); setCustomerQuery(""); }}>{customer.name}</button>)}{customerSearch.isFetched && (customerSearch.data?.rows.length ?? 0) === 0 && <div className="p-3 text-xs text-muted-foreground">لا عميل مطابق.</div>}</div>}
          {customerId != null && <div className="flex items-center justify-between rounded-md border bg-muted/30 p-2 text-sm"><span>مخصص إلى: <b>{customerName}</b></span><Button size="sm" variant="ghost" onClick={() => { setCustomerId(null); setCustomerName(""); }}>إزالة</Button></div>}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2"><Button className="w-full" disabled={selectedProgram.status === "ENDED" || issue.isPending || exportPdf.isPending} onClick={() => issue.mutate({ programId: selectedProgram.id, count: clampInt(count, 1, 500), customerId })}><Ticket className="size-4" /> {issue.isPending ? "جارٍ الإصدار…" : "إصدار الدفعة فقط"}</Button><Button variant="outline" className="w-full gap-1.5" disabled={selectedProgram.status === "ENDED" || issue.isPending || exportPdf.isPending} onClick={async () => { try { const res = await issue.mutateAsync({ programId: selectedProgram.id, count: clampInt(count, 1, 500), customerId }); if (res.codes?.length) { await downloadPdf(res.codes); } } catch (e) { notify.err(e); } }}><Download className="size-4" /> {issue.isPending || exportPdf.isPending ? "جارٍ التوليد والتصدير…" : "إصدار وتنزيل PDF (54×84)"}</Button></div><div className="text-xs text-muted-foreground">الإصدار عملية ذرية مسجلة: إما تُنشأ الدفعة كاملة أو لا يُنشأ شيء.</div>
          {lastIssue && <div className="space-y-2 rounded-md border border-primary/30 bg-primary/5 p-3"><div className="font-medium">تم الإصدار: <span dir="ltr">{lastIssue.batchReference}</span></div><div className="text-xs text-muted-foreground">{lastIssue.codes.length} كوبون · {displayDate(lastIssue.issuedAt)}</div><div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" onClick={() => void printLastIssueThermal(lastIssue)}><Printer className="size-4" /> إيصال حراري 80 مم</Button><Button size="sm" variant="outline" disabled={exportPdf.isPending} onClick={() => void downloadPdf(lastIssue.codes)}><Download className="size-4" /> {exportPdf.isPending ? "جارٍ التوليد…" : "تنزيل PDF بطاقات 54×84"}</Button><Button size="sm" variant="outline" onClick={() => void printCodes(lastIssue.codes, "CARD")}><Printer className="size-4" /> بطاقات 54×84</Button><Button size="sm" variant="outline" onClick={() => void printCodes(lastIssue.codes, "A4")}><FileText className="size-4" /> A4 / حفظ PDF</Button></div></div>}
        </CardContent></Card>
        <Card><CardHeader><CardTitle className="text-base">دفعات الإصدار الأخيرة</CardTitle></CardHeader><CardContent>
          {/* مُضمَّن في بطاقةٍ تحمل عنوانه ⇒ بلا شريط حالةٍ ولا بحث؛ والارتفاع محبوسٌ كما كان. */}
          <DataTable<BatchRow>
            embedded
            searchable={false}
            pageSize={Infinity}
            maxHeightClass="max-h-72"
            columns={batchColumns}
            data={batches.data ?? []}
            loading={batches.isLoading}
            errorState={{ isError: batches.isError, message: batches.error?.message, onRetry: () => void batches.refetch() }}
            emptyText="لا دفعات مسجلة."
          />
        </CardContent></Card>
        </>}
      </div>
      <Card><CardHeader className="flex-row items-center justify-between"><CardTitle className="text-base">سجل الكوبونات</CardTitle><span className="text-xs text-muted-foreground">حقل الرمز في الطباعة: 40×8 مم</span></CardHeader><CardContent><div className="mb-3 flex flex-wrap items-center gap-2"><UnifiedSearchInput barcode={false} debounceMs={0} className="h-8" wrapperClassName="min-w-48 flex-1" value={codeQuery} onChange={setCodeQuery} placeholder="بحث خادمي بالرمز…" /><AppSelect value={statusFilter} onValueChange={(value) => setStatusFilter(value as CouponStatusFilter)} className="h-8 w-32" size="sm"><option value="ALL">كل الحالات</option><option value="ACTIVE">نشط</option><option value="REDEEMED">مستخدم</option><option value="VOID">ملغى</option></AppSelect><Button size="sm" variant="outline" onClick={() => void exportCoupons("xlsx")}><Download className="size-4" /> Excel شامل</Button><Button size="sm" variant="outline" onClick={() => void exportCoupons("csv")}><FileText className="size-4" /> CSV</Button><Button size="sm" variant="outline" disabled={activeCount === 0 || exportPdf.isPending} onClick={() => void downloadPdf()}><Download className="size-4" /> {exportPdf.isPending ? "جارٍ التوليد…" : `تنزيل PDF للنشطة (${activeCount})`}</Button><Button size="sm" variant="outline" disabled={activeCount === 0 || printing} onClick={() => void printActive()}><FileText className="size-4" /> {printing ? "تحضير…" : `A4 للنشطة (${activeCount})`}</Button></div>
        {/* الترقيم خادميّ ويُصيّره DataTable نفسه — لا `TablePager` منفصل تحته (شريطان يقفزان
            بمقدارين مختلفين). والبحث بالرمز خادميٌّ في شريط الشاشة أعلاه ⇒ `searchable={false}`
            مع `externalFiltersActive` كي لا يُعلن الجدول «لا صفوف بعد» على فلترٍ حاجب. */}
        <DataTable<IssuedCoupon>
          columns={issuedColumns}
          data={issuedRows}
          searchable={false}
          externalFiltersActive={debouncedCodeQuery !== "" || statusFilter !== "ALL"}
          maxHeightClass="max-h-[620px]"
          loading={issued.isLoading}
          errorState={{ isError: issued.isError, message: issued.error?.message, onRetry: () => void issued.refetch() }}
          serverPagination={{ page, onPageChange: setPage, pageSize: PAGE_SIZE, total: issuedTotal, isFetching: issued.isFetching }}
          emptyText="لا كوبونات مطابقة."
        />
      </CardContent></Card>
    </div>}
    <CustomerDossierDrawer
      customerId={dossierCustomerId}
      open={dossierCustomerId != null}
      onClose={() => setDossierCustomerId(null)}
    />
    <PromotionBuilder
      open={showUnifiedBuilder}
      onOpenChange={setShowUnifiedBuilder}
      onSuccess={() => {
        void programs.refetch();
        void offers.refetch();
      }}
    />
    {editingProgram && (
      <Dialog open onOpenChange={(open) => { if (!open) setEditingProgram(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>تعديل برنامج الكوبونات</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <Field label="اسم البرنامج" required>
              <Input
                value={editingProgram.name}
                onChange={(e) => setEditingProgram({ ...editingProgram, name: e.target.value })}
              />
            </Field>
            <Field label="تاريخ انتهاء الصلاحية" hint="اتركه فارغاً ليبقى مفتوح المدة">
              <Input
                type="date"
                value={editingProgram.validTo}
                onChange={(e) => setEditingProgram({ ...editingProgram, validTo: e.target.value })}
              />
            </Field>
            <Field label="الحملة التسويقية المرتبطة">
              <AppSelect
                value={editingProgram.campaignId}
                onValueChange={(val) => setEditingProgram({ ...editingProgram, campaignId: val })}
              >
                <option value="">بلا حملة</option>
                {(campaigns.data ?? []).map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </AppSelect>
            </Field>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditingProgram(null)}>إلغاء</Button>
            <Button
              disabled={editingProgram.name.trim().length < 2 || updateProgramM.isPending}
              onClick={() =>
                updateProgramM.mutate({
                  programId: editingProgram.id,
                  name: editingProgram.name.trim(),
                  validTo: editingProgram.validTo || null,
                  campaignId: editingProgram.campaignId ? Number(editingProgram.campaignId) : null,
                })
              }
            >
              حفظ التعديلات
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )}
  </div>;
}
