import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { AlertTriangle, Building2, Save, SlidersHorizontal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

interface AttributionPolicyPanelProps {
  canManage: boolean;
  hasWorkOrderBountyPlan: boolean;
}

export function AttributionPolicyPanel({
  canManage,
  hasWorkOrderBountyPlan,
}: AttributionPolicyPanelProps) {
  const utils = trpc.useUtils();
  const branchesQ = trpc.branches.list.useQuery();
  const [selectedBranchVal, setSelectedBranchVal] = useState<string>("");
  const selectedBranchId = selectedBranchVal ? Number(selectedBranchVal) : null;

  const policyQ = trpc.commissions.policies.get.useQuery({
    branchId: selectedBranchId,
  });
  const [techPct, setTechPct] = useState("0");
  const [draftPct, setDraftPct] = useState("50");

  useEffect(() => {
    if (!policyQ.data) return;
    setTechPct(String(Number(policyQ.data.workOrderTechnicianPct ?? 0)));
    setDraftPct(String(Number(policyQ.data.receptionDraftSplitPct ?? 50)));
  }, [policyQ.data]);

  const saveMut = trpc.commissions.policies.upsert.useMutation({
    onSuccess: async () => {
      notify.ok(
        selectedBranchId == null
          ? "حُفظت السياسة العامة لتوزيع نسب أوامر الشغل والاستقبال"
          : "حُفظت سياسة الفرع لتوزيع نسب أوامر الشغل والاستقبال",
      );
      await utils.commissions.policies.get.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  const preview = useMemo(() => {
    const t = Math.min(100, Math.max(0, Number(techPct) || 0));
    const r = Math.max(0, 100 - t);
    const d = Math.min(100, Math.max(0, Number(draftPct) || 0));
    const c = Math.max(0, 100 - d);
    const sampleAmount = 100_000;
    return {
      techPct: t,
      recPct: r,
      techSample: Math.round((sampleAmount * t) / 100),
      recSample: Math.round((sampleAmount * r) / 100),
      draftPct: d,
      cashierPct: c,
    };
  }, [techPct, draftPct]);

  function handleSave() {
    const t = Number(techPct);
    const d = Number(draftPct);
    if (!Number.isFinite(t) || t < 0 || t > 100) {
      return notify.err("نسبة فني المطبعة يجب أن تكون بين 0 و 100");
    }
    if (!Number.isFinite(d) || d < 0 || d > 100) {
      return notify.err("نسبة موظف المسودة يجب أن تكون بين 0 و 100");
    }
    saveMut.mutate({
      branchId: selectedBranchId,
      workOrderTechnicianPct: t.toFixed(2),
      receptionDraftSplitPct: d.toFixed(2),
    });
  }

  return (
    <Card>
      <CardHeader className="py-2.5 px-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-bold flex items-center gap-1.5">
            <SlidersHorizontal className="size-4 text-primary" aria-hidden />
            سياسة توزيع نسب أوامر الشغل ومسودات الاستقبال
          </CardTitle>
          <div className="flex items-center gap-1.5">
            <Building2 className="size-3.5 text-muted-foreground" aria-hidden />
            <AppSelect
              value={selectedBranchVal}
              onValueChange={setSelectedBranchVal}
              aria-label="نطاق سياسة الإسناد"
              className="h-8 w-48 text-xs"
            >
              <option value="">الكل (عام)</option>
              {(branchesQ.data ?? []).map((b) => (
                <option key={b.id} value={String(b.id)}>
                  {b.name}
                </option>
              ))}
            </AppSelect>
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-3.5 pt-0 space-y-3 text-xs">
        {selectedBranchId != null && policyQ.data?.inheritedFromGlobal && (
          <div className="rounded-md border bg-muted/20 px-2.5 py-1.5 text-2xs text-muted-foreground">
            هذا الفرع يرث حالياً القيم من السياسة العامة للشركة — عند الحفظ سيتم إنشاء سياسة مخصّصة لهذا الفرع.
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor="attr-tech-pct" className="font-medium text-foreground">
              حصة فني المطبعة من أمر الشغل (٪)
            </label>
            <Input
              id="attr-tech-pct"
              value={techPct}
              onChange={(e) => setTechPct(e.target.value)}
              dir="ltr"
              inputMode="decimal"
              disabled={!canManage || saveMut.isPending}
              className="h-8 tabular-nums"
              placeholder="0"
            />
            <p className="text-2xs text-muted-foreground">
              الباقي ({preview.recPct.toFixed(0)}٪) يُسند تلقائياً لموظف الاستقبال الذي فتح الأمر.
            </p>
          </div>
          <div className="space-y-1">
            <label htmlFor="attr-draft-pct" className="font-medium text-foreground">
              حصة فاتح مسودة الاستقبال مقابل مُثبّت الدفع (٪)
            </label>
            <Input
              id="attr-draft-pct"
              value={draftPct}
              onChange={(e) => setDraftPct(e.target.value)}
              dir="ltr"
              inputMode="decimal"
              disabled={!canManage || saveMut.isPending}
              className="h-8 tabular-nums"
              placeholder="50"
            />
            <p className="text-2xs text-muted-foreground">
              الباقي ({preview.cashierPct.toFixed(0)}٪) لموظف الكاشير عند اختلافه عن فاتح المسودة.
            </p>
          </div>
        </div>

        <div className="rounded-md border bg-muted/20 px-3 py-2 text-2xs flex flex-wrap items-center justify-between gap-2">
          <span>
            <b>معاينة حية (أمر شغل ١٠٠٬٠٠٠ د.ع):</b> الاستقبال{" "}
            <span className="font-bold tabular-nums" dir="ltr">
              {iqd(preview.recSample)}
            </span>{" "}
            د.ع ({preview.recPct.toFixed(0)}٪) · فني المطبعة{" "}
            <span className="font-bold tabular-nums" dir="ltr">
              {iqd(preview.techSample)}
            </span>{" "}
            د.ع ({preview.techPct.toFixed(0)}٪)
          </span>
          {canManage && (
            <Button
              size="sm"
              className="h-7 px-3 text-xs"
              disabled={saveMut.isPending || policyQ.isLoading}
              onClick={handleSave}
            >
              <Save className="size-3.5 me-1" aria-hidden />
              {saveMut.isPending ? "جارٍ الحفظ…" : "حفظ السياسة"}
            </Button>
          )}
        </div>

        {preview.techPct === 0 && !hasWorkOrderBountyPlan && (
          <div className="flex items-start gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-2 text-2xs text-[var(--sem-warn)]">
            <AlertTriangle className="size-4 shrink-0 mt-0.5" aria-hidden />
            <span>
              تنبيه تشغيلي: حصة فني المطبعة حالياً <b>0٪</b> ولا توجد خطة فيها حافز مقطوع لأمر الشغل؛ إذا رغبت بمكافأة فني المطبعة ارفع نسبته هنا أو أضف حافزاً مقطوعاً في خطته.
            </span>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
