import { confirm } from "@/lib/confirm";
import { ErrorState } from "@/components/PageState";
import { Building2, FileText, Phone, Printer, RefreshCw, Send } from "lucide-react";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printDoc } from "@/lib/printing/print";
import { printedItemSummary } from "@/lib/printing/printedItemSummary";
import { useState } from "react";
import { Link, useLocation } from "wouter";

import { PageHeader } from "@/components/PageHeader";
import { OrderCustomizationAssets } from "@/components/store-admin/OrderCustomizationAssets";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  STORE_QUOTE_REQUEST_STATUS_LABELS,
  STORE_QUOTE_REQUEST_TYPE_LABELS,
} from "@shared/terms";
import { formatQuantity } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

type Status = "PENDING" | "CONTACTED" | "QUOTED" | "CLOSED" | "CANCELLED";
type ManualStatus = Exclude<Status, "QUOTED">;

const STATUS_LABEL: Record<Status, string> = STORE_QUOTE_REQUEST_STATUS_LABELS;
const TYPE_LABEL: Record<string, string> = STORE_QUOTE_REQUEST_TYPE_LABELS;
const NEXT_STATUS: Partial<Record<Status, ManualStatus>> = {
  PENDING: "CONTACTED",
  CONTACTED: "CLOSED",
  QUOTED: "CLOSED",
};

