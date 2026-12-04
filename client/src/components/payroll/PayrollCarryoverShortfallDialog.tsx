import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { iqd } from "@/lib/hr/ui";

export interface UncoveredSalaryAdvanceItem {
  advanceId: number;
  employeeId: number;
  employeeName: string;
  advanceAmount: string;
  advanceRemaining: string;
  coveredAmount: string;
  uncoveredShortfall: string;
}

export interface CarryOverDecisionRow {
  advanceId: number;
  employeeId: number;
  statementNote: string;
}

export function PayrollCarryoverShortfallDialog({
  open,
  period,
  shortfalls,
  submitting,
  onClose,
  onConfirm,
}: {
  open: boolean;
  period: string;
  shortfalls: UncoveredSalaryAdvanceItem[];
  submitting: boolean;
  onClose: () => void;
  onConfirm: (decisions: CarryOverDecisionRow[]) => void;
}) {
  const [notesByAdvance, setNotesByAdvance] = useState<Record<number, string>>(
    {},
  );

  useEffect(() => {
    if (!open) return;
    const initial: Record<number, string> = {};
    for (const row of shortfalls) {
      initial[row.advanceId] = "";
    }
    setNotesByAdvance(initial);
  }, [open, shortfalls]);

  const allValid =
    shortfalls.length > 0 &&
    shortfalls.every((row) => {
      const len = (notesByAdvance[row.advanceId] ?? "").trim().length;
      return len >= 10 && len <= 255;
    });

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-xl max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <AlertTriangle className="size-4 text-[var(--sem-warn)]" aria-hidden />
            معالجة عجز سلف شهر {period} قبل اعتماد الاستحقاق
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-1 text-sm">
          <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-xs leading-relaxed">
            أجر الموظفين أدناه في شهر <b>{period}</b> لا يكفي لتغطية كامل السلفة الراتبية الشهرية.
            بصفتك المالك، يمكنك اعتماد خصم الجزء المتاح الآن وترحيل الرصيد غير المغطى إلى <b>ذمة مستقلة موثقة (OTHER_DEDUCTION)</b> تُحصّل في الأشهر القادمة دون المساس بسند الصرف الأصلي.
          </div>

          <div className="space-y-3">
            {shortfalls.map((row) => {
              const note = notesByAdvance[row.advanceId] ?? "";
              const trimmedLen = note.trim().length;
              return (
                <div
                  key={row.advanceId}
                  className="rounded-md border p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">{row.employeeName}</span>
                    <span className="text-xs text-muted-foreground">
                      سلفة #{row.advanceId}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 rounded bg-muted/30 p-2 text-xs">
                    <div>
                      <div className="text-muted-foreground">أصل المتبقي</div>
                      <div className="font-semibold tabular-nums" dir="ltr">
                        {iqd(row.advanceRemaining)} د.ع
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">المغطى من أجر الشهر</div>
                      <div className="font-semibold tabular-nums text-primary" dir="ltr">
                        {iqd(row.coveredAmount)} د.ع
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">العجز المرحل لذمة</div>
                      <div className="font-bold tabular-nums text-destructive" dir="ltr">
                        {iqd(row.uncoveredShortfall)} د.ع
                      </div>
                    </div>
                  </div>
                  <div>
                    <Label htmlFor={`carryover-note-${row.advanceId}`} className="text-xs">
                      بيان سبب العجز والترحيل (إلزامي، 10 أحرف على الأقل)
                    </Label>
                    <Input
                      id={`carryover-note-${row.advanceId}`}
                      className="mt-1"
                      value={note}
                      maxLength={255}
                      disabled={submitting}
                      placeholder="مثال: ترحيل عجز سلفة الشهر بسبب إجازة بدون راتب معتمدة"
                      onChange={(e) =>
                        setNotesByAdvance((prev) => ({
                          ...prev,
                          [row.advanceId]: e.target.value,
                        }))
                      }
                    />
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      الطول الحالي: {trimmedLen} / 10 أحرف كحد أدنى
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            إلغاء
          </Button>
          <Button
            disabled={!allValid || submitting}
            onClick={() =>
              onConfirm(
                shortfalls.map((row) => ({
                  advanceId: row.advanceId,
                  employeeId: row.employeeId,
                  statementNote: (notesByAdvance[row.advanceId] ?? "").trim(),
                })),
              )
            }
          >
            {submitting
              ? "جارٍ الاعتماد…"
              : "اعتماد الاستحقاق وترحيل العجز لذمة"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
