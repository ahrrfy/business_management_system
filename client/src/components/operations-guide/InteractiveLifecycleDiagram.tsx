import { useMemo } from "react";
import { useLocation } from "wouter";
import {
  ArrowLeft,
  ArrowUpLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Compass,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import type { InteractiveLifecycleNode } from "@shared/operationsGuideTypes";

type Props = {
  title: string;
  subtitle: string;
  nodes: InteractiveLifecycleNode[];
  activeNodeId: string;
  exploredIds: Set<string>;
  onSelectNode: (id: string) => void;
};

export function InteractiveLifecycleDiagram({
  title,
  subtitle,
  nodes,
  activeNodeId,
  exploredIds,
  onSelectNode,
}: Props) {
  const [, setLocation] = useLocation();
  const activeIndex = useMemo(
    () => Math.max(0, nodes.findIndex((n) => n.id === activeNodeId)),
    [nodes, activeNodeId],
  );
  const active = nodes[activeIndex] ?? nodes[0];
  if (!active) return null;

  const exploredCount = nodes.filter((n) => exploredIds.has(n.id)).length;
  const allDone = exploredCount >= nodes.length;

  return (
    <Card className="border-primary/20 shadow-sm">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Compass className="h-5 w-5 text-primary" />
            <div>
              <CardTitle className="text-base">{title}</CardTitle>
              <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant={allDone ? "default" : "secondary"} className="tabular-nums">
              تم استكشاف {exploredCount} / {nodes.length} خطوات
            </Badge>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={activeIndex === 0}
                onClick={() => onSelectNode(nodes[activeIndex - 1].id)}
              >
                <ChevronRight className="h-4 w-4" />
                السابق
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={activeIndex >= nodes.length - 1}
                onClick={() => onSelectNode(nodes[activeIndex + 1].id)}
              >
                التالي
                <ChevronLeft className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Interactive RTL Visual Flow Canvas */}
        <div className="rounded-xl border border-border bg-muted/30 p-3 overflow-x-auto">
          <div className="flex items-stretch gap-2 min-w-[680px]">
            {nodes.map((node, idx) => {
              const isSelected = node.id === active.id;
              const isExplored = exploredIds.has(node.id);
              return (
                <div key={node.id} className="flex items-center flex-1 gap-2">
                  <button
                    type="button"
                    onClick={() => onSelectNode(node.id)}
                    className={[
                      "group relative flex-1 text-start rounded-xl border p-3 transition-all cursor-pointer",
                      isSelected
                        ? "border-primary bg-primary text-primary-foreground shadow-md ring-2 ring-primary/30"
                        : isExplored
                          ? "border-primary/40 bg-background hover:border-primary"
                          : "border-border bg-background hover:border-primary/50 hover:bg-muted/40",
                    ].join(" ")}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <span
                        className={[
                          "inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold tabular-nums",
                          isSelected
                            ? "bg-primary-foreground text-primary"
                            : "bg-primary/10 text-primary",
                        ].join(" ")}
                      >
                        {node.stepNumber}
                      </span>
                      {isExplored && (
                        <CheckCircle2
                          className={
                            isSelected
                              ? "h-4 w-4 text-primary-foreground"
                              : "h-4 w-4 text-primary"
                          }
                        />
                      )}
                    </div>
                    <div className="font-semibold text-sm leading-snug">{node.shortLabel}</div>
                    <div
                      className={[
                        "text-xs mt-1 truncate",
                        isSelected ? "text-primary-foreground/85" : "text-muted-foreground",
                      ].join(" ")}
                    >
                      {node.roleOwner}
                    </div>
                  </button>
                  {idx < nodes.length - 1 && (
                    <ArrowLeft
                      className={
                        idx < activeIndex
                          ? "h-4 w-4 shrink-0 text-primary"
                          : "h-4 w-4 shrink-0 text-muted-foreground/60"
                      }
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Active Step Inspector Panel */}
        <div className="rounded-xl border border-border bg-background p-4 space-y-3.5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <Badge variant="default" className="tabular-nums">
                  الخطوة {active.stepNumber}
                </Badge>
                <Badge variant="outline">المسؤول: {active.roleOwner}</Badge>
              </div>
              <h3 className="text-base font-bold mt-2">{active.title}</h3>
            </div>
            <Button
              type="button"
              size="sm"
              onClick={() => setLocation(active.route)}
              className="gap-1.5"
            >
              افتح الشاشة الآن
              <ArrowUpLeft className="h-4 w-4" />
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 rounded-lg bg-muted/50 px-3 py-2 text-xs">
            <span className="font-semibold text-primary">المسار المباشر:</span>
            {active.clickPath.map((crumb, idx) => (
              <span key={`${active.id}-c-${idx}`} className="inline-flex items-center gap-1.5">
                <span className="rounded border border-border bg-background px-2 py-0.5 font-medium">
                  {crumb}
                </span>
                {idx < active.clickPath.length - 1 && (
                  <ArrowLeft className="h-3 w-3 text-muted-foreground" />
                )}
              </span>
            ))}
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <div className="rounded-lg border border-border bg-muted/20 p-3">
              <div className="text-xs font-bold text-foreground mb-1">ماذا يحدث في هذه المرحلة؟</div>
              <p className="text-sm text-muted-foreground leading-relaxed">{active.whatHappens}</p>
            </div>
            <div className="rounded-lg border border-border bg-muted/20 p-3">
              <div className="text-xs font-bold text-foreground mb-1">الأثر المالي والمخزني المترتب</div>
              <p className="text-sm text-muted-foreground leading-relaxed">
                {active.financialOrStockImpact}
              </p>
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <div className="rounded-lg border border-primary/30 bg-primary/5 p-3">
              <div className="flex items-center gap-1.5 text-xs font-bold text-primary mb-1">
                <ShieldCheck className="h-4 w-4" />
                القاعدة الصحيحة المعتمدة
              </div>
              <p className="text-sm leading-relaxed">{active.rightRule}</p>
            </div>
            <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
              <div className="flex items-center gap-1.5 text-xs font-bold text-destructive mb-1">
                <TriangleAlert className="h-4 w-4" />
                تجنب هذا الخطأ الشائع
              </div>
              <p className="text-sm leading-relaxed">{active.wrongTrap}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs font-medium">
            <Sparkles className="h-4 w-4 shrink-0 text-primary" />
            <span>{active.cheerTip}</span>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
