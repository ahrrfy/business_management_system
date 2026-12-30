// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { D } from "@/lib/money";

const extraTestState = vi.hoisted(() => ({
  printDoc: vi.fn(),
  printRemit: vi.fn(),
  partyStatementData: undefined as any,
  parties: [] as any[],
  obligations: [] as any[],
  openRows: [] as any[],
  recordStatement: vi.fn(),
  recordStatementResult: null as any,
  confirmOk: true,
  importProps: null as any,
}));

vi.mock("@tanstack/react-query", () => ({ useIsMutating: () => 0 }));
vi.mock("@/hooks/useOperationPermission", () => ({
  useOperationPermission: () => ({ allowed: true }),
}));
vi.mock("@/lib/confirm", () => ({
  confirm: vi.fn(async () => extraTestState.confirmOk),
}));
vi.mock("@/lib/notify", () => ({
  errMsg: String,
  notify: { err: vi.fn(), warn: vi.fn(), ok: vi.fn(), info: vi.fn() },
}));
vi.mock("@/lib/notifyBeep", () => ({ playReadyBeep: vi.fn() }));
vi.mock("@/lib/audioFeedback", () => ({ playAudioFeedback: vi.fn() }));
vi.mock("@/lib/printing/print", () => ({
  preopenDocumentWindow: () => null,
  printDoc: extraTestState.printDoc,
}));
vi.mock("@/components/delivery/printRemittanceReceipt", () => ({
  printRemittanceReceipt: extraTestState.printRemit,
}));
vi.mock("./CompanyWorkspace", () => ({
  DeliveryWorkspaceExport: () => null,
}));
vi.mock("@/components/delivery/CompanyStatementImport", () => ({
  CompanyStatementImport: (props: any) => {
    extraTestState.importProps = props;
    return <div data-testid="company-statement-import-slot" />;
  },
}));
vi.mock("@/components/ui/AppSelect", () => ({
  AppSelect: ({ children, onValueChange, ...props }: any) => (
    <select {...props} onChange={(e) => onValueChange(e.target.value)}>
      {children}
    </select>
  ),
}));
vi.mock("@/lib/realtime", () => ({
  useRealtimeEvent: () => undefined,
}));
vi.mock("@/components/delivery/ConsignmentTimelineDrawer", () => ({
  ConsignmentTimelineDrawer: () => null,
}));
vi.mock("@/components/delivery/ReturnConsignmentDialog", () => ({
  ReturnConsignmentDialog: () => null,
}));
vi.mock("@/components/delivery/DeliveryManifestButton", () => ({
  DeliveryManifestButton: () => null,
}));
vi.mock("@/components/reception/collect/DeliveryInboundTenderPicker", async () => {
  const actual = await vi.importActual<any>("@/components/reception/collect/DeliveryInboundTenderPicker");
  return {
    ...actual,
    DeliveryInboundTenderPicker: () => null,
  };
});
vi.mock("@/lib/trpc", () => {
  const noopMut = {
    useMutation: () => ({
      isPending: false,
      mutate: vi.fn(),
      mutateAsync: vi.fn(),
    }),
  };
  return {
    trpc: {
      useUtils: () => ({
        delivery: {
          invalidate: vi.fn(),
          openConsignments: { invalidate: vi.fn() },
          inTransit: { invalidate: vi.fn() },
          listParties: { invalidate: vi.fn() },
          obligations: { invalidate: vi.fn() },
          remittances: { invalidate: vi.fn() },
          staleParties: { invalidate: vi.fn() },
          partyStatement: { fetch: vi.fn() },
          workflow: {
            preview: { fetch: vi.fn() },
            previewPartialOutcome: { fetch: vi.fn() },
          },
          consignmentTimeline: { fetch: vi.fn() },
        },
      }),
      auth: {
        me: {
          useQuery: () => ({
            data: { id: 1, role: "admin", isOwner: true, branchId: 1, name: "مدير" },
          }),
        },
      },
      shifts: {
        current: {
          useQuery: () => ({
            data: { id: 15, branchId: 1, shiftType: "RECEPTION" },
            isSuccess: true,
          }),
        },
      },
      delivery: {
        partyStatement: {
          useQuery: () => ({
            data: extraTestState.partyStatementData,
            isLoading: false,
            isSuccess: Boolean(extraTestState.partyStatementData),
            isFetching: false,
            isError: false,
            refetch: vi.fn(),
          }),
        },
        listParties: { useQuery: () => ({ data: extraTestState.parties }) },
        staleParties: { useQuery: () => ({ data: [], isLoading: false }) },
        remittances: { useQuery: () => ({ data: [], isLoading: false, refetch: vi.fn() }) },
        obligations: {
          useQuery: () => ({
            data: extraTestState.obligations,
            isLoading: false,
            refetch: vi.fn(),
          }),
        },
        openConsignments: {
          useInfiniteQuery: () => ({
            data: { pages: [{ rows: extraTestState.openRows }] },
            isLoading: false,
            isFetching: false,
            hasNextPage: false,
            isFetchingNextPage: false,
            isError: false,
            refetch: vi.fn(),
          }),
        },
        listLegacyCodChargeCandidates: {
          useQuery: () => ({ data: [], refetch: vi.fn() }),
        },
        reconcileLegacyCodCharges: noopMut,
        staffConfirm: noopMut,
        recordRemittance: noopMut,
        payPartyFees: noopMut,
        returnConsignment: noopMut,
        updateConsignmentFee: noopMut,
        recordCompanyStatement: {
          useMutation: (opts?: { onSuccess?: (res: any) => void }) => ({
            isPending: false,
            mutate: (payload: any) => {
              extraTestState.recordStatement(payload);
              if (extraTestState.recordStatementResult != null) {
                opts?.onSuccess?.(extraTestState.recordStatementResult);
              }
            },
          }),
        },
        workflow: { confirmDelivery: noopMut },
      },
    },
  };
});

import { CompanyStatementScanQueue } from "./CompanyStatementScanQueue";
import { CompanyStatementBox } from "./CompanyStatementBox";
import { DeliverySettleSummaryCard } from "./DeliverySettleSummaryCard";
import { DeliverySettleTab } from "./DeliverySettleTab";
import { DeliveryConsignmentsTable } from "./DeliveryConsignmentsTable";
import { DeliveryRemittanceHistoryCard } from "./DeliveryRemittanceHistoryCard";
import { StatementTab } from "./CompanyStatement";
import { CompanyStatementPanel } from "@/components/reception/collect/CompanyStatementPanel";
import { useReceptionCollectModel } from "@/components/reception/collect/useReceptionCollectModel";
import { ShiftCashReconciliationMini } from "@/components/pos/ShiftCashReconciliationMini";
import { statementClaimSnapshot, type CompanyStatementQueueCandidate } from "./companyStatementQueue";
import { notify } from "@/lib/notify";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function StatementHarness() {
  const [statementNumber, setStatementNumber] = useState("");

  return (
    <>
      <label htmlFor="statement-number">رقم الكشف</label>
      <input
        id="statement-number"
        value={statementNumber}
        onChange={(event) => setStatementNumber(event.currentTarget.value)}
      />
      <CompanyStatementScanQueue
        candidates={[]}
        queuedIds={[]}
        collectedById={{}}
        disabled={statementNumber.trim().length < 2}
        onQueue={() => undefined}
        onRemove={() => undefined}
        onCollectedChange={() => undefined}
      />
    </>
  );
}

