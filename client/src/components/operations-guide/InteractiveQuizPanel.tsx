import { useMemo } from "react";
import { Award, CheckCircle2, HelpCircle, RotateCcw, XCircle } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import type { InteractiveQuizQuestion } from "@shared/operationsGuideTypes";

type Props = {
  questions: InteractiveQuizQuestion[];
  answers: Record<string, number>;
  onSelectAnswer: (questionId: string, optionIndex: number) => void;
  onReset: () => void;
};

export function InteractiveQuizPanel({
  questions,
  answers,
  onSelectAnswer,
  onReset,
}: Props) {
  const stats = useMemo(() => {
    const answered = questions.filter((q) => answers[q.id] !== undefined).length;
    const correct = questions.filter((q) => answers[q.id] === q.correctIndex).length;
    const score = questions.length > 0 ? Math.round((correct / questions.length) * 100) : 0;
    return { answered, correct, score };
  }, [questions, answers]);

  if (questions.length === 0) return null;

  return (
    <Card className="border-primary/20 shadow-sm">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <HelpCircle className="h-5 w-5 text-primary" />
            <div>
              <CardTitle className="text-base">اختبر فهمك العملي (تفاعل فوري مع تشجيع مباشر)</CardTitle>
              <p className="text-xs text-muted-foreground mt-0.5">
                اختر التصرف الصح لكل موقف واقعي — تقدر تراجع إجابتك فوراً وتكتسب شارة بطل المواقف
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant={stats.score === 100 && stats.answered === questions.length ? "default" : "secondary"} className="tabular-nums">
              النتيجة: {stats.correct} / {questions.length} ({stats.score}%)
            </Badge>
            {stats.answered > 0 && (
              <Button type="button" variant="ghost" size="sm" onClick={onReset} className="gap-1">
                <RotateCcw className="h-3.5 w-3.5" />
                إعادة المحاولة
              </Button>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {stats.answered === questions.length && stats.score === 100 && (
          <div className="flex items-center gap-3 rounded-xl border border-primary/40 bg-primary/10 p-3.5">
            <Award className="h-7 w-7 shrink-0 text-primary" />
            <div>
              <div className="font-bold text-sm">عاشت إيدك — علامة كاملة 100%!</div>
              <p className="text-xs text-muted-foreground mt-0.5">
                أثبتت فهمك الكامل لكل المواقف العملية في هذا القسم. اضغط الآن على زر الإقرار أسفل الصفحة لتوثيق نتيجتك في لوحة المتقنين.
              </p>
            </div>
          </div>
        )}

        <div className="space-y-3">
          {questions.map((q, qIdx) => {
            const picked = answers[q.id];
            const hasPicked = picked !== undefined;
            const isCorrect = picked === q.correctIndex;
            return (
              <div key={q.id} className="rounded-xl border border-border bg-background p-4 space-y-2.5">
                <div className="flex items-start gap-2">
                  <Badge variant="outline" className="shrink-0 tabular-nums">
                    موقف {qIdx + 1}
                  </Badge>
                  <p className="text-sm font-semibold leading-relaxed">{q.question}</p>
                </div>

                <div className="grid gap-2">
                  {q.options.map((opt, optIdx) => {
                    const isThisPicked = picked === optIdx;
                    const showGood = hasPicked && isThisPicked && isCorrect;
                    const showBad = hasPicked && isThisPicked && !isCorrect;
                    return (
                      <button
                        key={`${q.id}-o-${optIdx}`}
                        type="button"
                        onClick={() => onSelectAnswer(q.id, optIdx)}
                        className={[
                          "flex items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-start text-sm transition-all cursor-pointer",
                          showGood
                            ? "border-primary bg-primary/10 font-semibold"
                            : showBad
                              ? "border-destructive bg-destructive/10"
                              : "border-border bg-muted/20 hover:border-primary/50 hover:bg-muted/40",
                        ].join(" ")}
                      >
                        <span>{opt}</span>
                        {showGood && <CheckCircle2 className="h-4 w-4 shrink-0 text-primary" />}
                        {showBad && <XCircle className="h-4 w-4 shrink-0 text-destructive" />}
                      </button>
                    );
                  })}
                </div>

                {hasPicked && (
                  <div
                    className={[
                      "rounded-lg px-3 py-2 text-xs leading-relaxed",
                      isCorrect
                        ? "bg-primary/10 text-foreground border border-primary/30"
                        : "bg-destructive/5 text-destructive border border-destructive/30",
                    ].join(" ")}
                  >
                    {isCorrect ? q.correctFeedback : q.retryHint}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}