export default function StoreQuoteRequests() {
  const [, setLocation] = useLocation();
  const [status, setStatus] = useState<Status | "ALL">("PENDING");
  const [noteDrafts, setNoteDrafts] = useState<Record<number, string>>({});
  const utils = trpc.useUtils();
  const requests = trpc.storeAdmin.quoteRequests.list.useQuery(
    status === "ALL" ? undefined : { status },
  );
  const update = trpc.storeAdmin.quoteRequests.setStatus.useMutation({
    onSuccess: async (_res, vars) => {
      setNoteDrafts((prev) => {
        if (!(vars.requestId in prev)) return prev;
        const next = { ...prev };
        delete next[vars.requestId];
        return next;
      });
      await utils.storeAdmin.quoteRequests.list.invalidate();
      notify.ok("تم تحديث متابعة طلب عرض السعر");
    },
    onError: (error) => notify.err(error),
  });

  return (
    <div className="mx-auto max-w-6xl space-y-4 pb-8">
      <PageHeader
        title="طلبات عروض الأسعار"
        description="مسار العمل: استفسار العميل ← مراجعة الموظف ← عرض رسمي ← قبول أو إعادة تسعير."
        icon={<FileText aria-hidden className="size-5" />}
      />
      <div className="flex flex-wrap gap-2">
        {(["PENDING", "CONTACTED", "QUOTED", "CLOSED", "CANCELLED", "ALL"] as const).map((value) => (
          <Button key={value} onClick={() => setStatus(value)} size="sm" variant={status === value ? "default" : "outline"}>
            {value === "ALL" ? "الكل" : STATUS_LABEL[value]}
          </Button>
        ))}
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base"><Building2 className="size-4" />طلبات العملاء</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {requests.isLoading && <div className="py-10 text-center text-sm text-muted-foreground">{ACTION_LABELS.loading}</div>}
          {requests.isError && <ErrorState message={requests.error.message} onRetry={() => void requests.refetch()} />}
          {(requests.data ?? []).map((request) => {
            const next = NEXT_STATUS[request.status as Status];
            return (
              <Card key={request.id} className="gap-0 py-0 shadow-none">
                <CardContent className="p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2"><span className="font-bold tracking-wider" dir="ltr">{request.requestNumber}</span><Badge>{TYPE_LABEL[request.requestType] ?? request.requestType}</Badge></div>
                    <div className="mt-1 text-xs text-muted-foreground">{request.customerName ?? "عميل"}{request.companyName ? ` · ${request.companyName}` : ""}{request.governorate ? ` · ${request.governorate}` : ""}</div>
                  </div>
                  <Badge variant="outline">{STATUS_LABEL[request.status as Status]}</Badge>
                </div>
                {request.customerPhone && <div className="mt-3 flex items-center gap-1.5 text-sm"><Phone className="size-4 text-muted-foreground" /><span dir="ltr">{request.customerPhone}</span><span className="text-xs text-muted-foreground">({request.contactPreference === "WHATSAPP" ? "واتساب" : "اتصال"})</span></div>}
                <p className="mt-3 whitespace-pre-wrap text-sm leading-6 text-foreground/85">{request.customerNote}</p>
                <div className="mt-3 rounded-lg bg-muted/40 p-3 text-sm">
                  {request.items.map((item, index) => <div key={`${item.productName}-${index}`} className="py-0.5">{item.productName}{item.variantLabel ? ` — ${item.variantLabel}` : ""} · {formatQuantity(item.quantity)} {item.unitName}</div>)}
                </div>
                {request.customizationAttachments && request.customizationAttachments.length > 0 && (
                  <div className="mt-3 space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
                    <div className="text-xs font-bold text-foreground">مرفقات التصميم والتخصيص</div>
                    {request.customizationAttachments.map((att, attIdx) => (
                      <div key={`${att.productUnitId}-${attIdx}`} className="space-y-1 text-xs">
                        <div className="font-medium text-foreground">
                          {att.productName}
                          {att.variantLabel ? ` — ${att.variantLabel}` : ""} · {formatQuantity(att.quantity)} {att.unitName}
                          {att.summary ? ` (${att.summary})` : ""}
                        </div>
                        <OrderCustomizationAssets
                          previewAssetUrl={att.previewAssetUrl}
                          logoAssetUrl={att.logoAssetUrl}
                          productName={att.productName}
                          compact
                        />
                      </div>
                    ))}
                  </div>
                )}
                {request.status === "QUOTED" && (
                  <p className="mt-3 rounded-lg border border-border/70 bg-muted/30 p-3 text-xs leading-5 text-muted-foreground">
                    العرض الرسمي هو مسار قبول العميل أو طلب إعادة التسعير. عند القبول يعيد النظام التحقق من السعر والتوفر التشغيلي (المتاح للتجهيز)؛ إذا تغيّرا يعود العرض لمراجعة الموظف وإعادة التسعير، ولا ينشئ القبول فاتورة أو طلب بيع.
                  </p>
                )}
                <div className="mt-3 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">ملاحظة المتابعة الداخلية (للفريق)</span>
                    {noteDrafts[request.id] !== undefined && noteDrafts[request.id].trim() !== (request.staffNote ?? "").trim() && (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="h-7 px-2.5 text-xs"
                        disabled={update.isPending}
                        onClick={() =>
                          update.mutate({
                            requestId: request.id,
                            status: request.status as Status,
                            staffNote: noteDrafts[request.id].trim() || null,
                          })
                        }
                      >
                        حفظ الملاحظة
                      </Button>
                    )}
                  </div>
                  <Textarea
                    rows={2}
                    maxLength={2000}
                    value={noteDrafts[request.id] ?? request.staffNote ?? ""}
                    onChange={(e) =>
                      setNoteDrafts((prev) => ({ ...prev, [request.id]: e.target.value }))
                    }
                    placeholder="دون ملاحظات المتابعة او التسعير الداخلي..."
                    aria-label={`ملاحظة المتابعة للطلب ${request.requestNumber}`}
                  />
                </div>
                <div className="mt-4 flex flex-wrap justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      printReportDoc({
                        title: "طلب عرض سعر (المتجر الإلكتروني)",
                        docNum: request.requestNumber,
                        meta: [
                          {
                            title: "بيانات العميل",
                            variant: "green",
                            fields: [
                              { label: "الاسم", value: request.customerName ?? "عميل" },
                              ...(request.companyName ? [{ label: "الجهة / الشركة", value: request.companyName }] : []),
                              ...(request.customerPhone ? [{ label: "الهاتف", value: request.customerPhone }] : []),
                              ...(request.governorate ? [{ label: "المحافظة", value: request.governorate }] : []),
                            ],
                          },
                          {
                            title: "تفاصيل الطلب",
                            variant: "gray",
                            fields: [
                              { label: "نوع الطلب", value: TYPE_LABEL[request.requestType] ?? request.requestType },
                              { label: "الحالة", value: STATUS_LABEL[request.status as Status] },
                              { label: "تفضيل التواصل", value: request.contactPreference === "WHATSAPP" ? "واتساب" : "اتصال" },
                            ],
                          },
                        ],
                        note: request.customerNote || undefined,
                        columns: [
                          { key: "product", label: "الصنف" },
                          { key: "qty", label: "الكمية", align: "center" },
                          { key: "unit", label: "الوحدة", align: "center" },
                        ],
                        rows: request.items.map((item) => ({
                          product: `${item.productName}${item.variantLabel ? ` — ${item.variantLabel}` : ""}`,
                          qty: formatQuantity(item.quantity),
                          unit: item.unitName,
                        })),
                        signatures: [{ label: "مسؤول التسعير" }, { label: "الورشة / التقدير" }],
                      });
                    }}
                  >
                    <Printer aria-hidden className="size-4" /> طباعة A4
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      void printDoc({
                        kind: "receipt",
                        title: "طلب عرض سعر",
                        subtitle: request.requestNumber,
                        meta: [
                          `العميل: ${request.customerName ?? "عميل"}`,
                          ...(request.customerPhone ? [`الهاتف: ${request.customerPhone}`] : []),
                          `النوع: ${TYPE_LABEL[request.requestType] ?? request.requestType}`,
                          `الحالة: ${STATUS_LABEL[request.status as Status]}`,
                        ],
                        columns: ["الصنف", "الكمية"],
                        rows: request.items.map((item) => [
                          `${item.productName}${item.variantLabel ? ` — ${item.variantLabel}` : ""}`,
                          `${formatQuantity(item.quantity)} ${item.unitName}`,
                        ]),
                        totals: [{ label: "ملخص الأصناف", value: printedItemSummary(request.items.map((it) => ({ quantity: it.quantity, unitName: it.unitName }))) }],
                        footer: request.customerNote || "طلب عرض سعر داخلي للمراجعة والتسعير",
                      }).then((res) => {
                        if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
                      });
                    }}
                  >
                    <Printer aria-hidden className="size-4" /> 80مم
                  </Button>
                  {request.status === "CONTACTED" && !request.officialQuotationId && (
                    <Button asChild size="sm">
                      <Link href={`/quotations/new?storeQuoteRequestId=${request.id}`}>
                        <FileText className="size-4" />انشاء عرض رسمي
                      </Link>
                    </Button>
                  )}
                  {(request.status === "QUOTED" || request.status === "CONTACTED") &&
                    request.officialQuotationId &&
                    request.officialQuotationStatus !== "CONVERTED" && (
                    <Button
                      size="sm"
                      disabled={update.isPending}
                      onClick={async () => {
                        const targetUrl = `/quotations/new?storeQuoteRequestId=${request.id}`;
                        const hasActiveOfficialQuote =
                          request.status === "QUOTED" &&
                          request.officialQuotationStatus !== "EXPIRED" &&
                          request.officialQuotationStatus !== "REJECTED";
                        if (hasActiveOfficialQuote) {
                          const hasDraft = noteDrafts[request.id] !== undefined;
                          try {
                            await update.mutateAsync({
                              requestId: request.id,
                              status: "CONTACTED",
                              ...(hasDraft
                                ? { staffNote: noteDrafts[request.id].trim() || null }
                                : {}),
                            });
                          } catch {
                            return;
                          }
                        }
                        setLocation(targetUrl);
                      }}
                    >
                      <RefreshCw className="size-4" />اعادة تسعير
                    </Button>
                  )}
                  {request.officialQuotationId && request.officialQuoteNumber && (
                    <Button asChild size="sm" variant="outline">
                      <Link href={`/quotations/${request.officialQuotationId}`}>
                        فتح العرض {request.officialQuoteNumber}
                      </Link>
                    </Button>
                  )}
                  {["PENDING", "CONTACTED", "QUOTED"].includes(request.status) && <Button size="sm"
                    variant="outline" disabled={update.isPending} onClick={async () => {
                    if (await confirm({ title: "الغاء طلب عرض السعر", description: request.requestNumber, variant: "danger", confirmText: "تاكيد الالغاء" })) {
                      const hasDraft = noteDrafts[request.id] !== undefined;
                      update.mutate({
                        requestId: request.id,
                        status: "CANCELLED",
                        ...(hasDraft ? { staffNote: noteDrafts[request.id].trim() || null } : {}),
                      });
                    }
                  }}>الغاء الطلب</Button>}
                  {next && <Button disabled={update.isPending} onClick={() => {
                    const hasDraft = noteDrafts[request.id] !== undefined;
                    update.mutate({
                      requestId: request.id,
                      status: next,
                      ...(hasDraft ? { staffNote: noteDrafts[request.id].trim() || null } : {}),
                    });
                  }} size="sm"><Send className="size-4" />{next === "CONTACTED" ? "تسجيل التواصل" : "اغلاق الطلب"}</Button>}
                </div>
                </CardContent>
              </Card>
            );
          })}
          {!requests.isLoading && !requests.isError && !requests.data?.length && <div className="py-12 text-center text-sm text-muted-foreground"><FileText className="mx-auto mb-2 size-6" />لا توجد طلبات في هذه الحالة حالياً.</div>}
        </CardContent>
      </Card>
    </div>
  );
}
