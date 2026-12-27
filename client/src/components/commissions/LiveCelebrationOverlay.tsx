import React, { useState, useEffect, useRef } from "react";
import { Trophy, Award, X } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { fmtInt } from "@/lib/money";
import { hasModuleAccess, type PermissionMap } from "@shared/permissions";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";

interface LiveCelebrationOverlayProps {
  branchId?: number;
  className?: string;
}

export function LiveCelebrationOverlay({
  branchId,
  className = "",
}: LiveCelebrationOverlayProps) {
  const [currentCelebration, setCurrentCelebration] = useState<{
    id: string;
    employeeName: string;
    employeePhotoUrl: string | null;
    orderNumber: string;
    dealAmount: string;
    commissionEarned: string;
    celebrationType: "BIG_DEAL" | "TARGET_100";
  } | null>(null);

  const seenIdsRef = useRef<Set<string>>(new Set());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const me = trpc.auth.me.useQuery();
  const canReadCelebrations =
    !!me.data &&
    (me.data.role === "admin" ||
      Boolean(me.data.isOwner) ||
      hasModuleAccess(
        me.data.role,
        (me.data.permissionsOverride ?? null) as PermissionMap | null,
        "commissions",
        "READ",
      )) &&
    canLifecycleOperation(me.data, "commissions.performance.recentCelebrations", true);

  const query = trpc.commissions.performance.recentCelebrations.useQuery(
    branchId ? { branchId } : undefined,
    {
      enabled: canReadCelebrations,
      refetchInterval: 25_000,
      staleTime: 10_000,
    }
  );

  useEffect(() => {
    const list = query.data ?? [];
    if (list.length === 0) return;

    // Pick the most recent unseen celebration
    const unseen = list.find((c) => !seenIdsRef.current.has(c.id));
    if (unseen) {
      seenIdsRef.current.add(unseen.id);
      setCurrentCelebration(unseen);

      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        setCurrentCelebration(null);
      }, 5500); // 5.5 seconds display
    }
  }, [query.data]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (!currentCelebration) return null;

  return (
    <aside
      aria-label="إشعار الاحتفال اللحظي"
      aria-live="polite"
      className={`fixed top-4 left-1/2 -translate-x-1/2 z-[9999] w-[92vw] max-w-md pointer-events-auto transition-all duration-300 animate__animated animate__fadeInDown animate__faster ${className}`}
    >
      <div className="relative overflow-hidden rounded-2xl border border-[var(--sem-warn)]/45 bg-card/95 p-4 text-card-foreground shadow-2xl backdrop-blur-2xl">
        {/* Decorative corner glow */}
        <div className="pointer-events-none absolute -top-10 -right-10 size-24 rounded-full bg-[var(--sem-warn)]/15 blur-xl" />

        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="relative flex size-12 shrink-0 items-center justify-center rounded-2xl bg-[var(--sem-warn)] text-background shadow-md">
              {currentCelebration.employeePhotoUrl ? (
                <img
                  src={currentCelebration.employeePhotoUrl}
                  alt={currentCelebration.employeeName}
                  className="size-full rounded-2xl object-cover"
                />
              ) : (
                <Trophy aria-hidden className="size-6" />
              )}
              <span className="absolute -bottom-1 -right-1 flex size-5 items-center justify-center rounded-full border border-[var(--sem-warn)] bg-card text-[var(--sem-warn)]">
                <Award aria-hidden className="size-3" />
              </span>
            </div>

            <div>
              <div className="flex items-center gap-1.5">
                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--sem-warn)]/35 bg-[var(--sem-warn-bg)] px-2 py-0.5 text-2xs font-black text-[var(--sem-warn)]">
                  <Award aria-hidden className="size-3" />
                  نجم اللحظة
                </span>
                <span className="text-2xs font-bold text-muted-foreground">
                  طلب {currentCelebration.orderNumber}
                </span>
              </div>

              <h4 className="mt-0.5 text-sm font-black text-foreground">
                {currentCelebration.employeeName}
              </h4>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setCurrentCelebration(null)}
            className="flex size-7 items-center justify-center rounded-full bg-muted text-muted-foreground transition hover:bg-accent hover:text-foreground"
            aria-label="إغلاق الإشعار"
          >
            <X aria-hidden className="size-3.5" />
          </button>
        </div>

        <div className="mt-3 rounded-xl border border-border/70 bg-muted/45 p-2.5">
          <p className="text-xs font-bold leading-relaxed text-foreground">
            اغلق صفقة بقيمة{" "}
            <span className="font-black text-[var(--sem-warn)] underline decoration-[var(--sem-warn)]/50">
              {fmtInt(Number(currentCelebration.dealAmount))} د.ع
            </span>
            {Number(currentCelebration.commissionEarned) > 0 ? (
              <>
                {" "}واضاف{" "}
                <span className="font-black text-money-positive">
                  +{fmtInt(Number(currentCelebration.commissionEarned))} د.ع
                </span>{" "}
                لعمولته التقديرية.. مبارك للجميع!
              </>
            ) : (
              <>.. مبارك للجميع!</>
            )}
          </p>
        </div>
      </div>
    </aside>
  );
}
