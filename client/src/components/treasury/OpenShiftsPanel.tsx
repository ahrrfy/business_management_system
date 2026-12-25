import { D, fmtAr } from "@/lib/money";
import { LiveValue } from "@/components/financial/LiveValue";
import { AlertTriangle, Clock, User } from "lucide-react";
import { Link } from "wouter";
import {
  isLongOpenShift,
  LONG_OPEN_SHIFT_ALERT_BANNER,
  shiftOpenDurationHours,
} from "@shared/shiftCarryover";

interface OpenShiftCard {
  shiftId: number;
  branchId: number;
  branchName: string;
  userId: number;
  userName: string;
  openingBalance: string;
  expectedCash: string;
  cashIn: string;
  cashOut: string;
  openedAt: string;
  blindCountProtected?: boolean;
}

interface OpenShiftsPanelProps {
  shifts: OpenShiftCard[];
  loading?: boolean;
}

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  const now = Date.now();
  const diff = Math.max(0, now - then);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "للتوّ";
  if (minutes < 60) return `منذ ${minutes.toLocaleString("ar-IQ-u-nu-latn")} د`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `منذ ${hours.toLocaleString("ar-IQ-u-nu-latn")} س`;
  const days = Math.floor(hours / 24);
  return `منذ ${days.toLocaleString("ar-IQ-u-nu-latn")} يوم`;
}

export function OpenShiftsPanel({ shifts, loading }: OpenShiftsPanelProps) {
  if (loading) {
    return (
      <div className="rounded-md border bg-card p-4 animate-pulse">
        <div className="h-3 w-32 bg-muted rounded mb-3" />
        {[1, 2, 3].map((i) => (
          <div key={i} className="h-16 bg-muted/60 rounded mb-2" />
        ))}
      </div>
    );
  }

  const longOpenCount = shifts.filter((s) => isLongOpenShift("OPEN", s.openedAt)).length;

  return (
    <div className="rounded-md border bg-card p-4 h-full flex flex-col">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-semibold">الورديات المفتوحة الآن</h3>
        <span className="text-xs text-muted-foreground tabular-nums" dir="ltr">
          {shifts.length}
        </span>
      </div>
      {longOpenCount > 0 && (
        <div
          role="alert"
          className="mb-2.5 flex items-center gap-1.5 rounded-md border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] px-2.5 py-1.5 text-[11px] font-bold text-[var(--sem-warn)]"
        >
          <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
          <span>
            {LONG_OPEN_SHIFT_ALERT_BANNER} ({longOpenCount})
          </span>
        </div>
      )}
      {shifts.length === 0 ? (
        <div className="flex-1 flex items-center justify-center text-sm text-muted-foreground bg-muted/30 rounded py-8">
          لا ورديات مفتوحة الآن.
        </div>
      ) : (
        <div className="space-y-2 overflow-y-auto max-h-[400px] pr-1">
          {shifts.map((s) => {
            const sp = new URLSearchParams();
            sp.set("status", "OPEN");
            if (s.branchId) sp.set("branch", String(s.branchId));
            sp.set("q", `#${s.shiftId}`);
            return (
              <Link
                key={s.shiftId}
                href={`/shifts?${sp.toString()}`}
                className="block rounded-lg border bg-muted/20 hover:bg-muted/40 transition-colors p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 text-sm font-medium truncate">
                      <User className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                      <span className="truncate">{s.userName}</span>
                    </div>
                    <div className="text-[11px] text-muted-foreground mt-0.5">{s.branchName}</div>
                  </div>
                  <div className="text-[10px] text-muted-foreground flex items-center gap-1 shrink-0">
                    <Clock className="h-3 w-3" />
                    <span>{relativeTime(s.openedAt)}</span>
                    {isLongOpenShift("OPEN", s.openedAt) && (
                      <span className="rounded bg-destructive/10 px-1 py-0.5 font-bold text-destructive">
                        {shiftOpenDurationHours(s.openedAt)}+ س
                      </span>
                    )}
                  </div>
                </div>
                {s.blindCountProtected ? (
                  <div className="mt-2 rounded-md bg-muted/40 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
                    محجوب للجرد الأعمى
                  </div>
                ) : (
                  <div className="mt-2 grid grid-cols-3 gap-2 text-[11px]">
                    <div>
                      <div className="text-muted-foreground">الافتتاحي</div>
                      <div className="tabular-nums font-medium" dir="ltr">
                        <LiveValue value={fmtAr(s.openingBalance)} />
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">المتوقّع</div>
                      <div className="tabular-nums font-semibold text-primary" dir="ltr">
                        <LiveValue value={fmtAr(s.expectedCash)} />
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">صافي اليوم</div>
                      <div className="tabular-nums font-medium" dir="ltr">
                        <LiveValue value={fmtAr(D(s.cashIn).minus(s.cashOut).toFixed(2))} />
                      </div>
                    </div>
                  </div>
                )}
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
