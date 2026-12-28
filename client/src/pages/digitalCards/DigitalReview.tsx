import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
import { ACTION_LABELS } from "@shared/actionLabels";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/AppSelect";
import { Textarea } from "@/components/ui/textarea";
import { confirm } from "@/lib/confirm";
import { fmtDateTime } from "@/lib/date";
import { D, fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { RowActions } from "@/components/list/RowActions";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { CheckCircle2, CircleAlert, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { DigitalRefundTenderFields } from "@/components/digitalCards/DigitalRefundTenderFields";
import { DismissWalletVarianceSection } from "@/components/digitalCards/DismissWalletVarianceSection";
import type { DigitalRefundMethod, DigitalRefundTender } from "@shared/digitalPaymentSettlement";

type Reconciliation = RouterOutputs["digitalCards"]["wallets"]["reconciliations"][number];
type QueueRow = RouterOutputs["digitalCards"]["sales"]["needsReview"][number];
type ReviewDetails = RouterOutputs["digitalCards"]["sales"]["reviewDetails"];
type Decision = "CANCEL_NO_ISSUE" | "FINALIZE_SALE" | "WRITEOFF_LOSS" | "SETTLE_PARTIAL";
type ItemOutcome = "ISSUED" | "NOT_ISSUED";

type DecisionCopy = Record<Decision, { title: string; detail: string; effect: string }>;

const PAID_DECISION_COPY: DecisionCopy = {
  SETTLE_PARTIAL: {
    title: "تسوية المبلغ المحصّل",
    detail: "بعد المطابقة: فوتر الكروت الصادرة ورد قيمة غير الصادر. النتيجة المجهولة تبقى للمراجعة حتى تُثبت.",
    effect: "يثبت القبض الأصلي كمال محتجز ثم يخصص للبيع والرد، دون قبض جديد أو إصدار بديل.",
  },
  CANCEL_NO_ISSUE: {
    title: "لم يصدر أي كرت",
    detail: "استخدمه بعد مطابقة تقرير جهاز المزوّد والتأكد أن العملية لم تُنفّذ.",
    effect: "عند الاعتماد يُلغى الطلب ويعود المبلغ المعلّق إلى الرصيد المتاح بلا خسارة.",
  },
  FINALIZE_SALE: {
    title: "صدر الكرت وقُبض المبلغ",
    detail: "استخدمه عندما تؤكد أن الكرت سُلّم وأن المبلغ استُلم، لكن الفاتورة لم تُنشأ.",
    effect: "عند الاعتماد تُنشأ الفاتورة ويُثبت البيع من الأسعار وطريقة الدفع المحفوظة.",
  },
  WRITEOFF_LOSS: {
    title: "صدر الكرت ولم يُقبض المبلغ",
    detail: "استخدمه عند صدور الكرت دون تحصيل ثمنه أو تعذر استرداده.",
    effect: "عند الاعتماد تُسجل خسارة واضحة وتُغلق المبالغ المعلقة؛ لا تُنشأ مبيعات وهمية.",
  },
};

const CREDIT_DECISION_COPY: DecisionCopy = {
  ...PAID_DECISION_COPY,
  FINALIZE_SALE: {
    title: "صدر الكرت — أثبت الفاتورة الآجلة",
    detail: "استخدمه عند تسليم الكرت للعميل المسجّل؛ عدم القبض طبيعي لأن كامل القيمة ذمّة.",
    effect: "عند الاعتماد تُنشأ فاتورة آجلة بلا سند قبض وتُرحّل كامل القيمة على ذمّة العميل.",
  },
  WRITEOFF_LOSS: {
    title: "صدر الكرت ولا يجوز تحميله على العميل",
    detail: "استخدمه فقط إذا لم يُسلَّم الكرت للعميل أو ثبت أن الذمّة لا تخصه وتعذّر استرداد الكرت.",
    effect: "عند الاعتماد تُسجل خسارة واضحة وتُغلق المبالغ المعلقة؛ لا تُنشأ ذمّة على العميل.",
  },
};

function decisionCopy(paymentMethod: string | null | undefined): DecisionCopy {
  return paymentMethod === "CREDIT" ? CREDIT_DECISION_COPY : PAID_DECISION_COPY;
}

function paymentMethodLabel(paymentMethod: string): string {
  if (paymentMethod === "CASH") return "نقداً";
  if (paymentMethod === "CREDIT") return "آجل كامل (ذمّة على العميل)";
  return "بطاقة/شبكة";
}

const AUDIT_ACTION_LABEL: Record<string, string> = {
  "digitalCards.intent.prepared": "جهّز عملية البيع وحجز المبلغ",
  "digitalCards.intent.executionClaimed": "بدأ إصدار الكرت من جهاز المزوّد",
  "digitalCards.intent.execution": "سجّل نتيجة إصدار الكرت",
  "digitalCards.intent.needsReview": "نقل العملية للمعالجة بعد توقفها",
  "digitalCards.review.resolutionRequested": "طلب قرار معالجة",
  "digitalCards.review.resolutionApproved": "اعتمد القرار ونفّذه",
  "digitalCards.review.resolutionRejected": "رفض قرار المعالجة",
  "digitalCards.intent.finalized": "أنشأ الفاتورة وأكمل البيع",
  "digitalCards.intent.writeoffApproved": "أثبت الخسارة وأغلق العملية",
  "digitalCards.intent.cancelled": "ألغى العملية وحرر المبلغ",
};

function causeFor(row: QueueRow): { title: string; detail: string; next: string } {
  if ((row as { status?: string }).status === "WRITEOFF_PENDING") {
    return {
      title: "طلب شطب بانتظار اعتماد مدير اخر",
      detail: "تم رفع طلب شطب خسارة لهذه العملية وبانتظار قرار الاعتماد او الرفض.",
      next: "مراجعة طلب الشطب واعتماده او رفضه",
    };
  }
  if (row.resolutionStatus === "PENDING") {
    return {
      title: "قرار المعالجة ينتظر مديراً آخر",
      detail: decisionCopy(row.paymentMethod)[row.resolutionDecision as Decision]?.title ?? "تم إرسال قرار للمعالجة",
      next: "مراجعة القرار واعتماده أو رفضه",
    };
  }
  if (Number(row.activeClaimCount) > 0) {
    return {
      title: "إصدار الكرت ما زال مفتوحاً",
      detail: "هناك نافذة إصدار نشطة ولم تنته مهلة تسجيل النتيجة بعد.",
      next: "انتظر انتهاء نافذة الإصدار أو عُد إلى شاشة الكاشير",
    };
  }
  if (Number(row.successCount) === Number(row.itemCount) && Number(row.itemCount) > 0) {
    const credit = row.paymentMethod === "CREDIT";
    return {
      title: "صدرت الكروت ولم تُنشأ الفاتورة",
      detail: credit
        ? "سُجل نجاح الإصدار، لكن البيع توقف قبل إنشاء الفاتورة الآجلة وترحيل الذمّة."
        : "سُجل نجاح الإصدار، لكن البيع توقف قبل إنشاء الفاتورة والقبض.",
      next: credit
        ? "طابق تقرير الجهاز ثم أثبت الفاتورة الآجلة؛ لا تعتبر عدم القبض خسارة"
        : "طابق تقرير الجهاز ثم أكمل البيع أو أثبت الخسارة",
    };
  }
  if (Number(row.openClaimCount) > 0) {
    return {
      title: "بدأ الإصدار ولم تُسجّل النتيجة",
      detail: "انتهت نافذة الإصدار قبل تسجيل هل نجحت العملية أم لم تصدر.",
      next: "طابق رقم العملية مع تقرير جهاز المزوّد ثم اختر النتيجة",
    };
  }
  if (Number(row.successCount) > 0) {
    return {
      title: "بعض الكروت صدرت وبعضها لم يكتمل",
      detail: "نتائج بنود العملية مختلفة، لذلك لم يسمح النظام بإنشاء فاتورة غير كاملة.",
      next: "راجع كل كرت وحدد ما صدر فعلاً",
    };
  }
  if (Number(row.unknownCount) > 0) {
    return {
      title: "نتيجة الإصدار غير معروفة",
      detail: "لم يتأكد النظام من نتيجة جهاز المزوّد، فأبقى المبلغ معلقاً حمايةً للمال.",
      next: "طابق تقرير الجهاز ثم حدد النتيجة الصحيحة",
    };
  }
  return {
    title: "لم يكتمل تسجيل البيع",
    detail: "لا توجد فاتورة نهائية لهذه العملية، ويجب حسم نتيجتها قبل تحرير المبلغ.",
    next: "افتح المعالجة وحدد ما حدث",
  };
}

export default function DigitalReview() {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const needsReview = digitalAccess.query("digitalCards.sales.needsReview", trpc.digitalCards.sales.needsReview.useQuery(undefined, { enabled: digitalAccess.can("digitalCards.sales.needsReview") }));
  const variances = digitalAccess.query("digitalCards.wallets.reconciliations", trpc.digitalCards.wallets.reconciliations.useQuery({ status: "VARIANCE_OPEN" }, { enabled: digitalAccess.can("digitalCards.wallets.reconciliations") }));
  const [reviewing, setReviewing] = useState<QueueRow | null>(null);
  const [resolving, setResolving] = useState<Reconciliation | null>(null);

  const sweepMut = trpc.digitalCards.sales.expireStale.useMutation({
    onSuccess: (result) => {
      void utils.digitalCards.sales.needsReview.invalidate();
      void utils.digitalCards.wallets.list.invalidate();
      notify.ok(
        "اكتمل فحص العمليات القديمة",
        `أُلغي ${result.expired} طلب لم يبدأ إصداره، ونُقلت ${result.needsReview} عملية تحتاج قراراً إلى هذه الشاشة.`,
      );
    },
    onError: (error) => notify.err(error),
  });

  async function sweep() {
    if (!(await confirm({
      title: "فحص العمليات القديمة",
      description: "يفحص الطلبات التي انتهت مهلتها. ما لم يبدأ إصداره يُلغى ويُحرّر مبلغه، وما بدأ إصداره يبقى محمياً ويظهر هنا مع سبب واضح. لا ينشئ هذا الفحص فاتورة ولا يخصم رصيداً.",
      confirmText: "بدء الفحص",
    }))) return;
    sweepMut.mutate();
  }

  const queue = needsReview.data ?? [];
  const openVariances = variances.data ?? [];

  /** أعمدة طابور «مبيعات كروت لم تكتمل» — تُغلِق على `setReviewing`. */
  const queueColumns: ColumnDef<QueueRow, unknown>[] = [
    {
      id: "id",
      header: "رقم العملية",
      accessorFn: (row) => `#${row.id}`,
      meta: { kind: "code", width: "id" },
      cell: ({ row }) => <span className="font-bold">#{row.original.id}</span>,
    },
    {
      id: "branchName",
      header: "الفرع",
      accessorFn: (row) => row.branchName,
      cell: ({ row }) => <span className="text-muted-foreground">{row.original.branchName}</span>,
    },
    {
      id: "createdBy",
      header: "الموظف والوردية",
      accessorFn: (row) => row.createdByName || `حساب #${row.createdBy}`,
      // `wrap` لازمٌ مع `width: actor`: بدونه يفرض العقدُ `whitespace-nowrap` فيبقى سطرُ
      // «@اسم · وردية #١٢ · مفتوحة» سطراً واحداً طويلاً، فيتمدّد العمود متجاوزاً عرضَه
      // المُعلَن (w-40) ويضغط بقيّةَ الأعمدة. الجدولُ الخامّ قبل التحويل كان يسمح باللفّ.
      meta: { width: "actor", wrap: true },
      cell: ({ row }) => (
        <>
          <p className="font-medium">{row.original.createdByName || `حساب #${row.original.createdBy}`}</p>
          <p className="text-xs text-muted-foreground">
            {row.original.createdByUsername ? `@${row.original.createdByUsername} · ` : ""}وردية #{row.original.shiftId} ·{" "}
            {row.original.shiftStatus === "OPEN" ? "مفتوحة" : "مغلقة"}
          </p>
        </>
      ),
    },
    {
      id: "cause",
      header: "ما الذي حدث؟",
      accessorFn: (row) => causeFor(row).title,
      meta: { width: "wide", wrap: true },
      cell: ({ row }) => {
        const cause = causeFor(row.original);
        return (
          <>
            <p className="font-semibold">{cause.title}</p>
            <p className="mt-1 max-w-sm text-xs leading-5 text-muted-foreground">{cause.detail}</p>
          </>
        );
      },
    },
    {
      id: "expectedTotal",
      header: "قيمة البيع",
      accessorFn: (row) => fmtAr(row.expectedTotal),
      meta: { kind: "money" },
      cell: ({ row }) => fmtAr(row.original.expectedTotal),
    },
    {
      id: "reservedAmount",
      header: "مبلغ معلّق",
      accessorFn: (row) => fmtAr(row.reservedAmount),
      meta: { kind: "money" },
      cell: ({ row }) => (
        <>
          <span className="font-bold">{fmtAr(row.original.reservedAmount)}</span>
          {/* dir="auto" لأنّ خليّة المال معزولة LTR — والجملة العربية تحتاج اتّجاهها.
              و`whitespace-normal` يُلغي `nowrap` الآتي من `kind: money` عن هذه الجملة وحدها:
              بدونه تبقى الجملة (٣٣ محرفاً) سطراً واحداً فيتضاعف عرضُ عمود المال. ولا نستعمل
              `wrap: true` على العمود كلّه لأنّه يجرّ `[overflow-wrap:anywhere]` فيكسر الرقمَ
              نفسه على سطرين في الشاشات الضيّقة — والمبلغُ المقطوع أسوأ من عمودٍ عريض. */}
          <p className="mt-1 whitespace-normal text-xs text-muted-foreground" dir="auto">محمي ولا يعود للمتاح قبل اعتماد القرار</p>
        </>
      ),
    },
    {
      id: "createdAt",
      header: "بدأت في",
      accessorFn: (row) => fmtDateTime(row.createdAt),
      meta: { kind: "datetime" },
      cell: ({ row }) => <span className="text-muted-foreground">{fmtDateTime(row.original.createdAt)}</span>,
    },
    {
      id: "next",
      header: "المطلوب الآن",
      accessorFn: (row) => causeFor(row).next,
      meta: { wrap: true },
      cell: ({ row }) => <span className="block max-w-xs">{causeFor(row.original).next}</span>,
    },
    {
      id: "actions",
      header: "الإجراء",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => (
        <RowActions
          mode="inline"
          actions={[{
            key: "review",
            kind: "view",
            label: row.original.resolutionStatus === "PENDING" ? "مراجعة القرار" : "معالجة الآن",
            hidden: !digitalAccess.can("digitalCards.sales.reviewDetails"),
            gate: digitalAccess.canonical ? undefined : { module: "digital_cards", level: "READ" },
            disabled: Number(row.original.activeClaimCount) > 0,
            disabledReason: "نافذة الإصدار ما زالت نشطة",
            onSelect: () => setReviewing(row.original),
          }]}
        />
      ),
    },
  ];

  /** أعمدة «اختلافات رصيد تحتاج تصحيحاً» — تُغلِق على `setResolving`. */
  const varianceColumns: ColumnDef<Reconciliation, unknown>[] = [
    {
      id: "walletName",
      header: "رصيد جهاز المزوّد",
      accessorFn: (row) => row.walletName,
      cell: ({ row }) => <span className="font-medium">{row.original.walletName}</span>,
    },
    {
      id: "branchName",
      header: "الفرع",
      accessorFn: (row) => row.branchName,
      cell: ({ row }) => <span className="text-muted-foreground">{row.original.branchName}</span>,
    },
    { id: "businessDate", header: "التاريخ", accessorFn: (row) => row.businessDate, meta: { kind: "date" }, cell: ({ row }) => row.original.businessDate },
    {
      id: "countedBy",
      header: "من سجّل الرصيد",
      accessorFn: (row) => row.countedByName || `حساب #${row.countedBy}`,
      meta: { width: "actor" },
      cell: ({ row }) => (
        <>
          <p className="font-medium">{row.original.countedByName || `حساب #${row.original.countedBy}`}</p>
          {row.original.countedByUsername && <p className="text-xs text-muted-foreground" dir="ltr">@{row.original.countedByUsername}</p>}
          <p className="text-xs text-muted-foreground" dir="ltr">{fmtDateTime(row.original.createdAt)}</p>
        </>
      ),
    },
    {
      id: "expectedBalance",
      header: "في النظام",
      accessorFn: (row) => fmtAr(row.expectedBalance),
      meta: { kind: "money" },
      cell: ({ row }) => fmtAr(row.original.expectedBalance),
    },
    {
      id: "actualBalance",
      header: "في جهاز المزوّد",
      accessorFn: (row) => fmtAr(row.actualBalance),
      meta: { kind: "money" },
      cell: ({ row }) => <span className="font-medium">{fmtAr(row.original.actualBalance)}</span>,
    },
    {
      id: "variance",
      header: "الاختلاف",
      accessorFn: (row) => fmtAr(D(row.variance).abs().toFixed(2)),
      meta: { kind: "money" },
      cell: ({ row }) => <span className="font-bold text-destructive">{fmtAr(D(row.original.variance).abs().toFixed(2))}</span>,
    },
    {
      id: "explanation",
      header: "التفسير",
      accessorFn: (row) => `جهاز المزوّد ${D(row.variance).gt(0) ? "أعلى" : "أقل"} من النظام بهذا المبلغ`,
      meta: { wrap: true },
      cell: ({ row }) => (
        <span className="text-muted-foreground">
          جهاز المزوّد {D(row.original.variance).gt(0) ? "أعلى" : "أقل"} من النظام بهذا المبلغ
        </span>
      ),
    },
    {
      id: "actions",
      header: "الإجراء",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => (
        <RowActions
          mode="inline"
          actions={[{
            key: "resolve-variance",
            kind: "correct",
            label: "معالجة الفرق",
            hidden: !digitalAccess.can("digitalCards.wallets.statement"),
            gate: digitalAccess.canonical ? undefined : { module: "digital_cards", level: "FULL" },
            onSelect: () => setResolving(row.original),
          }]}
        />
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title="عمليات تحتاج معالجة"
        description="معالجة عمليات البيع المتوقفة قبل الاكتمال باعتماد إداري مزدوج."
        actions={
          <Button size="sm" variant="outline" disabled={!digitalAccess.can("digitalCards.sales.expireStale") || (sweepMut.isPending)} onClick={() => void sweep()}>
            <RefreshCw className="size-4" /> {sweepMut.isPending ? "جارٍ الفحص…" : "فحص العمليات القديمة"}
          </Button>
        }
      />

      <Card className="border-primary/30 bg-primary/5">
        <CardContent className="flex gap-3 p-4 text-sm">
          <ShieldCheck aria-hidden className="mt-0.5 size-5 shrink-0 text-primary" />
          <div>
            <p className="font-semibold">الحماية المالية تعمل على مرحلتين</p>
            <p className="text-muted-foreground">يطابق المدير الأول تقرير المزوّد ويطلب القرار، ويعتمد مدير مستقل قبل أي أثر مالي (مالك النظام مستثنى).</p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center gap-2 text-sm font-medium">
          <TriangleAlert aria-hidden className="size-4" />
          مبيعات كروت لم تكتمل ({queue.length})
        </CardHeader>
        <CardContent className="p-0">
          {/* مُضمَّن: البطاقة تحمل العنوان والعدّ؛ و`pageSize=Infinity` لازمٌ معه لأنّ شريط
              الحالة (وفيه الترقيم) مكتوم. الارتفاع كما كان في ScrollTableShell. */}
          <DataTable<QueueRow>
            embedded
            searchable={false}
            pageSize={Infinity}
            maxHeightClass="max-h-[calc(100dvh-15rem)]"
            data={queue}
            columns={queueColumns}
            /*
             * محاذاةٌ علوية للخلايا — استعادةُ ما أسقطه التحويل.
             * كان الصفّ الخامّ `<tr className="border-t align-top">`، و`<td>` يرث المحاذاة
             * عن الصفّ بحكم `vertical-align: inherit` في ورقة المتصفّح. أمّا `DataTable`
             * فيكتب `align-middle` على كلّ خليّة صراحةً، فينقطع التوريث: ثلاثُ خلايا هنا
             * متعدّدةُ الأسطر (الموظف+الوردية · السبب+تفصيله · المبلغ+تحذيره) وبقيّتُها سطرٌ
             * واحد، فتتوسّط القصيرةُ عمودياً وينفكّ ارتباطُ السطر الأوّل في كلّ عمودٍ بنظيره
             * — يقرأ المديرُ اسمَ موظّفٍ بإزاء سببِ صفٍّ يبدو غيرَه.
             * `align-top` على `<tr>` وحدَه **لا يكفي** (الخليّة تحمل `align-middle` صريحاً
             * فلا ترث)، فالإصلاح متغيّرٌ يستهدف الخلايا: خصوصيّتُه (0,1,1) تعلو صنفَ
             * المكوّن (0,1,0). ولا يمسّ الزخرفةَ الشريطية: `rowShellClass` لا يكتمها إلّا
             * على صنفِ خلفية (`bg-`).
             */
            getRowClassName={() => "[&>td]:align-top"}
            loading={needsReview.isLoading}
            errorState={{ isError: needsReview.isError, message: needsReview.error?.message, onRetry: () => void needsReview.refetch() }}
            emptyText="لا توجد عمليات تحتاج معالجة — كل مبيعات الكروت مكتملة."
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="text-sm font-medium">
          اختلافات رصيد تحتاج تصحيحاً ({openVariances.length})
        </CardHeader>
        <CardContent className="p-0">
          <DataTable<Reconciliation>
            embedded
            searchable={false}
            pageSize={Infinity}
            maxHeightClass="max-h-[calc(100dvh-15rem)]"
            data={openVariances}
            columns={varianceColumns}
            loading={variances.isLoading}
            errorState={{ isError: variances.isError, message: variances.error?.message, onRetry: () => void variances.refetch() }}
            emptyText="لا توجد اختلافات مفتوحة — الأرصدة مطابقة."
          />
        </CardContent>
      </Card>

      <ReviewResolutionDialog row={reviewing} onClose={() => setReviewing(null)} />
      <ResolveVarianceDialog reconciliation={resolving} onClose={() => setResolving(null)} />
    </div>
  );
}

function ReviewResolutionDialog({ row, onClose }: { row: QueueRow | null; onClose: () => void }) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const details = digitalAccess.query("digitalCards.sales.reviewDetails", trpc.digitalCards.sales.reviewDetails.useQuery(
    { intentId: row?.id ?? 0 },
    { enabled: digitalAccess.can("digitalCards.sales.reviewDetails") && (row != null) },
  ));
  const [decision, setDecision] = useState<Decision | "">("");
  const [reason, setReason] = useState("");
  const [verified, setVerified] = useState(false);
  const [outcomes, setOutcomes] = useState<Record<number, ItemOutcome | "">>({});
  const [references, setReferences] = useState<Record<number, string>>({});
  const [rejectReason, setRejectReason] = useState("");
  const [postingShiftId,setPostingShiftId]=useState("");
  const [cashCustodyReceiptId,setCashCustodyReceiptId]=useState("");
  const [captureConfirmed, setCaptureConfirmed] = useState(false);
  const [regularDisposition, setRegularDisposition] = useState<"SELL" | "RELEASE">("SELL");
  const [refundMethod, setRefundMethod] = useState<DigitalRefundMethod>("CASH");
  const [refundCashBucket, setRefundCashBucket] = useState<"AUTO" | "DRAWER" | "TREASURY">("AUTO");
  const [refundReference, setRefundReference] = useState("");
  const [refundConfirmed, setRefundConfirmed] = useState(false);
  const [bankGrant, setBankGrant] = useState<{ refundId: number; token: string } | null>(null);

  useEffect(() => {
    setDecision("");
    setReason("");
    setVerified(false);
    setOutcomes({});
    setReferences({});
    setRejectReason("");
    setPostingShiftId(""); setCashCustodyReceiptId(""); setCaptureConfirmed(false); setRefundMethod(row?.paymentMethod === "CARD" ? "CARD" : "CASH"); setRefundCashBucket("AUTO"); setRefundReference(""); setRefundConfirmed(false); setRegularDisposition("SELL"); setBankGrant(null);
  }, [row?.id, row?.paymentMethod]);

  useEffect(() => {
    if (!details.data) return;
    if (!details.data.settlement) {
      setRefundMethod(details.data.intent.paymentMethod === "CARD" ? "CARD" : "CASH");
    }
    setOutcomes(Object.fromEntries(details.data.items.map((item) => [
      Number(item.id),
      item.fulfillmentStatus === "SUCCESS" ? "ISSUED" : item.fulfillmentStatus === "FAILED" ? "NOT_ISSUED" : "",
    ])));
    setReferences(Object.fromEntries(details.data.items.map((item) => [Number(item.id), item.providerReference ?? ""])));
  }, [details.data]);

  function refreshAndClose() {
    void utils.digitalCards.sales.needsReview.invalidate();
    void utils.digitalCards.sales.reviewDetails.invalidate();
    void utils.digitalCards.wallets.list.invalidate();
    void utils.digitalCards.dashboard.pendingExecutions.invalidate();
    onClose();
  }

  const requestMut = trpc.digitalCards.sales.requestReviewResolution.useMutation({
    onSuccess: (result) => {
      notify.ok(result.autoApproved ? "اعتُمد قرار المعالجة" : "أُرسل قرار المعالجة", result.autoApproved
        ? "نُفّذ القرار باعتماد مالك النظام. راجع نتيجة العملية المسجلة."
        : "لم يتغير أي مبلغ بعد. ينتظر القرار الاعتماد.");
      refreshAndClose();
    },
    onError: (error) => notify.err(error),
  });
  const approveMut = trpc.digitalCards.sales.approveReviewResolution.useMutation({
    onSuccess: (result) => {
      if (result.stage !== "EXECUTE") {
        if (result.stage === "RESERVE" && "newReservation" in result && result.newReservation && result.grantToken && result.refundId) setBankGrant({ refundId: result.refundId, token: result.grantToken });
        if (result.stage !== "RESERVE") setBankGrant(null);
        notify.ok(result.stage === "RESERVE" ? "الحجز محفوظ؛ راجع حالة نافذة التنفيذ قبل تشغيل الجهاز" : result.stage === "RELEASE" ? "حُرر حجز لم يُنفّذ دون صرف" : "حُفظ إثبات رد البطاقة؛ أكمل الاعتماد دون رد جديد");
        void utils.digitalCards.sales.reviewDetails.invalidate();
        return;
      }
      const message = result.decision === "CANCEL_NO_ISSUE"
        ? "أُلغيت العملية وعاد المبلغ المعلّق إلى المتاح."
        : result.decision === "FINALIZE_SALE"
          ? `اكتمل البيع وأُنشئت الفاتورة رقم ${result.invoiceId}.`
          : result.decision === "SETTLE_PARTIAL" ? "سُوّي القبض الأصلي للبيع والرد دون قبض جديد."
            : `أُثبتت الخسارة بمبلغ ${fmtAr(result.loss ?? "0")} وأُغلقت العملية.`;
      notify.ok("اكتملت المعالجة", message);
      refreshAndClose();
    },
    onError: (error) => notify.err(error),
  });
  const rejectMut = trpc.digitalCards.sales.rejectReviewResolution.useMutation({
    onSuccess: () => {
      notify.ok("رُفض القرار", "لم يتغير أي مبلغ، ويمكن طلب قرار جديد بعد إعادة المطابقة.");
      refreshAndClose();
    },
    onError: (error) => notify.err(error),
  });
  const requestWriteoffMut = trpc.digitalCards.sales.requestWriteoff.useMutation({
    onSuccess: () => {
      notify.ok("ارسل طلب الشطب للاعتماد");
      refreshAndClose();
    },
    onError: (error) => notify.err(error),
  });
  const approveWriteoffMut = trpc.digitalCards.sales.approveWriteoff.useMutation({
    onSuccess: () => {
      notify.ok("اعتمد الشطب واغلقت العملية");
      refreshAndClose();
    },
    onError: (error) => notify.err(error),
  });
  const rejectWriteoffMut = trpc.digitalCards.sales.rejectWriteoff.useMutation({
    onSuccess: () => {
      notify.ok("رفض طلب الشطب وعادت العملية للمراجعة");
      refreshAndClose();
    },
    onError: (error) => notify.err(error),
  });
  const recoverMut = trpc.digitalCards.sales.recover.useMutation({
    onSuccess: () => {
      notify.ok("اكتمل تثبيت البيع من اللقطة المحفوظة");
      refreshAndClose();
    },
    onError: (error) => notify.err(error),
  });

  const data = details.data;
  const settlement = data?.settlement;
  const refundEvidence = settlement?.refundEvidence;
  useEffect(() => { if (settlement) setRefundMethod(settlement.refundMethod);
    if (refundEvidence) { setRefundReference(refundEvidence.reference ?? ""); setRefundConfirmed(refundEvidence.status !== "RESERVED"); }
  }, [settlement?.id, settlement?.refundMethod, refundEvidence?.reference, refundEvidence?.status]);
  function tender(): DigitalRefundTender {
    if (refundMethod === "CARD") {
      return { method: "CARD", reference: refundReference.trim(), confirmed: true };
    }
    if (data?.intent.paymentMethod !== "CASH") {
      return { method: "CASH", cashBucket: "TREASURY" };
    }
    const openIntentShiftId =
      data?.intent.shiftStatus === "OPEN" && data.intent.shiftId != null
        ? Number(data.intent.shiftId)
        : undefined;
    if (refundCashBucket === "AUTO") {
      return openIntentShiftId != null
        ? { method: "CASH", cashBucket: "DRAWER", shiftId: openIntentShiftId }
        : { method: "CASH" };
    }
    return refundCashBucket === "DRAWER"
      ? { method: "CASH", cashBucket: "DRAWER", ...(openIntentShiftId != null ? { shiftId: openIntentShiftId } : {}) }
      : { method: "CASH", cashBucket: refundCashBucket };
  }
  const pending = data?.resolution?.status === "PENDING";
  const ownRequest = pending
    && !me.data?.isOwner
    && Number(data?.resolution?.requestedBy) === Number(me.data?.id);

  function chooseDecision(next: Decision) {
    setDecision(next);
    if (!data) return;
    if (next === "CANCEL_NO_ISSUE") {
      setOutcomes(Object.fromEntries(data.items.map((item) => [Number(item.id), "NOT_ISSUED"])));
    } else if (next === "FINALIZE_SALE") {
      setOutcomes(Object.fromEntries(data.items.map((item) => [Number(item.id), "ISSUED"])));
    } else {
      setOutcomes(Object.fromEntries(data.items.map((item) => [
        Number(item.id), item.fulfillmentStatus === "SUCCESS" ? "ISSUED" : item.fulfillmentStatus === "FAILED" ? "NOT_ISSUED" : "",
      ])));
    }
  }

  function submitRequest() {
    if (!digitalAccess.can("digitalCards.sales.requestReviewResolution")) return;
    if (!data || !decision) return notify.err("اختر ما حدث للعملية");
    if (!verified) return notify.err("أكد أنك طابقت النتيجة مع تقرير جهاز المزوّد");
    if (reason.trim().length < 5) return notify.err("اكتب نتيجة المطابقة وسبب القرار بوضوح");
    if (data.items.some((item) => !outcomes[Number(item.id)])) return notify.err("حدد نتيجة مثبتة لكل كرت؛ أبقِ المجهول للمراجعة دون رد أو إصدار بديل");
    if (decision === "SETTLE_PARTIAL" && !captureConfirmed) return notify.err("أكد مطابقة القبض الأصلي قبل طلب التسوية");
    const items = data.items.map((item) => ({
      intentItemId: Number(item.id),
      outcome: outcomes[Number(item.id)] === "ISSUED" ? "ISSUED" as const : "NOT_ISSUED" as const,
      providerReference: references[Number(item.id)]?.trim() || null,
    }));
    const missingReference = items.some((item) => item.outcome === "ISSUED" && !item.providerReference);
    if (missingReference) return notify.err("أدخل رقم العملية أو ID لكل كرت صدر");
    if (decision === "WRITEOFF_LOSS" && !items.some((item) => item.outcome === "ISSUED")) {
      return notify.err("حدد كرتاً صادراً واحداً على الأقل، أو اختر «لم يصدر أي كرت»");
    }
    requestMut.mutate({ intentId: data.intent.id, decision, reason: reason.trim(), items,
      settlement: decision === "SETTLE_PARTIAL" ? { captureConfirmed: true, regularDisposition: data.intent.admissionFailure ? "RELEASE" : regularDisposition, refundMethod, ...(data.intent.shiftStatus!=="OPEN"?{recovery:{postingShiftId:Number(postingShiftId),cashCustodyReceiptId:cashCustodyReceiptId?Number(cashCustodyReceiptId):undefined,reason:reason.trim()}}:{}) } : undefined });
  }

  async function approve() {
    if (!digitalAccess.can("digitalCards.sales.approveReviewResolution")) return;
    if (!data?.resolution) return;
    const copy = decisionCopy(data.intent.paymentMethod)[data.resolution.decision as Decision];
    if (!(await confirm({
      variant: data.resolution.decision === "FINALIZE_SALE" ? "info" : "danger",
      title: `اعتماد: ${copy.title}`,
      description: `${copy.effect} هذا الإجراء موثق ولا يمكن التراجع عنه من هذه الشاشة. متابعة؟`,
      confirmText: "اعتماد وتنفيذ",
    }))) return;
    approveMut.mutate({ intentId: data.intent.id, refund: settlement?.refundMethod === "CARD" && D(settlement.refundAmount).isZero() ? { method: "CARD" } : tender() });
  }

  return (
    <Dialog open={row != null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>معالجة عملية الكروت #{row?.id}</DialogTitle>
          <DialogDescription>
            طابق النتيجة مع تقرير جهاز المزوّد. الحفظ هنا يرسل طلباً فقط، ولا يغيّر المال قبل اعتماد مدير آخر؛ مالك النظام مستثنى.
          </DialogDescription>
        </DialogHeader>

        {details.isLoading && <LoadingState />}
        {data && (
          <div className="max-h-[65vh] space-y-4 overflow-y-auto px-1">
            <div className="grid gap-3 rounded-lg border bg-muted/30 p-3 text-sm sm:grid-cols-2 lg:grid-cols-5">
              <div><span className="text-muted-foreground">قيمة البيع</span><p className="font-bold tabular-nums">{fmtAr(data.intent.expectedTotal)}</p></div>
              <div><span className="text-muted-foreground">طريقة الدفع المحفوظة</span><p className="font-medium">{paymentMethodLabel(data.intent.paymentMethod)}</p></div>
              <div><span className="text-muted-foreground">الفرع</span><p className="font-medium">{data.intent.branchName}</p></div>
              <div><span className="text-muted-foreground">الموظف والحساب</span><p className="font-medium">{data.intent.createdByName || `حساب #${data.intent.createdBy}`}</p><p className="text-xs" dir="ltr">{data.intent.createdByUsername ? `@${data.intent.createdByUsername}` : `#${data.intent.createdBy}`}</p></div>
              <div><span className="text-muted-foreground">الوردية</span><p className="font-medium">#{data.intent.shiftId} · {data.intent.shiftStatus === "OPEN" ? "مفتوحة" : "مغلقة"}</p><p className="text-xs text-muted-foreground">بدأت <span dir="ltr">{fmtDateTime(data.intent.shiftOpenedAt)}</span></p></div>
            </div>

            {data.intent.recoveryPostingShiftId && <p className="rounded border p-3">الاستدراك المحفوظ: وردية #{data.intent.recoveryPostingShiftId}{data.intent.recoveryCustodyReceiptId && <> · سند عهدة الخزينة #{data.intent.recoveryCustodyReceiptId}</>} · {data.intent.recoveryReason}. يبقى القبض منسوباً للوردية الأصلية وموظفها.</p>}
            {data.intent.admissionFailure && <p className="rounded border p-3">قُبض المبلغ قبل قبول السلة. لم يُصدر النظام أي كرت ولم يحجز بضاعة. سبب الرفض: {data.intent.admissionFailure}. طابق أصل القبض قبل طلب رده كاملاً. الطلب: <bdi>{data.intent.capturedRequestId}</bdi> · الجهاز: <bdi>{data.intent.capturedDevice}</bdi>{data.intent.capturedAttemptId && <> · إثبات #{data.intent.capturedAttemptId} · مرجع البنك: <bdi>{data.intent.capturedReference}</bdi></>}</p>}
            {data.intent.status === "WRITEOFF_PENDING" ? (
              <div className="space-y-3 rounded-lg border border-primary/30 bg-primary/5 p-4 text-sm">
                <p className="font-semibold">طلب شطب خسارة معلق لهذه العملية</p>
                <p className="text-muted-foreground">{(data.intent as { writeoffReason?: string | null }).writeoffReason ?? "بانتظار مراجعة واعتماد مدير اخر."}</p>
                <Textarea aria-label="سبب رفض طلب الشطب" value={rejectReason} onChange={(event) => setRejectReason(event.target.value)} placeholder="سبب رفض الشطب عند الاعادة للمراجعة..." rows={2} />
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" disabled={!digitalAccess.can("digitalCards.sales.approveWriteoff") || approveWriteoffMut.isPending || rejectWriteoffMut.isPending} onClick={() => approveWriteoffMut.mutate({ intentId: data.intent.id })}>
                    {approveWriteoffMut.isPending ? ACTION_LABELS.approving : "اعتماد الشطب"}
                  </Button>
                  <Button size="sm" variant="destructive" disabled={!digitalAccess.can("digitalCards.sales.rejectWriteoff") || approveWriteoffMut.isPending || rejectWriteoffMut.isPending} onClick={() => rejectWriteoffMut.mutate({ intentId: data.intent.id, reason: rejectReason.trim() || null })}>
                    {rejectWriteoffMut.isPending ? ACTION_LABELS.rejecting : "رفض الشطب"}
                  </Button>
                </div>
              </div>
            ) : pending ? (
              <PendingResolution
                data={data}
                ownRequest={ownRequest}
                rejectReason={rejectReason}
                setRejectReason={setRejectReason}
                approving={approveMut.isPending}
                rejecting={rejectMut.isPending}
                onApprove={() => void approve()}
                approveDisabled={!!settlement && settlement.refundMethod === "CARD" && D(settlement.refundAmount).gt(0) && (!refundEvidence || refundEvidence.status === "RESERVED")}
                refundFields={settlement ? <div className="space-y-3">
                  <p className="text-sm">القبض الأصلي {fmtAr(settlement.capturedAmount)} · المخصص للبيع {fmtAr(settlement.saleAmount)} · الرد {fmtAr(settlement.refundAmount)} د.ع</p>
                  <p className="text-sm">البضاعة العادية: {settlement.regularDisposition === "SELL" ? "تُفوتر مع الصادر" : "يُحرر حجزها دون بيع"}</p>
                  <DigitalRefundTenderFields originalMethod={data.intent.paymentMethod} amount={settlement.refundAmount} method={settlement.refundMethod}
                    onMethod={() => notify.warn("طريقة الرد مثبتة في قرار التسوية")} reference={refundReference} onReference={(value) => { setRefundReference(value); setRefundConfirmed(false); }}
                    confirmed={refundConfirmed} onConfirmed={setRefundConfirmed} reserved={!!refundEvidence} evidenced={!!refundEvidence && refundEvidence.status !== "RESERVED"} busy={approveMut.isPending || ownRequest}
                    methodLocked grantToken={refundEvidence && bankGrant?.refundId === refundEvidence.refundId ? bankGrant.token : null} reservationExpiresAt={refundEvidence?.reservationExpiresAt}
                    onReserve={() => approveMut.mutate({ intentId: data.intent.id, stage: "RESERVE", refund: { method: "CARD" }, expectedRefundAmount: settlement.refundAmount })}
                    onRelease={(releaseReason) => approveMut.mutate({ intentId: data.intent.id, stage: "RELEASE", refund: { method: "CARD" }, noRefundConfirmed: true, releaseReason,
                      refundGrantToken: refundEvidence && bankGrant?.refundId === refundEvidence.refundId ? bankGrant.token : undefined })}
                    onRecord={() => approveMut.mutate({ intentId: data.intent.id, stage: "EVIDENCE", refund: tender() })} />
                  {settlement.refundMethod === "CASH" && D(settlement.refundAmount).gt(0) && (
                    <label className="block text-sm">
                      مصدر صرف الرد النقدي
                      <AppSelect
                        value={data.intent.paymentMethod !== "CASH" ? "TREASURY" : refundCashBucket}
                        onValueChange={(value) => setRefundCashBucket(value as "AUTO" | "DRAWER" | "TREASURY")}
                      >
                        {data.intent.paymentMethod === "CASH" && (
                          <>
                            <option value="AUTO">تلقائي (درج وردية التحصيل إن كانت مفتوحة، وإلا الخزينة الإدارية)</option>
                            <option value="DRAWER">درج وردية التحصيل المفتوحة (منع فرق وهمي بالدرج)</option>
                          </>
                        )}
                        <option value="TREASURY">الخزينة الإدارية مباشرة</option>
                      </AppSelect>
                    </label>
                  )}
                </div> : null}
                onReject={() => {
                  if (rejectReason.trim().length < 3) return notify.err("اكتب سبب رفض القرار");
                  rejectMut.mutate({ intentId: data.intent.id, reason: rejectReason.trim() });
                }}
              />
            ) : (
              <>
                <div className="space-y-2">
                  <p className="text-sm font-semibold">1. ما الذي أثبته تقرير جهاز المزوّد؟</p>
                  <div className="grid gap-2 md:grid-cols-3">
                    {(Object.keys(PAID_DECISION_COPY) as Decision[])
                      .filter((key) => !data.intent.admissionFailure || key === "SETTLE_PARTIAL")
                      .filter((key) => !(data.intent.capturedAttemptId != null || Number(data.intent.hasCapturedPayment) > 0 || data.intent.admissionFailure || data.settlement) || key === "SETTLE_PARTIAL" || key === "FINALIZE_SALE")
                      .filter((key) => data.intent.paymentMethod !== "CREDIT" || key !== "SETTLE_PARTIAL")
                      .map((key) => {
                      const copy = decisionCopy(data.intent.paymentMethod)[key];
                      return (
                        <button
                          key={key}
                          type="button"
                          className={`rounded-lg border p-3 text-start transition-colors ${decision === key ? "border-primary bg-primary/10" : "hover:bg-muted/50"}`}
                          onClick={() => chooseDecision(key)}
                        >
                          <span className="font-semibold">{copy.title}</span>
                          <span className="mt-1 block text-xs leading-5 text-muted-foreground">{copy.detail}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {decision && (
                  <div className="space-y-2">
                    <p className="text-sm font-semibold">2. طابق كل كرت</p>
                    {data.items.map((item) => {
                      const id = Number(item.id);
                      const outcome = outcomes[id] ?? "";
                      const fixed = decision === "CANCEL_NO_ISSUE" || decision === "FINALIZE_SALE" || item.fulfillmentStatus === "SUCCESS";
                      return (
                        <div key={id} className="grid gap-3 rounded-lg border p-3 md:grid-cols-[1fr_150px_1fr] md:items-end">
                          <div>
                            <p className="font-medium">{item.offeringName}</p>
                            <p className="text-xs text-muted-foreground">{item.providerName} · {fmtAr(item.sellPrice)}</p>
                            <p className="mt-1 text-xs">
                              {Number(item.hasActiveClaim) > 0
                                ? "جلسة الإصدار ما زالت مفتوحة"
                                : Number(item.hasOpenClaim) > 0
                                  ? "بدأ الإصدار ولم تُسجّل النتيجة قبل انتهاء المهلة"
                                  : item.fulfillmentStatus === "SUCCESS"
                                    ? "مسجّل ككرت صادر"
                                    : item.fulfillmentStatus === "FAILED"
                                      ? "مسجّل ككرت لم يصدر"
                                      : "نتيجة الإصدار غير مسجّلة"}
                            </p>
                            {item.confirmedBy && (
                              <p className="text-xs text-muted-foreground">
                                سجّل النتيجة: {item.confirmedByName || `حساب #${item.confirmedBy}`}
                                {item.confirmedByUsername ? <span dir="ltr"> {`@${item.confirmedByUsername}`}</span> : null}
                              </p>
                            )}
                          </div>
                          <div>
                            <label className="mb-1 block text-xs text-muted-foreground">نتيجة الجهاز</label>
                            <AppSelect
                              aria-label="نتيجة الجهاز"
                              value={outcome}
                              disabled={fixed}
                              onValueChange={(next) => setOutcomes((current) => ({ ...current, [id]: next as ItemOutcome }))}
                            >
                              <option value="">غير محسوم — طابق الجهاز</option>
                              <option value="ISSUED">صدر الكرت</option>
                              <option value="NOT_ISSUED">لم يصدر</option>
                            </AppSelect>
                          </div>
                          <div>
                            <label htmlFor={`digital-item-ref-${id}`} className="mb-1 block text-xs text-muted-foreground">رقم العملية أو ID الكرت {outcome === "ISSUED" ? "(إلزامي)" : ""}</label>
                            <Input
                              id={`digital-item-ref-${id}`}
                              aria-label={`رقم العملية أو معرف الكرت لبند ${item.offeringName}`}
                              dir="ltr"
                              value={references[id] ?? ""}
                              disabled={outcome !== "ISSUED"}
                              onChange={(event) => setReferences((current) => ({ ...current, [id]: event.target.value }))}
                              placeholder="مثال: 78451296"
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {decision === "SETTLE_PARTIAL" && <div className="space-y-3 border p-3">
                  <label className="flex gap-2 text-sm"><input type="checkbox" checked={captureConfirmed} onChange={(event) => setCaptureConfirmed(event.target.checked)} /> تحققت من قبض {fmtAr(data.intent.expectedTotal)} د.ع {paymentMethodLabel(data.intent.paymentMethod)} بالفعل</label>
                  {data.intent.shiftStatus!=="OPEN"&&<div className="space-y-2 border p-3">
                    <p>الوردية الأصلية مغلقة. اختر رقم ورديتك المفتوحة للاستدراك في الفترة الحالية. لا يُعدّل إقفال الأصل.</p>
                    <Input aria-label="رقم وردية الاستدراك" inputMode="numeric" value={postingShiftId} onChange={e=>setPostingShiftId(e.target.value)} placeholder="رقم وردية الاستدراك"/>
                    {data.intent.paymentMethod==="CASH"&&<><p>سلّم النقد للخزينة وطابق الزيادة عبر حالات فرق النقد بدليلها، واعتمدها بمدير مستقل. مرجع الدليل المطلوب: DIGITAL_CAPTURE:{data.intent.capturedRequestId}. أدخل سند الزيادة المعتمد بكامل مبلغ القبض؛ لن يُنشأ قبض آخر.</p><Input aria-label="سند عهدة النقد" inputMode="numeric" value={cashCustodyReceiptId} onChange={e=>setCashCustodyReceiptId(e.target.value)} placeholder="رقم سند زيادة الأمانات"/></>}
                  </div>}
                  <label className="block text-sm">البضاعة العادية<AppSelect disabled={!!data.intent.admissionFailure} value={data.intent.admissionFailure ? "RELEASE" : regularDisposition} onValueChange={(value) => setRegularDisposition(value as "SELL" | "RELEASE")}><option value="SELL">فوترة البضاعة مع الكروت الصادرة</option><option value="RELEASE">تحرير حجز البضاعة دون بيع</option></AppSelect></label>
                  <label className="block text-sm">طريقة رد غير الصادر<AppSelect value={refundMethod} onValueChange={(value) => setRefundMethod(value as DigitalRefundMethod)}><option value="CASH">نقداً من خزينة الفرع باعتماد المعالجة</option>{data.intent.paymentMethod === "CARD" && <option value="CARD">إلى البطاقة الأصلية بإثبات نجاح الرد</option>}</AppSelect></label>
                </div>}
                {decision && (
                  <div className="space-y-3">
                    <div>
                      <label className="mb-1 block text-sm font-medium" htmlFor="digital-review-reason">3. نتيجة المطابقة وسبب القرار</label>
                      <Textarea
                        id="digital-review-reason"
                        value={reason}
                        onChange={(event) => setReason(event.target.value)}
                        placeholder="مثال: طابقت تقرير جهاز آسياسيل ليوم العملية ولم أجد رقم العملية…"
                        rows={3}
                      />
                    </div>
                    <label className="flex items-start gap-2 rounded-lg border p-3 text-sm">
                      <input type="checkbox" className="mt-1 size-4" checked={verified} onChange={(event) => setVerified(event.target.checked)} />
                      <span>أؤكد أنني راجعت تقرير جهاز المزوّد ورقم العملية، وأن النتيجة أعلاه مطابقة لما حدث فعلاً.</span>
                    </label>
                    <div className="rounded-lg bg-muted p-3 text-sm">
                      <strong>ما سيحدث بعد الاعتماد:</strong> {decisionCopy(data.intent.paymentMethod)[decision].effect}
                    </div>
                  </div>
                )}

                <OperationTimeline data={data} />
              </>
            )}
            {pending && <OperationTimeline data={data} />}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>إغلاق</Button>
          {data && !pending && data.intent.status !== "WRITEOFF_PENDING" && data.items.length > 0 && data.items.every((it) => it.fulfillmentStatus === "SUCCESS") && !data.intent.admissionFailure && data.intent.shiftStatus === "OPEN" && digitalAccess.can("digitalCards.sales.recover") && (
            <Button variant="secondary" size="sm" disabled={recoverMut.isPending} onClick={() => recoverMut.mutate({ intentId: data.intent.id })}>
              {recoverMut.isPending ? ACTION_LABELS.saving : "تثبيت البيع فورا"}
            </Button>
          )}
          {data && !pending && data.intent.status !== "WRITEOFF_PENDING" && !(data.intent.capturedAttemptId != null || Number(data.intent.hasCapturedPayment) > 0 || data.intent.admissionFailure || data.settlement) && decision === "WRITEOFF_LOSS" && reason.trim().length >= 3 && digitalAccess.can("digitalCards.sales.requestWriteoff") && (
            <Button variant="outline" size="sm" disabled={requestWriteoffMut.isPending} onClick={() => requestWriteoffMut.mutate({ intentId: data.intent.id, reason: reason.trim() })}>
              {requestWriteoffMut.isPending ? ACTION_LABELS.sending : "طلب شطب مباشر"}
            </Button>
          )}
          {data && !pending && data.intent.status !== "WRITEOFF_PENDING" && (
            <Button size="sm" disabled={!digitalAccess.can("digitalCards.sales.requestReviewResolution") || (requestMut.isPending || !decision)} onClick={submitRequest}>
              {requestMut.isPending ? ACTION_LABELS.sending : (me.data?.isOwner ? "اعتماد القرار فورا" : "ارسال لمدير اخر")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function OperationTimeline({ data }: { data: ReviewDetails }) {
  return (
    <div className="space-y-2">
      <p className="text-sm font-semibold">سجل من قام بالإجراءات</p>
      <div className="divide-y rounded-lg border">
        {data.timeline.map((event, index) => (
          <div key={`${event.action}-${index}`} className="grid gap-1 p-3 text-sm sm:grid-cols-[1fr_180px_160px]">
            <span className="font-medium">{AUDIT_ACTION_LABEL[event.action] ?? "تحديث مسجل على العملية"}</span>
            <span className="text-muted-foreground">{event.userName || (event.userId ? `حساب #${event.userId}` : "النظام")}</span>
            <span className="text-muted-foreground" dir="ltr">{fmtDateTime(event.createdAt)}</span>
          </div>
        ))}
        {data.timeline.length === 0 && <p className="p-3 text-sm text-muted-foreground">لا توجد أحداث مسجلة لهذه العملية.</p>}
      </div>
    </div>
  );
}

function PendingResolution({
  data, ownRequest, rejectReason, setRejectReason, approving, rejecting, onApprove, onReject, approveDisabled, refundFields,
}: {
  data: ReviewDetails;
  ownRequest: boolean;
  rejectReason: string;
  setRejectReason: (value: string) => void;
  approving: boolean;
  rejecting: boolean;
  onApprove: () => void;
  onReject: () => void;
  approveDisabled?: boolean;
  refundFields?: ReactNode;
}) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const resolution = data.resolution!;
  const copy = decisionCopy(data.intent.paymentMethod)[resolution.decision as Decision];
  const requestItems = new Map(resolution.items.map((item) => [Number(item.intentItemId), item]));
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-primary/30 bg-primary/5 p-4">
        <div className="flex items-start gap-2">
          <CircleAlert className="mt-0.5 size-5 shrink-0 text-primary" />
          <div>
            <p className="font-semibold">القرار المطلوب: {copy.title}</p>
            <p className="mt-1 text-sm text-muted-foreground">{resolution.reason}</p>
            <p className="mt-2 text-xs text-muted-foreground">
              طلبه {resolution.requestedByName || `حساب #${resolution.requestedBy}`}
              {resolution.requestedByUsername ? <span dir="ltr"> {`@${resolution.requestedByUsername}`}</span> : null}
              {" · "}<span dir="ltr">{fmtDateTime(resolution.requestedAt)}</span>
            </p>
            <p className="mt-2 text-sm"><strong>الأثر عند الاعتماد:</strong> {copy.effect}</p>
          </div>
        </div>
      </div>
      {refundFields}
      <div className="space-y-2">
        {data.items.map((item) => {
          const requested = requestItems.get(Number(item.id));
          return (
            <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
              <div><p className="font-medium">{item.offeringName}</p><p className="text-xs text-muted-foreground">{item.providerName}</p></div>
              <div className="text-end">
                <p className="font-semibold">{requested?.outcome === "ISSUED" ? "صدر الكرت" : "لم يصدر"}</p>
                {requested?.providerReference && <p className="font-mono text-xs" dir="ltr">{requested.providerReference}</p>}
              </div>
            </div>
          );
        })}
      </div>
      {ownRequest ? (
        <div className="rounded-lg border p-3 text-sm text-muted-foreground">أنت طلبت هذا القرار؛ يلزم مدير آخر لاعتماده أو رفضه.</div>
      ) : (
        <div className="space-y-2">
          <Textarea aria-label="سبب رفض قرار المعالجة" value={rejectReason} onChange={(event) => setRejectReason(event.target.value)} placeholder="سبب الرفض عند عدم مطابقة التقرير…" rows={2} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!digitalAccess.can("digitalCards.sales.approveReviewResolution") || approving || rejecting || approveDisabled} onClick={onApprove}>
              <CheckCircle2 className="size-4" /> {approving ? "جارٍ التنفيذ…" : "اعتماد وتنفيذ"}
            </Button>
            <Button size="sm" variant="destructive" disabled={!digitalAccess.can("digitalCards.sales.rejectReviewResolution") || approving || rejecting || !!data.settlement?.refundEvidence} onClick={onReject}>
              {rejecting ? ACTION_LABELS.rejecting : "رفض القرار"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function ResolveVarianceDialog({
  reconciliation, onClose,
}: { reconciliation: Reconciliation | null; onClose: () => void }) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const [reason, setReason] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const statement = digitalAccess.query("digitalCards.wallets.statement", trpc.digitalCards.wallets.statement.useQuery(
    { walletId: reconciliation?.walletId ?? 0 },
    { enabled: digitalAccess.can("digitalCards.wallets.statement") && (reconciliation != null) },
  ));

  useEffect(() => { setReason(""); setRejectReason(""); }, [reconciliation?.id]);

  const matching = useMemo(() => {
    if (!reconciliation) return [];
    const variance = D(reconciliation.variance);
    const direction = variance.gt(0) ? "IN" : "OUT";
    return (statement.data ?? []).filter((transaction) =>
      transaction.type === "ADJUSTMENT"
      && (transaction.status === "PENDING_APPROVAL" || transaction.status === "ACTIVE")
      && transaction.direction === direction
      && D(transaction.amount).eq(variance.abs())
      && new Date(transaction.createdAt).getTime() >= new Date(reconciliation.createdAt).getTime(),
    );
  }, [reconciliation, statement.data]);
  const active = matching.find((transaction) => transaction.status === "ACTIVE");
  const pending = matching.find((transaction) => transaction.status === "PENDING_APPROVAL");
  const ownPending = pending && !me.data?.isOwner && Number(pending.createdBy) === Number(me.data?.id);

  function invalidate() {
    void utils.digitalCards.wallets.statement.invalidate();
    void utils.digitalCards.wallets.reconciliations.invalidate();
    void utils.digitalCards.wallets.list.invalidate();
  }

  const requestMut = trpc.digitalCards.wallets.requestAdjustment.useMutation({
    onSuccess: () => { invalidate(); notify.ok("أُرسل طلب تصحيح الرصيد", "لا يتغير الرصيد حتى يعتمد مدير آخر الطلب."); },
    onError: (error) => notify.err(error),
  });
  const resolveMut = trpc.digitalCards.wallets.resolveVariance.useMutation({
    onSuccess: () => { invalidate(); notify.ok("أُغلقت المعالجة", "الرصيد المصحح مطابق لتقرير جهاز المزوّد."); onClose(); },
    onError: (error) => notify.err(error),
  });
  const approveResolveMut = trpc.digitalCards.wallets.approveAndResolveVariance.useMutation({
    onSuccess: () => { invalidate(); notify.ok("اعتمد التصحيح وأُغلق الفرق", "تم تحديث الرصيد وإغلاق الاختلاف في عملية واحدة."); onClose(); },
    onError: (error) => notify.err(error),
  });
  const rejectMut = trpc.digitalCards.wallets.rejectAdjustment.useMutation({
    onSuccess: () => { invalidate(); notify.ok("رُفض طلب التصحيح", "لم يتغير الرصيد ويمكن إنشاء طلب صحيح جديد."); },
    onError: (error) => notify.err(error),
  });

  function requestCorrection() {
    if (!reconciliation) return;
    if (reason.trim().length < 3) return notify.err("اكتب سبب اختلاف الرصيد بعد مراجعة تقرير الجهاز");
    const variance = D(reconciliation.variance);
    requestMut.mutate({
      walletId: Number(reconciliation.walletId),
      amount: variance.abs().toFixed(2),
      direction: variance.gt(0) ? "IN" : "OUT",
      reason: `تصحيح فرق رصيد ${reconciliation.businessDate}: ${reason.trim()}`,
      clientRequestId: crypto.randomUUID(),
    });
  }

  return (
    <Dialog open={reconciliation != null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>معالجة اختلاف الرصيد — {reconciliation?.walletName}</DialogTitle>
          <DialogDescription>
            النظام يجهز مبلغ واتجاه التصحيح تلقائياً. مدير يطلب التصحيح ومدير آخر يعتمده؛ مالك النظام مستثنى بصفته المرجع النهائي.
          </DialogDescription>
        </DialogHeader>
        {reconciliation && (
          <div className="space-y-4">
            <div className="grid gap-3 rounded-lg border bg-muted/30 p-3 text-sm sm:grid-cols-3">
              <div><span className="text-muted-foreground">في النظام</span><p className="font-bold tabular-nums">{fmtAr(reconciliation.expectedBalance)}</p></div>
              <div><span className="text-muted-foreground">في جهاز المزوّد</span><p className="font-bold tabular-nums">{fmtAr(reconciliation.actualBalance)}</p></div>
              <div><span className="text-muted-foreground">التصحيح المطلوب</span><p className="font-bold tabular-nums text-destructive">{D(reconciliation.variance).gt(0) ? "+" : "−"}{fmtAr(D(reconciliation.variance).abs().toFixed(2))}</p></div>
            </div>

            {statement.isLoading && <LoadingState />}
            {!statement.isLoading && !pending && !active && (
              <>
                <div className="space-y-2">
                  <label className="text-sm font-medium" htmlFor="variance-reason">سبب الاختلاف بعد مراجعة تقرير الجهاز</label>
                  <Textarea id="variance-reason" value={reason} onChange={(event) => setReason(event.target.value)} rows={3} placeholder="مثال: حركة شحن ظهرت في جهاز المزوّد ولم تكن مسجلة في النظام…" />
                  <Button size="sm" disabled={!digitalAccess.can("digitalCards.wallets.requestAdjustment") || (requestMut.isPending)} onClick={requestCorrection}>
                    {requestMut.isPending ? ACTION_LABELS.sending : "إرسال طلب تصحيح"}
                  </Button>
                  <p className="text-xs text-muted-foreground">إرسال الطلب لا يغير الرصيد.</p>
                </div>
                <DismissWalletVarianceSection
                  reconciliationId={Number(reconciliation.id)}
                  businessDate={String(reconciliation.businessDate)}
                  countedBy={reconciliation.countedBy}
                  currentUserId={me.data?.id}
                  isOwner={me.data?.isOwner === true}
                  onDone={() => {
                    invalidate();
                    onClose();
                  }}
                />
              </>
            )}

            {pending && (
              <div className="space-y-3 rounded-lg border border-primary/30 bg-primary/5 p-4 text-sm">
                <p className="font-semibold">يوجد طلب تصحيح مطابق بمبلغ {fmtAr(pending.amount)}</p>
                <p className="text-muted-foreground">{pending.notes}</p>
                {ownPending ? (
                  <p className="font-medium">ينتظر اعتماد مدير آخر؛ لا يمكنك اعتماد طلبك بنفسك.</p>
                ) : (
                  <>
                    <p>سيُحدّث الاعتماد الرصيد ويغلق الاختلاف معاً. إذا لم يطابق التقرير فارفضه.</p>
                    <Textarea aria-label="سبب رفض طلب التصحيح" value={rejectReason} onChange={(event) => setRejectReason(event.target.value)} rows={2} placeholder="سبب الرفض عند الحاجة…" />
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        disabled={!digitalAccess.can("digitalCards.wallets.approveAndResolveVariance") || (approveResolveMut.isPending || rejectMut.isPending)}
                        onClick={() => approveResolveMut.mutate({ reconciliationId: Number(reconciliation.id), adjustmentTransactionId: Number(pending.id) })}
                      >
                        اعتماد التصحيح وإغلاق الفرق
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={!digitalAccess.can("digitalCards.wallets.rejectAdjustment") || (approveResolveMut.isPending || rejectMut.isPending)}
                        onClick={() => {
                          if (rejectReason.trim().length < 3) return notify.err("اكتب سبب رفض طلب التصحيح");
                          rejectMut.mutate({ transactionId: Number(pending.id), reason: rejectReason.trim() });
                        }}
                      >
                        رفض الطلب
                      </Button>
                    </div>
                  </>
                )}
              </div>
            )}

            {active && (
              <div className="space-y-3 rounded-lg border border-primary/30 bg-primary/5 p-4 text-sm">
                <p className="flex items-center gap-2 font-semibold"><CheckCircle2 className="size-4" /> تم اعتماد تصحيح الرصيد</p>
                <p>تحقق النظام من تطابق المبلغ والاتجاه والمحفظة. أغلق المعالجة لربط التصحيح بهذا التقرير.</p>
                <Button
                  size="sm"
                  disabled={!digitalAccess.can("digitalCards.wallets.resolveVariance") || (resolveMut.isPending)}
                  onClick={() => resolveMut.mutate({ reconciliationId: Number(reconciliation.id), adjustmentTransactionId: Number(active.id) })}
                >
                  إغلاق المعالجة
                </Button>
              </div>
            )}
          </div>
        )}
        <DialogFooter><Button variant="outline" size="sm" onClick={onClose}>إغلاق</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
