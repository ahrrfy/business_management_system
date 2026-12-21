/**
 * ReceptionCollectSection - قسم التحصيل والذمم في شاشة الاستقبال
 * تحصيل وذمم المناديب والشركات ومطابقة الكشوفات ومسح باركود الإرسالية
 */
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { fmt } from "@/lib/money";
import { CollectScanAndSavedCards } from "./collect/CollectScanAndSavedCards";
import { CollectScanPreviewCard } from "./collect/CollectScanPreviewCard";
import {
  CourierObligationsSummary,
  CourierPartySelectorCard,
} from "./collect/CourierObligationsCard";
import { CompanyStatementPanel } from "./collect/CompanyStatementPanel";
import { CourierRemittanceDialog } from "./collect/CourierRemittanceDialog";
import { CustomerHandoverList } from "./collect/CustomerHandoverList";
import { useReceptionCollectModel } from "./collect/useReceptionCollectModel";
import type {
  PartyObligation,
  ReceptionCollectSectionProps,
} from "./collect/collectTypesAndHelpers";

export type { PartyObligation, ReceptionCollectSectionProps };

export function ReceptionCollectSection(props: ReceptionCollectSectionProps) {
  const {
    branchId,
    shift,
    onNavigateToDispatchBarcode,
    onNavigateToReturnBarcode,
    onNavigateToCancelAssignmentBarcode,
    onNavigateToAftercare,
    onOpenCharge,
  } = props;
  const m = useReceptionCollectModel(props);
  const mutationBusy =
    m.companyStatementMut.isPending ||
    m.remitMut.isPending ||
    m.pendingStatement != null ||
    m.pendingRemittance != null;

  return (
    <div className="mx-auto max-w-7xl space-y-3">
      <CollectScanAndSavedCards
        branchId={branchId}
        selectedPartyId={m.selectedPartyId}
        searchReset={m.searchReset}
        openRows={m.openRows}
        draftBusy={m.draftBusyRef.current}
        searchDisabled={mutationBusy}
        lastCompanyStatement={m.lastCompanyStatement}
        printingCompanyStatement={m.printingCompanyStatement}
        companyPrintMessage={m.companyPrintMessage}
        printSavedCompanyStatement={m.printSavedCompanyStatement}
        lastRemittance={m.lastRemittance}
        printingRemittance={m.printingRemittance}
        remittancePrintMessage={m.remittancePrintMessage}
        printSavedRemittance={m.printSavedRemittance}
        resetLookup={m.resetLookup}
        handleSelectPredictiveParcel={m.handleSelectPredictiveParcel}
        handleCollectBarcode={m.handleCollectBarcode}
      />

      {m.scanContext && (
        <CollectScanPreviewCard
          shift={shift}
          canCompletePartial={m.canCompletePartial}
          canWorkflowConfirm={m.canWorkflowConfirm}
          confirmationUnresolved={m.confirmationUnresolved}
          cashierName={m.cashierName}
          scanContextRef={m.scanContextRef}
          scanContext={m.scanContext}
          setScanContext={m.setScanContext}
          partialCollection={m.partialCollection}
          setPartialCollection={m.setPartialCollection}
          setPartialSettlementOpen={m.setPartialSettlementOpen}
          pendingCustomerCollection={m.pendingCustomerCollection}
          setPendingCustomerCollection={m.setPendingCustomerCollection}
          setSelectedCourierShipments={m.setSelectedCourierShipments}
          acceptedGroups={m.acceptedGroups}
          confirmRetry={m.confirmRetry}
          workflowConfirmPrintContext={m.workflowConfirmPrintContext}
          workflowConfirmMut={m.workflowConfirmMut}
          onNavigateToDispatchBarcode={onNavigateToDispatchBarcode}
          onNavigateToReturnBarcode={onNavigateToReturnBarcode}
          onNavigateToCancelAssignmentBarcode={onNavigateToCancelAssignmentBarcode}
          onNavigateToAftercare={onNavigateToAftercare}
          onOpenCharge={onOpenCharge}
        />
      )}

      <CourierPartySelectorCard
        selectedPartyId={m.selectedPartyId}
        isCompany={m.isCompany}
        settleMode={m.settleMode}
        returnedCustodyOnly={m.returnedCustodyOnly}
        selectedCourierShipments={m.selectedCourierShipments}
        remittanceBoxRef={m.remittanceBoxRef}
        selectDisabled={mutationBusy}
        draftBusy={m.draftBusyRef.current}
        parties={m.partiesQ.data ?? []}
        obligations={m.obligationsQ.data ?? []}
        collectIndividualCouriers={m.collectIndividualCouriers}
        collectCompanyCouriers={m.collectCompanyCouriers}
        openRows={m.openRows}
        onSelectParty={(nextId, nextPartyType) => {
          if (nextId !== m.selectedPartyId) {
            m.setScanContext(null);
            m.setPartialCollection(null);
            m.setPartialSettlementOpen(false);
            m.setPendingCustomerCollection(null);
          }
          m.switchCollectParty(nextId, nextPartyType);
        }}
        onToggleReturnedCustodyMode={() => {
          m.setReturnedCustodyOnly(!m.returnedCustodyOnly);
          m.setSettleMode(m.returnedCustodyOnly ? "company" : "courier");
        }}
      />

      {m.selectedPartyId && (
        <Card className="gap-0 p-4 space-y-4">
          {m.openConsQ.isError && (
            <p role="alert" className="text-xs text-destructive">
              تعذر تحميل إرساليات الجهة كاملة. التحديد محفوظ والتسوية محجوبة.{" "}
              <Button
                size="sm"
                variant="outline"
                onClick={() => void m.openConsQ.refetch()}
              >
                إعادة المحاولة
              </Button>
            </p>
          )}
          {m.obligationsQ.isLoading ? (
            <div className="py-8 text-center text-muted-foreground">
              جارٍ تحميل الذمة…
            </div>
          ) : (
            <>
              <CourierObligationsSummary
                totalObligation={m.totalObligation}
                inTransitAmount={m.inTransitAmount}
                remittableTotal={m.remittableTotal}
                shortfallOwedAmount={m.shortfallOwed.toFixed(2)}
                feeDueAmount={m.feeDue.toFixed(2)}
                canReconcileLegacy={m.canReconcileLegacy}
                legacyCandidates={m.legacyCandidates}
                reconcilePending={m.reconcileLegacyMut.isPending}
                onReconcileLegacyCandidate={m.handleReconcileLegacyCandidate}
              />

              {m.settleMode === "company" ? (
                <CompanyStatementPanel
                  branchId={branchId}
                  selectedPartyId={m.selectedPartyId}
                  statementNumber={m.statementNumber}
                  setStatementNumber={m.setStatementNumber}
                  appendToStatement={m.appendToStatement}
                  setAppendToStatement={m.setAppendToStatement}
                  statementDeductions={m.statementDeductions}
                  setStatementDeductions={m.setStatementDeductions}
                  statementNotes={m.statementNotes}
                  setStatementNotes={m.setStatementNotes}
                  statementRows={m.statementRows}
                  displayedStatementRows={m.displayedStatementRows}
                  displayedStatementGroups={m.displayedStatementGroups}
                  statementSelectedRows={m.statementSelectedRows}
                  statementQueueIds={m.statementQueueIds}
                  setStatementQueueIds={m.setStatementQueueIds}
                  selectedStatementLines={m.selectedStatementLines}
                  setSelectedStatementLines={m.setSelectedStatementLines}
                  statementAmounts={m.statementAmounts}
                  setStatementAmounts={m.setStatementAmounts}
                  claimSnapshots={m.claimSnapshots}
                  setClaimSnapshots={m.setClaimSnapshots}
                  statementDecisions={m.statementDecisions}
                  setStatementDecisions={m.setStatementDecisions}
                  parcelFilter={m.parcelFilter}
                  setParcelFilter={m.setParcelFilter}
                  openConsStillLoading={m.openConsStillLoading}
                  companyStatementPending={m.companyStatementMut.isPending}
                  hasPendingStatement={m.pendingStatement != null}
                  canReceiveCash={m.canReceiveCash}
                  canRecordCompanyStatement={m.canRecordCompanyStatement}
                  statementFeeBlocked={m.statementFeeBlocked}
                  statementFeeNeedsExplicit={m.statementFeeNeedsExplicit}
                  statementFeeMismatch={m.statementFeeMismatch}
                  statementDeductionsNum={m.statementDeductionsNum}
                  statementAutomaticFees={m.statementAutomaticFees}
                  statementSelectedCodTotal={m.statementSelectedCodTotal}
                  statementNetExpected={m.statementNetExpected}
                  statementTender={m.statementTender}
                  tenderSessionKey={`stmt:${m.selectedPartyId ?? 0}:${m.statementSessionNonce}`}
                  onStatementTenderChange={m.setStatementTender}
                  releaseStatementGroupKeys={m.releaseStatementGroupKeys}
                  onSubmitStatement={m.handleCompanyStatementCollect}
                />
              ) : (
                <>
                  <CustomerHandoverList
                    openRows={m.openRows}
                    displayedOpenRows={m.displayedOpenRows}
                    openConsLoading={m.openConsQ.isLoading}
                    inTransitAmount={m.inTransitAmount}
                    parcelFilter={m.parcelFilter}
                    setParcelFilter={m.setParcelFilter}
                    canReceiveCash={m.canReceiveCash || !m.remittanceTender.hasCashLeg}
                    canStaffConfirm={m.canStaffConfirm}
                    isSearchingCollect={m.isSearchingCollect}
                    remitPending={m.remitMut.isPending}
                    hasPendingRemittance={m.pendingRemittance != null}
                    staffConfirmPending={m.staffConfirmMut.isPending}
                    selectedCourierShipments={m.selectedCourierShipments}
                    setSelectedCourierShipments={m.setSelectedCourierShipments}
                    setReturnedCustodyOnly={m.setReturnedCustodyOnly}
                    acceptedGroups={m.acceptedGroups}
                    handleCollectBarcode={m.handleCollectBarcode}
                    handleConfirmDelivery={m.handleConfirmDelivery}
                    onNavigateToReturnBarcode={onNavigateToReturnBarcode}
                  />
                  <CourierRemittanceDialog
                    branchId={branchId}
                    selectedPartyId={m.selectedPartyId}
                    remittanceBoxRef={m.remittanceBoxRef}
                    canReceiveCash={m.canReceiveCash}
                    remittableTotal={m.remittableTotal}
                    totalObligation={m.totalObligation}
                    hasPartialCollection={m.partialCollection != null}
                    remittableRows={m.remittableRows}
                    zeroCodFeeRows={m.zeroCodFeeRows}
                    selectedCourierShipments={m.selectedCourierShipments}
                    setSelectedCourierShipments={m.setSelectedCourierShipments}
                    setReturnedCustodyOnly={m.setReturnedCustodyOnly}
                    acceptedGroups={m.acceptedGroups}
                    openConsStillLoading={m.openConsStillLoading}
                    remitPending={m.remitMut.isPending}
                    hasPendingRemittance={m.pendingRemittance != null}
                    tender={m.remittanceTender}
                    tenderSessionKey={`remit:${m.selectedPartyId ?? 0}:${m.remitSessionNonce}`}
                    onTenderChange={m.setRemittanceTender}
                    allowCashRounding={m.allowCashRounding}
                    onAllowCashRoundingChange={m.setAllowCashRounding}
                    onCollect={m.handleCollect}
                  />
                </>
              )}

              {m.totalObligation === 0 && (
                m.shortfallOwed.gt(0) ? (
                  <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-center text-destructive font-bold tabular-nums">
                    عهدة طرود: 0 · عجز مستحق على الجهة: {fmt(m.shortfallOwed.toFixed(2))} د.ع
                  </div>
                ) : m.feeDue.gt(0) ? (
                  <div className="rounded-xl border border-primary/30 bg-primary/5 p-4 text-center text-primary font-bold tabular-nums">
                    عهدة طرود: 0 · أجور توصيل مستحقة للجهة: {fmt(m.feeDue.toFixed(2))} د.ع
                  </div>
                ) : (
                  <div className="rounded-xl border bg-[var(--sem-pos-bg)]/20 p-4 text-center text-[var(--sem-pos)] font-bold">
                    لا ذمة على هذه الجهة
                  </div>
                )
              )}

              {!m.canReceiveCash && (
                <p className="text-sm text-destructive text-center">
                  افتح وردية لتسجيل النقد، أو اختر الاستلام بالبطاقة للتسوية دون درج نقدي
                </p>
              )}
              {!shift && m.canCollectWithoutShift && (
                <p className="text-xs text-muted-foreground text-center">
                  لا توجد وردية مفتوحة — سيُودَع النقد في الخزينة الإدارية تلقائياً
                </p>
              )}
            </>
          )}
        </Card>
      )}
    </div>
  );
}
