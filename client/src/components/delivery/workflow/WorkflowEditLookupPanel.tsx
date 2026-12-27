import type { RefObject } from "react";
import { AlertTriangle, FilePenLine, FileText, ScanLine } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { WorkflowPrintActions } from "@/components/delivery/workflow/WorkflowPrintActions";
import {
  WorkflowInquirySummaryCard,
  parcelStatusLabel,
} from "@/components/delivery/workflow/WorkflowInquirySummaryCard";
import { WorkflowResetButton } from "@/components/delivery/workflow/workflowScanReset";
import { workflowSourceBarcode } from "@/components/delivery/workflow/navigation";
import { fmtDateTime } from "@/lib/date";
import { fmt } from "@/lib/money";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import type { WorkflowScanPreview } from "@shared/deliveryWorkflow";
import { invoiceStatusBadgeVariant, invoiceStatusLabel } from "@shared/invoiceStatus";

export interface WorkflowEditLookupScanned {
  id: number;
  invoiceNumber: string;
  status: string;
  invoiceDate: string | Date;
  updatedAt: string | Date;
  customerName: string | null;
  customerPhone: string | null;
  total: string;
  paidAmount: string;
  paymentMethod: string | null;
  itemCount: number;
  salespersonName: string | null;
  shiftType: string | null;
  consignmentNumber: string | null;
  consignmentStatus: string | null;
  canCorrect: boolean;
}

export interface WorkflowEditLookupPanelProps {
  branchId: number | null | undefined;
  editRef: RefObject<HTMLInputElement | null>;
  editBarcodeInput: string;
  setEditBarcodeInput: (v: string) => void;
  editInvoiceNumber: string | null;
  editScanned: WorkflowEditLookupScanned | null;
  editPreviewError: { message: string } | null | undefined;
  editPreviewFetching: boolean;
  editWorkflowFetching: boolean;
  editWorkflowError: unknown;
  editScanContext: WorkflowScanPreview | null;
  currentEditContext: WorkflowScanPreview | null;
  editBlockReason: string | null | undefined;
  resetBlocked: boolean;
  clearLookup: () => void;
  lookupInvoiceForEdit: (raw: string) => Promise<void> | void;
  onReviewCancelAssignment: (rawBarcode: string) => void;
  onOpenAftercare: (opts: { caseId?: number }) => void;
  onStartEdit: (invoiceId: number) => void;
}

