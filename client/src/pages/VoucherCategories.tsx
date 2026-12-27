// إدارة فئات السندات — محاسب/مدير مخوّل بالخزينة، مع معالجة التصنيف التاريخي.
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AppSelect } from "@/components/ui/AppSelect";
import { PageHeader } from "@/components/PageHeader";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { TablePager } from "@/components/table/TablePager";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { fmtDate } from "@/lib/date";
import { confirm } from "@/lib/confirm";
import { VOUCHER_CATEGORY_DIRECTION_LABELS } from "@shared/terms";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { treasuryOperationAllowed } from "@/lib/treasuryOperationAccess";
import { useMemo, useState } from "react";
import { Link } from "wouter";
import { AlertTriangle, ArrowDownToLine, ArrowUpToLine, CheckCircle2, Edit3, Info, Plus, RotateCcw, Wrench } from "lucide-react";
import { ListToolbar, RowActions } from "@/components/list";
import {
  isVoucherCategoryRoleCompatible,
  UNRESOLVED_DEFAULT_VOUCHER_CATEGORIES,
  voucherCategoryRoleLabel,
  voucherCategoryRoleOptionsFor,
  type VoucherCategoryPostingRole,
} from "@shared/voucherCategoryAccounting";
import { retiredVoucherCategory } from "@shared/voucherCategoryDefaults";
import {
  moduleAccessAllowed,
  type PermissionMap,
  type RoleKey,
} from "@shared/permissions";
import { selectClsFull } from "@/lib/ui/formStyles";

function unresolvedCategoryLabel(name: string): string {
  return (UNRESOLVED_DEFAULT_VOUCHER_CATEGORIES as readonly string[]).includes(
    name,
  )
    ? "تحتاج مساراً تخصصياً"
    : "غير معيّن";
}

/** الفئة الغامضة لا تُخمَّن لها حساب؛ نقول للمستخدم أين مسارها الصحيح بدل تركه أمام «غير معيّن». */
function replacementHint(name: string): string | null {
  return retiredVoucherCategory(name)?.replacement ?? null;
}

type Row = RouterOutputs["voucherCategories"]["list"][number];

// توحيد التسمية مع نموذج الإضافة/التعديل أدناه (كان BOTH يُعرَض «كلاهما» هنا و«قبض وصرف» في النموذج
// لنفس القيمة — تسمية غير متّسقة على الشاشة نفسها).
const DIR_LABEL: Record<string, string> = VOUCHER_CATEGORY_DIRECTION_LABELS;

