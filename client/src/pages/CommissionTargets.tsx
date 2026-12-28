import { useDigitalGiftOperationAccess as useCommissionOperationAccess } from "@/lib/digitalGiftOperationAccess";
// شاشة «الأهداف الشهرية» — تبويب في hub الموارد البشرية (وحدة الأهداف والعمولات، S2).
//
// شبكة قابلة للتحرير: هدف صافي مبيعات لكل موظف مؤهَّل (مرتبط بحساب، غير منتهي الخدمة) لشهر
// مُنتقى، مع «فعليّ الشهر السابق» مرجعاً. الحفظ دفعة واحدة (upsert)، وتفريغ الحقل يحذف الهدف.
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { MoneyInput } from "@/components/form/MoneyInput";
import { MonthPicker, thisMonth } from "@/components/form/MonthPicker";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState, TableEmptyRow } from "@/components/PageState";
import { CommissionGuide } from "@/components/commissions/CommissionGuide";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { iqd } from "@/lib/hr/ui";
import { employmentStatusLabel } from "@shared/hr";
import { ACTION_LABELS } from "@shared/actionLabels";
import { trpc } from "@/lib/trpc";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { Building2, CopyPlus, Save, X } from "lucide-react";
import { useMemo, useState } from "react";

export default function CommissionTargets() {
  const commissionAccess = useCommissionOperationAccess();
  const utils = trpc.useUtils();
  // مدير الفرع يحرر موظفي فرعه فقط؛ المالية المركزية/الأدمن يحرران الشركة عند FULL.
  const me = trpc.auth.me.useQuery();
  const hasFull = !!me.data?.role &&
    moduleAccessAllowed(me.data.role as RoleKey, (me.data.permissionsOverride ?? null) as PermissionMap | null, "commissions", "FULL", ["manager"]);
  const isCompanyAuthority = me.data?.role === "admin" || me.data?.isOwner === true ||
    (me.data?.role === "accountant" && me.data?.branchId == null);
  const legacyWrite = hasFull && (isCompanyAuthority || (me.data?.role === "manager" && me.data?.branchId != null));
  const canSave = commissionAccess.can("commissions.targets.saveAll", legacyWrite);
  const canCopy = commissionAccess.can("commissions.targets.copyFromPrevious", legacyWrite);
  const canWrite = canSave || canCopy;
  const [period, setPeriod] = useState<string>(thisMonth());
  const grid = commissionAccess.query("commissions.targets.grid", trpc.commissions.targets.grid.useQuery({ period }, { enabled: commissionAccess.can("commissions.targets.grid") }));
  const rows = grid.data ?? [];

  const branchGrid = commissionAccess.query(
    "commissions.targets.grid",
    trpc.commissions.targets.branchGrid.useQuery(
      { period },
      { enabled: commissionAccess.can("commissions.targets.grid") },
    ),
  );
  const branchRows = branchGrid.data ?? [];

  /** المسوّدة المحلية: القيم المعدَّلة فقط (مفتاحها employeeId). */
  const [draft, setDraft] = useState<Record<number, string>>({});
  const [branchDraft, setBranchDraft] = useState<Record<number, string>>({});

  // تغيير الشهر يمسح المسوّدة (قيم شهر آخر لا تنتقل).
  function changePeriod(p: string) {
    setPeriod(p);
    setDraft({});
    setBranchDraft({});
  }

  const dirtyRows = useMemo(() => {
    const out: { employeeId: number; target: string | null }[] = [];
    for (const r of rows) {
      const d = draft[r.employeeId];
      if (d === undefined) continue;
      const server = r.target != null ? String(Number(r.target)) : "";
      if (d.trim() === server.trim()) continue;
      out.push({ employeeId: r.employeeId, target: d.trim() === "" ? null : d.trim() });
    }
    return out;
  }, [rows, draft]);

  const dirtyBranchRows = useMemo(() => {
    const out: { branchId: number; target: string | null }[] = [];
    for (const r of branchRows) {
      const d = branchDraft[r.branchId];
      if (d === undefined) continue;
      const server = r.target != null ? String(Number(r.target)) : "";
      if (d.trim() === server.trim()) continue;
      out.push({ branchId: r.branchId, target: d.trim() === "" ? null : d.trim() });
    }
    return out;
  }, [branchRows, branchDraft]);

  // حارس فقد بيانات: مسوّدة غير محفوظة (تعديل هدف واحد أو أكثر) يستحقّ تحذيراً قبل مغادرة الصفحة.
  useUnsavedGuard(dirtyRows.length > 0 || dirtyBranchRows.length > 0);

  // فلتر فرع + بحث موظف — عميليان بحتان فوق الشبكة المحمَّلة كاملةً؛ لا يمسّان draft (التعديلات
  // المخفيّة خلف الفلتر تبقى محفوظة في المسوّدة وتُرسَل مع «حفظ الكل»).
  const [f, setF] = useUrlFilters({ q: "", branch: "" });
  const filteredRows = useMemo(() => {
    const needle = f.q.trim().toLowerCase();
    return rows.filter((r) => {
      if (f.branch && r.branchName !== f.branch) return false;
      if (needle && !r.employeeName.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [rows, f.q, f.branch]);
  const branchOptions = useMemo(() => {
    const names = new Set<string>();
    for (const r of rows) if (r.branchName) names.add(r.branchName);
    return Array.from(names).sort((a, b) => a.localeCompare(b, "ar"));
  }, [rows]);

  const save = trpc.commissions.targets.saveAll.useMutation({
    onSuccess: (res) => {
      notify.ok(`حُفظت الأهداف (${res.saved} حفظاً${res.removed ? `، ${res.removed} حذفاً` : ""})`);
      setDraft({});
      void utils.commissions.targets.grid.invalidate({ period });
      void utils.commissions.targets.branchGrid.invalidate({ period });
    },
    onError: (e) => notify.err(e),
  });

  const saveBranch = trpc.commissions.targets.saveBranchAll.useMutation({
    onSuccess: (res) => {
      notify.ok(
        `حُفظت أهداف الفروع (${res.saved} حفظاً${res.removed ? `، ${res.removed} حذفاً` : ""})`,
      );
      setBranchDraft({});
      void utils.commissions.targets.branchGrid.invalidate({ period });
    },
    onError: (e) => notify.err(e),
  });

  const copyBranchPrev = trpc.commissions.targets.copyBranchFromPrevious.useMutation({
    onSuccess: (res) => {
      notify.ok(`نُسخ ${res.copied} هدف فرع من الشهر السابق`);
      setBranchDraft({});
      void utils.commissions.targets.branchGrid.invalidate({ period });
    },
    onError: async (e) => {
      if (e.data?.code === "CONFLICT") {
        const ok = await confirm({
          variant: "warning",
          title: "كتابة فوق أهداف الفروع القائمة",
          description: `${e.message} سيستبدل النسخُ أهدافَ الفروع المشتركة بين الشهرين.`,
          confirmText: "اكتب فوقها",
        });
        if (ok) copyBranchPrev.mutate({ period, overwrite: true });
        return;
      }
      notify.err(e);
    },
  });

  const copyPrev = trpc.commissions.targets.copyFromPrevious.useMutation({
    onSuccess: (res) => {
      notify.ok(`نُسخ ${res.copied} هدفاً من الشهر السابق`);
      setDraft({});
      void utils.commissions.targets.grid.invalidate({ period });
    },
    onError: async (e) => {
      if (e.data?.code === "CONFLICT") {
        const ok = await confirm({
          variant: "warning",
          title: "كتابة فوق أهداف قائمة",
          description: `${e.message} سيستبدل النسخُ أهدافَ الموظفين المشتركين بين الشهرين.`,
          confirmText: "اكتب فوقها",
        });
        if (ok) copyPrev.mutate({ period, overwrite: true });
        return;
      }
      notify.err(e);
    },
  });

  const totalTargets = useMemo(() => {
    let count = 0;
    for (const r of rows) {
      const d = draft[r.employeeId];
      const effective = d !== undefined ? d.trim() : r.target != null ? String(r.target) : "";
      if (effective !== "" && Number(effective) > 0) count++;
    }
    return count;
  }, [rows, draft]);

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="الأهداف الشهرية"
        description="تحديد مبيعات الهدف الشهري لكل موظف (اترك الحقل فارغاً لإلغاء الهدف)."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <MonthPicker value={period} onChange={changePeriod} ariaLabel="شهر الأهداف" />
            {canWrite && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canCopy || copyPrev.isPending}
                  onClick={() => copyPrev.mutate({ period, overwrite: false })}
                >
                  <CopyPlus className="size-4" aria-hidden /> نسخ من الشهر السابق
                </Button>
                <Button size="sm" disabled={!canSave || dirtyRows.length === 0 || save.isPending} onClick={() => save.mutate({ period, rows: dirtyRows })}>
                  <Save className="size-4" aria-hidden />
                  {save.isPending ? ACTION_LABELS.saving : `حفظ الكل${dirtyRows.length ? ` (${dirtyRows.length})` : ""}`}
                </Button>
              </>
            )}
          </div>
        }
      />

      <CommissionGuide />

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">
            {grid.isLoading ? "" : `${filteredRows.length} موظفاً — ${totalTargets} منهم له هدف محدَّد لشهر ${period}`}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <UnifiedSearchInput barcode={false} debounceMs={0} value={f.q} onChange={(val) => setF({ q: val })} placeholder="بحث بالموظف…" aria-label="بحث بالموظف" className="h-8 w-full sm:w-44" wrapperClassName="min-w-40" />
            <AppSelect aria-label="تصفية حسب الفرع" value={f.branch} onValueChange={(v) => setF({ branch: v })} className="h-8 w-36" size="sm" placeholder="كل الفروع">
              <option value="">كل الفروع</option>
              {branchOptions.map((name) => <option key={name} value={name}>{name}</option>)}
            </AppSelect>
            {(f.q.trim() !== "" || f.branch !== "") && (
              <Button variant="ghost" size="sm" onClick={() => setF({ q: "", branch: "" })} className="text-muted-foreground">
                <X aria-hidden className="size-4" /> مسح
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <ScrollTableShell bordered={false}>
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th className="p-2 text-start">الموظف</th>
                  <th className="p-2 text-start">الفرع</th>
                  <th className="p-2 text-start whitespace-nowrap">ما باعه فعلاً الشهر الماضي</th>
                  <th className="p-2 text-start whitespace-nowrap">هدفه لشهر {period} (د.ع)</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((r) => {
                  const d = draft[r.employeeId];
                  const value = d !== undefined ? d : r.target != null ? String(Number(r.target)) : "";
                  const server = r.target != null ? String(Number(r.target)) : "";
                  const isDirty = d !== undefined && d.trim() !== server.trim();
                  return (
                    <tr key={r.employeeId} className={`border-t ${isDirty ? "bg-accent/40" : ""}`}>
                      <td className="p-2">
                        <div className="font-medium whitespace-nowrap">{r.employeeName}</div>
                        <div className="text-xs text-muted-foreground whitespace-nowrap">
                          {r.position || "—"}
                          {r.employmentStatus === "leave" ? ` · ${employmentStatusLabel("leave")}` : ""}
                        </div>
                      </td>
                      <td className="p-2 text-muted-foreground">{r.branchName || "—"}</td>
                      <td className="p-2 tabular-nums text-muted-foreground" dir="ltr">
                        {iqd(r.lastMonthActual)}
                      </td>
                      <td className="p-2">
                        {canSave ? (
                          <MoneyInput
                            value={value}
                            onChange={(raw) => setDraft((prev) => ({ ...prev, [r.employeeId]: raw }))}
                            decimals={0}
                            placeholder="بلا هدف"
                            className="h-8 w-40"
                            ariaLabel={`هدف ${r.employeeName}`}
                          />
                        ) : (
                          <span className="tabular-nums" dir="ltr">{r.target != null ? iqd(r.target) : "—"}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {grid.isLoading && (
                  <tr><td colSpan={4}><LoadingState /></td></tr>
                )}
                {!grid.isLoading && rows.length === 0 && (
                  <TableEmptyRow colSpan={4} message="لا موظفين مرتبطين بحسابات مستخدمين — اربط الموظف بحسابه من شاشة الموظف أولاً." />
                )}
                {!grid.isLoading && rows.length > 0 && filteredRows.length === 0 && (
                  <TableEmptyRow colSpan={4} message="لا موظفين مطابقين للفلاتر." />
                )}
              </tbody>
            </table>
          </ScrollTableShell>
        </CardContent>
      </Card>

      {/* ── أهداف الفروع الشهرية الاختيارية ── */}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 py-3">
          <div>
            <CardTitle className="text-sm font-bold flex items-center gap-1.5">
              <Building2 className="size-4 text-primary" aria-hidden />
              أهداف الفروع (اختياري) — {period}
            </CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5">
              تحديد هدف مبيعات إجمالي اختياري لكل فرع ومقارنته بمبيعات الفرع الفعلية ومجموع أهداف موظفيه.
            </p>
          </div>
          {canWrite && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={!canCopy || copyBranchPrev.isPending}
                onClick={() => copyBranchPrev.mutate({ period, overwrite: false })}
              >
                <CopyPlus className="size-3.5" aria-hidden /> نسخ أهداف الفروع
              </Button>
              <Button
                size="sm"
                disabled={!canSave || dirtyBranchRows.length === 0 || saveBranch.isPending}
                onClick={() => saveBranch.mutate({ period, rows: dirtyBranchRows })}
              >
                <Save className="size-3.5" aria-hidden />
                {saveBranch.isPending
                  ? ACTION_LABELS.saving
                  : `حفظ أهداف الفروع${dirtyBranchRows.length ? ` (${dirtyBranchRows.length})` : ""}`}
              </Button>
            </div>
          )}
        </CardHeader>
        <CardContent className="p-0">
          <ScrollTableShell bordered={false}>
            <Table>
              <TableHeader className="bg-muted/50">
                <TableRow>
                  <TableHead>الفرع</TableHead>
                  <TableHead>مبيعات الشهر الماضي</TableHead>
                  <TableHead>مبيعات {period} الحالية</TableHead>
                  <TableHead>مجموع أهداف الموظفين</TableHead>
                  <TableHead>هدف الفرع (د.ع)</TableHead>
                  <TableHead className="text-center">نسبة التحقيق</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {branchRows.map((b) => {
                  const d = branchDraft[b.branchId];
                  const value = d !== undefined ? d : b.target != null ? String(Number(b.target)) : "";
                  const server = b.target != null ? String(Number(b.target)) : "";
                  const isDirty = d !== undefined && d.trim() !== server.trim();
                  const effectiveTargetNum = Number(value || 0);
                  const livePct =
                    effectiveTargetNum > 0
                      ? (Number(b.currentMonthActual) / effectiveTargetNum) * 100
                      : b.achievementPct != null
                        ? Number(b.achievementPct)
                        : null;
                  const reached = livePct != null && livePct >= 100;
                  const barPct = livePct == null ? 0 : Math.max(0, Math.min(livePct, 100));
                  return (
                    <TableRow key={b.branchId} className={isDirty ? "bg-accent/40" : undefined}>
                      <TableCell className="font-medium whitespace-nowrap">
                        {b.branchName}
                      </TableCell>
                      <TableCell className="tabular-nums text-muted-foreground" dir="ltr">
                        {iqd(b.lastMonthActual)}
                      </TableCell>
                      <TableCell className="tabular-nums font-semibold" dir="ltr">
                        {iqd(b.currentMonthActual)}
                      </TableCell>
                      <TableCell className="tabular-nums text-muted-foreground" dir="ltr">
                        {Number(b.sumEmployeeTargets) > 0 ? iqd(b.sumEmployeeTargets) : "—"}
                      </TableCell>
                      <TableCell>
                        {canSave ? (
                          <MoneyInput
                            value={value}
                            onChange={(raw) =>
                              setBranchDraft((prev) => ({ ...prev, [b.branchId]: raw }))
                            }
                            decimals={0}
                            placeholder="اختياري (بلا هدف)"
                            className="h-8 w-40"
                            ariaLabel={`هدف فرع ${b.branchName}`}
                          />
                        ) : (
                          <span className="tabular-nums" dir="ltr">
                            {b.target != null ? iqd(b.target) : "—"}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        {livePct != null ? (
                          <div className="min-w-28">
                            <div className="flex justify-end text-2xs font-bold tabular-nums" dir="ltr">
                              <span className={reached ? "text-money-positive" : "text-foreground"}>
                                {livePct.toFixed(1)}%
                              </span>
                            </div>
                            <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
                              <div
                                className={`h-full rounded-full ${reached ? "bg-[var(--money-positive)]" : "bg-primary"}`}
                                style={{ width: `${barPct}%` }}
                              />
                            </div>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground text-center block">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
                {branchGrid.isLoading && (
                  <TableRow><TableCell colSpan={6}><LoadingState /></TableCell></TableRow>
                )}
                {!branchGrid.isLoading && branchRows.length === 0 && (
                  <TableEmptyRow colSpan={6} message="لا توجد فروع نشطة في نطاق صلاحيتك." />
                )}
              </TableBody>
            </Table>
          </ScrollTableShell>
        </CardContent>
      </Card>
    </div>
  );
}
