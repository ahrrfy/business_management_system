import React, { useMemo, useState } from "react";
import {
  BadgeCheck,
  Boxes,
  Calculator,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  EyeOff,
  PackageSearch,
  RotateCcw,
  Search,
  Shield,
  ShoppingCart,
  SlidersHorizontal,
  Truck,
  Users,
  Wallet,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  PERMISSION_CARDS_CATALOG,
  PERMISSION_CARD_LEVEL_META,
  applyCardLevelToPolicy,
  deriveCardLevelState,
  operationsForCard,
  toggleSingleOperationInPolicy,
  type PermissionCardIconName,
  type PermissionCardLevel,
} from "@shared/permissionCardsCatalog";
import {
  resolveOperationPolicy,
  type OperationPolicy,
} from "@shared/operationPermissions";
import { ROLE_TEMPLATES, type PermissionMap, type RoleKey } from "@shared/permissions";

const CARD_ICON_MAP: Record<PermissionCardIconName, React.ComponentType<{ className?: string; strokeWidth?: number }>> = {
  ShoppingCart,
  ClipboardCheck,
  Truck,
  PackageSearch,
  Boxes,
  Users,
  Wallet,
  Calculator,
  BadgeCheck,
  Shield,
};

export interface PermissionCardsMatrixProps {
  mode: "role" | "user";
  baseRole: RoleKey;
  modules?: PermissionMap | null;
  value: OperationPolicy | null;
  inherited?: OperationPolicy | null;
  onChange: (nextPolicy: OperationPolicy | null) => void;
  disabled?: boolean;
}