describe("CompanyStatementScanQueue", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { React });
    vi.useFakeTimers();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it("لا يخطف التركيز من رقم الكشف عند إدخال الحرف الثاني", () => {
    act(() => root.render(<StatementHarness />));
    const statementInput =
      host.querySelector<HTMLInputElement>("#statement-number")!;
    statementInput.focus();

    changeInput(statementInput, "AB");
    act(() => vi.advanceTimersByTime(50));

    expect(document.activeElement).toBe(statementInput);
  });

  it("يربط حقل قارئ الباركود بتسمية عربية ظاهرة", () => {
    act(() => root.render(<StatementHarness />));
    const label = Array.from(host.querySelectorAll("label")).find((candidate) =>
      candidate.textContent?.includes("طابور كشف الشركة بالباركود"),
    );

    expect(label?.htmlFor).toBeTruthy();
    const scanner = document.getElementById(label!.htmlFor);
    expect(scanner).toBeInstanceOf(HTMLInputElement);
    expect(scanner?.getAttribute("dir")).toBe("ltr");
  });
  const candidates = [1, 2].map((id) => ({
    id,
    consignmentNumber: `CN-${id}`,
    externalTrackingRef: `000${id}`,
    codAmount: "0.10",
    collectedAmount: "0",
  }));
  const onQueue = vi.fn();
  const showQueue = (disabled = false, queuedIds: number[] = []) => {
    act(() =>
      root.render(
        <CompanyStatementScanQueue
          candidates={candidates}
          queuedIds={queuedIds}
          collectedById={{}}
          disabled={disabled}
          onQueue={onQueue}
          onRemove={() => {}}
          onCollectedChange={() => {}}
        />,
      ),
    );
  };
  function scan(raw: string) {
    const input = host.querySelector<HTMLInputElement>("input")!;
    for (const key of raw)
      act(() => {
        vi.advanceTimersByTime(8);
        input.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            code: `Digit${key}`,
            bubbles: true,
          }),
        );
      });
    act(() =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
        }),
      ),
    );
  }
  it("consumes the first physical scan and consecutive scans without stale barcode state", () => {
    onQueue.mockClear();
    showQueue();
    scan("0001");
    expect(onQueue).toHaveBeenNthCalledWith(1, candidates[0], "0.10");
    showQueue(false, [1]);
    scan("0002");
    expect(onQueue).toHaveBeenNthCalledWith(2, candidates[1], "0.10");
  });
  it("manual Enter consumes the current input immediately", () => {
    onQueue.mockClear();
    showQueue();
    const input = host.querySelector<HTMLInputElement>("input")!;
    changeInput(input, "0002");
    act(() =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      ),
    );
    expect(onQueue).toHaveBeenCalledWith(candidates[1], "0.10");
  });
  it("prevents duplicate scans and respects disabled scanner state", () => {
    onQueue.mockClear();
    showQueue();
    scan("0001");
    showQueue(false, [1]);
    scan("0001");
    expect(onQueue).toHaveBeenCalledOnce();
    showQueue(true, [1]);
    scan("0002");
    expect(onQueue).toHaveBeenCalledOnce();
  });
  it("locks queued amounts and removal while the statement draft is disabled", () => {
    showQueue(true, [1]);
    expect((host.querySelector('[aria-label="إزالة من طابور الكشف"]') as HTMLButtonElement).disabled).toBe(true);
    expect((host.querySelector('input[aria-label^="مبلغ الكشف"]') as HTMLInputElement).disabled).toBe(true);
  });

  it("adds and removes every invoice in the scanned shipment", () => {
    const onQueueGroup = vi.fn();
    const onRemoveGroup = vi.fn();
    const shipment = [
      { ...candidates[0], shipmentLeaderConsignmentId: 1, shipmentInvoiceCount: 2, remainingDue: "7.50" },
      { ...candidates[1], externalTrackingRef: "0001", shipmentLeaderConsignmentId: 1, shipmentInvoiceCount: 2, remainingDue: "12.25" },
    ];
    const render = (queuedIds: number[]) => act(() => root.render(
      <CompanyStatementScanQueue
        candidates={shipment}
        queuedIds={queuedIds}
        collectedById={{ 1: "1.00", 2: "1.00" }}
        onQueue={onQueueGroup}
        onRemove={onRemoveGroup}
        onCollectedChange={() => {}}
      />,
    ));
    render([]);
    scan("0001");
    expect(onQueueGroup.mock.calls).toEqual([[shipment[0], "7.50"], [shipment[1], "12.25"]]);
    render([1, 2]);
    const remove = host.querySelector<HTMLButtonElement>('[aria-label="إزالة من طابور الكشف"]')!;
    act(() => remove.click());
    expect(onRemoveGroup.mock.calls).toEqual([[1], [2]]);
  });

  it("keeps the entered amount when the live claim changes and permits editing it", () => {
    const onCollectedChange = vi.fn();
    const render = (remainingDue: string) => act(() => root.render(
      <CompanyStatementScanQueue
        candidates={[{ ...candidates[0], remainingDue }]}
        queuedIds={[1]}
        collectedById={{ 1: "1.00" }}
        onQueue={() => {}}
        onRemove={() => {}}
        onCollectedChange={onCollectedChange}
      />,
    ));
    render("7.50");
    let input = host.querySelector<HTMLInputElement>('input[aria-label^="مبلغ الكشف"]')!;
    expect(input.value).toBe("1");
    expect(host.textContent).toContain("7.5");
    changeInput(input, "3");
    expect(onCollectedChange).toHaveBeenCalledWith(1, "3");
    render("12.25");
    input = host.querySelector<HTMLInputElement>('input[aria-label^="مبلغ الكشف"]')!;
    expect(input.value).toBe("1");
    expect(host.textContent).toContain("12.25");
  });

  it("shows the proven custody and unproven parts separately and warns on a changed claim", () => {
    const original = { ...candidates[0], remainingDue: "100", cashInCourierCustody: "70", parcelStatus: "DELIVERED" };
    const render = (remainingDue: string) => act(() => root.render(
      <CompanyStatementScanQueue candidates={[{ ...original, remainingDue }]} queuedIds={[1]}
        collectedById={{ 1: "40" }} claimSnapshots={{ 1: statementClaimSnapshot(original) }}
        onQueue={() => {}} onRemove={() => {}} onCollectedChange={() => {}} />,
    ));
    render("100");
    expect(host.textContent).toContain("نقد مقبوض مثبت باقٍ بعهدة جهة التوصيل: 30");
    expect(host.textContent).toContain("فرق غير مثبت قبضه: 30");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    render("90");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("تغيرت بيانات الفاتورة");
    expect(host.querySelector<HTMLInputElement>('input[aria-label^="مبلغ الكشف"]')?.value).toBe("40");
  });

  it("warns but queues the available members when the recorded count is larger", () => {
    const onQueueGroup = vi.fn();
    vi.mocked(notify.warn).mockClear();
    const member = {
      ...candidates[1],
      externalTrackingRef: null,
      shipmentTrackingRef: "0001",
      shipmentLeaderConsignmentId: 1,
      shipmentInvoiceCount: 2,
    };
    act(() => root.render(
      <CompanyStatementScanQueue
        candidates={[member]}
        queuedIds={[]}
        collectedById={{}}
        onQueue={onQueueGroup}
        onRemove={() => {}}
        onCollectedChange={() => {}}
      />,
    ));
    scan("0001");
    expect(onQueueGroup).toHaveBeenCalledWith(member, "0.10");
    expect(notify.warn).toHaveBeenCalledWith(
      "تحقق من فواتير الشحنة",
      expect.stringContaining("سيتحقق النظام"),
    );
  });

  it("displays free-delivery badge, feeWithholdingCash, net after fee, and warns on deliveryFree + COURIER mismatch", () => {
    const freeCourierRow = {
      ...candidates[0],
      remainingDue: "20000.00",
      deliveryFee: "5000.00",
      feeWithholdingCash: "5000.00",
      deliveryFree: true,
      feeCollection: "COURIER",
    };
    act(() =>
      root.render(
        <CompanyStatementScanQueue
          candidates={[freeCourierRow]}
          queuedIds={[1]}
          collectedById={{ 1: "20000" }}
          onQueue={() => {}}
          onRemove={() => {}}
          onCollectedChange={() => {}}
        />,
      ),
    );
    expect(host.textContent).toContain("توصيل مجاني (على المكتبة)");
    expect(host.textContent).toContain("توصيل مجاني مسجّل «من الزبون»");
    expect(host.textContent).toContain("تحصيل الزبون: 20,000 د.ع");
    expect(host.textContent).toContain("أجرة الشركة: -5,000 د.ع");
    expect(host.textContent).toContain("صافي الكشف: 15,000 د.ع");
  });
});

