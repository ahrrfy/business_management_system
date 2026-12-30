import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { BarcodeDisplay } from "@/components/BarcodeDisplay";
import { AppSelect } from "@/components/ui/AppSelect";
import { PageHeader } from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { ImageUploader, type ImageItem } from "@/components/form/ImageUploader";
import { LoadingState, ErrorState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { AssetStatusBadge, categoryIcon, iqd } from "@/lib/assets/ui";
import { assetSettlementPresentation } from "@/lib/assetAccrualStatus";
import { printAssetLabel, printCustodyAck } from "@/lib/assets/print";
import { printCustodyHandoverThermal } from "@/lib/printing/thermalAdminReceipts";
import { VoucherDetailDrawer } from "@/components/vouchers/VoucherDetailDrawer";
import { confirm } from "@/lib/confirm";
import { fmtDate } from "@/lib/date";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { sanitizeAttachmentHref } from "@shared/attachmentUrl";
import { assetCategoryLabel, depreciationMethodLabel } from "@shared/assets";
import { INBOUND_METHOD_OPTIONS } from "@/lib/paymentMethod";
import type { InboundEnabledPaymentMethod } from "@shared/inboundPaymentPolicy";
import { PlayCircle, Trash2, Upload, FileText, ExternalLink, ArrowLeftRight, QrCode, Printer, Receipt } from "lucide-react";
import { AssetQrTagDialog } from "@/components/assets/AssetQrTagDialog";
import { AssetTransferDialog } from "@/components/assets/AssetTransferDialog";
import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearch } from "wouter";
import { selectClsFull } from "@/lib/ui/formStyles";

const today = () => new Date().toISOString().slice(0, 10);

/** صفوفُ التبويبات — مشتقّة من عقد `assets.get` فلا تنجرف عن الخادم. */
type AssetDetailData = RouterOutputs["assets"]["get"];
type ScheduleRow = AssetDetailData["schedule"][number];
type MaintenanceRow = AssetDetailData["maintenance"][number];

/** جدولان مُضمَّنان في بطاقتَي تبويبٍ تحملان عنوانَيهما — بلا بحثٍ ولا ترقيمٍ ولا شريطِ حالة. */
const EMBEDDED_TABLE = { embedded: true, searchable: false, bounded: false, pageSize: Infinity } as const;

const scheduleColumns: ColumnDef<ScheduleRow, unknown>[] = [
  {
    id: "year",
    header: "السنة",
    accessorFn: (r) => r.year,
    // kind: "number" يعزل اتّجاه الرقم؛ align: "start" يحفظ محاذاة العمود كما كانت.
    meta: { kind: "number", align: "start", width: "id" },
    cell: ({ row }) => (
      <span className="inline-flex items-center gap-1">
        {row.original.year}
        {row.original.isCurrent ? <PlayCircle aria-hidden className="size-3" /> : null}
      </span>
    ),
  },
  { id: "opening", header: "القيمة أول المدة", accessorFn: (r) => iqd(r.opening), meta: { kind: "money" }, cell: ({ row }) => iqd(row.original.opening) },
  { id: "dep", header: "إهلاك السنة", accessorFn: (r) => iqd(r.dep), meta: { kind: "money" }, cell: ({ row }) => iqd(row.original.dep) },
  { id: "closing", header: "القيمة آخر المدة", accessorFn: (r) => iqd(r.closing), meta: { kind: "money" }, cell: ({ row }) => iqd(row.original.closing) },
];

const maintenanceColumns: ColumnDef<MaintenanceRow, unknown>[] = [
  { id: "maintDate", header: "التاريخ", accessorFn: (m) => fmtDate(m.maintDate), meta: { kind: "date" }, cell: ({ row }) => fmtDate(row.original.maintDate) },
  { id: "type", header: "النوع", accessorFn: (m) => m.type, cell: ({ row }) => row.original.type },
  {
    id: "vendor",
    header: "المزوّد",
    accessorFn: (m) => m.vendor ?? "—",
    cell: ({ row }) => <span className="text-xs">{row.original.vendor ?? "—"}</span>,
  },
  {
    id: "note",
    header: "ملاحظات",
    accessorFn: (m) => m.note ?? "—",
    meta: { width: "wide", wrap: true },
    cell: ({ row }) => <span className="text-xs text-muted-foreground">{row.original.note ?? "—"}</span>,
  },
  { id: "cost", header: "التكلفة", accessorFn: (m) => iqd(m.cost), meta: { kind: "money" }, cell: ({ row }) => iqd(row.original.cost) },
];

function Field({ label, value, dir }: { label: string; value: React.ReactNode; dir?: "ltr" | "rtl" }) {
  return (
    <div>
      <div className="text-muted-foreground text-xs">{label}</div>
      <div className="text-start">
        {dir === "ltr" ? <bdi dir="ltr" className="tabular-nums">{value ?? "—"}</bdi> : (value ?? "—")}
      </div>
    </div>
  );
}

const VALID_ASSET_TABS = new Set(["overview", "depreciation", "maintenance", "custody", "documents"]);

