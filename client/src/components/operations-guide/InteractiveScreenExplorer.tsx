import { useMemo } from "react";
import { useLocation } from "wouter";
import {
  ArrowUpLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Keyboard,
  Monitor,
  ShieldAlert,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import type { InteractiveScreenBlueprint } from "@shared/operationsGuideTypes";

type Props = {
  blueprint: InteractiveScreenBlueprint;
  activePinId: string;
  exploredPinIds: Set<string>;
  onSelectPin: (pinId: string) => void;
};

export function InteractiveScreenExplorer({
  blueprint,
  activePinId,
  exploredPinIds,
  onSelectPin,
}: Props) {
  const [, setLocation] = useLocation();
  const activeIdx = useMemo(
    () => Math.max(0, blueprint.pins.findIndex((p) => p.id === activePinId)),
    [blueprint.pins, activePinId],
  );
  const activePin = blueprint.pins[activeIdx] ?? blueprint.pins[0];
  if (!activePin) return null;

  const exploredCount = blueprint.pins.filter((p) => exploredPinIds.has(p.id)).length;

  return (
    <Card className="border-border shadow-sm">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Monitor className="h-5 w-5 text-primary" />
            <div>
              <CardTitle className="text-base">{blueprint.title}</CardTitle>
              <p className="text-xs text-muted-foreground mt-0.5">{blueprint.subtitle}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant={exploredCount >= blueprint.pins.length ? "default" : "secondary"} className="tabular-nums">
              تم فحص {exploredCount} / {blueprint.pins.length} نقاط
            </Badge>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={activeIdx === 0}
              onClick={() => onSelectPin(blueprint.pins[activeIdx - 1].id)}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={activeIdx >= blueprint.pins.length - 1}
              onClick={() => onSelectPin(blueprint.pins[activeIdx + 1].id)}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="grid gap-4 lg:grid-cols-12">
        {/* Interactive Simulated ERP Screen */}
        <div className="lg:col-span-7 rounded-xl border border-border overflow-hidden bg-muted/20">
          <div className="flex items-center justify-between gap-2 bg-foreground text-background px-3 py-2 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-destructive inline-block" />
              <span className="h-2.5 w-2.5 rounded-full bg-muted-foreground inline-block" />
              <span className="h-2.5 w-2.5 rounded-full bg-primary inline-block" />
            </div>
            <span className="font-mono text-[11px] opacity-90" dir="ltr">
              alarabiya.online{blueprint.route}
            </span>
            <span className="text-[11px] opacity-80">محاكاة تفاعلية آمنة</span>
          </div>

          <div className="p-4 space-y-3">
            <div className="grid gap-2.5 sm:grid-cols-2">
              {blueprint.pins.map((pin) => {
                const selected = pin.id === activePin.id;
                const explored = exploredPinIds.has(pin.id);
                return (
                  <button
                    key={pin.id}
                    type="button"
                    onClick={() => onSelectPin(pin.id)}
                    className={[
                      "relative text-start rounded-xl border p-3 transition-all cursor-pointer",
                      pin.zone === "action" ? "sm:col-span-2" : "",
                      selected
                        ? "border-primary bg-primary/10 ring-2 ring-primary/30 shadow-sm"
                        : "border-border bg-background hover:border-primary/50",
                    ].join(" ")}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-xs font-semibold text-muted-foreground">{pin.label}</span>
                      <span className="inline-flex items-center gap-1">
                        {explored && <CheckCircle2 className="h-3.5 w-3.5 text-primary" />}
                        <span
                          className={[
                            "inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold tabular-nums",
                            selected
                              ? "bg-destructive text-destructive-foreground"
                              : "bg-primary text-primary-foreground",
                          ].join(" ")}
                        >
                          {pin.num}
                        </span>
                      </span>
                    </div>
                    <div className="text-sm font-bold text-foreground">{pin.demoValue}</div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Active Hotspot Detail Inspector */}
        <div className="lg:col-span-5 rounded-xl border border-border bg-background p-4 flex flex-col justify-between gap-4">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <Badge variant="destructive" className="tabular-nums">
                النقطة المرقمة #{activePin.num}
              </Badge>
              {activePin.shortcut && (
                <Badge variant="outline" className="gap-1 font-mono" dir="ltr">
                  <Keyboard className="h-3 w-3" />
                  {activePin.shortcut}
                </Badge>
              )}
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{activePin.label}</div>
              <h3 className="text-base font-bold mt-0.5">{activePin.title}</h3>
            </div>
            <p className="text-sm text-muted-foreground leading-relaxed">{activePin.explanation}</p>
            {activePin.guardNote && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs leading-relaxed">
                <div className="flex items-center gap-1.5 font-bold text-destructive mb-1">
                  <ShieldAlert className="h-4 w-4" />
                  تنبيه مهم قبل التنفيذ
                </div>
                {activePin.guardNote}
              </div>
            )}
          </div>

          <Button
            type="button"
            variant="outline"
            className="w-full gap-1.5"
            onClick={() => setLocation(blueprint.route)}
          >
            جربها على الشاشة الحقيقية الآن
            <ArrowUpLeft className="h-4 w-4" />
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
