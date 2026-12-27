import { useState, useEffect } from "react";
import { Crown, Tv, Minimize2, RotateCw } from "lucide-react";
import { iqd } from "@/lib/hr/ui";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { LiveCelebrationOverlay } from "./LiveCelebrationOverlay";

export interface PodiumRow {
  rank: number;
  employeeId: number;
  employeeName: string;
  position: string | null;
  photoUrl?: string | null;
  branchName: string | null;
  planName: string;
  sales: string;
  effectiveBase: string;
  target: string | null;
  achievementPct: string | null;
  projectedCommission: string;
}

interface LeaderboardPodiumProps {
  rows: PodiumRow[];
  period: string;
  onRefresh?: () => void;
  isRefetching?: boolean;
}

export function LeaderboardPodium({ rows, period, onRefresh, isRefetching }: LeaderboardPodiumProps) {
  const [tvMode, setTvMode] = useState(false);

  // تحديث دوري تلقائي كل 20 ثانية أثناء تفعيل وضع الشاشة التلفزيونية لضمان عدم تجميد اللوحة
  useEffect(() => {
    if (!tvMode || !onRefresh) return;
    const interval = setInterval(() => {
      onRefresh();
    }, 20_000);
    return () => clearInterval(interval);
  }, [tvMode, onRefresh]);

  const top3 = rows.slice(0, 3);
  if (top3.length === 0) return null;

  const first = top3[0];
  const second = top3[1];
  const third = top3[2];

  // ترتيب العرض في المنصة: المركز الثاني (يسار)، المركز الأول (وسط وأعلى)، المركز الثالث (يمين)
  return (
    <div
      className={cn(
        "relative rounded-2xl border transition-all duration-300",
        tvMode
          ? "fixed inset-0 z-[120] flex flex-col justify-between overflow-y-auto bg-background/98 p-6 backdrop-blur-md"
          : "border-primary/25 bg-gradient-to-b from-card to-muted/20 p-5 shadow-xs",
      )}
      dir="rtl"
    >
      <LiveCelebrationOverlay />
      {/* الرأس والتحكم */}
      <div className="flex items-center justify-between border-b border-border/60 pb-3 mb-4">
        <div className="flex items-center gap-2">
          <div className="grid size-8 place-items-center rounded-xl bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]">
            <Crown aria-hidden className="size-5" />
          </div>
          <div>
            <h3 className="font-black text-sm sm:text-base text-foreground flex items-center gap-1.5">
              <span>منصة صدارة المبيعات والتكريم — شهر {period}</span>
            </h3>
            <p className="text-xs text-muted-foreground">
              المراكز الثلاثة الأولى الأكثر إنجازاً وتحقيقاً للمبيعات والعمولات
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {onRefresh && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onRefresh()}
              disabled={isRefetching}
              className="h-8 gap-1.5 text-xs font-bold border-border"
              aria-label="تحديث بيانات الصدارة لحظياً"
              title="تحديث بيانات الصدارة لحظياً"
            >
              <RotateCw aria-hidden className={cn("size-3.5", isRefetching && "animate-spin text-primary")} />
              <span className="hidden sm:inline">تحديث حي</span>
            </Button>
          )}

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setTvMode(!tvMode)}
            className="h-8 gap-1.5 text-xs font-bold border-primary/30"
            title={tvMode ? "الخروج من وضع الشاشة الكاملة" : "تفعيل وضع الشاشة التلفزيونية"}
          >
            {tvMode ? (
              <>
                <Minimize2 aria-hidden className="size-3.5" />
                <span>إغلاق وضع الشاشة</span>
              </>
            ) : (
              <>
                <Tv aria-hidden className="size-3.5" />
                <span>وضع شاشة الصالة</span>
              </>
            )}
          </Button>
        </div>
      </div>

      {/* منصة التتويج: في الموبايل الأول فالأول، وفي الديسكتوب (RTL) المركز 2 يمين، 1 وسط، 3 يسار */}
      <div className={cn("grid grid-cols-1 md:grid-cols-3 gap-4 items-end pt-4", tvMode && "max-w-5xl mx-auto my-auto w-full")}>
        {/* المركز الثاني: order-2 في الموبايل، وorder-1 في الديسكتوب */}
        {second ? (
          <PodiumCard
            row={second}
            rank={2}
            medalColor="border-border bg-muted/65 text-foreground"
            badgeColor="bg-secondary text-secondary-foreground"
            medalLabel="المركز الثاني"
            cardHeight="md:min-h-[260px]"
            className="order-2 md:order-1"
          />
        ) : (
          <div className="hidden md:block md:order-1" />
        )}

        {/* المركز الأول: order-1 في الموبايل (رأس القائمة)، وorder-2 في الديسكتوب (قلب المنصة) */}
        {first && (
          <PodiumCard
            row={first}
            rank={1}
            medalColor="border-[var(--sem-warn)]/60 bg-[var(--sem-warn-bg)] text-foreground shadow-md"
            badgeColor="bg-[var(--sem-warn)] text-background shadow-xs"
            medalLabel="بطل الصدارة"
            cardHeight="md:min-h-[300px]"
            isChampion
            className="order-1 md:order-2"
          />
        )}

        {/* المركز الثالث: order-3 في الموبايل والديسكتوب */}
        {third ? (
          <PodiumCard
            row={third}
            rank={3}
            medalColor="border-[var(--sec4-chipbd)] bg-[var(--sec4-chip)]/65 text-foreground"
            badgeColor="bg-[var(--sec4-icon)] text-background"
            medalLabel="المركز الثالث"
            cardHeight="md:min-h-[240px]"
            className="order-3 md:order-3"
          />
        ) : (
          <div className="hidden md:block md:order-3" />
        )}
      </div>
    </div>
  );
}