export default function AssetDetail() {
  const { can } = useCatalogPeopleOperationAccess();
  const params = useParams();
  const search = useSearch();
  const id = Number(params.id);
  const utils = trpc.useUtils();
  const q = trpc.assets.get.useQuery({ id }, { enabled: can("assets.get") && (Number.isFinite(id)) });
  const opts = trpc.assets.formOptions.useQuery(undefined, { enabled: can("assets.formOptions") });
  const me = trpc.auth.me.useQuery();
  const acquisitionCorrections = trpc.assets.acquisitionCorrections.useQuery(
    { assetId: id, obligationId: Number(q.data?.accrualObligationId ?? 0) },
    {
      enabled:
        can("assets.acquisitionCorrections") && (Number.isFinite(id) &&
        Number(q.data?.accrualObligationId ?? 0) > 0 &&
        q.data?.accrualObligationKind === "ASSET_ACQUISITION_CASH"),
    },
  );

  const [tab, setTabState] = useState<string>(() => {
    const t = new URLSearchParams(search).get("tab");
    return t && VALID_ASSET_TABS.has(t) ? t : "overview";
  });
  useEffect(() => {
    const t = new URLSearchParams(search).get("tab");
    if (t && VALID_ASSET_TABS.has(t) && t !== tab) {
      setTabState(t);
    }
  }, [search]);
  const setTab = (next: string) => {
    const resolved = VALID_ASSET_TABS.has(next) ? next : "overview";
    setTabState(resolved);
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams(window.location.search);
      if (resolved === "overview") sp.delete("tab");
      else sp.set("tab", resolved);
      const qs = sp.toString();
      window.history.replaceState(null, "", qs ? `${window.location.pathname}?${qs}` : window.location.pathname);
    }
  };
  const [drawerVoucherId, setDrawerVoucherId] = useState<number | null>(null);
  const [openHandover, setOpenHandover] = useState(false);
  const [openMaint, setOpenMaint] = useState(false);
  const [openLabel, setOpenLabel] = useState(false);
  const [openTransfer, setOpenTransfer] = useState(false);
  const [openDispose, setOpenDispose] = useState(false);
  const [openCorrection, setOpenCorrection] = useState(false);

  // نماذج النوافذ
  const [hEmp, setHEmp] = useState("");
  const [hNote, setHNote] = useState("");
  const [mType, setMType] = useState("");
  const [mVendor, setMVendor] = useState("");
  const [mVendorSupplierId, setMVendorSupplierId] = useState("");
  const [mEvidenceReference, setMEvidenceReference] = useState("");
  const [mClientRequestId, setMClientRequestId] = useState(() => crypto.randomUUID());
  const [mCost, setMCost] = useState("");
  const [mNote, setMNote] = useState("");
  const [docTitle, setDocTitle] = useState("");
  const [docImages, setDocImages] = useState<ImageItem[]>([]);
  const [mDate, setMDate] = useState(today());
  const [dKind, setDKind] = useState<"retired" | "disposed">("retired");
  const [dDate, setDDate] = useState(today());
  const [dReason, setDReason] = useState("");
  const [dValue, setDValue] = useState("");
  const [supplierSettlementRequestId, setSupplierSettlementRequestId] = useState(() => crypto.randomUUID());
  const [correctionReason, setCorrectionReason] = useState("");
  const [correctionEvidence, setCorrectionEvidence] = useState("");
  const [correctionAttachment, setCorrectionAttachment] = useState<ImageItem[]>([]);
  const [correctionRefundMethod, setCorrectionRefundMethod] = useState<InboundEnabledPaymentMethod>("CASH");
  const [correctionRefundBucket, setCorrectionRefundBucket] = useState<"DRAWER" | "TREASURY">("TREASURY");
  const [correctionRefundReference, setCorrectionRefundReference] = useState("");
  const [correctionRefundCardTail, setCorrectionRefundCardTail] = useState("");
  const [correctionReviewReason, setCorrectionReviewReason] = useState("");
  const [correctionClientRequestId, setCorrectionClientRequestId] = useState(() => crypto.randomUUID());

  const refresh = async () => {
    await Promise.all([utils.assets.get.invalidate({ id }), utils.assets.list.invalidate(), utils.assets.dashboard.invalidate(), utils.assets.disposalLog.invalidate(), utils.assets.custodyReport.invalidate()]);
  };

  const handover = trpc.assets.handover.useMutation({ onSuccess: async () => { notify.ok("تم تسليم العهدة"); setOpenHandover(false); setHEmp(""); setHNote(""); await refresh(); }, onError: (e) => notify.err(e) });
  const returnCustody = trpc.assets.returnCustody.useMutation({ onSuccess: async () => { notify.ok("تم ارجاع العهدة الى الفرع"); await refresh(); }, onError: (e) => notify.err(e) });
  const addMaint = trpc.assets.addMaintenance.useMutation({ onSuccess: async (a) => { notify.ok(a?.paymentPending ? "سُجّلت الصيانة، أمّا دفعها النقدي فمعلّق حتى اعتماد مالكٍ آخر من سندات الصرف" : "تم تسجيل الصيانة"); setOpenMaint(false); setMType(""); setMVendor(""); setMVendorSupplierId(""); setMEvidenceReference(""); setMClientRequestId(crypto.randomUUID()); setMCost(""); setMNote(""); await refresh(); }, onError: (e) => notify.err(e) });
  const returnMaint = trpc.assets.returnFromMaintenance.useMutation({ onSuccess: async () => { notify.ok("أُعيد الأصل للخدمة"); await refresh(); }, onError: (e) => notify.err(e) });
  const addDoc = trpc.assets.addDocument.useMutation({ onSuccess: async () => { notify.ok("رُفِع المستند"); setDocTitle(""); setDocImages([]); await refresh(); }, onError: (e) => notify.err(e) });
  const delDoc = trpc.assets.deleteDocument.useMutation({ onSuccess: async () => { notify.ok("حُذِف المستند"); await refresh(); }, onError: (e) => notify.err(e) });
  const dispose = trpc.assets.dispose.useMutation({ onSuccess: async () => { notify.ok("تم تنفيذ الإخراج/الاستبعاد"); setOpenDispose(false); setDReason(""); setDValue(""); await refresh(); }, onError: (e) => notify.err(e) });
  const reverseDisposal = trpc.assets.reverseDisposal.useMutation({ onSuccess: async () => { notify.ok("تم إلغاء الاستبعاد وإعادة الأصل للخدمة"); await refresh(); }, onError: (e) => notify.err(e) });
  const requestSupplierSettlement = trpc.assets.requestSupplierSettlement.useMutation({ onSuccess: async () => { notify.ok("أُنشئ طلب سداد ذمة المورد بلا أثر نقدي حتى اعتماد مالك آخر"); setSupplierSettlementRequestId(crypto.randomUUID()); await refresh(); }, onError: (e) => notify.err(e) });
  const requestCorrection = trpc.assets.requestAcquisitionCorrection.useMutation({
    onSuccess: async () => {
      notify.ok("سُجل طلب تصحيح المصدر؛ لا عكس مالي قبل اعتماد مالك آخر وإثبات الاسترداد عند الدفع");
      setOpenCorrection(false);
      setCorrectionClientRequestId(crypto.randomUUID());
      setCorrectionReason("");
      setCorrectionEvidence("");
      setCorrectionAttachment([]);
      await Promise.all([refresh(), acquisitionCorrections.refetch()]);
    },
    onError: (e) => notify.err(e),
  });
  const approveCorrection = trpc.assets.approveAcquisitionCorrection.useMutation({
    onSuccess: async () => {
      notify.ok("اعتمد التصحيح وعُكس الاعتراف بقيد مستقل");
      await Promise.all([refresh(), acquisitionCorrections.refetch()]);
    },
    onError: (e) => notify.err(e),
  });
  const rejectCorrection = trpc.assets.rejectAcquisitionCorrection.useMutation({
    onSuccess: async () => {
      notify.ok("رُفض التصحيح وبقي الالتزام والأثر الأصليان كما هما");
      await Promise.all([refresh(), acquisitionCorrections.refetch()]);
    },
    onError: (e) => notify.err(e),
  });
  const reclassifyToOpening = trpc.assets.reclassifyToOpening.useMutation({
    onSuccess: async () => {
      notify.ok("تم تحويل الأصل إلى رصيد افتتاحي وإلغاء طلب الصرف وعكس قيد الاستحقاق بنجاح");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const a = q.data;
  const Icon = useMemo(() => (a ? categoryIcon(a.category) : null), [a]);

  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState message={`تعذّر تحميل الأصل: ${q.error.message}`} onRetry={() => q.refetch()} />;
  if (!a) return <div className="p-10 text-center text-muted-foreground">الأصل غير موجود. <Link href="/assets/register" className="text-primary">رجوع للسجلّ</Link></div>;

  // حالة الأصل التشغيلية مستقلة عن تسوية التزام اقتنائه. ثبوت الحيازة يفعّل
  // الأصل والإهلاك فوراً، بينما يصف paymentPending النقد الذي لم يخرج بعد.
  const isPaymentPending = a.paymentPending === true;
  const isLive = a.isActive !== false && (a.status === "active" || a.status === "maintenance");
  const settlement = assetSettlementPresentation(a.settlementStatus);
  const pendingCorrection = acquisitionCorrections.data?.find((item) => item.status === "PENDING") ?? null;
  const canRequestCorrection =
    can("assets.requestAcquisitionCorrection") &&
    a.accrualObligationKind === "ASSET_ACQUISITION_CASH" &&
    ["ACCRUED_UNPAID", "PAYMENT_PENDING", "PAID"].includes(a.settlementStatus ?? "") &&
    pendingCorrection == null;
  const canReclassifyToOpening =
    me.data?.isOwner === true &&
    a.status !== "disposed" &&
    (a.paymentPending === true || a.settlementStatus === "PAYMENT_PENDING" || a.settlementStatus === "ACCRUED_UNPAID") &&
    a.accrualObligationKind === "ASSET_ACQUISITION_CASH";

  return (
    <div className="space-y-2.5 max-w-5xl">
      <PageHeader
        title="بطاقة الأصل"
        backHref="/assets/register"
        backLabel="رجوع لسجلّ الأصول"
      />

      {/* ترويسة الأصل */}
      <Card>
        <CardContent className="p-3 flex items-start justify-between flex-wrap gap-2.5">
          <div className="flex items-start gap-2.5">
            {Icon && <span className="inline-flex size-10 items-center justify-center rounded-lg bg-primary/10 text-primary"><Icon className="size-5" /></span>}
            <div>
              <div className="text-base font-bold leading-tight">{a.name}</div>
              <div className="flex items-center gap-2 mt-0.5 text-xs text-muted-foreground flex-wrap">
                <span className="font-mono" dir="ltr">{a.code}</span>
                <span>·</span>
                <span>{assetCategoryLabel(a.category)}</span>
                <span>·</span>
                <AssetStatusBadge status={a.status} />
                {a.settlementStatus && (
                  <span
                    title={settlement.detail}
                    className={`${settlement.tone === "active" ? "badge-status-active" : settlement.tone === "cancelled" ? "badge-status-cancelled" : "badge-status-pending"} rounded-full px-2 py-0.5 text-xs`}
                  >
                    {settlement.label}
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {a.status !== "disposed" && a.status !== "retired" && can("assets.update") && (
              <Button asChild variant="outline" size="sm">
                <Link href={`/assets/${id}/edit`}>تعديل</Link>
              </Button>
            )}
            {a.custodianName && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  className="flex items-center gap-1.5"
                  onClick={() =>
                    printCustodyAck({
                      employeeName: a.custodianName!,
                      items: [{ code: a.code, name: a.name, serial: a.serial, bookValue: a.bookValue }],
                    })
                  }
                >
                  <Printer aria-hidden className="size-3.5" />
                  <span>إقرار عهدة A4</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="flex items-center gap-1.5"
                  onClick={async () => {
                    const res = await printCustodyHandoverThermal({
                      reference: a.code,
                      employeeName: a.custodianName!,
                      branchName: a.branchName ?? null,
                      date: fmtDate(new Date()),
                      items: [{ name: a.name, code: a.code, serial: a.serial, value: a.bookValue }],
                    });
                    if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
                  }}
                >
                  <Receipt aria-hidden className="size-3.5" />
                  <span>عهدة 80مم</span>
                </Button>
              </>
            )}
            {a.settlementStatus === "PAYABLE_UNSETTLED" && <Button variant="outline" size="sm" disabled={!can("assets.requestSupplierSettlement") || (requestSupplierSettlement.isPending)} onClick={() => requestSupplierSettlement.mutate({ assetId: id, clientRequestId: supplierSettlementRequestId })}>طلب سداد ذمة المورد</Button>}
            {canRequestCorrection && <Button variant="outline" size="sm" className="text-destructive" onClick={() => setOpenCorrection(true)}>طلب تصحيح الاقتناء</Button>}
            {canReclassifyToOpening && (
              <Button
                variant="outline"
                size="sm"
                className="border-primary/40 text-primary hover:bg-primary/5"
                disabled={!can("assets.reclassifyToOpening") || (reclassifyToOpening.isPending)}
                onClick={async () => {
                  const ok = await confirm({
                    variant: "warning",
                    title: "تحويل الأصل إلى رصيد افتتاحي سابق للنظام",
                    description: `هل هذا الأصل «${a.name}» (${a.code}) تم شراؤه وسداده قبل بدء العمل بالنظام؟ تحويله سيلغي سند الصرف المعلق فوراً ويعكس قيد الاستحقاق ويثبت الأصل مقابل حقوق الملكية الافتتاحية دون سحب أي نقد من الخزينة.`,
                    confirmText: "تحويل وإلغاء طلب الصرف",
                  });
                  if (!ok) return;
                  reclassifyToOpening.mutate({ assetId: id });
                }}
              >
                تحويل لرصيد افتتاحي (إلغاء الصرف)
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="flex items-center gap-1.5"
              onClick={() => setOpenLabel(true)}
            >
              <QrCode className="size-3.5" />
              <span>ملصق الأصل / QR</span>
            </Button>
            {isLive && can("assets.transferBranch") && (
              <Button
                variant="outline"
                size="sm"
                className="flex items-center gap-1.5"
                onClick={() => setOpenTransfer(true)}
              >
                <ArrowLeftRight className="size-3.5" />
                <span>مناقلة فرع</span>
              </Button>
            )}
            {isLive && can("assets.addMaintenance") && <Button variant="outline" size="sm" onClick={() => setOpenMaint(true)}>تسجيل صيانة</Button>}
            {a.status === "maintenance" && <Button variant="outline" size="sm" onClick={async () => { if (!(await confirm({ variant: "warning", title: "إعادة الأصل للخدمة", description: `إعادة الأصل «${a.name}» (${a.code}) من الصيانة إلى الخدمة؟`, confirmText: "إعادة للخدمة" }))) return; returnMaint.mutate({ assetId: id }); }} disabled={!can("assets.returnFromMaintenance") || (returnMaint.isPending)}>إعادة للخدمة</Button>}
            {isLive && can("assets.handover") && <Button variant="outline" size="sm" onClick={() => setOpenHandover(true)}>تسليم عهدة</Button>}
            {isLive && a.custodianId != null && can("assets.returnCustody") && (
              <Button
                variant="outline"
                size="sm"
                disabled={returnCustody.isPending}
                onClick={async () => {
                  const ok = await confirm({
                    variant: "warning",
                    title: "ارجاع العهدة للفرع",
                    description: `سيتم اخلاء طرف الموظف الحالي واعادة الاصل «${a.name}» (${a.code}) الى مقر الفرع دون مستلم بديل. هل تريد المتابعة؟`,
                    confirmText: "ارجاع العهدة",
                  });
                  if (!ok) return;
                  returnCustody.mutate({ assetId: id });
                }}
              >
                إرجاع العهدة للفرع
              </Button>
            )}
            {isLive && can("assets.dispose") && <Button variant="outline" size="sm" className="text-destructive" onClick={() => setOpenDispose(true)}>إخراج / استبعاد</Button>}
            {!isLive && (a.status === "disposed" || a.status === "retired") && can("assets.reverseDisposal") && (
              <Button
                variant="outline"
                size="sm"
                disabled={reverseDisposal.isPending}
                onClick={async () => {
                  const ok = await confirm({
                    variant: "warning",
                    title: "إلغاء استبعاد الأصل؟",
                    description: `سيُعاد الأصل «${a.name}» (${a.code}) للخدمة مع عكس قيد الاستبعاد ذرياً.`,
                    confirmText: "إلغاء الاستبعاد",
                  });
                  if (ok) {
                    reverseDisposal.mutate({
                      assetId: id,
                      reason: `إلغاء استبعاد الأصل ${a.code} وإعادته للخدمة`,
                    });
                  }
                }}
              >
                إلغاء الاستبعاد
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {settlement.liabilityOutstanding && (
        <div role="status" className="rounded-md border badge-status-pending px-3 py-2.5 text-xs space-y-1">
          <div className="font-bold text-sm">{settlement.detail}</div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p>
              الأصل مُثبت تشغيلياً، وتسوية الالتزام معلّقة.
              {isPaymentPending ? " لم يخرج نقد بعد." : ""}
            </p>
            {a.paymentRequestReceiptId != null && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs gap-1"
                  onClick={() => setDrawerVoucherId(Number(a.paymentRequestReceiptId))}
                >
                  <Receipt aria-hidden className="size-3.5" />
                  معاينة السند #{a.paymentRequestReceiptId}
                </Button>
                <Link
                  href={`/treasury?tab=vouchers&voucherId=${a.paymentRequestReceiptId}`}
                  className="inline-flex items-center gap-1 font-semibold text-primary hover:underline"
                >
                  فتح في طابور السندات
                  <ExternalLink aria-hidden className="size-3" />
                </Link>
              </div>
            )}
          </div>
        </div>
      )}

      {(acquisitionCorrections.data?.length ?? 0) > 0 && (
        <Card>
          <CardHeader><CardTitle className="text-base">سجل تصحيح مصدر الاقتناء</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {acquisitionCorrections.data?.map((item) => {
              const canReview =
                item.status === "PENDING" &&
                item.previousObligationStatus !== "PAID" &&
                me.data?.isOwner === true &&
                Number(item.requestedBy) !== Number(me.data.id);
              return (
                <div key={item.id} className="rounded-md border p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-medium">طلب #{item.id} — {item.status === "PENDING" ? "بانتظار الاعتماد" : item.status === "APPROVED" ? "معتمد" : "مرفوض"}</div>
                    <span className={item.status === "APPROVED" ? "badge-status-active rounded-full px-2 py-0.5 text-xs" : item.status === "REJECTED" ? "badge-status-cancelled rounded-full px-2 py-0.5 text-xs" : "badge-status-pending rounded-full px-2 py-0.5 text-xs"}>{item.previousObligationStatus === "PAID" ? "يتطلب استرداداً فعلياً" : "عكس اعتراف فقط"}</span>
                  </div>
                  <p className="mt-2">{item.reason}</p>
                  <p className="mt-1 text-xs text-muted-foreground" dir="ltr">{item.externalEvidenceReference}</p>
                  {item.status === "PENDING" && item.previousObligationStatus === "PAID" && (
                    <p className="mt-2 text-xs text-muted-foreground">يعتمد أو يُرفض من سند قبض الاسترداد المعلّق؛ لا يُنشأ قبض تلقائي.</p>
                  )}
                  {canReview && (
                    <div className="mt-3 space-y-2 border-t pt-3">
                      <Label htmlFor={`correction-review-${item.id}`}>سبب الرفض عند الرفض</Label>
                      <Input id={`correction-review-${item.id}`} value={correctionReviewReason} onChange={(event) => setCorrectionReviewReason(event.target.value)} placeholder="يُترك فارغاً عند الاعتماد" />
                      <div className="flex gap-2">
                        <Button size="sm" disabled={!can("assets.approveAcquisitionCorrection") || (approveCorrection.isPending || rejectCorrection.isPending)} onClick={async () => {
                          if (!(await confirm({ variant: "warning", title: "اعتماد تصحيح الاقتناء", description: "سيُعكس قيد الاعتراف ويُغلق المصدر الأصلي. العملية append-only ولا تحذف الأثر السابق.", confirmText: "اعتماد التصحيح" }))) return;
                          approveCorrection.mutate({ assetId: id, correctionRequestId: Number(item.id) });
                        }}>اعتماد التصحيح</Button>
                        <Button variant="destructive" size="sm" disabled={!can("assets.rejectAcquisitionCorrection") || (correctionReviewReason.trim().length < 3 || approveCorrection.isPending || rejectCorrection.isPending)} onClick={() => rejectCorrection.mutate({ assetId: id, correctionRequestId: Number(item.id), reason: correctionReviewReason.trim() })}>رفض التصحيح</Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      {/* مؤشّرات */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <Card className="py-1.5 gap-0.5"><CardContent className="px-2.5 py-0"><div className="text-muted-foreground text-2xs font-semibold">القيمة الدفترية</div><div className="text-sm font-bold tabular-nums leading-tight text-right" dir="ltr">{iqd(a.bookValue)}</div></CardContent></Card>
        <Card className="py-1.5 gap-0.5"><CardContent className="px-2.5 py-0"><div className="text-muted-foreground text-2xs font-semibold">قيمة الشراء</div><div className="text-sm font-bold tabular-nums leading-tight text-right" dir="ltr">{iqd(a.purchaseValue)}</div></CardContent></Card>
        <Card className="py-1.5 gap-0.5"><CardContent className="px-2.5 py-0"><div className="text-muted-foreground text-2xs font-semibold">الإهلاك المتراكم</div><div className="text-sm font-bold tabular-nums leading-tight text-right" dir="ltr">{iqd(a.accumulated)}</div></CardContent></Card>
        <Card className="py-1.5 gap-0.5"><CardContent className="px-2.5 py-0"><div className="text-muted-foreground text-2xs font-semibold">العمر التشغيلي</div><div className="text-sm font-bold tabular-nums leading-tight text-right" dir="ltr">{a.ageYears} سنة</div></CardContent></Card>
      </div>

      {Number((a as any).openingDepreciation || 0) > 0 && (
        <div className="rounded-lg border bg-muted/40 px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-foreground">تفصيل مجمع الإهلاك:</span>
            <span className="text-muted-foreground">يشمل رصيداً افتتاحياً سابقاً للنظام</span>
          </div>
          <div className="flex items-center gap-4 tabular-nums" dir="ltr">
            <div>
              <span className="text-muted-foreground text-2xs me-1">إهلاك ما قبل النظام:</span>
              <span className="font-bold">{iqd((a as any).openingDepreciation)}</span>
            </div>
            <div>
              <span className="text-muted-foreground text-2xs me-1">إهلاك النظام:</span>
              <span className="font-bold">
                {iqd(Math.max(0, Number(a.accumulated || 0) - Number((a as any).openingDepreciation || 0)))}
              </span>
            </div>
            <div>
              <span className="text-muted-foreground text-2xs me-1">الإجمالي:</span>
              <span className="font-bold text-primary">{iqd(a.accumulated)}</span>
            </div>
          </div>
        </div>
      )}

      {/* شريط استهلاك القيمة */}
      <Card className="py-2 gap-1">
        <CardContent className="px-3 py-0 space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">
              {a.category === "land" ? "استهلاك القيمة (أصل دائم لا يستهلك)" : `استهلاك القيمة (${depreciationMethodLabel(a.depreciationMethod)})`}
            </span>
            <span className="tabular-nums font-medium" dir="ltr">{a.depPct}%</span>
          </div>
          <Progress value={a.depPct} aria-label="نسبة استهلاك القيمة" />
        </CardContent>
      </Card>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="overview">نظرة عامة</TabsTrigger>
          <TabsTrigger value="depreciation">الإهلاك</TabsTrigger>
          <TabsTrigger value="maintenance">الصيانة ({a.maintenance.length})</TabsTrigger>
          <TabsTrigger value="custody">العهدة ({a.custody.length})</TabsTrigger>
          <TabsTrigger value="documents">المستندات ({a.docs.length})</TabsTrigger>
        </TabsList>

        <TabsContent value="overview">
          <Card><CardContent className="p-4 grid grid-cols-2 md:grid-cols-3 gap-4 text-sm">
            <Field label="الماركة" value={a.brand} />
            <Field label="الرقم التسلسلي" value={a.serial} dir="ltr" />
            <Field label="الفرع" value={a.branchName} />
            <Field label="الموقع" value={a.location} />
            <Field label="العهدة الحالية" value={a.custodianName ?? "بلا عهدة"} />
            <Field label="المورّد" value={a.supplierId ? <Link href={`/suppliers-statement?id=${a.supplierId}`} className="text-primary hover:underline">{a.supplierName ?? `#${a.supplierId}`}</Link> : a.supplierName} />
            {a.paymentRequestReceiptId != null && (
              <Field
                label="سند الصرف المرتبط"
                value={
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 font-mono text-primary hover:underline"
                    onClick={() => setDrawerVoucherId(Number(a.paymentRequestReceiptId))}
                  >
                    <Receipt aria-hidden className="size-3.5" />
                    سند #{a.paymentRequestReceiptId}
                  </button>
                }
              />
            )}
            <Field label="تاريخ الشراء" value={fmtDate(a.purchaseDate)} dir="ltr" />
            <Field label="نهاية الكفالة" value={fmtDate(a.warrantyEnd)} dir="ltr" />
            <Field label="الحالة الفنية" value={a.condition} />
            <Field label="العمر الإنتاجي" value={a.category === "land" ? "غير محدد (أصل غير خاضع للاستهلاك)" : `${a.usefulLifeYears} سنة`} />
            <Field label="القيمة التخريدية" value={iqd(a.salvageValue)} dir="ltr" />
            <Field label="إجمالي الصيانة" value={iqd(a.maintTotal)} dir="ltr" />
            {a.status === "disposed" || a.status === "retired" ? (
              <>
                <Field label="تاريخ الإخراج" value={fmtDate(a.disposalDate)} dir="ltr" />
                {a.disposalValue != null && <Field label="عائد الاستبعاد" value={iqd(a.disposalValue)} dir="ltr" />}
                <Field label="سبب الإخراج" value={a.disposalReason} />
              </>
            ) : null}
          </CardContent></Card>
        </TabsContent>

        <TabsContent value="depreciation">
          <Card>
            <CardHeader><CardTitle className="text-base">جدول الإهلاك السنوي — {depreciationMethodLabel(a.depreciationMethod)}</CardTitle></CardHeader>
            <CardContent className={a.category === "land" ? "p-6" : "p-0"}>
              {a.category === "land" ? (
                <div className="rounded-md border border-[var(--sem-info)]/35 bg-[var(--sem-info-bg)] p-3.5 text-sm text-[var(--sem-info)]">
                  <p className="font-semibold mb-0.5">أصل غير خاضع للاستهلاك (الأراضي)</p>
                  <p className="text-xs text-foreground/85">
                    الأراضي غير قابلة للإهلاك؛ تبقى قيمتها الدفترية مساوية لتكلفة الاقتناء.
                  </p>
                </div>
              ) : (
                <DataTable<ScheduleRow>
                  {...EMBEDDED_TABLE}
                  columns={scheduleColumns}
                  data={a.schedule}
                  /* `!` مقصود: `odd:bg-background` على الصفّ أعلى خصوصيّةً من صنفٍ مجرّد. */
                  getRowClassName={(r) => (r.isCurrent ? "!bg-primary/5 font-medium" : undefined)}
                  emptyText="لا جدول إهلاك لهذا الأصل."
                />
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="maintenance">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">سجلّ الصيانة — الإجمالي {iqd(a.maintTotal)} د.ع</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <DataTable<MaintenanceRow>
                {...EMBEDDED_TABLE}
                columns={maintenanceColumns}
                data={a.maintenance}
                emptyText="لا عمليات صيانة مسجّلة."
              />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="custody">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-2 flex-wrap">
              <CardTitle className="text-base">سلسلة العهدة</CardTitle>
              {a.custodianName && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      printCustodyAck({
                        employeeName: a.custodianName!,
                        items: [{ code: a.code, name: a.name, serial: a.serial, bookValue: a.bookValue }],
                      })
                    }
                  >
                    <Printer aria-hidden className="size-3.5" /> إقرار عهدة A4
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={async () => {
                      const res = await printCustodyHandoverThermal({
                        reference: a.code,
                        employeeName: a.custodianName!,
                        branchName: a.branchName ?? null,
                        date: fmtDate(new Date()),
                        items: [{ name: a.name, code: a.code, serial: a.serial, value: a.bookValue }],
                      });
                      if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
                    }}
                  >
                    <Receipt aria-hidden className="size-3.5" /> إيصال 80مم
                  </Button>
                </div>
              )}
            </CardHeader>
            <CardContent className="space-y-3">
              {a.custody.length === 0 && <p className="text-sm text-muted-foreground">لا سجلّ عهدة لهذا الأصل.</p>}
              {a.custody.map((c) => (
                <div key={c.id} className="flex items-start gap-3 border-s-2 ps-3 border-border">
                  <div className="flex-1">
                    <div className="font-medium text-sm">{c.employeeName ?? "موظف"}</div>
                    <div className="text-xs text-muted-foreground text-right tabular-nums" dir="ltr">{fmtDate(c.fromDate)} — {c.toDate ? fmtDate(c.toDate) : "حتى الآن"}</div>
                    {c.note && <div className="text-xs text-muted-foreground mt-0.5">{c.note}</div>}
                  </div>
                  {!c.toDate && <span className="badge-status-active rounded-full px-2 py-0.5 text-xs h-fit">جارية</span>}
                </div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="documents">
          <Card>
            <CardHeader><CardTitle className="text-base">المستندات</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              {/* رفع مستند جديد (فاتورة شراء/كفالة/محضر…) — صورة مضغوطة تلقائياً */}
              <div className="rounded-lg border bg-muted/30 p-3 space-y-2">
                  <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
                    <div className="space-y-1">
                      <Label htmlFor="doc-title" className="text-xs">عنوان المستند</Label>
                      <Input id="doc-title" value={docTitle} maxLength={255} onChange={(e) => setDocTitle(e.target.value)} placeholder="مثال: فاتورة الشراء / بطاقة الكفالة" />
                    </div>
                    <Button
                      type="button"
                      disabled={!can("assets.addDocument") || (!docTitle.trim() || !docImages[0]?.dataUrl || addDoc.isPending)}
                      onClick={() => addDoc.mutate({ assetId: id, title: docTitle.trim(), dataUrl: docImages[0]!.dataUrl })}
                      className="gap-1.5"
                    >
                      <Upload aria-hidden className="size-4" /> رفع المستند
                    </Button>
                  </div>
                  <ImageUploader
                    value={docImages}
                    onChange={setDocImages}
                    maxItems={1}
                    singlePrimary={false}
                    hint="صورة المستند (PNG/JPG) — تُضغط تلقائياً قبل الحفظ."
                  />
              </div>

              {/* المستندات المرفوعة */}
              {a.docs.length === 0 ? (
                <p className="text-sm text-muted-foreground">لا مستندات مرفقة بعد.</p>
              ) : (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  {a.docs.map((doc) => (
                    <div key={doc.id} className="flex flex-col gap-2 rounded-md border p-3 text-sm">
                      <div className="flex items-start gap-1.5 font-medium">
                        <FileText aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                        <span className="break-words">{doc.title}</span>
                      </div>
                      <div className="mt-auto flex items-center justify-between gap-2">
                        {(() => {
                          const safeHref = sanitizeAttachmentHref(doc.dataUrl, { allowPdf: true });
                          return safeHref ? (
                            <a href={safeHref} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-bold text-primary hover:underline">
                              <ExternalLink aria-hidden className="size-3.5" /> عرض
                            </a>
                          ) : (
                            <span className="text-xs text-muted-foreground">بلا ملف</span>
                          );
                        })()}
                        <button
                            type="button"
                            disabled={!can("assets.deleteDocument") || delDoc.isPending}
                            onClick={async () => {
                              if (await confirm({ variant: "danger", title: "حذف المستند؟", description: `«${doc.title}» — لا يمكن التراجع.`, confirmText: "حذف" })) {
                                delDoc.mutate({ docId: doc.id });
                              }
                            }}
                            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-destructive transition hover:bg-destructive/10 disabled:opacity-50"
                            aria-label={`حذف المستند ${doc.title}`}
                          >
                            <Trash2 aria-hidden className="size-3.5" /> حذف
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog open={openCorrection} onOpenChange={setOpenCorrection}>
        <DialogContent dir="rtl">
          <DialogHeader>
            <DialogTitle>طلب تصحيح مصدر اقتناء الأصل</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
              هذا ليس حذفاً للأصل أو تعديلاً لقيمته. بعد اعتماد مالك آخر يُغلق المصدر الأصلي ويُنشأ عكس محاسبي مستقل. يُرفض الطلب إذا بدأ إهلاك الأصل أو صيانته أو نقله أو تسليمه أو استبعاده.
            </div>
            <div className="space-y-1">
              <Label htmlFor="asset-correction-reason">سبب التصحيح *</Label>
              <Textarea id="asset-correction-reason" rows={3} value={correctionReason} onChange={(event) => setCorrectionReason(event.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="asset-correction-evidence">مرجع الدليل الخارجي *</Label>
              <Input id="asset-correction-evidence" dir="ltr" value={correctionEvidence} onChange={(event) => setCorrectionEvidence(event.target.value)} placeholder="رقم إشعار دائن/محضر إلغاء" />
            </div>
            <ImageUploader value={correctionAttachment} onChange={setCorrectionAttachment} maxItems={1} singlePrimary={false} hint="مرفق الدليل الخارجي إلزامي ولا يستبدل مرجع مزود الاسترداد." />
            {a.settlementStatus === "PAID" && (
              <div className="space-y-3 rounded-md border p-3">
                <p className="text-sm font-medium">إثبات استرداد المبلغ المدفوع</p>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="asset-refund-method">طريقة الاسترداد *</Label>
                    {/* الخيارات مشتقّة من سياسة القبض المشتركة — «صك» كان معروضاً بينما
                        `assertInboundPaymentMethodEnabled` يرفضه في سند الاسترداد ⇒ صفر مسار نجاح. */}
                    <AppSelect id="asset-refund-method" className="h-9" value={correctionRefundMethod} onValueChange={(next) => setCorrectionRefundMethod(next as typeof correctionRefundMethod)}>
                      {INBOUND_METHOD_OPTIONS.map((m) => (
                        <option key={m.v} value={m.v}>{m.label}</option>
                      ))}
                    </AppSelect>
                  </div>
                  {correctionRefundMethod === "CASH" ? (
                    <div className="space-y-1">
                      <Label htmlFor="asset-refund-bucket">وجهة النقد *</Label>
                      <AppSelect id="asset-refund-bucket" className="h-9" value={correctionRefundBucket} onValueChange={(next) => setCorrectionRefundBucket(next as typeof correctionRefundBucket)}>
                        <option value="TREASURY">الخزينة الإدارية</option>
                        <option value="DRAWER">درج الوردية</option>
                      </AppSelect>
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <Label htmlFor="asset-refund-reference">مرجع مزود الاسترداد *</Label>
                      <Input id="asset-refund-reference" dir="ltr" value={correctionRefundReference} onChange={(event) => setCorrectionRefundReference(event.target.value)} />
                    </div>
                  )}
                  {correctionRefundMethod === "CARD" && (
                    <div className="space-y-1">
                      <Label htmlFor="asset-refund-card-tail">آخر أربعة أرقام *</Label>
                      <Input id="asset-refund-card-tail" dir="ltr" inputMode="numeric" maxLength={4} value={correctionRefundCardTail} onChange={(event) => setCorrectionRefundCardTail(event.target.value.replace(/\D/g, "").slice(0, 4))} />
                    </div>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">سيُنشأ طلب قبض معلّق صفر الأثر؛ لا يدخل المال فعلياً إلا بعد اعتماد مالك آخر ومطابقة دليل المزود.</p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpenCorrection(false)}>إلغاء</Button>
            <Button
              variant="destructive"
              disabled={
                !can("assets.requestAcquisitionCorrection") || (requestCorrection.isPending ||
                correctionReason.trim().length < 3 ||
                !correctionEvidence.trim() ||
                !correctionAttachment[0]?.dataUrl ||
                (a.settlementStatus === "PAID" && correctionRefundMethod !== "CASH" && !correctionRefundReference.trim()) ||
                (a.settlementStatus === "PAID" && correctionRefundMethod === "CARD" && !/^\d{4}$/.test(correctionRefundCardTail)))
              }
              onClick={() => requestCorrection.mutate({
                assetId: id,
                obligationId: Number(a.accrualObligationId),
                reason: correctionReason.trim(),
                externalEvidenceReference: correctionEvidence.trim(),
                attachmentUrl: correctionAttachment[0]!.dataUrl,
                refundPaymentMethod: a.settlementStatus === "PAID" ? correctionRefundMethod : null,
                refundCashBucket: a.settlementStatus === "PAID" && correctionRefundMethod === "CASH" ? correctionRefundBucket : null,
                refundReferenceNumber: a.settlementStatus === "PAID" && correctionRefundMethod !== "CASH" ? correctionRefundReference.trim() : null,
                refundCardLastFour: a.settlementStatus === "PAID" && correctionRefundMethod === "CARD" ? correctionRefundCardTail : null,
                clientRequestId: correctionClientRequestId,
              })}
            >
              {requestCorrection.isPending ? "جارٍ التسجيل…" : "تسجيل طلب التصحيح"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* نافذة تسليم العهدة */}
      <Dialog open={openHandover} onOpenChange={(o) => { setOpenHandover(o); if (!o) { setHEmp(""); setHNote(""); } }}>
        <DialogContent>
          <DialogHeader><DialogTitle>تسليم عهدة الأصل</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="handoverEmp">الموظف المستلِم</Label>
              <AppSelect id="handoverEmp" className="h-9" value={hEmp} onValueChange={(next) => setHEmp(next)}>
                <option value="">— اختر موظفاً —</option>
                {(opts.data?.employees ?? []).map((e) => <option key={e.id} value={String(e.id)}>{e.name}{e.position ? ` — ${e.position}` : ""}</option>)}
              </AppSelect>
            </div>
            <div className="space-y-1"><Label htmlFor="handoverNote">ملاحظة (اختياري)</Label><Textarea id="handoverNote" aria-label="ملاحظة تسليم العهدة" rows={2} value={hNote} onChange={(e) => setHNote(e.target.value)} /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpenHandover(false)}>إلغاء</Button>
            <Button disabled={!can("assets.handover") || (!hEmp || handover.isPending)} onClick={() => handover.mutate({ assetId: id, employeeId: Number(hEmp), note: hNote.trim() || undefined })}>{handover.isPending ? "جارٍ…" : "تسليم"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* نافذة تسجيل الصيانة */}
      <Dialog open={openMaint} onOpenChange={(o) => { setOpenMaint(o); if (!o) { setMType(""); setMVendor(""); setMVendorSupplierId(""); setMEvidenceReference(""); setMClientRequestId(crypto.randomUUID()); setMCost(""); setMNote(""); setMDate(today()); } }}>
        <DialogContent>
          <DialogHeader><DialogTitle>تسجيل صيانة</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1"><Label htmlFor="maintType">النوع *</Label><Input id="maintType" value={mType} onChange={(e) => setMType(e.target.value)} placeholder="صيانة دورية / استبدال قطعة" /></div>
              <div className="space-y-1"><Label htmlFor="maintDate">التاريخ</Label><Input id="maintDate" aria-label="تاريخ الصيانة" type="date" dir="ltr" value={mDate} onChange={(e) => setMDate(e.target.value)} /></div>
              <div className="space-y-1"><Label htmlFor="maintSupplier">جهة الصيانة المسجلة</Label><AppSelect id="maintSupplier" aria-label="جهة الصيانة المسجلة" className="h-9" value={mVendorSupplierId} onValueChange={(next) => setMVendorSupplierId(next)}><option value="">— جهة خارجية غير مسجلة —</option>{(opts.data?.suppliers ?? []).map((s) => <option key={s.id} value={String(s.id)}>{s.name}</option>)}</AppSelect></div>
              {!mVendorSupplierId && <div className="space-y-1"><Label htmlFor="maintVendorName">اسم جهة الصيانة الحقيقي *</Label><Input id="maintVendorName" aria-label="اسم جهة الصيانة الحقيقي" value={mVendor} onChange={(e) => setMVendor(e.target.value)} /></div>}
              <div className="space-y-1"><Label htmlFor="maintCost">التكلفة (د.ع)</Label><MoneyInput id="maintCost" value={mCost} onChange={setMCost} decimals={0} /></div>
              <div className="space-y-1"><Label htmlFor="maintRef">مرجع فاتورة/وصل الصيانة *</Label><Input id="maintRef" aria-label="مرجع فاتورة أو وصل الصيانة" value={mEvidenceReference} onChange={(e) => setMEvidenceReference(e.target.value)} dir="ltr" /></div>
            </div>
            <div className="space-y-1"><Label htmlFor="maintNote">ملاحظات</Label><Textarea id="maintNote" aria-label="ملاحظات الصيانة" rows={2} value={mNote} onChange={(e) => setMNote(e.target.value)} /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpenMaint(false)}>إلغاء</Button>
            <Button disabled={!can("assets.addMaintenance") || (!mType.trim() || addMaint.isPending || (!!mCost.trim() && (!mEvidenceReference.trim() || (!mVendorSupplierId && !mVendor.trim()))))} onClick={() => addMaint.mutate({ assetId: id, type: mType.trim(), vendor: mVendorSupplierId ? undefined : (mVendor.trim() || undefined), vendorSupplierId: mVendorSupplierId ? Number(mVendorSupplierId) : undefined, cost: mCost.trim() || undefined, evidenceReference: mEvidenceReference.trim() || undefined, clientRequestId: mClientRequestId, note: mNote.trim() || undefined, maintDate: mDate })}>{addMaint.isPending ? "جارٍ…" : "حفظ"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ملصق تتبع الأصل ورمز QR */}
      <AssetQrTagDialog
        open={openLabel}
        onOpenChange={setOpenLabel}
        asset={{
          code: a.code,
          name: a.name,
          serial: a.serial,
          branchName: a.branchName,
          category: assetCategoryLabel(a.category),
        }}
      />

      {/* مناقلة الأصل بين الفروع */}
      <AssetTransferDialog
        open={openTransfer}
        onOpenChange={setOpenTransfer}
        asset={{
          id: a.id,
          code: a.code,
          name: a.name,
          branchId: a.branchId,
          location: a.location,
          custodianId: a.custodianId,
        }}
        onSuccess={refresh}
      />

      {/* نافذة الإخراج / الاستبعاد */}
      <Dialog open={openDispose} onOpenChange={(o) => { setOpenDispose(o); if (!o) { setDReason(""); setDValue(""); } }}>
        <DialogContent>
          <DialogHeader><DialogTitle>إخراج / استبعاد الأصل</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="disposeKind">النوع</Label>
              <AppSelect id="disposeKind" className="h-9" value={dKind} onValueChange={(next) => setDKind(next as "retired" | "disposed")}>
                <option value="retired">إخراج من الخدمة</option>
                <option value="disposed">استبعاد ببيع/خردة</option>
              </AppSelect>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1"><Label htmlFor="disposeDate">التاريخ</Label><Input id="disposeDate" aria-label="تاريخ الاستبعاد" type="date" dir="ltr" value={dDate} onChange={(e) => setDDate(e.target.value)} /></div>
              {dKind === "disposed" && <div className="space-y-1"><Label htmlFor="disposeValue">العائد (د.ع)</Label><MoneyInput id="disposeValue" value={dValue} onChange={setDValue} decimals={0} /></div>}
            </div>
            <div className="space-y-1"><Label htmlFor="disposeReason">السبب</Label><Textarea id="disposeReason" aria-label="سبب الإخراج أو الاستبعاد" rows={2} value={dReason} onChange={(e) => setDReason(e.target.value)} /></div>
            {dKind === "disposed" && dValue.trim() && Number.isFinite(Number(dValue)) && (
              <div className="text-xs text-muted-foreground">النتيجة مقابل القيمة الدفترية ({iqd(a.bookValue)}): <span dir="ltr" className={Number(dValue) - a.bookValue >= 0 ? "text-money-positive" : "text-money-negative"}>{iqd(Number(dValue) - a.bookValue)}</span></div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpenDispose(false)}>إلغاء</Button>
            <Button variant="destructive" disabled={!can("assets.dispose") || (dispose.isPending || (dKind === "disposed" && !dValue.trim()))} onClick={async () => { if (!(await confirm({ variant: "danger", title: dKind === "disposed" ? "استبعاد الأصل" : "إخراج الأصل من الخدمة", description: `الإخراج/الاستبعاد لا رجعة فيه — يُحذف الأصل «${a.name}» (${a.code}) من السجلّ النشط ويؤثّر على الدفتر. اكتب اسم الأصل للتأكيد.`, confirmText: dKind === "disposed" ? "استبعاد" : "إخراج", requireText: a.name }))) return; dispose.mutate({ assetId: id, kind: dKind, date: dDate, reason: dReason.trim() || undefined, value: dKind === "disposed" ? dValue.trim() : undefined }); }}>{dispose.isPending ? "جارٍ…" : "تأكيد"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <VoucherDetailDrawer
        voucherId={drawerVoucherId}
        open={drawerVoucherId != null}
        onOpenChange={(open) => {
          if (!open) setDrawerVoucherId(null);
        }}
      />
    </div>
  );
}
