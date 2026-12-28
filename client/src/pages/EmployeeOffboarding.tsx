import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
// تصفية خروج الموظف — شاشة قراءةٍ فقط تجمع ذمّة الموظّف عبر ستّ وحدات قبل إنهاء خدمته.
//
// عمداً بلا أزرار إجراء: كل بندٍ يوجّه للشاشة المخوَّلة بمعالجته بحوكمتها وSODها. إضافةُ
// «أغلق الوردية من هنا» تخلق باباً ثانياً بلا الحوكمة نفسها — وهذا ما تتجنّبه الشاشة.
import { useEffect, useState } from "react";
import { Link, useSearch } from "wouter";
import { AlertTriangle, CheckCircle2, ExternalLink, Printer, Receipt, ShieldAlert } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { fmt } from "@/lib/money";
import { printDoc } from "@/lib/printing/print";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState, ErrorState } from "@/components/PageState";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { AppSelect } from "@/components/ui/AppSelect";
import { cn } from "@/lib/utils";

export default function EmployeeOffboarding() {
  const { can } = useCatalogPeopleOperationAccess();
  const search = useSearch();
  const [employeeId, setEmployeeId] = useState<number | null>(() => {
    const raw = new URLSearchParams(search).get("employee");
    const parsed = raw ? Number(raw) : NaN;
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  });
  useEffect(() => {
    const raw = new URLSearchParams(search).get("employee");
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isInteger(parsed) && parsed > 0) {
      setEmployeeId(parsed);
    }
  }, [search]);
  const list = trpc.employees.list.useQuery({ limit: 200 } as never, { enabled: can("employees.list"), staleTime: 60_000 });
  const clearance = trpc.employees.clearance.useQuery(
    { employeeId: employeeId ?? 0 },
    { enabled: can("employees.clearance") && (employeeId != null && employeeId > 0) },
  );

  const rows = (list.data as { rows?: Array<{ id: number; firstName: string; lastName: string }> } | undefined)?.rows ?? [];

  return (
    <div className="space-y-3">
      <PageHeader
        title="تصفية خروج الموظف"
        description="فحص ذمّة الموظّف عبر الورديات والعُهد والسلف والعمولات والتوصيل والجلسات قبل إنهاء خدمته — يُعالَج كل بند من شاشته المخوَّلة."
        actions={
          clearance.data ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  const cd = clearance.data!;
                  void printDoc({
                    kind: "opening",
                    title: "ملخص براءة ذمة وإخلاء طرف",
                    subtitle: cd.employeeName,
                    meta: [
                      `الرقم الوظيفي: EMP-${employeeId}`,
                      `الحالة: ${cd.clearedToExit ? "مبرأ الذمة للخروج" : cd.clearedForTerminationSettlement ? "جاهز للمقاصة في المخالصة" : `${cd.hardBlockingCount} حواجز صلبة`}`,
                    ],
                    ...(cd.items.length > 0
                      ? {
                          columns: ["البند", "العدد / المبلغ"],
                          rows: cd.items.map((it) => [
                            it.label,
                            it.amount != null ? `${it.count} · ${fmt(it.amount)} د.ع` : String(it.count),
                          ]),
                        }
                      : {}),
                    footer: "توقيع الموظف / الموارد البشرية: ____________________",
                  });
                }}
              >
                <Receipt aria-hidden className="size-3.5" /> طباعة حرارية 80مم
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  const cd = clearance.data!;
                  printReportDoc({
                    title: "وثيقة فحص إخلاء الطرف وبراءة الذمة",
                    docNum: `CLR-${employeeId}`,
                    barcode: `CLR-${employeeId}`,
                    headerExtra: [
                      { label: "الموظف", value: `${cd.employeeName} (EMP-${employeeId})` },
                      {
                        label: "النتيجة",
                        value: cd.clearedToExit
                          ? "مبرأ الذمة — لا موانع للخروج"
                          : cd.clearedForTerminationSettlement
                            ? "جاهز للمقاصة الذرّية في المخالصة"
                            : `توجد ${cd.hardBlockingCount} حواجز صلبة`,
                      },
                    ],
                    columns: [
                      { key: "label", label: "البند" },
                      { key: "cls", label: "التصنيف" },
                      { key: "count", label: "العدد" },
                      { key: "amount", label: "المبلغ", align: "left" },
                      { key: "details", label: "التفاصيل" },
                    ],
                    rows: cd.items.map((it) => ({
                      label: it.label,
                      cls: it.classification === "BLOCKER" ? "يمنع الخروج" : it.classification === "SETTLED_IN_TERMINATION" ? "يُقاصّ في المخالصة" : "تنبيه",
                      count: String(it.count),
                      amount: it.amount != null ? `${fmt(it.amount)} د.ع` : "—",
                      details: it.details.join(" · ") || it.resolveHint,
                    })),
                    emptyText: "لا توجد أي ذمم أو عُهد مفتوحة على الموظف.",
                    signatures: [
                      { label: "إدارة الموارد البشرية" },
                      { label: "الحسابات / أمين المخزن" },
                      { label: "توقيع الموظف" },
                    ],
                  });
                }}
              >
                <Printer aria-hidden className="size-3.5" /> طباعة A4
              </Button>
            </div>
          ) : undefined
        }
      />

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">اختر الموظّف</CardTitle>
        </CardHeader>
        <CardContent className="max-w-md space-y-1">
          <Label htmlFor="offboarding-employee" className="text-xs">الموظّف</Label>
          <AppSelect
            id="offboarding-employee"
            aria-label="الموظّف"
            value={employeeId == null ? "" : String(employeeId)}
            onValueChange={(v) => setEmployeeId(v ? Number(v) : null)}
            className="h-10"
          >
            <option value="">— اختر —</option>
            {rows.map((e) => (
              <option key={e.id} value={e.id}>{`${e.firstName} ${e.lastName}`.trim()}</option>
            ))}
          </AppSelect>
        </CardContent>
      </Card>

      {clearance.isLoading && employeeId != null && <LoadingState />}
      {clearance.error && <ErrorState message={clearance.error.message} />}

      {clearance.data && (
        <>
          <Card
            className={cn(
              "border-2",
              clearance.data.clearedToExit
                ? "border-[var(--sem-pos)]/50 bg-[var(--sem-pos-bg)]"
                : "border-destructive/50 bg-destructive/5",
            )}
          >
            <CardContent className="flex items-start gap-3 p-4">
              {clearance.data.clearedToExit ? (
                <CheckCircle2 aria-hidden className="mt-0.5 size-6 shrink-0 text-[var(--sem-pos)]" />
              ) : (
                <ShieldAlert aria-hidden className="mt-0.5 size-6 shrink-0 text-destructive" />
              )}
              <div className="space-y-1">
                <div className="text-base font-extrabold">
                  {clearance.data.employeeName}
                  {!clearance.data.isActive && (
                    <span className="mr-2 rounded-md bg-muted px-2 py-0.5 text-xs font-bold text-muted-foreground">
                      معطَّل
                    </span>
                  )}
                </div>
                <div className="text-sm font-bold">
                  {clearance.data.clearedToExit
                    ? "لا يوجد ما يمنع إنهاء الخدمة."
                    : clearance.data.clearedForTerminationSettlement
                      ? `لا توجد حواجز صلبة — ${clearance.data.settledInTerminationCount} بند يُقاصّ ذرّياً عند إتمام مخالصة نهاية الخدمة.`
                      : `${clearance.data.hardBlockingCount} حاجز صلب يمنع إتمام المخالصة — عالِجها أولاً.`}
                </div>
                {clearance.data.userId == null && (
                  <div className="text-xs text-muted-foreground">
                    هذا الموظّف بلا حساب دخول — بنود الوردية والجلسات والتوصيل والعمولة لا تنطبق عليه.
                  </div>
                )}
              </div>
            </CardContent>
          </Card>

          {clearance.data.items.length === 0 ? (
            <Card>
              <CardContent className="p-6 text-center text-sm text-muted-foreground">
                لا ذمّة مفتوحة على هذا الموظّف في أيٍّ من الوحدات الستّ.
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {clearance.data.items.map((item) => {
                const isHardBlocker = item.classification === "BLOCKER";
                const isSettledInTerm = item.classification === "SETTLED_IN_TERMINATION";
                return (
                  <Card
                    key={item.key}
                    className={cn(
                      isHardBlocker
                        ? "border-destructive/45 bg-destructive/5"
                        : isSettledInTerm
                          ? "border-primary/40 bg-primary/5"
                          : "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/40",
                    )}
                  >
                    <CardHeader className="flex flex-row items-start justify-between gap-2 pb-2">
                      <CardTitle className="flex items-center gap-2 text-sm font-extrabold">
                        <AlertTriangle
                          aria-hidden
                          className={cn(
                            "size-4",
                            isHardBlocker
                              ? "text-destructive"
                              : isSettledInTerm
                                ? "text-primary"
                                : "text-[var(--sem-warn)]",
                          )}
                        />
                        {item.label}
                        <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs tabular-nums">{item.count}</span>
                      </CardTitle>
                      <span
                        className={cn(
                          "shrink-0 rounded-md px-2 py-0.5 text-2xs font-extrabold",
                          isHardBlocker
                            ? "bg-destructive/15 text-destructive"
                            : isSettledInTerm
                              ? "bg-primary/10 text-primary"
                              : "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]",
                        )}
                      >
                        {isHardBlocker
                          ? "يمنع الخروج"
                          : isSettledInTerm
                            ? "يُقاصّ في المخالصة"
                            : "تنبيه"}
                      </span>
                    </CardHeader>
                    <CardContent className="space-y-2 pt-0">
                      {item.amount != null && (
                        <div className="text-lg font-extrabold tabular-nums" dir="ltr">
                          {fmt(item.amount)} <span className="text-xs font-normal text-muted-foreground">د.ع</span>
                        </div>
                      )}
                      <ul className="space-y-0.5 text-xs text-muted-foreground">
                        {item.details.map((d) => (
                          <li key={d}>• {d}</li>
                        ))}
                      </ul>
                      <p className="text-xs font-semibold">{item.resolveHint}</p>
                      <Link
                        href={item.resolvePath}
                        className="inline-flex items-center gap-1 text-xs font-extrabold text-primary hover:underline"
                      >
                        <ExternalLink aria-hidden className="size-3" /> اذهب للمعالجة
                      </Link>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
