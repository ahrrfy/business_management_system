import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ErrorState, LoadingState } from "@/components/PageState";
import { describeAiError } from "@/lib/aiProductError";
import { PRODUCT_CONTENT_DRAFT_STATUS_LABELS } from "@shared/productContentAiLabels";
import type { ProductContentDraftEditor } from "./useProductContentDraft";
export function ContentDraftHistory({
  editor,
  can,
}: {
  editor: ProductContentDraftEditor;
  can: (path: string) => boolean;
}) {
  if (!editor.canReadHistory) return null;
  const query = editor.history;
  const decisionError = editor.decideDraftError
    ? describeAiError(editor.decideDraftError)
    : null;
  return (
    <section
      className="min-w-0 rounded-md border bg-background/80 p-3"
      aria-label="تاريخ المسودات"
    >
      <p className="mb-2 text-sm font-semibold">تاريخ المسودات المحفوظة</p>
      <p className="mb-2 text-xs text-muted-foreground">
        القرارات تخص النسخ المحفوظة؛ التعديلات الحالية تظهر في النموذج.
      </p>
      {decisionError && (
        <div
          role="alert"
          aria-live="assertive"
          className="mb-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          <p className="font-semibold">تعذر تحديث قرار المسودة</p>
          <p>{decisionError.message}</p>
          {decisionError.action && (
            <p className="mt-1">{decisionError.action}</p>
          )}
        </div>
      )}
      {query.isLoading ? (
        <LoadingState />
      ) : query.isError ? (
        <ErrorState
          message="تعذر تحميل تاريخ المسودات."
          onRetry={() => query.refetch()}
        />
      ) : (query.data ?? []).length === 0 ? (
        <p className="text-xs text-muted-foreground">لا مسودات محفوظة.</p>
      ) : (
        <div className="space-y-2">
          {query.data?.map((saved) => (
            <div
              key={saved.id}
              className="space-y-1.5 rounded border px-2 py-2 text-xs"
            >
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Badge
                    variant={saved.status === "APPROVED" ? "default" : "outline"}
                  >
                    {PRODUCT_CONTENT_DRAFT_STATUS_LABELS[
                      saved.status as keyof typeof PRODUCT_CONTENT_DRAFT_STATUS_LABELS
                    ] ?? saved.status}
                  </Badge>
                  <span>#{saved.id}</span>
                  <span className="text-muted-foreground">
                    {saved.validation.ok ? "اجتازت التحقق" : "تحتاج مراجعة"}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {saved.status === "DRAFT" &&
                    can("catalog.decideContentDraft") && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={editor.pending.decide}
                          onClick={() =>
                            void editor.decideDraft(Number(saved.id), "REJECTED")
                          }
                        >
                          رفض
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          disabled={editor.pending.decide || !saved.validation.ok}
                          onClick={() =>
                            void editor.decideDraft(Number(saved.id), "APPROVED")
                          }
                        >
                          اعتماد
                        </Button>
                      </>
                    )}
                  {saved.status === "APPROVED" &&
                    can("catalog.applyContentDraft") && (
                      <Button
                        type="button"
                        size="sm"
                        disabled={editor.pending.decide}
                        onClick={() =>
                          void editor.applySavedDraft(Number(saved.id))
                        }
                      >
                        تطبيق على المنتج
                      </Button>
                    )}
                </div>
              </div>
              {Array.isArray((saved as { events?: Array<{ id: number; action: string; actorName: string | null; note: string | null }> }).events) &&
                ((saved as { events?: Array<{ id: number; action: string; actorName: string | null; note: string | null }> }).events?.length ?? 0) > 0 && (
                  <div className="border-t pt-1 text-[11px] text-muted-foreground space-y-0.5">
                    {(saved as { events: Array<{ id: number; action: string; actorName: string | null; note: string | null }> }).events.map((ev) => (
                      <div key={ev.id} className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-foreground/80">{ev.action}</span>
                        {ev.actorName && <span>· {ev.actorName}</span>}
                        {ev.note && <span>— {ev.note}</span>}
                      </div>
                    ))}
                  </div>
                )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
