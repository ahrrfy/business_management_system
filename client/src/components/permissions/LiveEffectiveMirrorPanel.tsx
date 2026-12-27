import React, { useMemo } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Info,
  LayoutGrid,
  Wrench,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { visibleApplicationModules } from "@/lib/moduleRegistry";
import {
  computeMutualImpactDiagnostics,
  toggleSingleOperationInPolicy,
} from "@shared/permissionCardsCatalog";
import {
  resolveOperationPolicy,
  type OperationPolicy,
} from "@shared/operationPermissions";
import { ROLE_TEMPLATES, type PermissionMap, type RoleKey } from "@shared/permissions";

export interface LiveEffectiveMirrorPanelProps {
  mode: "role" | "user";
  baseRole: RoleKey;
  roleKey?: string | null;
  roleLabel?: string | null;
  isOwner?: boolean;
  modules?: PermissionMap | null;
  value: OperationPolicy | null;
  inherited?: OperationPolicy | null;
  linkedEmployeeId?: number | null;
  onChange?: (nextPolicy: OperationPolicy | null) => void;
}

export function LiveEffectiveMirrorPanel({
  mode,
  baseRole,
  roleKey,
  roleLabel,
  isOwner = false,
  modules,
  value,
  inherited = null,
  linkedEmployeeId = null,
  onChange,
}: LiveEffectiveMirrorPanelProps) {
  const effectiveModules = modules ?? ROLE_TEMPLATES[baseRole];
  const effectivePolicy = useMemo(() => {
    if (mode === "role") {
      return resolveOperationPolicy(baseRole, effectiveModules, value, null);
    }
    return resolveOperationPolicy(baseRole, effectiveModules, inherited, value);
  }, [mode, baseRole, effectiveModules, inherited, value]);

  const visibleScreens = useMemo(() => {
    if (isOwner || baseRole === "admin") {
      return visibleApplicationModules("admin", null, null, true);
    }
    return visibleApplicationModules(baseRole, effectiveModules, effectivePolicy, true);
  }, [isOwner, baseRole, effectiveModules, effectivePolicy]);

  const isStudioOnly = useMemo(
    () =>
      !isOwner &&
      baseRole !== "admin" &&
      visibleScreens.length === 1 &&
      visibleScreens[0]?.href === "/catalog/image-studio",
    [isOwner, baseRole, visibleScreens],
  );

  const diagnostics = useMemo(
    () =>
      computeMutualImpactDiagnostics({
        baseRole,
        roleKey,
        isOwner,
        effectivePolicy,
        linkedEmployeeId,
        showHrLinkCheck: mode === "user",
      }),
    [baseRole, roleKey, isOwner, effectivePolicy, linkedEmployeeId, mode],
  );

  const handleAutoFix = (paths: readonly string[]) => {
    if (!onChange) return;
    let next = value;
    for (const path of paths) {
      next = toggleSingleOperationInPolicy({
        mode,
        operationKey: `operation.${path}`,
        desired: true,
        currentPolicy: next,
        inheritedPolicy: inherited,
      });
    }
    onChange(next);
  };

  return (
    <Card
      dir="rtl"
      data-testid="live-effective-mirror-panel"
      className="border-primary/30 bg-card shadow-xs"
    >
      <CardHeader className="pb-2.5">
        <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-sm sm:text-base">
          <span className="inline-flex items-center gap-2">
            <Eye aria-hidden strokeWidth={1.75} className="size-4 text-primary" />
            <span>المرآة الفورية للأثر الفعلي للحساب</span>
          </span>
          {roleLabel && (
            <Badge variant="secondary" className="text-xs font-semibold">
              {roleLabel}
            </Badge>
          )}
        </CardTitle>
      </CardHeader>

      <CardContent className="space-y-3.5">
        {/* القوائم والشاشات التي سيرى الموظف مداخلها فعلاً */}
        <div className="rounded-xl border border-border/70 bg-muted/25 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-bold text-foreground">
              <LayoutGrid aria-hidden strokeWidth={1.75} className="size-3.5 text-primary" />
              <span>الشاشات الظاهرة في شريط الموظف ({visibleScreens.length}):</span>
            </span>
            {isStudioOnly && (
              <Badge variant="default" className="text-xs">
                واجهة مصوّر مركّزة (الاستوديو فقط)
              </Badge>
            )}
          </div>

          {visibleScreens.length === 0 ? (
            <p className="text-xs text-destructive font-medium">
              تحذير: لا توجد أي شاشة ظاهرة حالياً لهذا الحساب. اختر مستوى مشاهدة أو تنفيذ لبطاقة واحدة على الأقل.
            </p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {visibleScreens.map((mod) => (
                <span
                  key={mod.href}
                  className="inline-flex items-center rounded-md border border-border/80 bg-background px-2 py-0.5 text-xs font-medium text-foreground"
                >
                  {mod.label}
                </span>
              ))}
            </div>
          )}
        </div>

        {/* تشخيص الأثر المتبادل والتبعيات */}
        <div className="space-y-2">
          {diagnostics.map((diag) => {
            const isWarn = diag.severity === "warning";
            const isPos = diag.severity === "positive";
            return (
              <div
                key={diag.id}
                data-testid={`mirror-diag-${diag.id}`}
                className={`rounded-lg border p-2.5 text-xs space-y-1.5 ${
                  isWarn
                    ? "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-foreground"
                    : isPos
                      ? "border-[var(--sem-pos)]/35 bg-[var(--sem-pos-bg)] text-foreground"
                      : "border-border/70 bg-muted/30 text-foreground"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-1.5 font-bold">
                    {isWarn ? (
                      <AlertTriangle
                        aria-hidden
                        strokeWidth={1.75}
                        className="size-3.5 text-[var(--sem-warn)] shrink-0"
                      />
                    ) : isPos ? (
                      <CheckCircle2
                        aria-hidden
                        strokeWidth={1.75}
                        className="size-3.5 text-[var(--sem-pos)] shrink-0"
                      />
                    ) : (
                      <Info
                        aria-hidden
                        strokeWidth={1.75}
                        className="size-3.5 text-primary shrink-0"
                      />
                    )}
                    <span>{diag.title}</span>
                  </div>

                  {diag.autoFixPaths && diag.autoFixPaths.length > 0 && onChange && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => handleAutoFix(diag.autoFixPaths!)}
                      data-testid={`btn-autofix-${diag.id}`}
                      className="h-7 gap-1 text-xs font-semibold"
                    >
                      <Wrench aria-hidden strokeWidth={1.75} className="size-3" />
                      <span>إصلاح التبعيات تلقائياً</span>
                    </Button>
                  )}
                </div>
                <p className="text-muted-foreground leading-relaxed">{diag.detail}</p>
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}