export default function VoucherCategories() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const list = trpc.voucherCategories.list.useQuery({ includeInactive: true }, { enabled: treasuryOperationAllowed(me.data, "voucherCategories.list", true) });
  const unclassified = trpc.voucherCategories.unclassifiedOther.useQuery(undefined, { enabled: treasuryOperationAllowed(me.data, "voucherCategories.unclassifiedOther", true) });
  const legacyCanManage =
    !!me.data?.role &&
    moduleAccessAllowed(
      me.data.role as RoleKey,
      (me.data.permissionsOverride ?? null) as PermissionMap | null,
      "treasury",
      "FULL",
      ["manager", "accountant"],
    );
  const can = (path: string) => treasuryOperationAllowed(me.data, `voucherCategories.${path}`, legacyCanManage);
  const canManage = ["create", "update", "setActive", "restoreDefaults", "syncFromExpenseCategories", "syncFromRevenueCategories", "assignHistoricalCategory", "merge"].some(can);
  const [query, setQuery] = useState("");
  const [unclassifiedPage, setUnclassifiedPage] = useState(0);
  const UNCLASSIFIED_PAGE_SIZE = 50;
  const rows = list.data ?? [];
  const unclassifiedRows = unclassified.data ?? [];
  const maxUnclassifiedPage = Math.max(0, Math.ceil(unclassifiedRows.length / UNCLASSIFIED_PAGE_SIZE) - 1);
  const safeUnclassifiedPage = Math.min(unclassifiedPage, maxUnclassifiedPage);
  const pagedUnclassifiedRows = useMemo(
    () =>
      unclassifiedRows.slice(
        safeUnclassifiedPage * UNCLASSIFIED_PAGE_SIZE,
        (safeUnclassifiedPage + 1) * UNCLASSIFIED_PAGE_SIZE,
      ),
    [unclassifiedRows, safeUnclassifiedPage],
  );
  const compatibleByDirection = useMemo(() => {
    const activeValid = rows.filter((c) => c.isActive && c.postingRole != null);
    return {
      IN: activeValid.filter((c) => c.direction === "BOTH" || c.direction === "IN"),
      OUT: activeValid.filter((c) => c.direction === "BOTH" || c.direction === "OUT"),
    };
  }, [rows]);
  // أعمدة قائمة الفئات — داخل المكوّن لأنّها تستدعي إجراءات الشاشة (تعديل/تفعيل/دمج).
  const columns = useMemo<ColumnDef<Row, unknown>[]>(
    () => [
      {
        id: "id",
        header: "#",
        accessorFn: (r) => Number(r.id),
        meta: { kind: "number", align: "center", width: "id" },
        cell: ({ row }) => <span className="text-xs text-muted-foreground">{Number(row.original.id)}</span>,
      },
      {
        id: "name",
        header: "الاسم",
        accessorFn: (r) => r.name,
        meta: { width: "wide" },
        cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
      },
      {
        id: "direction",
        header: "الاتجاه",
        // التسمية المعروضة لا الرمز الخامّ.
        accessorFn: (r) => DIR_LABEL[r.direction] ?? r.direction,
        meta: { kind: "status" },
        cell: ({ row }) => (
          <span
            className={
              "inline-block rounded-full px-2 py-0.5 text-xs " +
              (row.original.direction === "IN"
                ? "badge-status-active"
                : row.original.direction === "OUT"
                  ? "badge-status-cancelled"
                  : "bg-[var(--sem-info-bg)] text-[var(--sem-info)]")
            }
          >
            {DIR_LABEL[row.original.direction]}
          </span>
        ),
      },
      {
        id: "postingRole",
        header: "الحساب المقابل",
        accessorFn: (r) =>
          isVoucherCategoryRoleCompatible(r.direction, r.postingRole)
            ? voucherCategoryRoleLabel(r.postingRole)
            : unresolvedCategoryLabel(r.name),
        meta: { width: "wide", wrap: true },
        cell: ({ row }) => {
          const r = row.original;
          return isVoucherCategoryRoleCompatible(r.direction, r.postingRole) ? (
            <span className="inline-flex items-center gap-1 text-xs text-[var(--sem-pos)]">
              <CheckCircle2 aria-hidden className="size-3.5" />
              {voucherCategoryRoleLabel(r.postingRole)}
            </span>
          ) : (
            <span className="inline-flex flex-col gap-0.5 text-xs">
              <span className="inline-flex items-center gap-1 text-[var(--sem-warn)] font-medium">
                <AlertTriangle aria-hidden className="size-3.5" /> {unresolvedCategoryLabel(r.name)}
              </span>
              {replacementHint(r.name) && (
                <span className="text-muted-foreground">البديل: {replacementHint(r.name)}</span>
              )}
            </span>
          );
        },
      },
      {
        id: "description",
        header: "الوصف",
        accessorFn: (r) => r.description ?? "—",
        meta: { width: "wide", wrap: true },
        cell: ({ row }) => <span className="text-xs text-muted-foreground">{row.original.description ?? "—"}</span>,
      },
      {
        id: "sortOrder",
        header: "ترتيب",
        accessorFn: (r) => r.sortOrder,
        meta: { kind: "number", align: "center" },
        cell: ({ row }) => <span className="text-xs">{row.original.sortOrder}</span>,
      },
      {
        id: "isActive",
        header: "نَشِطة",
        accessorFn: (r) => (r.isActive ? "نعم" : "لا"),
        meta: { align: "center" },
        cell: ({ row }) => <span className="text-xs">{row.original.isActive ? "نعم" : "لا"}</span>,
      },
      // عمود الإجراءات مشروطٌ بالصلاحية كما كان في الجدول الخامّ.
      ...(canManage
        ? ([
            {
              id: "actions",
              header: "إجراء",
              meta: { kind: "actions" },
              enableSorting: false,
              cell: ({ row }) => {
                const r = row.original;
                return (
                  <RowActions
                    mode="menu"
                    actions={[
                      {
                        key: "edit",
                        kind: "edit",
                        label: "تعديل",
                        icon: Edit3,
                        onSelect: () => startEdit(r),
                        gate: { operations: ["voucherCategories.update"], roles: ["manager", "accountant"], module: "treasury", level: "FULL" },
                      },
                      {
                        key: "toggle",
                        kind: "approve",
                        label: r.isActive ? "تعطيل" : "تفعيل",
                        variant: r.isActive ? "destructive" : "default",
                        onSelect: () => void toggleActive(r),
                        gate: { operations: ["voucherCategories.setActive"], roles: ["manager", "accountant"], module: "treasury", level: "FULL" },
                      },
                      {
                        key: "merge",
                        kind: "reverse",
                        label: "دمج",
                        hidden: !r.isActive,
                        onSelect: () => void doMerge(r),
                        gate: { operations: ["voucherCategories.merge"], roles: ["manager", "accountant"], module: "treasury", level: "FULL" },
                      },
                    ]}
                  />
                );
              },
            },
          ] as ColumnDef<Row, unknown>[])
        : []),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [canManage],
  );

  const visibleRows = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("ar");
    return q
      ? rows.filter((r) =>
          [
            r.name,
            r.description,
            DIR_LABEL[r.direction],
            voucherCategoryRoleLabel(r.postingRole),
          ].some((v) =>
            String(v ?? "")
              .toLocaleLowerCase("ar")
              .includes(q),
          ),
        )
      : rows;
  }, [rows, query]);

  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Row | null>(null);
  const [name, setName] = useState("");
  const [direction, setDirection] = useState<"IN" | "OUT" | "BOTH">("OUT");
  const [postingRole, setPostingRole] = useState<
    VoucherCategoryPostingRole | ""
  >("");
  const [description, setDescription] = useState("");
  const [sortOrder, setSortOrder] = useState<number>(100);

  const create = trpc.voucherCategories.create.useMutation({
    onSuccess: async () => {
      await utils.voucherCategories.list.invalidate();
      resetForm();
      notify.ok("أُضيفت الفئة");
    },
    onError: (e) => notify.err(e),
  });
  const update = trpc.voucherCategories.update.useMutation({
    onSuccess: async () => {
      await utils.voucherCategories.list.invalidate();
      resetForm();
      notify.ok("حُدّثت الفئة");
    },
    onError: (e) => notify.err(e),
  });
  const setActive = trpc.voucherCategories.setActive.useMutation({
    onSuccess: async () => {
      await utils.voucherCategories.list.invalidate();
      notify.ok("تَمّ التَحديث");
    },
    onError: (e) => notify.err(e),
  });
  // مخرج تشغيليّ حين تكون القائمة فارغة أو ناقصة (قاعدةٌ بُنيت بـdb:push، أو تعطيلٌ جماعيّ):
  // idempotent تماماً — يُدخل الناقص ويملأ الحساب المقابل الفارغ فقط، ولا يمسّ ما عيّنه المالك.
  const restoreDefaults = trpc.voucherCategories.restoreDefaults.useMutation({
    onSuccess: async (res) => {
      await utils.voucherCategories.list.invalidate();
      if (!res.inserted.length && !res.mapped.length) {
        notify.ok(`الفئات الافتراضية مكتملة أصلاً (${res.total} فئة)`);
        return;
      }
      notify.ok(
        `استُعيدت الفئات الافتراضية: +${res.inserted.length} جديدة، ${res.mapped.length} عُيّن حسابها`,
      );
    },
    onError: (e) => notify.err(e),
  });
  const syncExpenses = trpc.voucherCategories.syncFromExpenseCategories.useMutation({
    onSuccess: async (res) => {
      await utils.voucherCategories.list.invalidate();
      if (!res.inserted.length && !res.mapped.length) {
        notify.ok(`فئات المصروفات متطابقة مسبقاً (${res.total} فئة)`);
        return;
      }
      notify.ok(
        `تمت مزامنة فئات المصروفات: +${res.inserted.length} جديدة، ${res.mapped.length} عُيّن حسابها`,
      );
    },
    onError: (e) => notify.err(e),
  });
  const syncRevenue = trpc.voucherCategories.syncFromRevenueCategories.useMutation({
    onSuccess: async (res) => {
      await utils.voucherCategories.list.invalidate();
      const parts: string[] = [];
      if (res.inserted.length) parts.push(`+${res.inserted.length} إيرادات جديدة`);
      if (res.mapped.length) parts.push(`${res.mapped.length} عُيّن حسابها`);
      if (res.deleted.length) parts.push(`${res.deleted.length} فئات منتجات حُذفت`);
      if (res.deactivated.length) parts.push(`${res.deactivated.length} فئات منتجات عُطّلت`);

      if (parts.length === 0) {
        notify.ok(`فئات الإيرادات المحاسبية مطابقة ومكتملة مسبقاً (${res.total} فئة)`);
        return;
      }
      notify.ok(`تمت معالجة فئات الإيرادات: ${parts.join("، ")}`);
    },
    onError: (e) => notify.err(e),
  });
  const merge = trpc.voucherCategories.merge.useMutation({
    onSuccess: async () => {
      await utils.voucherCategories.list.invalidate();
      notify.ok("تَمّ الدَمج");
      setMergingRow(null);
      setMergeTargetId("");
    },
    onError: (e) => notify.err(e),
  });
  const [historicalAssignments, setHistoricalAssignments] = useState<
    Record<number, string>
  >({});
  const assignHistorical =
    trpc.voucherCategories.assignHistoricalCategory.useMutation({
      onSuccess: async () => {
        await Promise.all([
          utils.voucherCategories.unclassifiedOther.invalidate(),
          utils.voucherCategories.list.invalidate(),
        ]);
        notify.ok("عُيّنت الفئة التاريخية وحُفظ أثر التدقيق");
      },
      onError: (e) => notify.err(e),
    });

  function resetForm() {
    setShowForm(false);
    setEditing(null);
    setName("");
    setDirection("OUT");
    setPostingRole("");
    setDescription("");
    setSortOrder(100);
  }

  function startEdit(r: Row) {
    setEditing(r);
    setName(r.name);
    setDirection(r.direction as "IN" | "OUT" | "BOTH");
    setPostingRole((r.postingRole as VoucherCategoryPostingRole | null) ?? "");
    setDescription(r.description ?? "");
    setSortOrder(r.sortOrder);
    setShowForm(true);
  }

  function submitForm() {
    if (!can(editing ? "update" : "create")) return;
    if (!name.trim()) {
      notify.err("الاسم مطلوب");
      return;
    }
    if (!postingRole) {
      notify.err("الحساب المحاسبي المقابل مطلوب");
      return;
    }
    if (editing) {
      update.mutate({
        id: Number(editing.id),
        name: name.trim(),
        direction,
        postingRole,
        description: description.trim() || null,
        sortOrder,
      });
    } else {
      create.mutate({
        name: name.trim(),
        direction,
        postingRole,
        description: description.trim() || null,
        sortOrder,
      });
    }
  }

  async function confirmRestoreDefaults() {
    const ok = await confirm({
      variant: "info",
      title: "استعادة الفئات الافتراضية",
      description:
        "سَتُضاف فئات القبض والصرف الافتراضية الناقصة، ويُعيَّن الحساب المقابل للفئات التي بقيت بلا حساب. لا يُعدَّل اسمٌ ولا اتجاهٌ ولا حسابٌ عيّنته الإدارة، ولا تُفعَّل فئة عُطّلت عمداً.",
      confirmText: "استعادة",
    });
    if (!ok) return;
    restoreDefaults.mutate();
  }

  async function confirmSyncExpenses() {
    const ok = await confirm({
      variant: "info",
      title: "مزامنة فئات المصروفات مع فئات السندات",
      description:
        "سيتم استيراد كافة فئات المصروفات التشغيلية النشطة من إدارة المصروفات إلى فئات السندات وربطها بحساباتها المقابلة المعتمدة، لتظهر في سندات الصرف. هل تريد المتابعة؟",
      confirmText: "مزامنة الآن",
    });
    if (!ok) return;
    syncExpenses.mutate();
  }

  async function confirmSyncRevenue() {
    const ok = await confirm({
      variant: "info",
      title: "مزامنة فئات الإيرادات والأنشطة المحاسبية وتطهير فئات السندات",
      description:
        "سيتم تأمين كافة فئات الإيرادات التشغيلية والخدمية والتمويلية القياسية (الطباعة، الفلكس، مبيعات القرطاسية والهدايا العامة، التوصيل، التصميم، الصيانة، تحصيل السلف واستثمار المشاركة)، وتطهير القائمة واستبعاد أي تصنيفات منتجات أو كتب لحصر السندات في المعاملات المالية البحتة. هل تريد المتابعة؟",
      confirmText: "مزامنة وتطهير الآن",
    });
    if (!ok) return;
    syncRevenue.mutate();
  }

  async function toggleActive(r: Row) {
    const ok = await confirm({
      variant: r.isActive ? "warning" : "info",
      title: r.isActive ? "تَعطيل الفئة" : "تَفعيل الفئة",
      description: r.isActive
        ? `سَتَختفي فئة «${r.name}» من قوائم اختيار السندات الجَديدة (السندات القَديمة تَحتفظ بربطها).`
        : `سَتَعود فئة «${r.name}» للظُهور في قوائم السندات الجَديدة.`,
      confirmText: r.isActive ? "تَعطيل" : "تَفعيل",
    });
    if (!ok) return;
    setActive.mutate({ id: Number(r.id), isActive: !r.isActive });
  }

  // دَمج فئتين — حوار بمنتقٍ بالاسم (لا رقم فئة خام يكتبه المستخدم يدوياً عبر window.prompt).
  const [mergingRow, setMergingRow] = useState<Row | null>(null);
  const [mergeTargetId, setMergeTargetId] = useState<string>("");

  function doMerge(r: Row) {
    setMergingRow(r);
    setMergeTargetId("");
  }

  const mergeCandidates = useMemo(
    () =>
      rows.filter(
        (c) =>
          c.isActive &&
          Number(c.id) !== Number(mergingRow?.id ?? -1) &&
          c.postingRole != null &&
          (mergingRow?.postingRole == null ||
            c.postingRole === mergingRow.postingRole) &&
          (c.direction === "BOTH" || c.direction === mergingRow?.direction),
      ),
    [rows, mergingRow],
  );

  const unresolvedCount = rows.filter(
    (row) =>
      (row.isActive || Number(row.usedReceiptCount ?? 0) > 0) &&
      !isVoucherCategoryRoleCompatible(row.direction, row.postingRole),
  ).length;
  const roleOptions = voucherCategoryRoleOptionsFor(direction);

  function confirmMerge() {
    if (!mergingRow || !mergeTargetId) return;
    merge.mutate({
      fromId: Number(mergingRow.id),
      toId: Number(mergeTargetId),
    });
  }

  // طباعة A4 بهوية المستند بدل window.print() (كان يطبع الشاشة كما تُرى: بطاقة التنبيه
  // والنموذج المفتوح وشريط الأدوات وقوائم الإجراءات). نفس صفوف الجدول المعروضة وأعمدته
  // بلا استعلامٍ جديد — بما فيها تحذير «تحتاج مساراً تخصصياً» وبديلُه، فهما جوهر الشاشة.
  function printCategories() {
    printReportDoc({
      title: "فئات السندات",
      headerExtra: [
        { label: "عدد الفئات", value: visibleRows.length.toLocaleString("ar-IQ-u-nu-latn") },
        { label: "بلا حساب مقابل", value: unresolvedCount.toLocaleString("ar-IQ-u-nu-latn") },
        { label: "البحث", value: query.trim() || "بلا بحث" },
      ],
      columns: [
        { key: "id", label: "#", align: "center" },
        { key: "name", label: "الاسم" },
        { key: "direction", label: "الاتجاه", align: "center" },
        { key: "postingRole", label: "الحساب المقابل" },
        { key: "description", label: "الوصف" },
        { key: "sortOrder", label: "ترتيب", align: "center" },
        { key: "isActive", label: "نَشِطة", align: "center" },
      ],
      rows: visibleRows.map((r) => {
        const resolved = isVoucherCategoryRoleCompatible(r.direction, r.postingRole);
        const hint = replacementHint(r.name);
        return {
          id: String(Number(r.id)),
          name: r.name,
          direction: DIR_LABEL[r.direction] ?? r.direction,
          postingRole: resolved
            ? voucherCategoryRoleLabel(r.postingRole)
            : `${unresolvedCategoryLabel(r.name)}${hint ? ` — البديل: ${hint}` : ""}`,
          description: r.description ?? "—",
          sortOrder: String(r.sortOrder),
          isActive: r.isActive ? "نعم" : "لا",
        };
      }),
      emptyText: "لا فئات مطابقة للبحث.",
    });
  }

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="فئات السندات"
        description="تصنيف سندات القبض والصرف وربط كل فئة بحساب مقابل واضح في دفتر الأستاذ."
        actions={
          <div className="flex gap-2">
            <Link href="/vouchers">
              <Button variant="outline" size="sm">
                → السندات
              </Button>
            </Link>
            {canManage && (
              <Button
                variant="outline"
                size="sm"
                disabled={!can("restoreDefaults") || restoreDefaults.isPending}
                onClick={() => void confirmRestoreDefaults()}
              >
                <RotateCcw aria-hidden className="size-4 ms-1" />
                {restoreDefaults.isPending ? "جارٍ الاستعادة…" : "استعادة الافتراضية"}
              </Button>
            )}
            {canManage && (
              <Button
                variant="outline"
                size="sm"
                disabled={!can("syncFromExpenseCategories") || syncExpenses.isPending}
                onClick={() => void confirmSyncExpenses()}
              >
                <ArrowDownToLine aria-hidden className="size-4 ms-1" />
                {syncExpenses.isPending ? "جارٍ المزامنة…" : "مزامنة فئات المصروفات"}
              </Button>
            )}
            {canManage && (
              <Button
                variant="outline"
                size="sm"
                disabled={!can("syncFromRevenueCategories") || syncRevenue.isPending}
                onClick={() => void confirmSyncRevenue()}
              >
                <ArrowUpToLine aria-hidden className="size-4 ms-1" />
                {syncRevenue.isPending ? "جارٍ المزامنة والتطهير…" : "مزامنة فئات الإيرادات والأنشطة"}
              </Button>
            )}
            {canManage && (
              <Button
                onClick={() => {
                  resetForm();
                  setShowForm(true);
                }}
                disabled={!can("create")}
                className="bg-[var(--sem-pos)] text-background hover:bg-[var(--sem-pos-hover)]"
              >
                <Plus aria-hidden className="size-4 ms-1" /> فئة جديدة
              </Button>
            )}
          </div>
        }
      />

      {!canManage && (
        <Card>
          <CardContent className="p-3 text-sm text-muted-foreground">
            عرض فقط — الإدارة والمعالجة متاحتان للمحاسب أو المدير المخوّل
            بالخزينة.
          </CardContent>
        </Card>
      )}

      {unresolvedCount > 0 && (
        <Card className="border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]">
          <CardContent className="p-3 text-sm flex items-start gap-2">
            <AlertTriangle aria-hidden className="size-4 mt-0.5 shrink-0" />
            <span>
              توجد {unresolvedCount} فئة بلا تصنيف محاسبي صالح. لا تُستعمل في
              سندات «أخرى» ولا يسمح الحارس بتفعيل الدفتر الرسمي حتى تُعيّن
              أو تُعطّل.
            </span>
          </CardContent>
        </Card>
      )}

      {unclassifiedRows.length > 0 && (
        <Card className="border-[var(--sem-warn)]/40">
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <Wrench aria-hidden className="size-4" />
              معالجة سندات OTHER التاريخية غير المصنفة
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            {/* شبكةُ تحرير لا عرض: كل صفٍّ يحمل منتقي فئةٍ وزرَّ تعيينٍ خاصّين به —
                `DataTable` أداةُ عرضٍ فتبقى هذه خامّةً عن قصد. */}
            <ScrollTableShell bordered={false}>
              <table className="w-full text-sm">
                <thead className="bg-muted/50">
                  <tr>
                    <th className="p-2">السند</th>
                    <th className="p-2">الطرف والوصف</th>
                    <th className="p-2 text-center">الاتجاه</th>
                    <th className="p-2 text-end">المبلغ</th>
                    <th className="p-2">المعالجة</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedUnclassifiedRows.map((receipt) => {
                    const receiptId = Number(receipt.id);
                    const compatible =
                      receipt.direction === "IN"
                        ? compatibleByDirection.IN
                        : compatibleByDirection.OUT;
                    const selected = historicalAssignments[receiptId] ?? "";
                    return (
                      <tr key={receiptId} className="border-t align-top">
                        <td className="p-2">
                          <div className="font-medium">
                            {receipt.voucherNumber ?? `#${receiptId}`}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {fmtDate(receipt.voucherDate)}
                          </div>
                        </td>
                        <td className="p-2">
                          <div>
                            {receipt.counterpartyName ?? "طرف غير مسمى"}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {receipt.description ?? "—"}
                          </div>
                        </td>
                        <td className="p-2 text-center">
                          {receipt.direction === "IN" ? "قبض" : "صرف"}
                        </td>
                        <td className="p-2 text-end tabular-nums">
                          {String(receipt.amount)}
                        </td>
                        <td className="p-2 min-w-72">
                          {receipt.specialized ? (
                            <div className="text-[var(--sem-warn)] font-medium">
                              {receipt.remediationMessage}
                            </div>
                          ) : canManage ? (
                            <div className="flex items-center gap-2">
                              <AppSelect
                                value={selected}
                                onValueChange={(value) =>
                                  setHistoricalAssignments((current) => ({
                                    ...current,
                                    [receiptId]: value,
                                  }))
                                }
                                aria-label={`فئة السند ${receipt.voucherNumber ?? receiptId}`}
                              >
                                <option value="">
                                  — اختر الفئة والحساب المقابل —
                                </option>
                                {compatible.map((category) => (
                                  <option
                                    key={Number(category.id)}
                                    value={String(category.id)}
                                  >
                                    {category.name} —{" "}
                                    {voucherCategoryRoleLabel(
                                      category.postingRole,
                                    )}
                                  </option>
                                ))}
                              </AppSelect>
                              <Button
                                size="sm"
                                disabled={
                                  !can("assignHistoricalCategory") || !selected || assignHistorical.isPending
                                }
                                onClick={() =>
                                  assignHistorical.mutate({
                                    receiptId,
                                    voucherCategoryId: Number(selected),
                                  })
                                }
                              >
                                تعيين
                              </Button>
                            </div>
                          ) : (
                            <span className="text-muted-foreground">
                              يتطلب صلاحية خزينة كاملة
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollTableShell>
            {unclassifiedRows.length > UNCLASSIFIED_PAGE_SIZE && (
              <TablePager
                page={safeUnclassifiedPage}
                onPageChange={setUnclassifiedPage}
                pageSize={UNCLASSIFIED_PAGE_SIZE}
                rowsOnPage={pagedUnclassifiedRows.length}
                total={unclassifiedRows.length}
                isLoading={unclassified.isFetching}
              />
            )}
          </CardContent>
        </Card>
      )}

      {showForm && canManage && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {editing ? "تَعديل فئة" : "فئة جديدة"}
            </CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="voucher-cat-name">الاسم *</Label>
              <Input
                id="voucher-cat-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="مَثلاً: إعلانات ومُلصقات"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="voucher-cat-direction">الاتجاه *</Label>
              <AppSelect
                id="voucher-cat-direction"
                aria-label="الاتجاه"
                className="h-9"
                value={direction}
                onValueChange={(value) => {
                  const next = value as "IN" | "OUT" | "BOTH";
                  setDirection(next);
                  if (
                    postingRole &&
                    !isVoucherCategoryRoleCompatible(next, postingRole)
                  ) {
                    setPostingRole("");
                  }
                }}
              >
                <option value="BOTH">قبض وصرف</option>
                <option value="IN">قبض فقط</option>
                <option value="OUT">صرف فقط</option>
              </AppSelect>
            </div>
            {direction === "BOTH" && (
              <div className="md:col-span-2 rounded-md border border-border/70 bg-muted/40 p-2.5 text-xs text-muted-foreground space-y-1">
                <p className="font-medium text-foreground flex items-center gap-1.5">
                  <Info aria-hidden className="size-3.5 text-primary shrink-0" />
                  قاعدة الفئات ثنائية الاتجاه (قبض وصرف):
                </p>
                <p>
                  محاسبياً، تقتصر الفئات المشتركة على حسابات حقوق الملكية والالتزامات الوسيطة التي تقبل التغذية والسحب (جاري المالك، القروض المستلمة والمسددة، الأمانات والتأمينات). المصروفات التشغيلية وإيرادات المبيعات لا تكون ثنائية صوناً لسلامة القيد المزدوج ودورة المخزون.
                </p>
              </div>
            )}
            <div className="space-y-1 md:col-span-2">
              <Label>الحساب المحاسبي المقابل *</Label>
              <AppSelect
                value={postingRole}
                onValueChange={(value) =>
                  setPostingRole(value as VoucherCategoryPostingRole | "")
                }
                aria-label="الحساب المحاسبي المقابل لفئة السند"
              >
                <option value="">— اختر حساباً معتمداً —</option>
                {roleOptions.map((option) => (
                  <option key={option.role} value={option.role}>
                    {option.label}
                  </option>
                ))}
              </AppSelect>
              <p className="text-xs text-muted-foreground">
                في القبض يكون هذا الحساب دائناً، وفي الصرف يكون مديناً. الحساب
                النقدي تحدده طريقة الدفع تلقائياً.
              </p>
            </div>
            <div className="space-y-1 md:col-span-2">
              <Label htmlFor="voucher-cat-desc">الوَصف (اختياري)</Label>
              <Input
                id="voucher-cat-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="شَرح مُختصر للفئة"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="voucher-cat-sort">ترتيب العرض</Label>
              <Input
                id="voucher-cat-sort"
                type="number"
                value={sortOrder}
                onChange={(e) => setSortOrder(Number(e.target.value) || 0)}
              />
            </div>
            <div className="md:col-span-2 flex gap-2">
              <Button
                onClick={submitForm}
                disabled={!can(editing ? "update" : "create") || create.isPending || update.isPending}
                className="bg-[var(--sem-pos)] text-background hover:bg-[var(--sem-pos-hover)]"
              >
                {editing ? "حفظ التَعديل" : "حفظ الفئة"}
              </Button>
              <Button variant="outline" onClick={resetForm}>
                إلغاء
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <ListToolbar
            title="فئات السندات"
            count={visibleRows.length}
            loading={list.isLoading}
            search={{
              value: query,
              onChange: setQuery,
              placeholder: "اسم الفئة، الاتجاه أو الوصف…",
            }}
            onResetFilters={() => setQuery("")}
            onRefresh={() => void list.refetch()}
            refreshing={list.isFetching}
            onPrint={printCategories}
            exportSpec={{
              filename: "فئات-السندات",
              rows: visibleRows,
              formats: ["xlsx", "csv"],
              columns: [
                { key: "id", header: "#" },
                { key: "name", header: "الاسم" },
                {
                  key: "direction",
                  header: "الاتجاه",
                  map: (r) => DIR_LABEL[r.direction] ?? r.direction,
                },
                {
                  key: "postingRole",
                  header: "الحساب المقابل",
                  map: (r) => voucherCategoryRoleLabel(r.postingRole),
                },
                { key: "description", header: "الوصف" },
                { key: "sortOrder", header: "الترتيب" },
                {
                  key: "isActive",
                  header: "الحالة",
                  map: (r) => (r.isActive ? "نشطة" : "معطّلة"),
                },
              ],
            }}
          />
        </CardHeader>
        <CardContent className="p-0">
          <DataTable<Row>
            columns={columns}
            data={visibleRows}
            /* البحث في ListToolbar أعلاه (يغذّي visibleRows) — بلا هذا يظهر حقلا بحثٍ متجاوران. */
            searchable={false}
            /* بلا ترقيم: الفئات بياناتٌ مرجعية محدودة، والحاويةُ المحبوسة تُمرِّرها بترويسةٍ
               لاصقة. (الطباعة لم تعُد تقرأ DOM بعد التحوّل إلى `printReportDoc` — تبني المستند
               من `visibleRows` كاملةً ⇒ لا اقتطاع صامت أياً كان الترقيم. يبقى `Infinity`
               قراراً عرضياً قائماً بذاته، ولم يُمَسّ.) */
            pageSize={50}
            externalFiltersActive={query.trim() !== ""}
            loading={list.isLoading}
            errorState={{ isError: list.isError, message: list.error?.message, onRetry: () => void list.refetch() }}
            getRowClassName={(r) => (r.isActive ? undefined : "opacity-60")}
            emptyText="لا فئات حتى الآن."
            emptyFilteredState="لا فئات مطابقة للبحث."
          />
        </CardContent>
      </Card>

      {/* دمج فئتين — منتقٍ بالاسم بدل رقم فئة خام (كان window.prompt يطلب رقماً يدوياً). */}
      <Dialog
        open={mergingRow != null}
        onOpenChange={(open) => {
          if (!open) {
            setMergingRow(null);
            setMergeTargetId("");
          }
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>دمج فئة «{mergingRow?.name}»</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            كل سندات «{mergingRow?.name}» سَتُنقل إلى الفئة المُختارة وتُعطَّل
            الفئة الحالية. هذا الإجراء لا يُمكن التراجع عنه.
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="merge-target">الفئة الهدف *</Label>
            <AppSelect
              id="merge-target"
              value={mergeTargetId}
              onValueChange={setMergeTargetId}
              placeholder="— اختر الفئة الهدف —"
            >
              <option value="">— اختر الفئة الهدف —</option>
              {mergeCandidates.map((c) => (
                <option key={Number(c.id)} value={String(c.id)}>
                  {c.name}
                </option>
              ))}
            </AppSelect>
            {mergeCandidates.length === 0 && (
              <p className="text-xs text-muted-foreground">
                لا فئات نشِطة أخرى للدمج فيها.
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setMergingRow(null);
                setMergeTargetId("");
              }}
            >
              إلغاء
            </Button>
            <Button
              variant="destructive"
              disabled={!can("merge") || !mergeTargetId || merge.isPending}
              onClick={confirmMerge}
            >
              {merge.isPending ? "جارٍ الدمج…" : "دمج"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
