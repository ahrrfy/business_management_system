import { AlertTriangle, Clock } from "lucide-react";
import {
  formatCarryoverShiftBadge,
  isLongOpenShift,
  LONG_OPEN_SHIFT_ALERT_BANNER,
  shiftOpenDurationHours,
} from "@shared/shiftCarryover";

export interface ShiftCarryoverInfo {
  id: number;
  userName?: string | null;
  branchName?: string | null;
  status: string;
  openedAt: Date | string;
  closedAt?: Date | string | null;
}

/** شريط تنبيه استباقي لأي وردية مفتوحة تجاوزت ١٤ ساعة دون إغلاق. */
export function LongOpenShiftsBanner({
  shifts,
  onCloseShift,
}: {
  shifts: ShiftCarryoverInfo[];
  onCloseShift?: (shiftId: number) => void;
}) {
  const longOpen = shifts.filter((s) => isLongOpenShift(s.status, s.openedAt));
  if (longOpen.length === 0) return null;

  return (
    <div
      role="alert"
      className="rounded-lg border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] px-3.5 py-2.5 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-bold text-[var(--sem-warn)]">
          <AlertTriangle aria-hidden className="size-4 shrink-0" />
          <span>
            {LONG_OPEN_SHIFT_ALERT_BANNER} ({longOpen.length})
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {longOpen.slice(0, 4).map((s) => {
            const hrs = shiftOpenDurationHours(s.openedAt);
            return (
              <span
                key={s.id}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--sem-warn)]/30 bg-background/80 px-2 py-0.5 text-[11px]"
              >
                <span className="font-mono font-semibold" dir="ltr">
                  #{s.id}
                </span>
                <span>{s.userName ?? "موظف"}</span>
                <span className="text-muted-foreground">({hrs} ساعة)</span>
                {onCloseShift && (
                  <button
                    type="button"
                    onClick={() => onCloseShift(s.id)}
                    className="font-bold text-primary underline hover:no-underline"
                  >
                    إغلاق الآن
                  </button>
                )}
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** شارة الوردية المرحّلة أو المتجاوزة ١٤ ساعة داخل خلية الجدول. */
export function ShiftRowLifecycleBadges({
  status,
  openedAt,
  closedAt,
}: {
  status: string;
  openedAt: Date | string;
  closedAt?: Date | string | null;
}) {
  const carryoverBadge = formatCarryoverShiftBadge(openedAt, closedAt);
  const longOpen = isLongOpenShift(status, openedAt);

  if (!carryoverBadge && !longOpen) return null;

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      {carryoverBadge && (
        <span className="inline-flex items-center gap-1 rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--sem-warn)]">
          <Clock aria-hidden className="size-2.5 shrink-0" />
          {carryoverBadge}
        </span>
      )}
      {longOpen && (
        <span className="inline-flex items-center gap-1 rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-[10px] font-semibold text-destructive">
          <AlertTriangle aria-hidden className="size-2.5 shrink-0" />
          {LONG_OPEN_SHIFT_ALERT_BANNER} ({shiftOpenDurationHours(openedAt)} س)
        </span>
      )}
    </div>
  );
}