export function WorkflowEditLookupPanel(props: WorkflowEditLookupPanelProps) {
  const {
    branchId,
    editRef,
    editBarcodeInput,
    setEditBarcodeInput,
    editInvoiceNumber,
    editScanned,
    editPreviewError,
    editPreviewFetching,
    editWorkflowFetching,
    editWorkflowError,
    editScanContext,
    currentEditContext,
    editBlockReason,
    resetBlocked,
    clearLookup,
    lookupInvoiceForEdit,
    onReviewCancelAssignment,
    onOpenAftercare,
    onStartEdit,
  } = props;

  return (
    <div className="mx-auto max-w-7xl space-y-3">
      {!editInvoiceNumber && (
        <div className="mx-auto max-w-3xl rounded-2xl border-2 border-dashed border-primary/40 bg-primary/5 p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ScanLine aria-hidden className="size-6 text-primary/70" />
              <div>
                <p className="text-base font-extrabold text-primary">
                  امسح باركود الفاتورة للتعديل
                </p>
                <p className="text-xs text-muted-foreground">
                  أو أدخل رقم الفاتورة يدوياً
                </p>
              </div>
            </div>
            <WorkflowResetButton onReset={clearLookup} disabled={resetBlocked} />
          </div>
          <div className="flex gap-2">
            <UnifiedSearchInput
              ref={editRef}
              value={editBarcodeInput}
              onChange={setEditBarcodeInput}
              onScan={(code: string) => void lookupInvoiceForEdit(code)}
              onSubmit={(val: string) => {
                if (val.trim()) void lookupInvoiceForEdit(val.trim());
              }}
              aria-label="امسح أو أدخل رقم الفاتورة للتعديل"
              placeholder="امسح أو أدخل رقم الفاتورة"
              className="flex-1"
              inputClassName="text-center font-mono font-bold placeholder:font-sans placeholder:font-normal"
              dir="ltr"
              barcode={true}
            />
            <Button
              variant="outline"
              onClick={() => void lookupInvoiceForEdit(editBarcodeInput.trim())}
              disabled={!editBarcodeInput.trim()}
            >
              بحث
            </Button>
          </div>
        </div>
      )}

      {editInvoiceNumber && (!editScanned || editPreviewError) && (
        <Card className="space-y-3 p-4" role="status">
          <p className="text-sm">
            {editPreviewError?.message ??
              (editPreviewFetching
                ? "جارٍ تحميل الفاتورة الحالية…"
                : "الفاتورة غير متاحة حالياً. أعد مسحها للتحقق من حالتها.")}
          </p>
          <Button variant="outline" disabled={resetBlocked} onClick={clearLookup}>
            مسح فاتورة أخرى
          </Button>
        </Card>
      )}

      {editScanned && !editPreviewError && (
        <div className="grid grid-cols-1 items-start gap-3 xl:grid-cols-[minmax(360px,1fr)_minmax(380px,1fr)]">
          <div className="space-y-3">
            <Card className="overflow-hidden gap-0 py-0 shadow-sm">
              <div className="flex items-start justify-between border-b bg-muted/30 p-3.5">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <FileText aria-hidden className="size-5 text-primary" />
                    <span className="text-lg font-extrabold">
                      فاتورة #{editScanned.invoiceNumber}
                    </span>
                    <Badge
                      variant={invoiceStatusBadgeVariant(editScanned.status)}
                      className="font-bold"
                    >
                      {invoiceStatusLabel(editScanned.status)}
                    </Badge>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    أُنشئت {fmtDateTime(editScanned.invoiceDate)} · آخر تحديث{" "}
                    {fmtDateTime(editScanned.updatedAt)}
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <WorkflowResetButton onReset={clearLookup} disabled={resetBlocked} />
                </div>
              </div>
              <div className="space-y-3 p-3.5">
                {currentEditContext && (
                  <WorkflowInquirySummaryCard
                    preview={currentEditContext}
                    compact
                    printActions={
                      branchId ? (
                        <WorkflowPrintActions
                          branchId={branchId}
                          invoiceIds={[editScanned.id]}
                          preview={editScanContext ?? undefined}
                          mode="edit"
                        />
                      ) : undefined
                    }
                  />
                )}
                {!currentEditContext && branchId && (
                  <WorkflowPrintActions
                    branchId={branchId}
                    invoiceIds={[editScanned.id]}
                    preview={editScanContext ?? undefined}
                    mode="edit"
                  />
                )}
                <div className="grid overflow-hidden rounded-md border bg-background sm:grid-cols-2">
                  <div className="border-b p-2.5 sm:border-e">
                    <p className="text-xs text-muted-foreground">العميل</p>
                    <p className="font-bold">{editScanned.customerName ?? "زبون نقدي"}</p>
                    {editScanned.customerPhone && (
                      <p className="text-xs text-muted-foreground" dir="ltr">
                        {editScanned.customerPhone}
                      </p>
                    )}
                  </div>
                  <div className="border-b p-2.5">
                    <p className="text-xs text-muted-foreground">الفاتورة والدفع</p>
                    <p className="font-bold">
                      {fmt(editScanned.total)} د.ع · مدفوع {fmt(editScanned.paidAmount)} د.ع
                    </p>
                    <p className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                      {editScanned.paymentMethod === "CARD" && <CardBrandLogos size="xs" />}
                      <span>
                        {paymentMethodLabel(editScanned.paymentMethod)} · {editScanned.itemCount} صنف/خدمة
                      </span>
                    </p>
                  </div>
                  <div className="border-b p-2.5 sm:border-b-0 sm:border-e">
                    <p className="text-xs text-muted-foreground">أنشأها</p>
                    <p className="font-bold">{editScanned.salespersonName ?? "غير موثق"}</p>
                    <p className="text-xs text-muted-foreground">
                      {editScanned.shiftType === "RECEPTION" ? "نقطة الاستقبال" : "نقطة البيع"}
                    </p>
                  </div>
                  <div className="p-2.5">
                    <p className="text-xs text-muted-foreground">التوصيل</p>
                    <p className="font-bold">{editScanned.consignmentNumber ?? "غير مسندة"}</p>
                    <p className="text-xs text-muted-foreground">
                      {parcelStatusLabel(editScanned.consignmentStatus)}
                    </p>
                    {currentEditContext?.money?.sourceCodAmount != null &&
                      currentEditContext.money.sourceCodAmount !== currentEditContext.money.codAmount && (
                        <p className="mt-1 text-xs font-semibold text-primary">
                          متبقي هذه الفاتورة: {fmt(currentEditContext.money.sourceCodAmount)} د.ع
                          {" · "}إجمالي الشحنة: {fmt(currentEditContext.money.codAmount)} د.ع
                        </p>
                      )}
                  </div>
                </div>
              </div>
            </Card>
          </div>
          <Card className="space-y-3 p-4 shadow-sm">
            {(currentEditContext?.group?.members ?? []).filter((member) => member.invoiceId != null).length > 1 && (
              <div className="rounded-lg border bg-muted/20 p-3 space-y-2">
                <p className="text-xs font-bold text-muted-foreground">
                  شحنة متعددة الفواتير: اختر الفاتورة المراد تصحيحها:
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {(currentEditContext?.group?.members ?? [])
                    .filter((member) => member.invoiceId != null)
                    .map((member) => {
                      const selected = member.invoiceId === editScanned.id;
                      return (
                        <Button
                          key={member.consignmentId}
                          type="button"
                          size="sm"
                          variant={selected ? "default" : "outline"}
                          className="h-7 px-2 font-mono text-xs"
                          dir="ltr"
                          onClick={() => {
                            if (!selected && member.invoiceNumber)
                              void lookupInvoiceForEdit(`INV-${member.invoiceNumber}`);
                          }}
                        >
                          INV-{member.invoiceNumber} ({fmt(member.codAmount)} د.ع)
                        </Button>
                      );
                    })}
                </div>
              </div>
            )}

            {editBlockReason && (
              <div className="flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm">
                <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
                <div>
                  <p className="font-extrabold text-destructive">لا يمكن بدء التعديل الآن</p>
                  <p className="text-muted-foreground">{editBlockReason}</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {currentEditContext?.relations.consignmentId && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          onReviewCancelAssignment(workflowSourceBarcode(currentEditContext.source))
                        }
                      >
                        مراجعة الإسناد والعهدة
                      </Button>
                    )}
                    {currentEditContext?.relations.aftercareCaseId && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          onOpenAftercare({ caseId: currentEditContext.relations.aftercareCaseId })
                        }
                      >
                        فتح المعالجة المرتبطة
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            )}

            <Button
              className="w-full py-6 text-base font-extrabold"
              disabled={
                !editScanned.canCorrect ||
                !!editBlockReason ||
                editPreviewFetching ||
                editWorkflowFetching ||
                !!editWorkflowError
              }
              onClick={() => onStartEdit(editScanned.id)}
            >
              <FilePenLine aria-hidden className="size-5" />
              تعديل الفاتورة
            </Button>
            <p className="text-center text-xs text-muted-foreground">
              يفتح محرر الفاتورة الحالية. عند عدم وجود مبلغ مقبوض لا يوجد استرداد مالي؛ يحدد الخادم مسار الحفظ حسب حالة الفاتورة.
            </p>
          </Card>
        </div>
      )}
    </div>
  );
}
