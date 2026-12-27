import { Bell, CheckCheck, ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { fmtDateTime } from "@/lib/date";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { clearNotificationBadge, setNotificationBadge } from "@/lib/push";

import { useRealtimeEvent } from "@/lib/realtime";
import { playAnnouncementChime } from "@/lib/notifyBeep";
import { REALTIME_EVENT_TYPES, type RealtimeEvent } from "@shared/realtimeEvents";

const FAMILY_LABELS = {
  OPERATIONS: "تشغيلية",
  ADMIN: "إدارية",
  EMPLOYEE: "الموظف",
  SYSTEM: "النظام",
  APPROVAL: "اعتماد",
} as const;

type NotificationFamily = keyof typeof FAMILY_LABELS;

export function familyLabel(family: string): string {
  return FAMILY_LABELS[family as NotificationFamily] ?? "إشعار";
}

export function notificationBadgeLabel(count: number): string {
  return count > 99 ? "99+" : String(Math.max(0, count));
}

export function safeNotificationRoute(route: string | null | undefined): string {
  return typeof route === "string" && route.startsWith("/") && !route.startsWith("//")
    ? route
    : "/my-work";
}

type InlineNotification = {
  id: number;
  readAt: unknown;
  title: string;
  body: string;
};

export function newestInlineNotification<T extends InlineNotification>(
  rows: readonly T[],
  lastSeenId: number,
): { nextSeenId: number; row: T | null } {
  const nextSeenId = rows.reduce((max, row) => Math.max(max, row.id), lastSeenId);
  const row = rows
    .filter((item) => item.readAt == null && item.id > lastSeenId)
    .sort((a, b) => b.id - a.id)[0] ?? null;
  return { nextSeenId, row };
}

// نسختا الجرس (سطح المكتب والهاتف) مركّبتان معاً؛ الخريطة تمنع toast مزدوجاً للحساب نفسه.
const lastInlineSeenByIdentity = new Map<string, number>();

/**
 * مركز إشعاراتٍ عالمي خفيف: استعلام واحد صغير يتجدد دورياً، ويظهر في سطح المكتب والهاتف.
 * الإشعار يبقى سجلاً؛ طابور القرارات الحي موجود في `/my-work`.
 */
export function NotificationBell({ enabled, identity }: { enabled: boolean; identity: string }) {
  const [, navigate] = useLocation();
  const [open, setOpen] = useState(false);
  const utils = trpc.useUtils();
  const notifications = trpc.notifications.list.useQuery(
    { limit: 12 },
    {
      enabled,
      refetchOnWindowFocus: true,
      staleTime: 10_000,
    },
  );
  const refresh = () => utils.notifications.list.invalidate();

  // الاستماع اللحظي لإدراج الإشعارات والاعتمادات لتحديث الشارة وإطلاق نغمة التنبيه فوراً
  useRealtimeEvent(
    [
      REALTIME_EVENT_TYPES.NOTIFICATION_INSERTED,
      REALTIME_EVENT_TYPES.PENDING_APPROVAL_CREATED,
      REALTIME_EVENT_TYPES.APPROVAL_RESOLVED,
    ],
    (event: RealtimeEvent<any>) => {
      if (!enabled) return;
      if (event.type === REALTIME_EVENT_TYPES.NOTIFICATION_INSERTED) {
        const targetUserId =
          event.scope?.userId ?? (event.payload as { userId?: number })?.userId;
        if (targetUserId != null && identity && String(targetUserId) !== identity) {
          return;
        }
        playAnnouncementChime("NORMAL");
      }
      void refresh();
    },
  );

  const markRead = trpc.notifications.markRead.useMutation({ onSuccess: refresh });
  const markAllRead = trpc.notifications.markAllRead.useMutation({ onSuccess: refresh });
  const rows = notifications.data?.rows ?? [];
  const unreadCount = notifications.data?.unreadCount ?? 0;

  useEffect(() => {
    if (!enabled) return;
    void setNotificationBadge(unreadCount);
    return () => {
      void clearNotificationBadge();
    };
  }, [enabled, unreadCount]);

  useEffect(() => {
    const fetchedRows = notifications.data?.rows;
    if (!enabled || !identity || !fetchedRows) return;
    const previous = lastInlineSeenByIdentity.get(identity);
    const latestId = fetchedRows.reduce((max, row) => Math.max(max, row.id), 0);
    if (previous == null) {
      // لا نزعج المستخدم بتاريخٍ سابق عند أول تحميل؛ نبرز ما يصل بعد فتح الجلسة فقط.
      lastInlineSeenByIdentity.set(identity, latestId);
      return;
    }
    const next = newestInlineNotification(fetchedRows, previous);
    lastInlineSeenByIdentity.set(identity, next.nextSeenId);
    if (next.row) notify.info(next.row.title, next.row.body);
  }, [enabled, identity, notifications.data]);

  async function openNotification(id: number, route: string | null) {
    const row = rows.find((item) => item.id === id);
    if (row && !row.readAt) {
      await markRead.mutateAsync({ id });
    }
    setOpen(false);
    navigate(safeNotificationRoute(route));
  }

  if (!enabled) return null;

  return (
    <Popover open={open} onOpenChange={(next) => {
      setOpen(next);
      if (next) void notifications.refetch();
    }}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="relative"
          aria-label={unreadCount > 0 ? `الإشعارات: ${unreadCount} غير مقروء` : "الإشعارات"}
          title="الإشعارات"
        >
          <Bell className="size-5" aria-hidden />
          {unreadCount > 0 && (
            <span className="absolute end-0 top-0 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--sem-danger)] px-1 text-2xs font-black leading-none text-background tabular-nums">
              {notificationBadgeLabel(unreadCount)}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} dir="rtl" className="w-[min(24rem,calc(100vw-1rem))] overflow-hidden rounded-2xl border-border/80 bg-popover/95 p-0 text-start backdrop-blur-2xl shadow-xl dark:bg-[#141d2b]/95">
        <div className="flex items-center justify-between border-b px-3 py-2.5">
          <div>
            <p className="text-sm font-extrabold">الإشعارات</p>
            <p className="text-xs text-muted-foreground">{unreadCount > 0 ? `${unreadCount} غير مقروء` : "كلها مقروءة"}</p>
          </div>
          {unreadCount > 0 && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 gap-1 text-xs"
              disabled={markAllRead.isPending}
              onClick={() => markAllRead.mutate()}
            >
              <CheckCheck className="size-3.5" aria-hidden />
              قراءة الكل
            </Button>
          )}
        </div>

        <ScrollArea className="h-[min(25rem,60vh)]">
          {notifications.isLoading && rows.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-muted-foreground">جارٍ تحميل الإشعارات…</p>
          ) : notifications.isError ? (
            <div className="px-4 py-7 text-center text-xs text-[var(--sem-danger)]">
              <p>تعذّر تحميل الإشعارات.</p>
              <Button size="sm" variant="outline" className="mt-2" onClick={() => notifications.refetch()}>إعادة المحاولة</Button>
            </div>
          ) : rows.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-muted-foreground">لا توجد إشعارات بعد</p>
          ) : (
            <ul className="divide-y">
              {rows.map((row) => (
                <li key={row.id}>
                  <button
                    type="button"
                    onClick={() => void openNotification(row.id, row.route)}
                    className={cn(
                      "flex w-full items-start gap-3 px-3 py-3 text-start transition-colors hover:bg-muted/60",
                      !row.readAt && "bg-[var(--sem-info-bg)]/45",
                    )}
                  >
                    <span className={cn(
                      "mt-1 size-2 shrink-0 rounded-full",
                      row.readAt ? "bg-muted-foreground/30" : "bg-[var(--sem-info)]",
                    )} aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="rounded border px-1.5 py-0.5 text-2xs font-bold text-muted-foreground">
                          {familyLabel(row.family)}
                        </span>
                        <span className="truncate text-xs font-bold">{row.title}</span>
                      </span>
                      <span className="mt-1 line-clamp-2 block text-xs leading-5 text-muted-foreground">{row.body}</span>
                      <span className="mt-1 flex items-center gap-1 text-2xs text-muted-foreground tabular-nums">
                        {fmtDateTime(row.createdAt)}
                        <ExternalLink className="size-3" aria-hidden />
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </ScrollArea>

        <Button
          type="button"
          variant="ghost"
          className="h-10 w-full rounded-none border-t text-xs font-bold"
          onClick={() => {
            setOpen(false);
            navigate("/my-work");
          }}
        >
          عرض مركز الإشعارات والقرارات
        </Button>
      </PopoverContent>
    </Popover>
  );
}
