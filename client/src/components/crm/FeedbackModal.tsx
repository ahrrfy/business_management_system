import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
/**
 * نموذج تسجيل تقييم الرضا والشكاوى التشغيلية (Feedback & Quality Complaint Modal).
 * يدعم تسجيل التقييم (1 إلى 5 نجوم) وتصنيف محطة الخلل ودورة حياة المعالجة.
 *
 * صفر إيموجي — يعتمد أيقونات lucide-react حصراً (حارس check:emoji).
 */

import { useState, useEffect } from "react";
import {
  Star,
  MessageSquarePlus,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  User,
} from "lucide-react";
import { CustomerSearchPicker } from "@/components/crm/CustomerSearchPicker";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { AppSelect } from "@/components/ui/AppSelect";
import { trpc } from "@/lib/trpc";
import { notify } from "@/lib/notify";

export interface FeedbackModalProps {
  isOpen?: boolean;
  open?: boolean;
  onClose: () => void;
  customerId?: number | null;
  customerName?: string;
  customerPhone?: string | null;
  workOrderId?: number | null;
  workOrderNumber?: string | null;
  invoiceId?: number | null;
  existingFeedback?: {
    id: number;
    rating: number;
    category: string;
    comment?: string | null;
    issueStatus: "NEW" | "IN_PROGRESS" | "RESOLVED" | "CLOSED";
    rootCauseStation?: string | null;
    resolutionAction?: string | null;
  } | null;
  onSuccess?: () => void;
}

import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_CATEGORY_LABELS,
  ROOT_CAUSE_STATIONS,
  ROOT_CAUSE_STATION_LABELS,
  ISSUE_STATUSES,
  ISSUE_STATUS_LABELS,
  type FeedbackCategory,
  type RootCauseStation,
  type IssueStatus,
} from "@shared/customerFeedback";

const CATEGORY_OPTIONS = FEEDBACK_CATEGORIES.map((cat) => ({
  value: cat,
  label: FEEDBACK_CATEGORY_LABELS[cat],
}));

const STATION_OPTIONS = ROOT_CAUSE_STATIONS.map((station) => ({
  value: station,
  label: ROOT_CAUSE_STATION_LABELS[station],
}));

const STATUS_OPTIONS = ISSUE_STATUSES.map((status) => ({
  value: status,
  label: ISSUE_STATUS_LABELS[status],
}));

