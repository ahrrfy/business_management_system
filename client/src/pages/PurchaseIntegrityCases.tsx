import { useCallback, useEffect, useMemo, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState } from "@/components/PageState";
import { DecideInInboxNotice } from "@/components/purchases/DecideInInboxNotice";
import {
  PurchaseIntegrityWorkspace,
  type LiveIntegrityFinding,
  type LiveIntegritySummary,
  type PurchaseIntegrityRow,
} from "@/components/purchases/PurchaseIntegrityWorkspace";
import { ScopedBranchSelect, canUserCrossBranches } from "@/components/form/ScopedBranchSelect";
import { baghdadTodayYmd } from "@shared/hr";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export default function PurchaseIntegrityCases() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();
  const [pickedBranchId, setPickedBranchId] = useState("");
  const [cutoffDate, setCutoffDate] = useState(() => baghdadTodayYmd());
  const canCross = canUserCrossBranches(me.data);
  useEffect(() => {
    if (!pickedBranchId && me.data?.branchId != null) {
      setPickedBranchId(String(me.data.branchId));
    }
  }, [me.data?.branchId, pickedBranchId]);
  const branchId = canCross
    ? pickedBranchId
      ? Number(pickedBranchId)
      : me.data?.branchId != null
        ? Number(me.data.branchId)
        : null
    : me.data?.branchId != null
      ? Number(me.data.branchId)
      : null;
  const queryBranchId = branchId === null ? 0 : branchId;
  const enabled = queryBranchId > 0;
  const casesQuery = trpc.purchaseIntegrity.list.useQuery(
    { branchId: queryBranchId, limit: 200 },
    { enabled },
  );
  const blockersQuery = trpc.purchaseIntegrity.monthCloseBlockers.useQuery(
    { branchId: queryBranchId, cutoffDate },
    { enabled },
  );
  // نفس تقرير التشخيص الحيّ (GL) المعروض في PurchaseIntegrityPanel على شاشة أوامر الشراء —
  // إجراءٌ واحدٌ مشترك بدل تكرار استدعاء getPurchaseIntegrityReport من مسارين مختلفين.
  // Codex (P1، ٦/٩/٢٦): صفحةٌ واحدة (limit ثابت، بلا offset) تتجاهل page.hasMore/nextOffset —
  // فرعٌ بأكثر من حدّ الصفحة أوامرَ شراءٍ يُقرأ جزؤه الأحدث فقط، وقد يبدو نظيفاً كذباً بينما
  // ثغراتٌ حرجة أقدم مخفيّة. نُقلّب الصفحات كلّها هنا حتى hasMore=false أو سقفٍ أمانٍ صريح.
  const LIVE_REPORT_PAGE_SIZE = 500;
  const LIVE_REPORT_MAX_PAGES = 20;
  const [liveFindings, setLiveFindings] = useState<LiveIntegrityFinding[]>([]);
  const [liveIsPartial, setLiveIsPartial] = useState(false);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<unknown>(null);
  const runLiveScan = useCallback(async () => {
    if (!enabled) return;
    setLiveLoading(true);
    setLiveError(null);
    try {
      const findings: LiveIntegrityFinding[] = [];
      let offset = 0;
      let partial = false;
      for (let page = 0; page < LIVE_REPORT_MAX_PAGES; page += 1) {
        const result = await utils.purchases.integrityReport.fetch({
          branchId: queryBranchId,
          limit: LIVE_REPORT_PAGE_SIZE,
          offset,
        });
        findings.push(...(result.findings as LiveIntegrityFinding[]));
        if (!result.page.hasMore || result.page.nextOffset == null) break;
        offset = result.page.nextOffset;
        if (page === LIVE_REPORT_MAX_PAGES - 1) partial = true;
      }
      setLiveFindings(findings);
      setLiveIsPartial(partial);
    } catch (error) {
      setLiveError(error);
    } finally {
      setLiveLoading(false);
    }
  }, [enabled, queryBranchId, utils]);
  useEffect(() => {
    void runLiveScan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, queryBranchId]);
  const liveSummary = useMemo<LiveIntegritySummary | null>(() => {
    if (!liveFindings.length) return { findingCount: 0, affectedOrderCount: 0, severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, INFO: 0 } };
    const severityCounts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, INFO: 0 };
    for (const finding of liveFindings) severityCounts[finding.severity] += 1;
    return {
      findingCount: liveFindings.length,
      affectedOrderCount: new Set(liveFindings.map((f) => f.purchaseOrderId))
        .size,
      severityCounts,
    };
  }, [liveFindings]);
  const rows = useMemo<PurchaseIntegrityRow[]>(
    () =>
      (casesQuery.data ?? []).map((row) => ({
        id: Number(row.id),
        caseNumber: row.caseNumber,
        caseKey: row.caseKey,
        origin: row.origin,
        code: row.code,
        severity: row.severity,
        status: row.status,
        title: row.title,
        description: row.description,
        detectedAmount: row.detectedAmount,
        detectedAt: row.detectedAt,
        resolutionRequestedBy:
          row.resolutionRequestedBy == null
            ? null
            : Number(row.resolutionRequestedBy),
      })),
    [casesQuery.data],
  );

  async function invalidateAll() {
    await Promise.all([
      utils.purchaseIntegrity.list.invalidate(),
      utils.purchaseIntegrity.resolutionSources.invalidate(),
      utils.purchaseIntegrity.monthCloseBlockers.invalidate(),
      utils.purchases.integrityReport.invalidate(),
      runLiveScan(),
    ]);
  }
  const openCase = trpc.purchaseIntegrity.open.useMutation({
    onSuccess: async () => {
      notify.info(
        "تم فتح قضية النزاهة",
        "لا تغيّر القضية قيوداً أو مخزوناً تلقائياً",
      );
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const requestResolution =
    trpc.purchaseIntegrity.requestResolution.useMutation({
      onSuccess: async () => {
        notify.info("تم إرسال حل القضية للاعتماد", "القضية لم تُقفل بعد");
        await invalidateAll();
      },
      onError: (error) => notify.err(error),
    });
  const decideResolution = trpc.purchaseIntegrity.decideResolution.useMutation({
    onSuccess: async (result) => {
      if (result.status === "RESOLVED" || result.status === "DISMISSED")
        notify.ok(
          result.status === "RESOLVED"
            ? "تم اعتماد الحل وإقفال القضية"
            : "تم استبعاد القضية بقرار موثّق",
        );
      else notify.info("تم رفض الحل وإعادة القضية إلى المراجعة");
      await invalidateAll();
    },
    onError: (error) => notify.err(error),
  });
  const syncClearedCases =
    trpc.purchaseIntegrity.syncClearedSystemCases.useMutation({
      onSuccess: async (res) => {
        if (res.resolvedCount > 0) {
          notify.ok(
            `تمت مزامنة وإغلاق ${res.resolvedCount.toLocaleString("ar-IQ-u-nu-latn")} قضية آلية أثبت الفحص الحي زوال انحرافها.`,
          );
        } else if (res.pendingResolutionCount > 0) {
          notify.info(
            `تم رفع ${res.pendingResolutionCount.toLocaleString("ar-IQ-u-nu-latn")} قضية آلية محلولة لاعتماد المالك النهائي.`,
          );
        } else {
          notify.info("لا توجد قضايا آلية مفتوحة متبقية بعد المزامنة مع الفحص الحي.");
        }
        await invalidateAll();
      },
      onError: (error) => notify.err(error),
    });

  return (
    <div className="space-y-4">
      <PageHeader
        title="نزاهة المشتريات وإقفال الفترة"
        description="قضايا عدم المطابقة، الأدلة، مسار الحل المستقل، وموانع الإقفال المالي."
        icon={<ShieldAlert aria-hidden className="size-6" />}
        actions={
          <ScopedBranchSelect
            user={me.data}
            branches={branches.data}
            value={pickedBranchId || (branchId != null ? String(branchId) : "")}
            onValueChange={setPickedBranchId}
            allowAllOption={branchId == null}
            allOptionValue=""
            allOptionLabel="اختر الفرع"
            className="w-52"
            ariaLabel="الفرع"
          />
        }
      />
      <DecideInInboxNotice />
      {me.isLoading ? (
        <LoadingState />
      ) : branchId == null ? (
        <div
          role="status"
          className="rounded-md border p-8 text-center text-sm text-muted-foreground"
        >
          اختر فرعاً لعرض قضايا النزاهة وموانع الإقفال.
        </div>
      ) : (
        <PurchaseIntegrityWorkspace
          operationUser={me.data}
          branchId={branchId}
          rows={rows}
          blockers={blockersQuery.data ?? []}
          liveFindings={liveFindings}
          liveSummary={liveSummary}
          liveLoading={liveLoading}
          liveError={liveError}
          liveIsPartial={liveIsPartial}
          onRetryLive={() => void runLiveScan()}
          cutoffDate={cutoffDate}
          currentUserId={me.data?.id}
          loading={casesQuery.isLoading || blockersQuery.isLoading}
          error={casesQuery.error ?? blockersQuery.error}
          pending={
            openCase.isPending ||
            requestResolution.isPending ||
            decideResolution.isPending ||
            syncClearedCases.isPending
          }
          syncingCleared={syncClearedCases.isPending}
          onSyncClearedSystemCases={() =>
            syncClearedCases.mutateAsync({ branchId })
          }
          onRetry={() =>
            void Promise.all([casesQuery.refetch(), blockersQuery.refetch()])
          }
          onCutoffDateChange={setCutoffDate}
          onOpenCase={(input) => openCase.mutateAsync(input)}
          onRequestResolution={(input) => requestResolution.mutateAsync(input)}
          onDecideResolution={(input) => decideResolution.mutateAsync(input)}
        />
      )}
    </div>
  );
}