export function PermissionCardsMatrix({
  mode,
  baseRole,
  modules,
  value,
  inherited = null,
  onChange,
  disabled = false,
}: PermissionCardsMatrixProps) {
  const [expandedCardId, setExpandedCardId] = useState<string | null>(null);
  const [cardSearch, setCardSearch] = useState("");

  const effectiveModules = modules ?? ROLE_TEMPLATES[baseRole];
  const effectivePolicy = useMemo(() => {
    if (mode === "role") {
      return resolveOperationPolicy(baseRole, effectiveModules, value, null);
    }
    return resolveOperationPolicy(baseRole, effectiveModules, inherited, value);
  }, [mode, baseRole, effectiveModules, inherited, value]);

  const seesCost = Boolean(
    baseRole === "admin" || effectivePolicy.dataVisibility?.purchaseCost === true,
  );

  const handleToggleCostVisibility = (allowed: boolean) => {
    if (mode === "role") {
      const base: OperationPolicy = value ?? {
        version: 1,
        grants: { ...effectivePolicy.grants },
      };
      onChange({
        ...base,
        version: 1,
        dataVisibility: { purchaseCost: allowed, profitMargin: allowed },
      });
      return;
    }
    const inheritedCost = Boolean(inherited?.dataVisibility?.purchaseCost);
    const prev = value;
    if (allowed === inheritedCost) {
      if (!prev) return;
      const { dataVisibility: _drop, ...rest } = prev;
      const hasGrants = Object.keys(rest.grants ?? {}).length > 0;
      const hasScopes = rest.recordScopes && Object.keys(rest.recordScopes).length > 0;
      onChange(hasGrants || hasScopes ? { ...rest, version: 1 } : null);
    } else {
      onChange({
        version: 1,
        grants: { ...(prev?.grants ?? {}) },
        ...(prev?.recordScopes ? { recordScopes: prev.recordScopes } : {}),
        dataVisibility: { purchaseCost: allowed, profitMargin: allowed },
      });
    }
  };

  return (
    <div dir="rtl" className="space-y-4" data-testid="permission-cards-matrix">
      {/* شريط حجب أو إظهار التكلفة والربح */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/25 p-3">
        <div className="flex items-start gap-2.5">
          <EyeOff aria-hidden strokeWidth={1.75} className="size-4 text-primary mt-0.5 shrink-0" />
          <div className="space-y-0.5">
            <p className="text-xs sm:text-sm font-bold text-foreground">
              رؤية أسعار التكلفة وهوامش الربح
            </p>
            <p className="text-xs text-muted-foreground">
              إيقاف هذا المفتاح يحجب تكلفة الشراء ونسب الربح خادمياً وفي شاشات تعديل الأصناف والفواتير.
            </p>
          </div>
        </div>
        <label className="inline-flex items-center gap-2 text-xs font-semibold cursor-pointer">
          <span>{seesCost ? "التكلفة مرئية" : "التكلفة محجوبة"}</span>
          <Switch
            aria-label="رؤية أسعار التكلفة وهوامش الربح"
            checked={seesCost}
            disabled={disabled || baseRole === "admin"}
            onCheckedChange={handleToggleCostVisibility}
            data-testid="switch-cost-visibility"
          />
        </label>
      </div>

      {/* شبكة البطاقات التشغيلية العشر */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
        {PERMISSION_CARDS_CATALOG.map((card) => {
          const Icon = CARD_ICON_MAP[card.iconName];
          const state = deriveCardLevelState(
            card.id,
            effectivePolicy,
            mode === "user" ? value : null,
          );
          const isExpanded = expandedCardId === card.id;
          const cardOps = isExpanded ? operationsForCard(card.id) : [];
          const filteredOps =
            isExpanded && cardSearch.trim()
              ? cardOps.filter(
                  (op) =>
                    op.label.includes(cardSearch.trim()) ||
                    op.path.toLowerCase().includes(cardSearch.trim().toLowerCase()),
                )
              : cardOps;

          return (
            <div
              key={card.id}
              data-testid={`perm-card-${card.id}`}
              className={`rounded-xl border transition-colors bg-card p-3.5 space-y-3 shadow-xs ${
                state.level === "NONE"
                  ? "border-border/60 opacity-90"
                  : "border-primary/35"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2.5 min-w-0">
                  <div
                    className={`flex size-9 shrink-0 items-center justify-center rounded-lg border ${
                      state.level === "NONE"
                        ? "bg-muted/50 text-muted-foreground border-border/60"
                        : "bg-primary/10 text-primary border-primary/25"
                    }`}
                  >
                    <Icon strokeWidth={1.75} className="size-4" />
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h4 className="text-sm font-bold text-foreground leading-snug">
                        {card.title}
                      </h4>
                      {state.level === "CUSTOM" && (
                        <Badge variant="outline" className="text-2xs border-primary/40 text-primary">
                          مخصّص ({state.enabledCount}/{state.totalCount})
                        </Badge>
                      )}
                      {mode === "user" && state.hasUserOverrides && (
                        <Badge variant="secondary" className="text-2xs">
                          استثناء فردي
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      {card.subtitle}
                    </p>
                  </div>
                </div>

                <span className="shrink-0 rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground tabular-nums">
                  {state.enabledCount}/{state.totalCount}
                </span>
              </div>

              {/* المستويات الأربعة الواضحة */}
              <div
                className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 rounded-lg bg-muted/50 p-1"
                role="group"
                aria-label={`مستوى صلاحية ${card.title}`}
              >
                {PERMISSION_CARD_LEVEL_META.map((opt) => {
                  const active = state.level === opt.level;
                  return (
                    <button
                      key={opt.level}
                      type="button"
                      disabled={disabled}
                      title={opt.shortHint}
                      data-testid={`perm-card-${card.id}-level-${opt.level}`}
                      onClick={() =>
                        onChange(
                          applyCardLevelToPolicy({
                            mode,
                            cardId: card.id,
                            targetLevel: opt.level as PermissionCardLevel,
                            currentPolicy: value,
                            inheritedPolicy: inherited,
                          }),
                        )
                      }
                      className={`rounded-md px-2 py-1.5 text-xs font-semibold transition-all ${
                        active
                          ? opt.level === "NONE"
                            ? "bg-background text-foreground shadow-xs border border-border"
                            : "bg-primary text-primary-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground hover:bg-background/60"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              {/* درج الصلاحيات التفصيلية داخل البطاقة */}
              <div className="flex items-center justify-between pt-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setExpandedCardId(isExpanded ? null : card.id);
                    setCardSearch("");
                  }}
                  data-testid={`perm-card-${card.id}-expand`}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                  <SlidersHorizontal aria-hidden strokeWidth={1.75} className="size-3.5" />
                  <span>
                    {isExpanded
                      ? "إخفاء العمليات التفصيلية"
                      : `ضبط العمليات الدقيقة (${state.totalCount})`}
                  </span>
                  {isExpanded ? (
                    <ChevronUp aria-hidden strokeWidth={1.75} className="size-3.5" />
                  ) : (
                    <ChevronDown aria-hidden strokeWidth={1.75} className="size-3.5" />
                  )}
                </button>

                {mode === "user" && state.hasUserOverrides && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    onClick={() => {
                      if (!value) return;
                      const ops = operationsForCard(card.id);
                      const nextGrants = { ...value.grants };
                      for (const op of ops) delete nextGrants[op.key];
                      const hasScopes =
                        value.recordScopes && Object.keys(value.recordScopes).length > 0;
                      const hasVis = value.dataVisibility !== undefined;
                      onChange(
                        Object.keys(nextGrants).length > 0 || hasScopes || hasVis
                          ? { ...value, grants: nextGrants }
                          : null,
                      );
                    }}
                    className="h-7 px-2 text-xs gap-1 text-muted-foreground"
                  >
                    <RotateCcw aria-hidden strokeWidth={1.75} className="size-3" />
                    <span>إرجاع لوراثة الدور</span>
                  </Button>
                )}
              </div>

              {isExpanded && (
                <div
                  data-testid={`perm-card-${card.id}-drawer`}
                  className="space-y-2 border-t border-border/70 pt-2.5"
                >
                  <div className="relative">
                    <Search
                      aria-hidden
                      strokeWidth={1.75}
                      className="size-3.5 text-muted-foreground absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                    />
                    <Input
                      aria-label={`بحث في عمليات ${card.title}`}
                      value={cardSearch}
                      onChange={(e) => setCardSearch(e.target.value)}
                      placeholder="ابحث داخل عمليات هذه البطاقة..."
                      className="h-8 pr-8 text-xs"
                    />
                  </div>
                  <div className="max-h-56 overflow-y-auto divide-y divide-border/50 rounded-lg border bg-muted/20">
                    {filteredOps.map((op) => {
                      const checked = Boolean(effectivePolicy.grants[op.key]);
                      const userOverridden =
                        mode === "user" &&
                        Boolean(
                          value && Object.prototype.hasOwnProperty.call(value.grants, op.key),
                        );
                      return (
                        <label
                          key={op.key}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs cursor-pointer hover:bg-muted/50"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <Checkbox
                              checked={checked}
                              disabled={disabled}
                              onCheckedChange={(next) =>
                                onChange(
                                  toggleSingleOperationInPolicy({
                                    mode,
                                    operationKey: op.key,
                                    desired: Boolean(next),
                                    currentPolicy: value,
                                    inheritedPolicy: inherited,
                                  }),
                                )
                              }
                            />
                            <span className="truncate font-medium text-foreground">
                              {op.label}
                            </span>
                            {userOverridden && (
                              <Badge variant="outline" className="text-2xs px-1 py-0">
                                استثناء
                              </Badge>
                            )}
                          </div>
                          <code className="shrink-0 font-mono text-2xs text-muted-foreground" dir="ltr">
                            {op.path}
                          </code>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
