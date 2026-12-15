import { useMemo, useState } from "react";
import {
  Award,
  BookMarked,
  CheckCircle2,
  ClipboardList,
  Lock,
  Search,
  ShieldCheck,
  TriangleAlert,
  Wrench,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import type { OperationsGuideDetail } from "@shared/operationsGuideTypes";

type Props = {
  guide: OperationsGuideDetail;
  checkedDays: Set<string>;
  onToggleDay: (day: string) => void;
};

export function GuideSupportSections({ guide, checkedDays, onToggleDay }: Props) {
  const [troubleQuery, setTroubleQuery] = useState("");

  const filteredTroubleshoot = useMemo(() => {
    const q = troubleQuery.trim().toLowerCase();
    if (!q) return guide.troubleshooting;
    return guide.troubleshooting.filter(
      (item) =>
        item.issue.toLowerCase().includes(q) ||
        item.cause.toLowerCase().includes(q) ||
        item.fix.toLowerCase().includes(q),
    );
  }, [guide.troubleshooting, troubleQuery]);

  return (
    <div className="space-y-4">
      {/* Glossary */}
      <Card className="border-border shadow-sm">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <BookMarked className="h-5 w-5 text-primary" />
            <CardTitle className="text-base">قاموس المصطلحات السريع</CardTitle>
          </div>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2">
          {guide.glossary.map((g) => (
            <div key={g.term} className="rounded-lg border border-border bg-muted/20 p-3">
              <div className="font-bold text-sm text-foreground">{g.term}</div>
              <p className="text-xs text-muted-foreground mt-1 leading-relaxed">{g.definition}</p>
            </div>
          ))}
        </CardContent>
      </Card>

      {/* Wrong vs Right Comparisons */}
      <Card className="border-border shadow-sm">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" />
            <CardTitle className="text-base">أخطر الأخطاء المكلفة — الشغل الغلط مقابل الصح</CardTitle>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {guide.comparisons.map((c) => (
            <div key={c.scenario} className="rounded-xl border border-border overflow-hidden">
              <div className="bg-muted/50 px-3.5 py-2 text-sm font-bold">{c.scenario}</div>
              <div className="grid md:grid-cols-2 divide-y md:divide-y-0 md:divide-x md:divide-x-reverse divide-border">
                <div className="p-3 bg-destructive/5">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-destructive mb-1">
                    <TriangleAlert className="h-3.5 w-3.5" />
                    الشغل الغلط
                  </div>
                  <p className="text-xs leading-relaxed">{c.wrong}</p>
                </div>
                <div className="p-3 bg-primary/5">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-primary mb-1">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    الشغل الصح
                  </div>
                  <p className="text-xs leading-relaxed">{c.right}</p>
                </div>
              </div>
              <div className="border-t border-border bg-muted/20 px-3.5 py-2 text-xs text-muted-foreground">
                <span className="font-bold text-foreground">الأثر المالي والتشغيلي: </span>
                {c.impact}
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      {/* 30-Second Troubleshooting Live Filter */}
      <Card className="border-border shadow-sm">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Wrench className="h-5 w-5 text-destructive" />
              <div>
                <CardTitle className="text-base">الإسعاف السريع للمشاكل (الحل خلال 30 ثانية)</CardTitle>
                <p className="text-xs text-muted-foreground mt-0.5">
                  اكتب أي كلمة من المشكلة أو رسالة الخطأ لتجد الحل الفوري
                </p>
              </div>
            </div>
            <div className="relative w-full sm:w-64">
              <Search className="h-4 w-4 text-muted-foreground absolute start-2.5 top-2.5" />
              <Input
                value={troubleQuery}
                onChange={(e) => setTroubleQuery(e.target.value)}
                placeholder="ابحث مثل: باركود، فرق، بصمة..."
                className="ps-8 h-9 text-xs"
              />
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-2.5">
          {filteredTroubleshoot.length === 0 ? (
            <p className="text-xs text-muted-foreground text-center py-4">
              لا توجد نتائج مطابقة لبحثك في هذا الدليل.
            </p>
          ) : (
            filteredTroubleshoot.map((item) => (
              <div key={item.issue} className="rounded-xl border border-border p-3.5 space-y-1.5">
                <div className="font-bold text-sm text-destructive">{item.issue}</div>
                <div className="grid gap-2 md:grid-cols-3 text-xs pt-1">
                  <div>
                    <span className="font-semibold text-muted-foreground">السبب: </span>
                    <span>{item.cause}</span>
                  </div>
                  <div>
                    <span className="font-semibold text-primary">الحل بـ 30 ثانية: </span>
                    <span className="font-medium">{item.fix}</span>
                  </div>
                  <div>
                    <span className="font-semibold text-foreground">متى ترفعها للمدير: </span>
                    <span className="text-muted-foreground">{item.escalate}</span>
                  </div>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      {/* Interactive Checkable Onboarding / Routine Plan */}
      <Card className="border-border shadow-sm">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ClipboardList className="h-5 w-5 text-primary" />
              <CardTitle className="text-base">
                {guide.confidential ? "إيقاع القيادة والمتابعة الدورية" : "خطة تأهيل أول 7 أيام التفاعلية"}
              </CardTitle>
            </div>
            <Badge variant="secondary" className="tabular-nums">
              أُنجز {guide.onboardingDays.filter((d) => checkedDays.has(d.day)).length} /{" "}
              {guide.onboardingDays.length}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-2">
          {guide.onboardingDays.map((day) => {
            const done = checkedDays.has(day.day);
            return (
              <label
                key={day.day}
                className={[
                  "flex items-start gap-3 rounded-lg border p-3 cursor-pointer transition-colors",
                  done ? "border-primary/40 bg-primary/5" : "border-border hover:bg-muted/30",
                ].join(" ")}
              >
                <Checkbox checked={done} onCheckedChange={() => onToggleDay(day.day)} className="mt-0.5" />
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={done ? "default" : "outline"}>{day.day}</Badge>
                    <span className="font-bold text-sm">{day.focus}</span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">{day.task}</p>
                </div>
              </label>
            );
          })}
        </CardContent>
      </Card>

      {/* Strictly Owner/Admin Answer Keys (only exists on HB7 from server) */}
      {guide.executiveAnswerKeys && guide.executiveAnswerKeys.length > 0 && (
        <Card className="border-destructive/40 shadow-sm">
          <CardHeader className="pb-3 bg-destructive/5 border-b border-destructive/20">
            <div className="flex items-center gap-2">
              <Lock className="h-5 w-5 text-destructive" />
              <div>
                <CardTitle className="text-base text-destructive">
                  مفتاح الإجابات النموذجية لتقييم الكادر (30 موقفاً — سري للمالك فقط)
                </CardTitle>
                <p className="text-xs text-muted-foreground mt-0.5">
                  معزول خادمياً في كتيب الإدارة العليا فقط — لا يظهر لأي حساب تشغيلي
                </p>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4 pt-4">
            {guide.executiveAnswerKeys.map((grp) => (
              <div key={grp.department} className="space-y-2">
                <div className="flex items-center gap-2 font-bold text-sm">
                  <Award className="h-4 w-4 text-primary" />
                  <span>{grp.department}</span>
                </div>
                <div className="grid gap-2 md:grid-cols-2">
                  {grp.items.map((item, idx) => (
                    <div key={`${grp.department}-${idx}`} className="rounded-lg border border-border p-3 text-xs space-y-1">
                      <div className="font-bold text-foreground">
                        س{idx + 1}: {item.q}
                      </div>
                      <div className="text-primary font-medium leading-relaxed">{item.a}</div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