function ModelPanelHarness() {
  const m = useReceptionCollectModel({
    branchId: 1,
    shift: { id: 15, shiftType: "RECEPTION" },
  });
  return (
    <div>
      <div data-testid="company-parties">
        {m.collectCompanyCouriers.map((p) => p.name).join(",")}
      </div>
      <button
        type="button"
        data-testid="select-inactive-company"
        onClick={() => m.switchCollectParty(99, "COMPANY")}
      >
        اختر الشركة
      </button>
      {m.selectedPartyId != null && (
        <CompanyStatementPanel
          branchId={1}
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
          onStatementTenderChange={m.setStatementTender}
          releaseStatementGroupKeys={m.releaseStatementGroupKeys}
          onSubmitStatement={m.handleCompanyStatementCollect}
        />
      )}
    </div>
  );
}

describe("Statement UI, Reception Collect Panel, History, 80mm Statement & ShiftCashReconciliationMini", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { React });
    extraTestState.printDoc.mockReset();
    extraTestState.printDoc.mockResolvedValue({ ok: true, via: "browser" });
    extraTestState.printRemit.mockReset();
    extraTestState.recordStatement.mockReset();
    extraTestState.recordStatementResult = null;
    extraTestState.partyStatementData = undefined;
    extraTestState.confirmOk = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("preserves typing '0' and '500.' in CompanyStatementBox MoneyInput, renders breakdown, and auto-matches computed fees", () => {
    function BoxHarness() {
      const [deductions, setDeductions] = useState("");
      return (
        <CompanyStatementBox
          required
          statementNumber="STMT-10"
          onStatementNumberChange={() => {}}
          statementDate=""
          onStatementDateChange={() => {}}
          deductions={deductions}
          onDeductionsChange={setDeductions}
          computedFees={D("10500")}
          feeBreakdown={{
            shopFreeDelivery: D("5000"),
            counterEscrow: D("4000"),
            commission: D("1500"),
          }}
          payoutFees={2500}
          notes=""
          onNotesChange={() => {}}
          lines={[
            {
              consignmentId: 1,
              consignmentNumber: "CN-1",
              remaining: "8000.00",
              selected: true,
              collected: "8000.00",
            },
          ]}
          onSelectAll={() => {}}
          onClearSelection={() => {}}
        />
      );
    }

    act(() => root.render(<BoxHarness />));
    // Must render computed summary box ONCE (no duplicate DOM IDs)
    expect(host.querySelectorAll("#stmt-deduct-computed")).toHaveLength(1);
    const label = host.querySelector<HTMLLabelElement>('label[for="stmt-deduct"]');
    expect(label?.textContent).toContain("أجور الشحنات المحددة بهذه الدفعة");
    const input = host.querySelector<HTMLInputElement>("#stmt-deduct")!;
    expect(input).not.toBeNull();
    expect(input.getAttribute("aria-label")).toBeNull();
    expect(host.textContent).toContain("توصيل مجاني على المكتبة");
    expect(host.textContent).toContain("أمانة كاونتر");
    expect(host.textContent).toContain("عمولة");
    expect(host.textContent).toContain("صافي مستحق لجهة التوصيل");

    act(() => input.focus());
    changeInput(input, "0");
    expect(input.value).toBe("0");
    expect(host.textContent).toContain("استقطاع جزئي أقل من المحسوب");

    changeInput(input, "500.");
    expect(input.value).toBe("500.");

    changeInput(input, "12000");
    expect(host.textContent).toContain("أعلى من أجور الشحنات المحسوبة بفرق 1,500");

    const matchBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("مطابقة تلقائية مع المحسوب"),
    )!;
    act(() => matchBtn.click());
    expect(input.value).toBe("10,500");
  });

  it("renders net-negative statement guidance in DeliverySettleSummaryCard without blocking submission", () => {
    const onSubmit = vi.fn();
    act(() =>
      root.render(
        <DeliverySettleSummaryCard
          totals={{
            collected: 0,
            fees: 0,
            payoutFees: 5000,
            net: 0,
            deductions: 0,
            shortfall: 0,
            expected: 0,
            leftInTransit: 0,
            selectedCount: 1,
          }}
          countedCash={0}
          countedBreakdown={{}}
          onCountedChange={() => {}}
          cashLegTarget={0}
          canRemit={true}
          isPending={false}
          listStillLoading={false}
          statementMode={true}
          statementNumber="STMT-FREE-1"
          onSubmit={onSubmit}
        />,
      ),
    );
    expect(host.textContent).toContain("صافي مستحق لجهة التوصيل");
    const submitBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تسجيل كشف الشركة STMT-FREE-1"),
    )!;
    expect(submitBtn.disabled).toBe(false);
    act(() => submitBtn.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("enables already-delivered COD=0 unpaid-fee and PARTIAL rows in DeliveryConsignmentsTable with aria-pressed and warning badge", () => {
    const onToggle = vi.fn();
    const list: any[] = [
      {
        id: 101,
        consignmentNumber: "CN-101",
        status: "DELIVERED",
        parcelStatus: "DELIVERED",
        moneyStatus: "NOT_APPLICABLE",
        codAmount: "0.00",
        collectedAmount: "0.00",
        remainingDue: "0.00",
        deliveryFee: "5000.00",
        feeWithholdingCash: "5000.00",
        feeSettledAt: null,
        feeCollection: "COURIER",
        deliveryFree: true,
        shipmentInvoiceCount: 1,
      },
      {
        id: 102,
        consignmentNumber: "CN-102",
        status: "PARTIAL",
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: "PARTIAL",
        codAmount: "20000.00",
        collectedAmount: "5000.00",
        remainingDue: "15000.00",
        deliveryFee: "4000.00",
        feeWithholdingCash: "4000.00",
        feeSettledAt: null,
        feeCollection: "SHOP",
        shipmentInvoiceCount: 1,
      },
    ];
    act(() =>
      root.render(
        <DeliveryConsignmentsTable
          list={list}
          rows={{
            101: { outcome: "COLLECTED", collected: "0.00" },
            102: { outcome: "NONE", collected: "0" },
          }}
          statementMode={true}
          canReturn={false}
          onOutcomeToggle={onToggle}
          onCollectedChange={() => {}}
          onReturn={() => {}}
          onOpenTimeline={() => {}}
        />,
      ),
    );
    expect(host.textContent).toContain("توصيل مجاني مسجّل «من الزبون»");
    const toggleButtons = Array.from(host.querySelectorAll("button")).filter(
      (b) =>
        b.textContent?.includes("مقبوض بالكامل") ||
        b.textContent?.includes("لم يُقبض"),
    );
    expect(toggleButtons).toHaveLength(2);
    expect(toggleButtons[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(toggleButtons[1]?.getAttribute("aria-pressed")).toBe("false");
    act(() => toggleButtons[1]!.click());
    expect(onToggle).toHaveBeenCalledWith(102, "NONE", 15000);
  });

  it("displays feesTotal, companyStatementNumber, معكوس badge, and forwards reprint fields in DeliveryRemittanceHistoryCard", () => {
    const rows: any[] = [
      {
        id: 1,
        remittanceNumber: "REM-2026-50",
        companyStatementNumber: "STMT-50",
        receivedAt: "2026-12-20T10:00:00Z",
        collectedTotal: "30000.00",
        feesTotal: "5000.00",
        netRemitted: "25000.00",
        cashReceived: "10000.00",
        shortfallTotal: "0.00",
        status: "COMPLETED",
        isReversed: true,
        branchId: 1,
        shiftId: 12,
        receivedByName: "أحمد",
      },
    ];
    act(() =>
      root.render(
        <DeliveryRemittanceHistoryCard
          partyName="شركة البرق"
          remittances={{ data: rows, refetch: vi.fn() }}
        />,
      ),
    );
    expect(host.textContent).toContain("STMT-50");
    expect(host.textContent).toContain("5,000");
    expect(host.textContent).toContain("معكوس");
    expect(host.textContent).toContain("مقسّم (نقدي + بطاقة)");

    const reprintBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("إعادة طباعة"),
    )!;
    act(() => reprintBtn.click());
    expect(extraTestState.printRemit).toHaveBeenCalledWith(
      "شركة البرق",
      expect.objectContaining({
        remittanceNumber: "REM-2026-50",
        companyStatementNumber: "STMT-50",
        isReversed: true,
        feesTotal: "5000.00",
        netRemitted: "25000.00",
        cashReceived: "10000.00",
      }),
    );
  });

  it("formats entryDate with fmtBaghdadDate and prints explicit truncation notice when rows > 12 on 80mm statement slip", () => {
    extraTestState.partyStatementData = {
      openingBalance: "0.00",
      closingBalance: "15000.00",
      debitTotal: "15000.00",
      creditTotal: "0.00",
      scopedBranchId: 1,
      entries: Array.from({ length: 15 }, (_, idx) => ({
        id: idx + 1,
        type: "DELIVERY_DISPATCH",
        amount: "1000.00",
        entryDate: "2026-12-21T09:00:00.000Z",
        notes: `حركة رقم ${idx + 1}`,
      })),
    };
    act(() =>
      root.render(
        <StatementTab
          party={{ id: 5, name: "شركة البرق", partyType: "COMPANY" } as any}
          active={true}
        />,
      ),
    );
    const slipBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("كشف 80مم"),
    )!;
    act(() => slipBtn.click());
    expect(extraTestState.printDoc).toHaveBeenCalledTimes(1);
    const docArg = extraTestState.printDoc.mock.calls[0][0];
    expect(docArg.meta).toContain(
      "آخر 12 حركة من أصل 15 — راجع كشف A4 للتفصيل الكامل",
    );
    expect(docArg.footer).toContain(
      "آخر 12 حركة من أصل 15 — راجع كشف A4 للتفصيل الكامل",
    );
    expect(docArg.rows).toHaveLength(12);
    expect(docArg.rows[0][0]).toBe("21/12/2026");
  });

  it("includes inactive parties with open obligations, supports keyboard checkbox selection, links htmlFor/aria-describedby, and preserves explicit '0' deductionsTotal", async () => {
    extraTestState.parties = [
      { id: 99, name: "شركة متوقفة بذمة مفتوحة", partyType: "COMPANY", branchId: 1, isActive: false },
      { id: 100, name: "شركة متوقفة بلا ذمة", partyType: "COMPANY", branchId: 1, isActive: false },
    ];
    extraTestState.obligations = [
      { partyId: 99, name: "شركة متوقفة بذمة مفتوحة", partyType: "COMPANY", codDueTotal: "25000.00", feeDueTotal: "5000.00" },
    ];
    extraTestState.openRows = [
      {
        id: 501,
        consignmentNumber: "CN-501",
        invoiceNumber: "INV-501",
        sourceType: "INVOICE",
        status: "DELIVERED",
        parcelStatus: "DELIVERED",
        moneyStatus: "NOT_APPLICABLE",
        codAmount: "0.00",
        collectedAmount: "0.00",
        remainingDue: "0.00",
        cashInCourierCustody: "0.00",
        deliveryFee: "5000.00",
        feeWithholdingCash: "5000.00",
        feeCollection: "SHOP",
        deliveryFree: true,
        feeSettledAt: null,
        returnDeclaredAt: null,
      },
      {
        id: 502,
        consignmentNumber: "CN-502",
        invoiceNumber: "INV-502",
        sourceType: "INVOICE",
        status: "PARTIAL",
        parcelStatus: "DELIVERED",
        moneyStatus: "PARTIAL",
        codAmount: "25000.00",
        collectedAmount: "5000.00",
        remainingDue: "20000.00",
        cashInCourierCustody: "20000.00",
        deliveryFee: "5000.00",
        feeWithholdingCash: "5000.00",
        feeCollection: "SHOP",
        deliveryFree: false,
        feeSettledAt: null,
        returnDeclaredAt: null,
      },
    ];

    act(() => root.render(<ModelPanelHarness />));

    const companyNames = host.querySelector('[data-testid="company-parties"]')!.textContent!;
    expect(companyNames).toContain("شركة متوقفة بذمة مفتوحة");
    expect(companyNames).not.toContain("شركة متوقفة بلا ذمة");

    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="select-inactive-company"]')!.click();
    });

    const checkboxes = Array.from(host.querySelectorAll<HTMLElement>('[role="checkbox"]'));
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]!.getAttribute("aria-checked")).toBe("false");
    expect(checkboxes[0]!.getAttribute("tabindex")).toBe("0");

    act(() => {
      checkboxes[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });
    expect(checkboxes[0]!.getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain("صافي مستحق لجهة التوصيل");

    const refreshedCheckboxes = Array.from(host.querySelectorAll<HTMLElement>('[role="checkbox"]'));
    act(() => {
      refreshedCheckboxes[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    const deductLabel = host.querySelector<HTMLLabelElement>('label[for="rec-stmt-deductions"]');
    expect(deductLabel?.textContent).toContain("أجور الشحنات المحددة بهذه الدفعة (د.ع)");
    const deductInput = host.querySelector<HTMLInputElement>("#rec-stmt-deductions")!;
    expect(deductInput.getAttribute("aria-describedby")).toContain("rec-stmt-computed-fees");

    const stmtNoInput = host.querySelector<HTMLInputElement>("#rec-stmt-number")!;
    changeInput(stmtNoInput, "STMT-ZERO-DED");
    act(() => deductInput.focus());
    changeInput(deductInput, "0");
    expect(deductInput.value).toBe("0");
    expect(deductInput.getAttribute("aria-describedby")).toContain("rec-stmt-variance-note");

    const submitBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تسوية الكشف وتوريد الصافي"),
    )!;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.click();
    });
    expect(extraTestState.recordStatement).toHaveBeenCalledWith(
      expect.objectContaining({
        partyId: 99,
        statementNumber: "STMT-ZERO-DED",
        deductionsTotal: "0.00",
        countedCash: "20000.00",
      }),
    );
  });

  it("renders معكوس and قيد عكسي تعويضي badges clearly in ShiftCashReconciliationMini", () => {
    act(() =>
      root.render(
        <ShiftCashReconciliationMini
          openingBalance={50000}
          expectedCash={50000}
          showExpected={true}
          cashReconciliation={{
            opening: 50000,
            otherCashIn: 0,
            otherCashOut: 0,
            expectedCash: 50000,
            breakdown: {
              otherCashIn: [
                {
                  receiptId: 801,
                  receiptStatus: "REVERSED",
                  referenceNumber: "REM-2026-15",
                  description: "توريد نقد كشف شركة البرق",
                  amount: 25000,
                  direction: "IN",
                },
              ],
              otherCashOut: [
                {
                  receiptId: 802,
                  receiptStatus: "COMPLETED",
                  referenceNumber: "REV-REM-2026-15",
                  description: "عكس إيصال توريد REM-2026-15 (#801)",
                  amount: 25000,
                  direction: "OUT",
                },
              ],
            },
          }}
        />,
      ),
    );
    expect(host.textContent).toContain("معكوس");
    expect(host.textContent).toContain("قيد عكسي تعويضي");
    expect(host.textContent).toContain("REV-REM-2026-15");
    expect(host.querySelectorAll(".line-through").length).toBeGreaterThanOrEqual(1);
  });

  it("suppresses false variance & auto-match when feeUncertain is true and accepts extra carrier deductions (> max(collected, autoFees)) with variance notice", () => {
    function UncertainAndExcessHarness({
      feeUncertain,
      payoutFees = 0,
    }: {
      feeUncertain: boolean;
      payoutFees?: number;
    }) {
      const [deductions, setDeductions] = useState("15000");
      return (
        <CompanyStatementBox
          required
          statementNumber="STMT-UNC-1"
          onStatementNumberChange={() => {}}
          statementDate=""
          onStatementDateChange={() => {}}
          deductions={deductions}
          onDeductionsChange={setDeductions}
          computedFees={D("5000")}
          feeUncertain={feeUncertain}
          payoutFees={payoutFees}
          notes=""
          onNotesChange={() => {}}
          lines={[
            {
              consignmentId: 1,
              consignmentNumber: "CN-1",
              remaining: "10000.00",
              selected: true,
              collected: "10000.00",
            },
          ]}
          onSelectAll={() => {}}
          onClearSelection={() => {}}
        />
      );
    }

    act(() =>
      root.render(<UncertainAndExcessHarness feeUncertain={true} payoutFees={0} />),
    );
    expect(host.textContent).not.toContain("أعلى من أجور الشحنات المحسوبة");
    expect(host.textContent).not.toContain("مطابقة تلقائية مع المحسوب");

    act(() =>
      root.render(<UncertainAndExcessHarness feeUncertain={false} payoutFees={5000} />),
    );
    expect(host.querySelector("#stmt-deduct-excess")).toBeNull();
    expect(host.querySelector("#stmt-deduct")?.getAttribute("aria-invalid")).toBeNull();
    expect(host.textContent).toContain("أعلى من أجور الشحنات المحسوبة");
    expect(host.textContent).toContain("صافي مستحق لجهة التوصيل");
  });

  it("enforces 2-char statementNumber and blocks excess extra deductions in CompanyStatementPanel while forwarding server receipt fields", async () => {
    extraTestState.parties = [
      { id: 77, name: "شركة النور", partyType: "COMPANY", branchId: 1, isActive: true },
    ];
    extraTestState.obligations = [
      { partyId: 77, name: "شركة النور", partyType: "COMPANY", codDueTotal: "10000.00", feeDueTotal: "5000.00" },
    ];
    extraTestState.openRows = [
      {
        id: 601,
        consignmentNumber: "CN-601",
        invoiceNumber: "INV-601",
        sourceType: "INVOICE",
        status: "DISPATCHED",
        parcelStatus: "DELIVERED",
        moneyStatus: "UNSETTLED",
        codAmount: "10000.00",
        collectedAmount: "0.00",
        remainingDue: "10000.00",
        cashInCourierCustody: "10000.00",
        deliveryFee: "5000.00",
        feeWithholdingCash: "5000.00",
        feeCollection: "SHOP",
        feeSettledAt: null,
        returnDeclaredAt: null,
      },
    ];
    extraTestState.recordStatementResult = {
      remittanceId: 901,
      remittanceNumber: "REM-901",
      statementNumber: "ST-77",
      deliveriesConfirmed: 0,
      collectedTotal: "10000.00",
      feesTotal: "5000.00",
      deductionsTotal: "2000.00",
      unpaidFeesRemaining: "0.00",
      netRemitted: "3000.00",
      cashRemitted: "3000.00",
      cardRemitted: "0.00",
      paymentMethod: "CASH",
    };

    function Panel77Harness() {
      const m = useReceptionCollectModel({
        branchId: 1,
        shift: { id: 15, shiftType: "RECEPTION" },
      });
      return (
        <div>
          <button
            type="button"
            data-testid="pick-77"
            onClick={() => m.switchCollectParty(77, "COMPANY")}
          >
            اختر
          </button>
          {m.selectedPartyId != null && (
            <CompanyStatementPanel
              branchId={1}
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
              onStatementTenderChange={m.setStatementTender}
              releaseStatementGroupKeys={m.releaseStatementGroupKeys}
              onSubmitStatement={m.handleCompanyStatementCollect}
            />
          )}
        </div>
      );
    }

    act(() => root.render(<Panel77Harness />));
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="pick-77"]')!.click());
    act(() => host.querySelector<HTMLElement>('[role="checkbox"]')!.click());

    const stmtNoInput = host.querySelector<HTMLInputElement>("#rec-stmt-number")!;
    changeInput(stmtNoInput, "1");
    const findSubmit = () =>
      Array.from(host.querySelectorAll("button")).find(
        (b) =>
          b.textContent?.includes("تسوية الكشف") ||
          b.textContent?.includes("تسجيل الكشف"),
      )!;
    expect(findSubmit().disabled).toBe(true);

    changeInput(stmtNoInput, "ST-77");
    expect(findSubmit().disabled).toBe(false);

    const deductInput = host.querySelector<HTMLInputElement>("#rec-stmt-deductions")!;
    act(() => deductInput.focus());
    changeInput(deductInput, "12000");
    expect(host.querySelector("#rec-stmt-err-excess")).toBeNull();
    expect(host.textContent).toContain("قيد الرصيد مستحقاً لشركة التوصيل");
    expect(host.textContent).toContain("صرف الفرق فوراً من درج الوردية المفتوحة");
    expect(findSubmit().disabled).toBe(false);

    changeInput(deductInput, "7000");
    expect(findSubmit().disabled).toBe(false);
    await act(async () => {
      findSubmit().click();
    });
    expect(extraTestState.recordStatement).toHaveBeenCalledWith(
      expect.objectContaining({
        statementNumber: "ST-77",
        deductionsTotal: "7000.00",
        countedCash: "3000.00",
      }),
    );
    expect(extraTestState.printDoc).toHaveBeenCalledTimes(1);
    const printedTotals = JSON.stringify(extraTestState.printDoc.mock.calls[0][0].totals);
    expect(printedTotals).toContain("5,000 د.ع");
    expect(printedTotals).toContain("2,000 د.ع");
    expect(printedTotals).toContain("3,000 د.ع");
  });

  it("mounts full DeliverySettleTab and settles a 3-invoice grouped shipment (COD=0 free delivery + partial CUSTOMER shortfall + normal COD) with partial deduction override", async () => {
    extraTestState.obligations = [
      {
        partyId: 88,
        name: "شركة الرافدين",
        partyType: "COMPANY",
        codDueTotal: "30000.00",
        feeDueTotal: "8000.00",
      },
    ];
    extraTestState.openRows = [
      {
        id: 701,
        shipmentLeaderConsignmentId: 701,
        shipmentInvoiceCount: 3,
        consignmentNumber: "CN-701",
        invoiceNumber: "INV-701",
        sourceType: "INVOICE",
        status: "DISPATCHED",
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: "NOT_APPLICABLE",
        codAmount: "0.00",
        collectedAmount: "0.00",
        remainingDue: "0.00",
        cashInCourierCustody: "0.00",
        deliveryFee: "5000.00",
        feeWithholdingCash: "5000.00",
        feeCollection: "SHOP",
        deliveryFree: true,
        feeSettledAt: null,
        returnDeclaredAt: null,
      },
      {
        id: 702,
        shipmentLeaderConsignmentId: 701,
        shipmentInvoiceCount: 3,
        consignmentNumber: "CN-702",
        invoiceNumber: "INV-702",
        sourceType: "INVOICE",
        status: "DISPATCHED",
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: "UNSETTLED",
        codAmount: "10000.00",
        collectedAmount: "0.00",
        remainingDue: "10000.00",
        cashInCourierCustody: "0.00",
        deliveryFee: "3000.00",
        feeWithholdingCash: "3000.00",
        feeCollection: "COUNTER",
        deliveryFree: false,
        feeSettledAt: null,
        returnDeclaredAt: null,
      },
      {
        id: 703,
        shipmentLeaderConsignmentId: 701,
        shipmentInvoiceCount: 3,
        consignmentNumber: "CN-703",
        invoiceNumber: "INV-703",
        sourceType: "INVOICE",
        status: "DISPATCHED",
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: "UNSETTLED",
        codAmount: "20000.00",
        collectedAmount: "0.00",
        remainingDue: "20000.00",
        cashInCourierCustody: "0.00",
        deliveryFee: "5000.00",
        feeWithholdingCash: "0.00",
        feeCollection: "COURIER",
        deliveryFree: false,
        feeSettledAt: null,
        returnDeclaredAt: null,
      },
    ];
    extraTestState.recordStatementResult = {
      remittanceId: 950,
      remittanceNumber: "REM-950",
      statementNumber: "STMT-GRP-3",
      deliveriesConfirmed: 3,
      collectedTotal: "26000.00",
      feesTotal: "5000.00",
      deductionsTotal: "0.00",
      unpaidFeesRemaining: "3000.00",
      netRemitted: "21000.00",
      cashRemitted: "21000.00",
      cardRemitted: "0.00",
      paymentMethod: "CASH",
    };

    act(() => root.render(<DeliverySettleTab />));

    const partySelect = host.querySelector<HTMLSelectElement>("#delivery-settle-party")!;
    act(() => {
      partySelect.value = "88";
      partySelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const stmtNo = host.querySelector<HTMLInputElement>("#stmt-no")!;
    changeInput(stmtNo, "STMT-GRP-3");

    // Toggle one member of the grouped shipment -> selects all 3 invoices!
    const firstToggle = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("لم يُقبض"),
    )!;
    act(() => firstToggle.click());
    expect(host.querySelectorAll("#stmt-deduct-computed")).toHaveLength(1);
    expect(host.textContent).toContain("8,000 د.ع");

    // Edit INV-702 amount to partial 6,000 and assign shortfallResponsibility = CUSTOMER
    const inv702Input = host.querySelector<HTMLInputElement>(
      'input[aria-label*="INV-702"]',
    )!;
    act(() => inv702Input.focus());
    changeInput(inv702Input, "6000");

    const responsibilitySelect = Array.from(
      host.querySelectorAll<HTMLSelectElement>("select"),
    ).find((s) =>
      Array.from(s.options).some((o) => o.value === "CUSTOMER"),
    )!;
    act(() => {
      responsibilitySelect.value = "CUSTOMER";
      responsibilitySelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Confirm zero-amount delivery checkbox for INV-701 (COD=0 free delivery)
    const zeroConfirmCheckbox = Array.from(
      host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ).find((cb) =>
      cb.parentElement?.textContent?.includes("أؤكد أن مبلغ هذه الفاتورة في الكشف صفر"),
    )!;
    act(() => zeroConfirmCheckbox.click());

    // Override statementDeductions to extra 30,000 -> accepted without manager PIN and displays payout mode options
    const deductInput = host.querySelector<HTMLInputElement>("#stmt-deduct")!;
    act(() => deductInput.focus());
    changeInput(deductInput, "30000");
    expect(host.querySelector("#stmt-deduct-excess")).toBeNull();
    expect(host.textContent).toContain("قيد الرصيد مستحقاً لشركة التوصيل");

    // Override statementDeductions to partial 5,000 -> net = 26,000 - 5,000 = 21,000
    changeInput(deductInput, "5000");
    expect(host.querySelector("#stmt-deduct-excess")).toBeNull();

    const matchNetBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("النقد مطابق للصافي"),
    )!;
    act(() => matchNetBtn.click());

    const submitBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تسجيل كشف الشركة STMT-GRP-3"),
    )!;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.click();
    });

    expect(extraTestState.recordStatement).toHaveBeenCalledWith(
      expect.objectContaining({
        partyId: 88,
        statementNumber: "STMT-GRP-3",
        deductionsTotal: "5000.00",
        countedCash: "21000.00",
        lines: [
          {
            consignmentId: 701,
            collectedAmount: "0.00",
            expectedDue: "0.00",
            expectedProven: "0.00",
            zeroDeliveryConfirmed: true,
          },
          {
            consignmentId: 702,
            collectedAmount: "6000.00",
            expectedDue: "10000.00",
            expectedProven: "0.00",
            shortfallResponsibility: "CUSTOMER",
          },
          {
            consignmentId: 703,
            collectedAmount: "20000.00",
            expectedDue: "20000.00",
            expectedProven: "0.00",
          },
        ],
      }),
    );
    expect(extraTestState.printDoc).toHaveBeenCalledTimes(1);
    const receiptDoc = extraTestState.printDoc.mock.calls[0][0];
    const totalsText = JSON.stringify(receiptDoc.totals);
    expect(totalsText).toContain("أجور الشحنات المحتسبة");
    expect(totalsText).toContain("5,000 د.ع");
    expect(totalsText).toContain("أجور متبقية لذمة الشركة");
    expect(totalsText).toContain("3,000 د.ع");
    expect(JSON.stringify(receiptDoc.itemBlocks)).toContain("INV-701");
    expect(JSON.stringify(receiptDoc.itemBlocks)).toContain("توصيل مجاني (على المكتبة)");
  });

  it("supports 65,000 -> 60,000 SHIPPING_FEE_ON_SHOP, deduplicates repeated invoice numbers, places CompanyStatementBox above the 500-row table, and prints feeTopupPaid & 0-cash method labels accurately", async () => {
    extraTestState.parties = [
      { id: 91, name: "شركة بغداد السريعة", partyType: "COMPANY", branchId: 1, isActive: true, defaultFee: "5000.00" },
    ];
    extraTestState.obligations = [
      { partyId: 91, name: "شركة بغداد السريعة", partyType: "COMPANY", codDueTotal: "65000.00", feeDueTotal: "0.00" },
    ];
    extraTestState.openRows = [
      {
        id: 801,
        consignmentNumber: "CN-INV-2199",
        invoiceNumber: "INV-2199",
        sourceType: "INVOICE",
        status: "DISPATCHED",
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: "UNSETTLED",
        codAmount: "65000.00",
        collectedAmount: "0.00",
        remainingDue: "65000.00",
        cashInCourierCustody: "0.00",
        deliveryFee: "0.00",
        feeWithholdingCash: "0.00",
        feeCollection: "COURIER",
        feeSettledAt: null,
        returnDeclaredAt: null,
      },
      {
        id: 802,
        consignmentNumber: "CN-INV-2209",
        invoiceNumber: "INV-2209",
        sourceType: "INVOICE",
        status: "DISPATCHED",
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: "NOT_APPLICABLE",
        codAmount: "0.00",
        collectedAmount: "0.00",
        remainingDue: "0.00",
        cashInCourierCustody: "0.00",
        deliveryFee: "0.00",
        feeWithholdingCash: "0.00",
        feeCollection: "COURIER",
        feeSettledAt: null,
        returnDeclaredAt: null,
      },
    ];
    extraTestState.recordStatementResult = {
      remittanceId: null,
      remittanceNumber: null,
      statementNumber: "STMT-91-ZERO",
      deliveriesConfirmed: 1,
      collectedTotal: "0.00",
      feesTotal: "0.00",
      deductionsTotal: "0.00",
      earnedFeesTotal: "5000.00",
      unpaidFeesRemaining: "0.00",
      feeTopupPaid: "5000.00",
      netRemitted: "0.00",
      cashRemitted: "0.00",
      cardRemitted: "0.00",
      paymentMethod: "CASH",
    };

    // 1) Verify CompanyStatementBox appears BEFORE DeliveryConsignmentsTable in DeliverySettleTab for COMPANY
    act(() => root.render(<DeliverySettleTab />));
    const partySelect = host.querySelector<HTMLSelectElement>("#delivery-settle-party")!;
    act(() => {
      partySelect.value = "91";
      partySelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const stmtBoxInput = host.querySelector("#stmt-no")!;
    const consignmentsTableEl = Array.from(host.querySelectorAll("table")).find((t) =>
      t.textContent?.includes("INV-2199"),
    )!;
    expect(consignmentsTableEl).toBeTruthy();
    expect(
      Boolean(stmtBoxInput.compareDocumentPosition(consignmentsTableEl) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // 2) Verify CompanyStatementPanel deduplicates CN-INV-2199 vs INV-2199, handles 65,000 -> 60,000 SHIPPING_FEE_ON_SHOP, and handles COD=0 payRemainingFeesFromShift + receipt print
    function Panel91Harness() {
      const m = useReceptionCollectModel({
        branchId: 1,
        shift: { id: 15, shiftType: "RECEPTION" },
      });
      return (
        <div>
          <button type="button" data-testid="pick-91" onClick={() => m.switchCollectParty(91, "COMPANY")}>
            اختر 91
          </button>
          {m.selectedPartyId != null && (
            <CompanyStatementPanel
              branchId={1}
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
              onStatementTenderChange={m.setStatementTender}
              releaseStatementGroupKeys={m.releaseStatementGroupKeys}
              onSubmitStatement={m.handleCompanyStatementCollect}
            />
          )}
        </div>
      );
    }

    act(() => root.render(<Panel91Harness />));
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="pick-91"]')!.click());
    // CN-INV-2199 should NOT be duplicated alongside INV-2199 in the parcels list
    expect(host.textContent).not.toContain("CN-INV-2199");
    // INV-2209 (COD=0) automatically resolves partyDefaultFee = 5,000 -> صافي الكشف: -5,000 د.ع
    expect(host.textContent).toContain("صافي الكشف: -5,000 د.ع");

    // Select INV-2209 (second checkbox) and choose immediate payout from shift drawer
    const checkboxes = host.querySelectorAll<HTMLElement>('[role="checkbox"]');
    act(() => checkboxes[1]!.click());
    changeInput(host.querySelector<HTMLInputElement>("#rec-stmt-number")!, "STMT-91-ZERO");

    const zeroConfirm = Array.from(
      host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ).find((cb) => cb.parentElement?.textContent?.includes("أؤكد أن مبلغ هذه الفاتورة في الكشف صفر"))!;
    act(() => zeroConfirm.click());

    const payNowRadio = Array.from(
      host.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    ).find((r) => r.parentElement?.textContent?.includes("صرف الفرق فوراً من درج الوردية المفتوحة"))!;
    act(() => payNowRadio.click());

    const submitZeroBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تسجيل الكشف وصرف 5,000 د.ع من الدرج"),
    )!;
    await act(async () => {
      submitZeroBtn.click();
    });

    expect(extraTestState.recordStatement).toHaveBeenCalledWith(
      expect.objectContaining({
        statementNumber: "STMT-91-ZERO",
        countedCash: "0.00",
        payRemainingFeesFromShift: true,
      }),
    );
    const lastPrintDoc = extraTestState.printDoc.mock.calls.at(-1)?.[0];
    expect(JSON.stringify(lastPrintDoc.meta)).toContain("صرف نقدي من الدرج لجهة التوصيل");
    expect(JSON.stringify(lastPrintDoc.totals)).toContain("المصروف نقداً من الدرج لجهة التوصيل");

    // Also test 65,000 -> 60,000 SHIPPING_FEE_ON_SHOP on INV-2199!
    extraTestState.recordStatement.mockClear();
    extraTestState.recordStatementResult = {
      remittanceId: 991,
      remittanceNumber: "REM-991",
      statementNumber: "STMT-91-65TO60",
      deliveriesConfirmed: 1,
      collectedTotal: "65000.00",
      feesTotal: "5000.00",
      deductionsTotal: "0.00",
      unpaidFeesRemaining: "0.00",
      netRemitted: "60000.00",
      cashRemitted: "60000.00",
      cardRemitted: "0.00",
      paymentMethod: "CASH",
    };
    act(() => host.querySelectorAll<HTMLElement>('[role="checkbox"]')[0]!.click());
    changeInput(host.querySelector<HTMLInputElement>("#rec-stmt-number")!, "STMT-91-65TO60");
    const inv2199Amt = host.querySelector<HTMLInputElement>('input[aria-label*="INV-2199"]')!;
    act(() => inv2199Amt.focus());
    changeInput(inv2199Amt, "60000");
    const respSelect = Array.from(host.querySelectorAll<HTMLSelectElement>("select")).find((s) =>
      Array.from(s.options).some((o) => o.value === "SHIPPING_FEE_ON_SHOP"),
    )!;
    act(() => {
      respSelect.value = "SHIPPING_FEE_ON_SHOP";
      respSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).toContain("تحصيل الزبون: 65,000 د.ع");
    expect(host.textContent).toContain("أجرة الشركة: -5,000 د.ع");
    expect(host.textContent).toContain("صافي الكشف: 60,000 د.ع");

    const submit60Btn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تسوية الكشف وتوريد الصافي"),
    )!;
    await act(async () => {
      submit60Btn.click();
    });
    expect(extraTestState.recordStatement).toHaveBeenCalledWith(
      expect.objectContaining({
        statementNumber: "STMT-91-65TO60",
        countedCash: "60000.00",
        lines: [
          expect.objectContaining({
            consignmentId: 801,
            collectedAmount: "60000.00",
            expectedDue: "65000.00",
            shortfallResponsibility: "SHIPPING_FEE_ON_SHOP",
          }),
        ],
      }),
    );
  });

  it("لا يقفل السطر كبيانات متغيرة (stale) بعد تعديل أجرة الشركة inline وتحديث بيانات الشحنة، ويطبع طريقة الدفع الصحيحة للتسوية الصفرية بصرف فرق الأجور", async () => {
    const { statementClaimSnapshot, statementDraftLines } = await import(
      "./companyStatementQueue"
    );
    const { buildStatementReceiptPrintLines } = await import(
      "@/components/reception/collect/collectTypesAndHelpers"
    );
    const { buildRemittanceReceiptDoc } = await vi.importActual<
      typeof import("./printRemittanceReceipt")
    >("./printRemittanceReceipt");

    const initialCandidate: CompanyStatementQueueCandidate = {
      id: 951,
      consignmentNumber: "CN-951",
      invoiceId: 951,
      invoiceNumber: "INV-951",
      sourceType: "INVOICE",
      sourceId: 951,
      codAmount: "0.00",
      collectedAmount: "0.00",
      remainingDue: "0.00",
      cashInCourierCustody: "0.00",
      feeCollection: "COURIER",
      deliveryFee: "0.00",
      feeWithholdingCash: "0.00",
      parcelStatus: "OUT_FOR_DELIVERY",
    };
    const snapBeforeFeeEdit = statementClaimSnapshot(initialCandidate);
    const refetchedAfterFeeEdit: CompanyStatementQueueCandidate = {
      ...initialCandidate,
      feeCollection: "SHOP",
      deliveryFee: "6000.00",
      feeWithholdingCash: "6000.00",
    };
    // بعد تحديث الأجرة عبر زر أجرة الشركة (decisions.shippingFeeOnShop = "6000.00") لا يفشل فحص اللقطة
    const draft = statementDraftLines(
      [refetchedAfterFeeEdit],
      { 951: "0.00" },
      { 951: snapBeforeFeeEdit },
      { 951: { zeroDeliveryConfirmed: true, shippingFeeOnShop: "6000.00" } },
    );
    expect(draft).toEqual([
      expect.objectContaining({
        consignmentId: 951,
        collectedAmount: "0.00",
        shippingFeeOnShop: "6000.00",
      }),
    ]);

    // طباعة سطر 65,000 -> 60,000 SHIPPING_FEE_ON_SHOP تُظهر تحصيل الزبون 65,000 والأجرة 5,000
    const printRows = buildStatementReceiptPrintLines(
      [{ consignmentId: 801, collectedAmount: "60000.00" }],
      [
        {
          id: 801,
          consignmentNumber: "CN-801",
          invoiceNumber: "INV-2199",
          sourceType: "INVOICE",
          sourceId: 2199,
          codAmount: "65000.00",
          collectedAmount: "0.00",
          remainingDue: "65000.00",
          cashInCourierCustody: "0.00",
          feeCollection: "COURIER",
          deliveryFee: "0.00",
          feeWithholdingCash: "0.00",
        } as never,
      ],
      { 801: { shortfallResponsibility: "SHIPPING_FEE_ON_SHOP" } },
      "5000.00",
    );
    expect(printRows[0]).toEqual(
      expect.objectContaining({
        codAmount: "65000.00",
        feeAmount: "5000.00",
        isFreeDelivery: true,
      }),
    );

    // إعادة طباعة سند توريد صافي 0 مع صرف فرق أجور من الدرج لا تطبع «نقدي» مضللة
    const doc = buildRemittanceReceiptDoc("شركة السريع", {
      remittanceNumber: "REM-TOPUP-01",
      companyStatementNumber: "STMT-TOPUP-01",
      collectedTotal: "20000.00",
      feesTotal: "20000.00",
      feeTopupPaid: "5000.00",
      netRemitted: "0.00",
      shortfallTotal: "0.00",
      cashRemitted: "0.00",
      cardRemitted: "0.00",
      paymentMethod: "CASH",
    });
    expect(doc?.meta.join(" | ")).toContain("طريقة الدفع: صرف نقدي من الدرج لجهة التوصيل");
    expect(doc?.totals?.map((t) => `${t.label}: ${t.value}`).join(" | ")).toContain(
      "المصروف نقداً من الدرج لتغطية فرق الأجور: 5,000 د.ع",
    );
  });

  it("Round 2 UX: displays reassuring leading-zero match feedback (0468286 <- 468286) without cluttering exact matches", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      vi.mocked(notify.ok).mockClear();
      const Harness = () => {
        const [queuedIds, setQueuedIds] = useState<number[]>([]);
        const [amounts, setAmounts] = useState<Record<number, string>>({});
        const rows = [
          {
            id: 41,
            consignmentNumber: "CN-41",
            invoiceNumber: "INV-41",
            externalTrackingRef: "468286",
            codAmount: "25000.00",
            collectedAmount: "0.00",
            remainingDue: "25000.00",
            cashInCourierCustody: "0.00",
          },
          {
            id: 42,
            consignmentNumber: "CN-42",
            invoiceNumber: "INV-42",
            externalTrackingRef: "778899",
            codAmount: "15000.00",
            collectedAmount: "0.00",
            remainingDue: "15000.00",
            cashInCourierCustody: "0.00",
          },
        ];
        return (
          <CompanyStatementScanQueue
            candidates={rows}
            queuedIds={queuedIds}
            collectedById={amounts}
            onQueue={(c, amt) => {
              setQueuedIds((cur) => [...cur, c.id]);
              setAmounts((cur) => ({ ...cur, [c.id]: amt }));
            }}
            onRemove={(id) => setQueuedIds((cur) => cur.filter((x) => x !== id))}
            onCollectedChange={(id, amt) => setAmounts((cur) => ({ ...cur, [id]: amt }))}
          />
        );
      }
      act(() => root.render(<Harness />));
      const scanInput = host.querySelector<HTMLInputElement>("input")!;
      const addBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("مسح وإضافة"),
      )!;

      // Scan with leading zero -> 0468286 matches stored 468286
      changeInput(scanInput, "0468286");
      act(() => addBtn.click());

      const badges = host.querySelectorAll('[data-testid="statement-leading-zero-match"]');
      expect(badges.length).toBe(1);
      expect(badges[0]!.textContent).toBe("0468286 <- 468286");
      expect(notify.ok).toHaveBeenLastCalledWith(
        "أُضيفت الإرسالية إلى طابور الكشف",
        "CN-41 (0468286 <- 468286)",
      );

      // Exact scan 778899 -> no extra leading-zero badge on exact row
      changeInput(scanInput, "778899");
      act(() => addBtn.click());
      expect(host.querySelectorAll('[data-testid="statement-leading-zero-match"]').length).toBe(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("Round 2 UX: positions CompanyStatementBox + ScanQueue + Import above DeliveryConsignmentsTable, generates auto statementNumber in 1 click, and wires declaredFeeTotal into deductions in DeliverySettleTab & CompanyStatementPanel", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      extraTestState.parties = [{ id: 88, name: "شركة السندباد", partyType: "COMPANY", defaultFee: "5000.00" }];
      extraTestState.obligations = [
        {
          partyId: 88,
          name: "شركة السندباد",
          partyType: "COMPANY",
          openCount: 1,
          grossCustody: "25000.00",
          feeDueTotal: "5000.00",
          netExpected: "20000.00",
          shortfallOwedAmount: "0.00",
        },
      ];
      extraTestState.openRows = [
        {
          id: 901,
          consignmentNumber: "CN-901",
          invoiceNumber: "INV-901",
          externalTrackingRef: "468286",
          codAmount: "25000.00",
          collectedAmount: "0.00",
          remainingDue: "25000.00",
          cashInCourierCustody: "0.00",
          deliveryFee: "5000.00",
          feeWithholdingCash: "5000.00",
          feeCollection: "SHOP",
          status: "DISPATCHED",
          consignmentStatus: "DISPATCHED",
          parcelStatus: "OUT_FOR_DELIVERY",
          moneyStatus: "UNSETTLED",
        },
      ];
      extraTestState.importProps = null;

      act(() => root.render(<DeliverySettleTab />));
      const partySelect = host.querySelector<HTMLSelectElement>("#delivery-settle-party")!;
      act(() => {
        partySelect.value = "88";
        partySelect.dispatchEvent(new Event("change", { bubbles: true }));
      });

      const stmtInput = host.querySelector<HTMLInputElement>("#stmt-no")!;
      const scanLabel = Array.from(host.querySelectorAll("label")).find((l) =>
        l.textContent?.includes("طابور كشف الشركة بالباركود"),
      )!;
      const importSlot = host.querySelector('[data-testid="company-statement-import-slot"]')!;
      const tableEl = Array.from(host.querySelectorAll("table")).find((t) =>
        t.textContent?.includes("INV-901"),
      )!;

      expect(stmtInput).not.toBeNull();
      expect(scanLabel).not.toBeNull();
      expect(importSlot).not.toBeNull();
      expect(tableEl).not.toBeNull();
      // Box, ScanQueue, and Import all precede DeliveryConsignmentsTable in DOM order
      expect(stmtInput.compareDocumentPosition(tableEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(scanLabel.compareDocumentPosition(tableEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(importSlot.compareDocumentPosition(tableEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      // 1-click auto statementNumber button
      const autoBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("توليد رقم تلقائي"),
      )!;
      expect(autoBtn).not.toBeNull();
      act(() => autoBtn.click());
      expect(stmtInput.value).toMatch(/^STMT-\d{8}-\d{6}-P88$/);

      // CompanyStatementImport declaredFeeTotal populates statementDeductions (#stmt-deduct)
      expect(extraTestState.importProps).toBeTruthy();
      act(() => {
        extraTestState.importProps.onApply(
          [{ consignmentId: 901, collectedAmount: "25000.00" }],
          { declaredFeeTotal: "6000.00" },
        );
      });
      const deductInput = host.querySelector<HTMLInputElement>("#stmt-deduct")!;
      expect(deductInput.value.replace(/,/g, "")).toMatch(/^6000(?:\.00)?$/);

      // Also verify CompanyStatementPanel 1-click auto number + declaredFeeTotal wiring
      let panelNumber = "";
      let panelDeductions = "";
      extraTestState.importProps = null;
      const PanelHarness = () => {
        const [num, setNum] = useState("");
        const [ded, setDed] = useState("");
        panelNumber = num;
        panelDeductions = ded;
        return (
          <CompanyStatementPanel
            selectedPartyId={77}
            statementNumber={num}
            setStatementNumber={setNum}
            appendToStatement={false}
            setAppendToStatement={() => {}}
            statementDeductions={ded}
            setStatementDeductions={setDed}
            statementNotes=""
            setStatementNotes={() => {}}
            statementRows={extraTestState.openRows}
            displayedStatementRows={extraTestState.openRows}
            displayedStatementGroups={extraTestState.openRows}
            statementSelectedRows={[]}
            statementQueueIds={[]}
            setStatementQueueIds={() => {}}
            selectedStatementLines={{}}
            setSelectedStatementLines={() => {}}
            statementAmounts={{}}
            setStatementAmounts={() => {}}
            claimSnapshots={{}}
            setClaimSnapshots={() => {}}
            statementDecisions={{}}
            setStatementDecisions={() => {}}
            parcelFilter=""
            setParcelFilter={() => {}}
            openConsStillLoading={false}
            companyStatementPending={false}
            hasPendingStatement={false}
            canReceiveCash={true}
            canRecordCompanyStatement={true}
            statementSelectedCodTotal={D(0)}
            statementFeeBlocked={false}
            statementFeeNeedsExplicit={false}
            statementFeeMismatch={false}
            statementDeductionsNum={D(0)}
            statementNetExpected={D(0)}
            releaseStatementGroupKeys={() => {}}
            onSubmitStatement={async () => {}}
          />
        );
      }
      act(() => root.render(<PanelHarness />));
      const panelAutoBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("توليد رقم تلقائي"),
      )!;
      act(() => panelAutoBtn.click());
      expect(panelNumber).toMatch(/^STMT-\d{8}-\d{6}-P77$/);

      act(() => {
        extraTestState.importProps.onDeclaredFeeTotal("11500.00");
      });
      expect(panelDeductions).toBe("11500.00");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

function changeInput(input: HTMLInputElement, value: string): void {
  act(() => {
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    nativeSetter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
