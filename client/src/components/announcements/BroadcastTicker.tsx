import { useState, useEffect, useMemo, useRef, Suspense, lazy } from "react";
import { trpc } from "@/lib/trpc";
import { useRealtimeEvent } from "@/lib/realtime";
import { REALTIME_EVENT_TYPES } from "@shared/realtimeEvents";
import { playAnnouncementChime } from "@/lib/notifyBeep";
import { hasModuleAccess, type PermissionMap } from "@shared/permissions";
import type { AnnouncementItem } from "./AnnouncementDetailModal";

const AnnouncementDetailModal = lazy(() =>
  import("./AnnouncementDetailModal").then((m) => ({ default: m.AnnouncementDetailModal })),
);
import {
  Radio,
  ChevronRight,
  ChevronLeft,
  Maximize2,
  Minimize2,
  AlertCircle,
  BellRing,
  Info,
  Flame,
  Volume2,
  Plus,
} from "lucide-react";
import { Link } from "wouter";
import { motion, AnimatePresence } from "framer-motion";
import { cn } from "@/lib/utils";

export function BroadcastTicker() {
  const utils = trpc.useUtils();
  const announcementsQuery = trpc.announcements.mine.useQuery(
    { limit: 20 },
    {
      refetchOnWindowFocus: true,
      staleTime: 15_000,
    }
  );

  // الاستماع اللحظي لنشر الإعلانات الإدارية والعاجلة لعرضها فوراً وإطلاق التنبيه الصوتي
  useRealtimeEvent(REALTIME_EVENT_TYPES.ANNOUNCEMENT_PUBLISHED, (event) => {
    void utils.announcements.mine.invalidate();
    const payload = event.payload as { priority?: string } | undefined;
    if (payload?.priority === "CRITICAL" || payload?.priority === "IMPORTANT") {
      playAnnouncementChime(payload.priority as "CRITICAL" | "IMPORTANT");
    }
  });

  const announcements = (announcementsQuery.data?.rows || []) as AnnouncementItem[];
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPaused, setIsPaused] = useState(false);
  const [isCollapsed, setIsCollapsed] = useState(() => {
    try {
      return localStorage.getItem("erp.ticker.collapsed") === "1";
    } catch {
      return false;
    }
  });
  const [selectedAnnouncementId, setSelectedAnnouncementId] = useState<number | null>(null);
  const selectedAnnouncement = useMemo(
    () =>
      selectedAnnouncementId == null
        ? null
        : announcements.find((a) => a.id === selectedAnnouncementId) ?? null,
    [announcements, selectedAnnouncementId],
  );

  const meQuery = trpc.auth.me.useQuery(undefined, {
    staleTime: 60_000,
  });
  const role = meQuery.data?.role;
  const canManage =
    role === "admin" ||
    meQuery.data?.isOwner === true ||
    role === "manager" ||
    (Boolean(role) &&
      hasModuleAccess(
        role!,
        meQuery.data?.permissionsOverride as PermissionMap | null | undefined,
        "announcements",
        "FULL",
      ));

  const autoPlayTimerRef = useRef<number | null>(null);

  // تدوير الإعلانات تلقائياً كل 7 ثوانٍ إلا إذا كان الموظف يمرر مؤشر الفأرة
  useEffect(() => {
    if (announcements.length <= 1 || isPaused || isCollapsed) return;

    autoPlayTimerRef.current = window.setInterval(() => {
      setCurrentIndex((prev) => (prev + 1) % announcements.length);
    }, 7000);

    return () => {
      if (autoPlayTimerRef.current) clearInterval(autoPlayTimerRef.current);
    };
  }, [announcements.length, isPaused, isCollapsed]);

  // تصحيح المؤشر إن تغير طول المصفوفة
  useEffect(() => {
    if (currentIndex >= announcements.length && announcements.length > 0) {
      setCurrentIndex(0);
    }
  }, [announcements.length, currentIndex]);

  // نغمة تنبيه إدارية خفيفة عند وجود إعلانات حرجة جديدة غير مقروءة
  useEffect(() => {
    if (!announcements || announcements.length === 0) return;
    const criticals = announcements.filter((a) => a.priority === "CRITICAL" && !a.readAt);
    if (criticals.length === 0) return;

    try {
      const highestId = Math.max(...criticals.map((a) => a.id));
      const lastChimed = Number(sessionStorage.getItem("erp.announcements.lastChimedId") || "0");
      if (highestId > lastChimed) {
        sessionStorage.setItem("erp.announcements.lastChimedId", String(highestId));
        playAnnouncementChime("CRITICAL");
      }
    } catch {
      // ignore
    }
  }, [announcements]);

  const toggleCollapsed = () => {
    setIsCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("erp.ticker.collapsed", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  };

  if (announcementsQuery.isLoading || announcementsQuery.isError) {
    return null;
  }

  if (!announcements || announcements.length === 0) {
    return null;
  }

  const current = announcements[currentIndex] || announcements[0];

  const priorityStyles = {
    CRITICAL: { badgeBg: "bg-[var(--sem-danger)]", badgeText: "عاجل وطارئ", tickerBorder: "border-[var(--sem-danger)]/35", glow: "", barBg: "bg-[var(--sem-danger-bg)]/80 backdrop-blur-md", Icon: Flame, pulse: "" },
    IMPORTANT: { badgeBg: "bg-[var(--sem-warn)]", badgeText: "توجيه إداري", tickerBorder: "border-[var(--sem-warn)]/35", glow: "", barBg: "bg-[var(--sem-warn-bg)]/80 backdrop-blur-md", Icon: AlertCircle, pulse: "" },
    NORMAL: { badgeBg: "bg-[var(--sem-info)]", badgeText: "إعلان داخلي", tickerBorder: "border-[var(--sem-info)]/35", glow: "", barBg: "bg-[var(--sem-info-bg)]/80 backdrop-blur-md", Icon: Radio, pulse: "" },
  }[current.priority] || { badgeBg: "bg-muted", badgeText: "إعلان", tickerBorder: "border-border", glow: "", barBg: "bg-card", Icon: Info, pulse: "" };

  const BadgeIcon = priorityStyles.Icon;

  // إذا كان مطوياً، نعرض شريطاً صغيراً أو زراً عائماً أنيقاً
  if (isCollapsed) {
    return (
      <div className="w-full px-2.5 md:px-3.5 pt-1.5 pb-0.5 shrink-0" dir="rtl">
        <div className="w-full px-2.5 py-1 bg-muted/40 border border-border/60 rounded-lg flex items-center justify-between text-xs shadow-2xs">
          <button
            type="button"
            onClick={toggleCollapsed}
            className="flex items-center gap-2 text-muted-foreground hover:text-foreground transition font-medium cursor-pointer"
          >
            <BadgeIcon className="size-3.5 text-primary" aria-hidden />
            <span>يوجد {announcements.length} تبليغات إدارية نشطة — اضغط للعرض</span>
          </button>
          <button
            type="button"
            onClick={toggleCollapsed}
            className="text-xs text-primary hover:underline flex items-center gap-1 font-semibold cursor-pointer"
          >
            <Maximize2 className="size-3" aria-hidden />
            إظهار الشريط
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      <div dir="rtl" className="w-full px-2.5 md:px-3.5 pt-1.5 pb-0.5 shrink-0">
        <div
          onMouseEnter={() => setIsPaused(true)}
          onMouseLeave={() => setIsPaused(false)}
          className={cn(
            "w-full rounded-lg border transition-all duration-300 relative overflow-hidden shadow-xs",
            priorityStyles.barBg,
            priorityStyles.tickerBorder,
            priorityStyles.glow
          )}
        >
          <div className="flex items-center justify-between min-h-[30px] px-2.5 py-0.5 gap-2">
          {/* شارة التبليغ الإداري */}
          <div className="flex items-center shrink-0">
            <div
              className={cn(
                "flex items-center gap-1.5 px-2.5 py-1 rounded-md text-background font-black text-xs tracking-wide shadow-xs",
                priorityStyles.badgeBg,
                priorityStyles.pulse
              )}
            >
              <BadgeIcon className="size-3.5" aria-hidden />
              <span>{priorityStyles.badgeText}</span>
            </div>
          </div>

          {/* مسار النص الإخباري المتحرك الانسيابي */}
          <div className="flex-1 min-w-0 overflow-hidden relative mx-2">
            <AnimatePresence mode="wait">
              <motion.div
                key={current.id}
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={{ duration: 0.35, ease: "easeInOut" }}
                className="flex items-center gap-2 cursor-pointer group"
                onClick={() => setSelectedAnnouncementId(current.id)}
                title="اضغط لقراءة التفاصيل الكاملة أو الإقرار"
              >
                <span className="font-bold text-xs sm:text-sm text-foreground truncate group-hover:text-primary transition-colors">
                  {current.title}
                </span>
                <span className="text-muted-foreground text-xs hidden md:inline truncate max-w-md">
                  — {current.body.replace(/\n+/g, " ")}
                </span>
                {current.requiresAck && !current.acknowledgedAt && (
                  <span className="shrink-0 text-2xs font-bold px-1.5 py-0.5 rounded bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] border border-[var(--sem-warn)]/35">
                    مطلوب إقرارك
                  </span>
                )}
              </motion.div>
            </AnimatePresence>
          </div>

          {/* أزرار التحكم والخيارات */}
          <div className="flex items-center gap-1 shrink-0 text-muted-foreground">
            {/* عداد الإعلانات */}
            {announcements.length > 1 && (
              <span className="text-xs font-mono tabular-nums px-1.5 py-0.5 rounded bg-muted/60 text-foreground font-semibold">
                {currentIndex + 1} / {announcements.length}
              </span>
            )}

            {/* أزرار التنقل */}
            {announcements.length > 1 && (
              <div className="flex items-center">
                <button
                  type="button"
                  onClick={() =>
                    setCurrentIndex((prev) => (prev <= 0 ? announcements.length - 1 : prev - 1))
                  }
                  className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition"
                  title="الإعلان السابق"
                  aria-label="الإعلان السابق"
                >
                  <ChevronRight className="size-4" aria-hidden />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setCurrentIndex((prev) => (prev + 1) % announcements.length)
                  }
                  className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition"
                  title="الإعلان التالي"
                  aria-label="الإعلان التالي"
                >
                  <ChevronLeft className="size-4" aria-hidden />
                </button>
              </div>
            )}

            {/* زر إدارة الإعلانات للمدير */}
            {canManage && (
              <Link
                href="/announcements"
                className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition"
                title="إدارة ونشر إعلانات الشركة"
                aria-label="إدارة ونشر إعلانات الشركة"
              >
                <Plus className="size-3.5" aria-hidden />
              </Link>
            )}

            {/* زر نغمة التنبيه الإدارية */}
            <button
              type="button"
              onClick={() => playAnnouncementChime(current.priority)}
              className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition"
              title="سماع نغمة التنبيه الإدارية"
              aria-label="سماع نغمة التنبيه الإدارية"
            >
              <Volume2 className="size-3.5" aria-hidden />
            </button>

            {/* زر فتح التفاصيل */}
            <button
              type="button"
              onClick={() => setSelectedAnnouncementId(current.id)}
              className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition"
              title="عرض التفاصيل الكاملة"
              aria-label="عرض التفاصيل الكاملة"
            >
              <Maximize2 className="size-3.5" aria-hidden />
            </button>

            {/* زر طيّ الشريط */}
            <button
              type="button"
              onClick={toggleCollapsed}
              className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition"
              title="تصغير الشريط الإعلاني"
              aria-label="تصغير الشريط الإعلاني"
            >
              <Minimize2 className="size-3.5" aria-hidden />
            </button>
          </div>
        </div>
      </div>
    </div>

      {/* نافذة التفاصيل والإقرار الإداري */}
      {selectedAnnouncement && (
        <Suspense fallback={null}>
          <AnnouncementDetailModal
            announcement={selectedAnnouncement}
            open={Boolean(selectedAnnouncement)}
            onOpenChange={(open) => {
              if (!open) setSelectedAnnouncementId(null);
            }}
          />
        </Suspense>
      )}
    </>
  );
}
