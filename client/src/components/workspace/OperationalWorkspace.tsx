import * as React from "react";
import { cn } from "@/lib/utils";

type WorkspaceBarVariant = "command" | "filters" | "status";

const BAR_CLASS: Record<WorkspaceBarVariant, string> = {
  command:
    "workspace-command-bar min-h-[var(--workspace-command-h)] rounded-2xl border border-border/80 bg-card/86 backdrop-blur-xl py-1 shadow-[0_2px_10px_-3px_rgba(15,23,42,0.06),inset_0_1px_0_rgba(255,255,255,0.82)] dark:bg-[#131b28]/88 dark:shadow-[0_8px_22px_-8px_rgba(0,0,0,0.52),inset_0_1px_0_rgba(255,255,255,0.08)]",
  filters:
    "workspace-filter-bar min-h-[var(--workspace-toolbar-h)] rounded-xl border border-border/80 bg-card/82 backdrop-blur-lg py-1 shadow-[0_1px_4px_rgba(15,23,42,0.04),inset_0_1px_0_rgba(255,255,255,0.72)] dark:bg-[#131b28]/82 dark:shadow-[0_4px_14px_-6px_rgba(0,0,0,0.42),inset_0_1px_0_rgba(255,255,255,0.06)]",
  status:
    "workspace-status-bar sticky bottom-0 z-20 min-h-[var(--workspace-status-h)] rounded-b-xl border-t border-border/80 bg-card/90 backdrop-blur-xl py-0 shadow-[0_-2px_8px_rgb(15_23_42/0.06)] dark:bg-[#131b28]/90",
};

export interface WorkspaceBarProps extends React.HTMLAttributes<HTMLDivElement> {
  variant: WorkspaceBarVariant;
  /** اسم واضح لقارئ الشاشة حين يعمل الشريط كـtoolbar أو navigation. */
  label?: string;
}

/**
 * الشريط التشغيلي القانوني للقوائم والتقارير.
 *
 * - command: عنوان الصفحة وإجراءاتها الأساسية (44px).
 * - filters: البحث والفلاتر السريعة (40px).
 * - status: العدّاد/الإجماليات/الترقيم أسفل مساحة البيانات (40px).
 *
 * لا يفرض محتوى بعينه؛ إنما يثبت الارتفاع والمسافة والسطح والدلالة في مكان واحد.
 */
export function WorkspaceBar({
  variant,
  label,
  className,
  children,
  role,
  ...props
}: WorkspaceBarProps) {
  const resolvedRole = role ?? (variant === "status" ? "status" : "toolbar");
  return (
    <div
      data-workspace-bar={variant}
      role={resolvedRole}
      aria-label={label}
      className={cn(
        "flex min-w-0 items-center gap-[var(--workspace-gap)] px-[var(--workspace-pad-x)]",
        BAR_CLASS[variant],
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

export function WorkspaceStatusBar({
  label = "حالة البيانات",
  className,
  children,
  ...props
}: Omit<WorkspaceBarProps, "variant">) {
  return (
    <WorkspaceBar
      variant="status"
      label={label}
      className={cn("justify-between text-xs text-muted-foreground", className)}
      {...props}
    >
      {children}
    </WorkspaceBar>
  );
}

/**
 * حاوية إعدادات ونماذج مجمّعة بنمط macOS System Settings (Grouped Inset Section).
 */
export function GroupedInsetSection({
  title,
  description,
  actions,
  className,
  bodyClassName,
  divided = true,
  children,
}: {
  title?: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
  bodyClassName?: string;
  divided?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className={cn("space-y-2", className)}>
      {(title || description || actions) && (
        <header className="flex flex-wrap items-end justify-between gap-2 px-1">
          <div className="min-w-0">
            {title && <h2 className="text-sm font-bold text-foreground">{title}</h2>}
            {description && (
              <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
            )}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </header>
      )}
      <div
        className={cn(
          "rounded-2xl border border-border/80 bg-card text-card-foreground shadow-[0_2px_8px_-2px_rgba(15,23,42,0.05),inset_0_1px_0_rgba(255,255,255,0.78)] dark:shadow-[0_6px_18px_-6px_rgba(0,0,0,0.42),inset_0_1px_0_rgba(255,255,255,0.06)]",
          divided && "divide-y divide-border/70",
          bodyClassName,
        )}
      >
        {children}
      </div>
    </section>
  );
}