export function FeedbackModal({
  isOpen,
  open,
  onClose,
  customerId,
  customerName,
  workOrderId,
  workOrderNumber,
  invoiceId,
  existingFeedback,
  onSuccess,
}: FeedbackModalProps) {
  const modalOpen = open ?? isOpen ?? false;
  const { can } = useCatalogPeopleOperationAccess();
  const canSubmit = can(existingFeedback ? "customers.updateFeedbackStatus" : "customers.createFeedback");
  const [rating, setRating] = useState<number>(5);
  const [category, setCategory] = useState<string>("GENERAL");
  const [rootCauseStation, setRootCauseStation] = useState<string>("PRINTING");
  const [comment, setComment] = useState<string>("");
  const [issueStatus, setIssueStatus] = useState<
    "NEW" | "IN_PROGRESS" | "RESOLVED" | "CLOSED"
  >("NEW");
  const [resolutionAction, setResolutionAction] = useState<string>("");
  const [pickedCustomer, setPickedCustomer] = useState<{
    id: number;
    name: string;
  } | null>(null);

  const effectiveCustomerId =
    customerId && customerId > 0 ? customerId : pickedCustomer?.id ?? null;
  const effectiveCustomerName =
    customerId && customerId > 0
      ? customerName || `زبون #${customerId}`
      : pickedCustomer?.name || "اختر الزبون";

  const utils = trpc.useUtils();

  useEffect(() => {
    if (!modalOpen) {
      setPickedCustomer(null);
    }
    if (existingFeedback) {
      setRating(existingFeedback.rating);
      setCategory(existingFeedback.category);
      setComment(existingFeedback.comment || "");
      setIssueStatus(existingFeedback.issueStatus);
      setRootCauseStation(existingFeedback.rootCauseStation || "PRINTING");
      setResolutionAction(existingFeedback.resolutionAction || "");
    } else {
      setRating(workOrderId ? 2 : 5);
      setCategory(workOrderId ? "COLOR_QUALITY" : "GENERAL");
      setComment("");
      setIssueStatus("NEW");
      setRootCauseStation("PRINTING");
      setResolutionAction("");
    }
  }, [existingFeedback, modalOpen, workOrderId]);

  const createMutation = trpc.customers.createFeedback.useMutation({
    onSuccess: () => {
      notify.ok("تم تسجيل التقييم والملاحظة بنجاح");
      if (effectiveCustomerId) {
        utils.customers.dossier360.invalidate({ customerId: effectiveCustomerId });
      }
      utils.customers.feedbackList.invalidate();
      onSuccess?.();
      onClose();
    },
    onError: (err) => {
      notify.err(err.message || "تعذر تسجيل التقييم");
    },
  });

  const updateMutation = trpc.customers.updateFeedbackStatus.useMutation({
    onSuccess: () => {
      notify.ok("تم تحديث حالة الشكوى بنجاح");
      if (effectiveCustomerId) {
        utils.customers.dossier360.invalidate({ customerId: effectiveCustomerId });
      }
      utils.customers.feedbackList.invalidate();
      onSuccess?.();
      onClose();
    },
    onError: (err) => {
      notify.err(err.message || "تعذر تحديث حالة الشكوى");
    },
  });

  const handleSubmit = () => {
    if (!canSubmit) return;
    if (!effectiveCustomerId || effectiveCustomerId <= 0) {
      notify.warn("يرجى اختيار الزبون اولا قبل حفظ التقييم او الشكوى");
      return;
    }
    if (existingFeedback) {
      updateMutation.mutate({
        feedbackId: existingFeedback.id,
        customerId: effectiveCustomerId,
        issueStatus,
        resolutionAction: resolutionAction.trim() || undefined,
        rootCauseStation: rootCauseStation || undefined,
      });
    } else {
      createMutation.mutate({
        customerId: effectiveCustomerId,
        rating,
        category,
        comment: comment.trim() || undefined,
        rootCauseStation:
          rating <= 3 || !!workOrderId ? rootCauseStation : undefined,
        workOrderId: workOrderId || undefined,
        invoiceId: invoiceId || undefined,
      });
    }
  };

  const isPending = createMutation.isPending || updateMutation.isPending;

  return (
    <Dialog open={modalOpen} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-md" dir="rtl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-bold">
            <MessageSquarePlus
              aria-hidden="true"
              className="size-5 text-primary"
            />
            <span>
              {existingFeedback
                ? "متابعة وتحديث حالة الشكوى"
                : workOrderId
                  ? `تسجيل شكوى على أمر الشغل #${workOrderNumber || workOrderId}`
                  : `تقييم تجربة العميل: ${effectiveCustomerName}`}
            </span>
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {existingFeedback
              ? "تحديث إجراء المعالجة ومحطة الخلل وحل الشكوى"
              : workOrderId
                ? `توثيق الملاحظة أو الخلل ومحطة الإنتاج المتسببة للزبون: ${effectiveCustomerName}`
                : "تسجيل تقييم الجودة والتغذية العكسية لتحسين جودة الطباعة والخدمة"}
          </DialogDescription>
        </DialogHeader>

        {workOrderId && !existingFeedback && (
          <div className="flex items-center gap-1.5 p-2 rounded-md bg-destructive/10 border border-destructive/30 text-destructive text-xs">
            <AlertCircle
              aria-hidden="true"
              className="size-4 shrink-0 text-destructive"
            />
            <span>
              شكوى وملاحظة جودة مرتبطة بأمر الشغل:{" "}
              <strong className="font-mono font-bold">
                #{workOrderNumber || workOrderId}
              </strong>
            </span>
          </div>
        )}

        <div className="space-y-4 py-2 text-xs">
          {!existingFeedback && (!customerId || customerId <= 0) && (
            <div className="space-y-1.5">
              <Label className="text-xs font-semibold">
                الزبون صاحب التقييم او الشكوى:
              </Label>
              {pickedCustomer ? (
                <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2">
                  <div className="flex items-center gap-2 truncate">
                    <User aria-hidden="true" className="size-4 text-primary shrink-0" />
                    <span className="font-semibold truncate">{pickedCustomer.name}</span>
                    <span className="text-muted-foreground font-mono" dir="ltr">#{pickedCustomer.id}</span>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => setPickedCustomer(null)}
                  >
                    تغيير
                  </Button>
                </div>
              ) : (
                <CustomerSearchPicker
                  placeholder="ابحث عن الزبون بالاسم او الهاتف لاختياره..."
                  onSelectCustomer={(id, c) =>
                    setPickedCustomer({ id, name: c?.name || `زبون #${id}` })
                  }
                />
              )}
            </div>
          )}

          {/* مقياس التقييم بالنجوم */}
          <div className="space-y-1.5">
            <Label className="text-xs font-semibold">
              مستوى رضا العميل (1 إلى 5 نجوم):
            </Label>
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1 bg-muted/40 p-2 rounded-lg border">
                {[1, 2, 3, 4, 5].map((star) => (
                  <button
                    key={star}
                    type="button"
                    disabled={!!existingFeedback}
                    aria-label={`تقييم ${star} من 5 نجوم`}
                    aria-pressed={rating === star}
                    onClick={() => setRating(star)}
                    className="rounded-md p-1 hover:scale-110 transition-transform outline-none focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] disabled:cursor-not-allowed"
                    title={`${star} نجوم`}
                  >
                    <Star
                      aria-hidden="true"
                      className={`size-6 ${
                        star <= rating
                          ? "fill-[var(--sem-warn)] text-[var(--sem-warn)]"
                          : "text-muted-foreground/55"
                      }`}
                    />
                  </button>
                ))}
              </div>
              <span className="text-xs font-semibold text-foreground/80">
                {rating === 5 && "ممتاز جداً راضٍ بالكامل"}
                {rating === 4 && "جيد جداً تجربة إيجابية"}
                {rating === 3 && "متوسط مع ملاحظات"}
                {rating === 2 && "غير راضٍ يوجد عتب"}
                {rating === 1 && "استياء شديد شكوى عاجلة"}
              </span>
            </div>
          </div>

          {/* تصنيف المشكلة */}
          <div className="space-y-1.5">
            <Label className="text-xs font-semibold">
              تصنيف التقييم أو الملاحظة:
            </Label>
            <AppSelect
              aria-label="تصنيف التقييم أو الملاحظة"
              value={category}
              onValueChange={(val: string) => setCategory(val)}
            >
              {CATEGORY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </AppSelect>
          </div>

          {/* محطة الخلل (تظهر عند التقييم المتوسط أو المنخفض أو وجود شكوى أو أمر شغل) */}
          {(rating <= 3 || !!workOrderId || existingFeedback) && (
            <div className="space-y-1.5">
              <Label className="text-xs font-semibold text-destructive flex items-center gap-1">
                <AlertCircle aria-hidden="true" className="size-3.5" />
                <span>محطة العمل المتسببة بالعتب / الشكوى:</span>
              </Label>
              <AppSelect
                aria-label="محطة العمل المتسببة بالعتب أو الشكوى"
                value={rootCauseStation}
                onValueChange={(val: string) => setRootCauseStation(val)}
              >
                {STATION_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </AppSelect>
            </div>
          )}

          {/* نص الملاحظة أو الشكوى */}
          {!existingFeedback && (
            <div className="space-y-1.5">
              <Label htmlFor="comment-text" className="text-xs font-semibold">
                تفاصيل ملاحظة الزبون:
              </Label>
              <Textarea
                id="comment-text"
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder="أدخل نص الملاحظة أو العتب من الزبون..."
                rows={3}
                className="text-xs resize-none"
              />
            </div>
          )}

          {/* دورة حياة معالجة الشكوى (عند تعديل شكوى موجودة) */}
          {existingFeedback && (
            <div className="space-y-3 p-3 rounded-lg border bg-[var(--sem-warn-bg)]/40 border-[var(--sem-warn)]/40">
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold">
                  حالة معالجة الشكوى:
                </Label>
                <AppSelect
                  aria-label="حالة معالجة الشكوى"
                  value={issueStatus}
                  onValueChange={(val: string) =>
                    setIssueStatus(
                      val as "NEW" | "IN_PROGRESS" | "RESOLVED" | "CLOSED",
                    )
                  }
                >
                  {STATUS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </AppSelect>
              </div>

              <div className="space-y-1.5">
                <Label
                  htmlFor="resolution-action"
                  className="text-xs font-semibold"
                >
                  الإجراء المتخذ للحل والتعويض:
                </Label>
                <Textarea
                  id="resolution-action"
                  value={resolutionAction}
                  onChange={(e) => setResolutionAction(e.target.value)}
                  placeholder="بيّن ما تم اتخاذه لإرضاء الزبون (إعادة طباعة، خصم، ترضية بقسيمة...)"
                  rows={2}
                  className="text-xs resize-none"
                />
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-0 pt-2 border-t">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onClose}
            disabled={isPending}
          >
            إلغاء
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={handleSubmit}
            disabled={!canSubmit || !effectiveCustomerId || isPending}
            className="gap-1.5"
          >
            {isPending ? (
              <RefreshCw aria-hidden="true" className="size-3.5 animate-spin" />
            ) : (
              <CheckCircle2 aria-hidden="true" className="size-3.5" />
            )}
            <span>
              {existingFeedback ? "حفظ وتحديث الشكوى" : "تسجيل التقييم"}
            </span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