function PodiumCard({
  row,
  rank,
  medalColor,
  badgeColor,
  medalLabel,
  cardHeight,
  isChampion = false,
  className,
}: {
  row: PodiumRow;
  rank: number;
  medalColor: string;
  badgeColor: string;
  medalLabel: string;
  cardHeight: string;
  isChampion?: boolean;
  className?: string;
}) {
  const photo = row.photoUrl;
  const [imgError, setImgError] = useState(false);

  return (
    <div
      className={cn(
        "relative flex flex-col items-center justify-between rounded-2xl border-2 p-4 text-center transition-all hover:scale-[1.02]",
        medalColor,
        cardHeight,
        isChampion && "ring-2 ring-[var(--sem-warn)]/35",
        className,
      )}
    >
      {/* تاج أو شارة المركز */}
      <div
        className={cn(
          "absolute -top-3.5 flex items-center gap-1 rounded-full px-3 py-0.5 text-xs font-black shadow-xs tracking-wider",
          isChampion ? "bg-[var(--sem-warn)] text-background" : "border border-border bg-card text-foreground",
        )}
      >
        <span className={badgeColor + " rounded-full px-2 py-0.2"}>{rank}</span>
        <span className="text-2xs font-bold">{medalLabel}</span>
      </div>

      {/* صورة الموظف */}
      <div className="mt-3 relative">
        <div
          className={cn(
            "size-20 sm:size-24 overflow-hidden rounded-full border-4 bg-card shadow-md mx-auto",
            isChampion ? "border-[var(--sem-warn)]" : rank === 2 ? "border-border" : "border-[var(--sec4-chipbd)]",
          )}
        >
          {photo && !imgError ? (
            <img
              src={photo}
              alt={row.employeeName}
              className="size-full object-cover"
              onError={() => setImgError(true)}
            />
          ) : (
            <div className="grid size-full place-items-center bg-muted text-muted-foreground font-black text-xl">
              {row.employeeName.slice(0, 2)}
            </div>
          )}
        </div>
        {isChampion && (
          <div className="absolute -bottom-1 -right-1 grid size-7 place-items-center rounded-full bg-[var(--sem-warn)] text-background shadow-xs">
            <Crown aria-hidden className="size-4" />
          </div>
        )}
      </div>

      {/* تفاصيل الموظف */}
      <div className="my-2 space-y-1">
        <h4 className="font-black text-sm sm:text-base text-foreground leading-tight">
          {row.employeeName}
        </h4>
        <p className="text-xs text-muted-foreground font-medium">
          {row.branchName ? `فرع ${row.branchName}` : "المقر الرئيسي"}
        </p>
      </div>

      {/* الأرقام المالية */}
      <div className="w-full rounded-xl bg-card/80 p-2.5 shadow-2xs border border-border/50 space-y-1.5">
        <div className="flex items-center justify-between text-xs">
          <span className="text-muted-foreground font-bold">المبيعات:</span>
          <span className="font-black text-foreground tabular-nums">{iqd(row.effectiveBase)}</span>
        </div>

        {row.achievementPct != null && (
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground font-bold">التحقيق:</span>
            <span
              className={cn(
                "font-black tabular-nums",
                Number(row.achievementPct) >= 100 ? "text-[var(--sem-pos)]" : "text-primary",
              )}
            >
              {Number(row.achievementPct).toLocaleString("ar-IQ-u-nu-latn", { maximumFractionDigits: 1 })}%
            </span>
          </div>
        )}

        <div className="flex items-center justify-between text-xs border-t border-border/40 pt-1">
          <span className="text-muted-foreground font-bold">العمولة المتوقعة:</span>
          <span className="font-black text-primary tabular-nums">
            {iqd(row.projectedCommission)}
          </span>
        </div>
      </div>
    </div>
  );
}
