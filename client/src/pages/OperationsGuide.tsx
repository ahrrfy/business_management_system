import { useEffect, useMemo, useState } from "react";
import {
  Award,
  BookOpen,
  CheckCircle2,
  Lock,
  Sparkles,
  Trophy,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { PageHeader } from "@/components/PageHeader";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { InteractiveLifecycleDiagram } from "@/components/operations-guide/InteractiveLifecycleDiagram";
import { InteractiveScreenExplorer } from "@/components/operations-guide/InteractiveScreenExplorer";
import { InteractiveQuizPanel } from "@/components/operations-guide/InteractiveQuizPanel";
import { DiagramGalleryModal } from "@/components/operations-guide/DiagramGalleryModal";
import { GuideSupportSections } from "@/components/operations-guide/GuideSupportSections";
import type { GuideId } from "@shared/operationsGuideTypes";

function initialGuideFromSearch(): GuideId | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("guide");
  if (!raw) return null;
  return raw as GuideId;
}

export default function OperationsGuide() {
  const utils = trpc.useUtils();
  const catalogQuery = trpc.operationsGuide.catalog.useQuery();
  const [selectedId, setSelectedId] = useState<GuideId | null>(initialGuideFromSearch);
  const [viewMode, setViewMode] = useState<"guide" | "team">("guide");

  const [activeNodeId, setActiveNodeId] = useState<string>("");
  const [exploredNodes, setExploredNodes] = useState<Set<string>>(() => new Set());
  const [activePinId, setActivePinId] = useState<string>("");
  const [exploredPins, setExploredPins] = useState<Set<string>>(() => new Set());
  const [checkedDays, setCheckedDays] = useState<Set<string>>(() => new Set());
  const [quizAnswers, setQuizAnswers] = useState<Record<string, number>>({});

  const accessibleItems = catalogQuery.data?.items ?? [];

  useEffect(() => {
    if (!accessibleItems.length) return;
    if (!selectedId || !accessibleItems.some((item) => item.id === selectedId)) {
      setSelectedId(accessibleItems[0].id);
    }
  }, [accessibleItems, selectedId]);

  const selectedAccessible = Boolean(
    selectedId && accessibleItems.some((item) => item.id === selectedId),
  );

  const detailQuery = trpc.operationsGuide.get.useQuery(
    { guideId: selectedId! },
    { enabled: selectedAccessible },
  );

  const teamReportQuery = trpc.operationsGuide.acknowledgmentReport.useQuery(undefined, {
    enabled: viewMode === "team" && Boolean(catalogQuery.data?.canViewTeamReport),
  });

  const guide = detailQuery.data;

  useEffect(() => {
    if (!guide) return;
    const firstNode = guide.lifecycleNodes[0]?.id ?? "";
    const firstPin = guide.screenBlueprint.pins[0]?.id ?? "";
    setActiveNodeId(firstNode);
    setExploredNodes(firstNode ? new Set([firstNode]) : new Set());
    setActivePinId(firstPin);
    setExploredPins(firstPin ? new Set([firstPin]) : new Set());
    setCheckedDays(new Set());
    setQuizAnswers({});
  }, [guide?.id]);

  const mastery = useMemo(() => {
    if (!guide) return { percent: 0, quizScore: null as number | null };
    const totalNodes = guide.lifecycleNodes.length || 1;
    const totalPins = guide.screenBlueprint.pins.length || 1;
    const nodeRatio = Math.min(1, exploredNodes.size / totalNodes);
    const pinRatio = Math.min(1, exploredPins.size / totalPins);
    const hasQuiz = guide.practiceQuiz.length > 0;
    const correctCount = guide.practiceQuiz.filter((q) => quizAnswers[q.id] === q.correctIndex).length;
    const quizScore = hasQuiz ? Math.round((correctCount / guide.practiceQuiz.length) * 100) : null;
    const quizRatio = hasQuiz ? correctCount / guide.practiceQuiz.length : 1;
    const ackBonus = guide.acknowledgedVersion === guide.version ? 1 : 0;
    const percent = Math.round(nodeRatio * 35 + pinRatio * 25 + quizRatio * 30 + ackBonus * 10);
    return { percent, quizScore };
  }, [guide, exploredNodes, exploredPins, quizAnswers]);

  const ackMutation = trpc.operationsGuide.acknowledge.useMutation({
    onSuccess: async () => {
      toast.success("عاشت إيدك! تم توثيق إقرارك بقراءة الدليل وإضافة شارة الإتمام لحسابك.");
      await Promise.all([
        utils.operationsGuide.catalog.invalidate(),
        selectedId ? utils.operationsGuide.get.invalidate({ guideId: selectedId }) : Promise.resolve(),
        utils.operationsGuide.acknowledgmentReport.invalidate(),
      ]);
    },
    onError: (err) => {
      toast.error(err.message || "تعذر تسجيل الإقرار حالياً، حاول مرة أخرى.");
    },
  });

  const handleSelectNode = (nodeId: string) => {
    setActiveNodeId(nodeId);
    setExploredNodes((prev) => new Set(prev).add(nodeId));
  };

  const handleSelectPin = (pinId: string) => {
    setActivePinId(pinId);
    setExploredPins((prev) => new Set(prev).add(pinId));
  };

  const handleToggleDay = (day: string) => {
    setCheckedDays((prev) => {
      const next = new Set(prev);
      if (next.has(day)) next.delete(day);
      else next.add(day);
      return next;
    });
  };

  return (
    <div className="space-y-5 pb-10">
      <PageHeader
        title="دليل التشغيل التفاعلي وتأهيل الكادر"
        description="كتيبات معزولة حسب دورك مع مخططات تفاعلية عالية الدقة ومستكشف الشاشات وشارات الإتقان"
        icon={<BookOpen className="h-5 w-5" />}
        actions={
          catalogQuery.data?.canViewTeamReport ? (
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={viewMode === "guide" ? "default" : "outline"}
                onClick={() => setViewMode("guide")}
                className="gap-1.5"
              >
                <BookOpen className="h-4 w-4" />
                الأدلة التفاعلية
              </Button>
              <Button
                type="button"
                size="sm"
                variant={viewMode === "team" ? "default" : "outline"}
                onClick={() => setViewMode("team")}
                className="gap-1.5"
              >
                <Trophy className="h-4 w-4" />
                لوحة المتقنين والإقرارات
              </Button>
            </div>
          ) : undefined
        }
      />

      {catalogQuery.isLoading ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            جاري تجهيز أدلة قسمك المصرح بها...
          </CardContent>
        </Card>
      ) : catalogQuery.isError ? (
        <Card className="border-destructive/40">
          <CardContent className="py-8 text-center space-y-3">
            <p className="text-sm text-destructive">تعذر تحميل قائمة الأدلة التشغيلية.</p>
            <Button type="button" variant="outline" size="sm" onClick={() => catalogQuery.refetch()}>
              إعادة المحاولة
            </Button>
          </CardContent>
        </Card>
      ) : viewMode === "team" && catalogQuery.data?.canViewTeamReport ? (
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <Users className="h-5 w-5 text-primary" />
              <div>
                <CardTitle className="text-base">لوحة المتقنين والمبادرين — إقرارات الكادر ({catalogQuery.data.version})</CardTitle>
                <p className="text-xs text-muted-foreground mt-0.5">
                  متابعة الموظفين الذين أتمّوا قراءة أدلتهم ونتائج اختباراتهم لتكريمهم وتحفيز الفريق
                </p>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            {teamReportQuery.isLoading ? (
              <p className="text-sm text-muted-foreground py-6 text-center">جاري تحميل سجل الإقرارات...</p>
            ) : !teamReportQuery.data?.rows.length ? (
              <p className="text-sm text-muted-foreground py-6 text-center">
                لم يسجّل أي موظف إقراره على الإصدار الحالي بعد — شجّع فريقك ليبدأ أول إتمام اليوم!
              </p>
            ) : (
              <div className="grid gap-2.5 md:grid-cols-2">
                {teamReportQuery.data.rows.map((row) => (
                  <div
                    key={`${row.userId}-${row.guideId}`}
                    className="flex items-center justify-between gap-3 rounded-xl border border-border p-3.5"
                  >
                    <div className="min-w-0">
                      <div className="font-bold text-sm truncate">{row.userName}</div>
                      <div className="text-xs text-muted-foreground truncate">
                        {row.guideTitle} • {row.branchName}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {row.practiceScore !== null && (
                        <Badge variant={row.practiceScore >= 80 ? "default" : "secondary"} className="tabular-nums">
                          {row.practiceScore}%
                        </Badge>
                      )}
                      <Badge variant="outline">{row.version}</Badge>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-5 lg:grid-cols-12">
          {/* Authorized Handbooks Sidebar Selector */}
          <div className="lg:col-span-3 space-y-2.5">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">الأدلة المتاحة لصلاحيتك</CardTitle>
                <p className="text-xs text-muted-foreground tabular-nums">
                  أتممت {catalogQuery.data?.acknowledgedCurrentCount ?? 0} من{" "}
                  {catalogQuery.data?.totalAccessibleCount ?? 0} أدلة
                </p>
              </CardHeader>
              <CardContent className="space-y-2">
                {accessibleItems.map((item) => {
                  const active = item.id === selectedId;
                  const acked = item.acknowledgedVersion === item.version;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSelectedId(item.id)}
                      className={[
                        "w-full text-start rounded-xl border p-3 transition-all cursor-pointer space-y-1",
                        active
                          ? item.confidential
                            ? "border-destructive bg-destructive/10 ring-1 ring-destructive/40"
                            : "border-primary bg-primary/10 ring-1 ring-primary/40"
                          : "border-border bg-background hover:border-primary/40",
                      ].join(" ")}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="text-[11px] font-bold text-muted-foreground flex items-center gap-1">
                          {item.confidential && <Lock className="h-3 w-3 text-destructive" />}
                          {item.numberLabel}
                        </span>
                        {acked && <CheckCircle2 className="h-4 w-4 text-primary shrink-0" />}
                      </div>
                      <div className="font-bold text-xs leading-snug">{item.title}</div>
                    </button>
                  );
                })}
              </CardContent>
            </Card>
          </div>

          {/* Interactive Main Workspace */}
          <div className="lg:col-span-9 space-y-5">
            {detailQuery.isError ? (
              <Card className="border-destructive/40">
                <CardContent className="py-10 text-center space-y-3">
                  <p className="text-sm text-destructive">
                    {detailQuery.error?.message || "تعذر تحميل محتوى هذا الدليل حالياً."}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => detailQuery.refetch()}
                  >
                    إعادة المحاولة
                  </Button>
                </CardContent>
              </Card>
            ) : detailQuery.isLoading || !guide ? (
              <Card>
                <CardContent className="py-12 text-center text-sm text-muted-foreground">
                  جاري فتح الدليل التفاعلي والمخططات...
                </CardContent>
              </Card>
            ) : (
              <>
                {/* Morale + Mastery Header Card */}
                <Card className={guide.confidential ? "border-destructive/40" : "border-primary/30"}>
                  <CardContent className="pt-5 space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <Badge variant={guide.confidential ? "destructive" : "default"}>
                            {guide.numberLabel}
                          </Badge>
                          <Badge variant="outline">{guide.version}</Badge>
                          {guide.acknowledgedVersion === guide.version && (
                            <Badge variant="secondary" className="gap-1">
                              <CheckCircle2 className="h-3.5 w-3.5 text-primary" />
                              تم الإقرار والتوثيق
                            </Badge>
                          )}
                        </div>
                        <h2 className="text-lg font-bold">{guide.title}</h2>
                        <p className="text-xs text-muted-foreground">{guide.subtitle}</p>
                      </div>
                      <div className="min-w-[190px] rounded-xl border border-border bg-muted/30 p-3 space-y-1.5">
                        <div className="flex items-center justify-between text-xs font-bold">
                          <span>تقدم الإتقان</span>
                          <span className="tabular-nums text-primary">{mastery.percent}%</span>
                        </div>
                        <Progress value={mastery.percent} className="h-2" />
                        <p className="text-[11px] text-muted-foreground">
                          استكشف المخطط والشاشة والاختبار للوصول إلى 100%
                        </p>
                      </div>
                    </div>

                    <div className="rounded-xl border border-primary/20 bg-primary/5 p-3.5 space-y-2.5">
                      <div className="flex items-center gap-1.5 text-xs font-bold text-primary">
                        <Sparkles className="h-4 w-4" />
                        <span>{guide.morale.kicker}</span>
                      </div>
                      <div className="font-bold text-sm">{guide.morale.title}</div>
                      <p className="text-xs text-muted-foreground leading-relaxed">{guide.morale.message}</p>
                      <div className="grid gap-2 sm:grid-cols-3 pt-1">
                        {guide.morale.milestones.map((m, idx) => (
                          <div key={m.badge} className="rounded-lg border border-border bg-background p-2.5 text-xs">
                            <div className="flex items-center gap-1.5 font-bold">
                              <Award className="h-3.5 w-3.5 text-primary shrink-0" />
                              <span>
                                مستوى {idx + 1}: {m.badge}
                              </span>
                            </div>
                            <p className="text-muted-foreground mt-1 leading-snug">{m.desc}</p>
                          </div>
                        ))}
                      </div>
                    </div>
                  </CardContent>
                </Card>

                {/* 1. Interactive Lifecycle Diagram */}
                <InteractiveLifecycleDiagram
                  title={guide.lifecycleTitle}
                  subtitle={guide.lifecycleSubtitle}
                  nodes={guide.lifecycleNodes}
                  activeNodeId={activeNodeId}
                  exploredIds={exploredNodes}
                  onSelectNode={handleSelectNode}
                />

                {/* 2. Interactive Annotated Screen Explorer */}
                <InteractiveScreenExplorer
                  blueprint={guide.screenBlueprint}
                  activePinId={activePinId}
                  exploredPinIds={exploredPins}
                  onSelectPin={handleSelectPin}
                />

                {/* 3. High-Res Zoomable Diagrams Gallery */}
                <DiagramGalleryModal diagrams={guide.diagrams} />

                {/* 4. Glossary + Wrong/Right + Troubleshooting + Onboarding + Owner Answer Keys */}
                <GuideSupportSections
                  guide={guide}
                  checkedDays={checkedDays}
                  onToggleDay={handleToggleDay}
                />

                {/* 5. Interactive Self-Check Quiz */}
                <InteractiveQuizPanel
                  questions={guide.practiceQuiz}
                  answers={quizAnswers}
                  onSelectAnswer={(qId, idx) => setQuizAnswers((prev) => ({ ...prev, [qId]: idx }))}
                  onReset={() => setQuizAnswers({})}
                />

                {/* 6. Audited Acknowledgment & Recognition Bar */}
                <Card className="border-primary/40 bg-primary/5">
                  <CardContent className="pt-5 flex flex-wrap items-center justify-between gap-4">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 font-bold text-sm">
                        <Award className="h-5 w-5 text-primary" />
                        <span>توثيق إتمام التدريب ونيل شارة الدليل ({guide.version})</span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        بالضغط على الإقرار يتسجل إتمامك ونتيجتك في سجل التدقيق ولوحة المتقنين للإدارة.
                      </p>
                    </div>
                    <Button
                      type="button"
                      disabled={ackMutation.isPending}
                      onClick={() =>
                        ackMutation.mutate({
                          guideId: guide.id,
                          practiceScore: mastery.quizScore ?? undefined,
                          exploredNodesCount: exploredNodes.size,
                          exploredPinsCount: exploredPins.size,
                        })
                      }
                      className="gap-1.5"
                    >
                      <CheckCircle2 className="h-4 w-4" />
                      {ackMutation.isPending
                        ? "جاري التوثيق..."
                        : guide.acknowledgedVersion === guide.version
                          ? "تحديث الإقرار والنتيجة"
                          : "أقر بقراءة وفهم الدليل"}
                    </Button>
                  </CardContent>
                </Card>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
