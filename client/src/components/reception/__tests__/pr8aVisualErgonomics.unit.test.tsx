// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReceptionCartHeaderBar } from "../ReceptionCartHeaderBar";
import { PaymentPanel } from "../PaymentPanel";
import { ReceptionProductSearch } from "../ReceptionProductSearch";
import { CollectScanPreviewCard } from "../collect/CollectScanPreviewCard";
import { WorkflowEditLookupPanel } from "@/components/delivery/workflow/WorkflowEditLookupPanel";

vi.mock("wouter", () => ({
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode; [key: string]: unknown }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock("@/components/delivery/workflow/WorkflowPrintActions", () => ({
  WorkflowPrintActions: () => <div data-testid="print-actions">print-actions</div>,
}));

vi.mock("@/components/delivery/PartialDeliverySettlementButton", () => ({
  PartialDeliverySettlementButton: () => null,
}));

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });

describe("PR 8A visual restructuring & 15-inch touch ergonomics", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("ReceptionCartHeaderBar removes duplicate delivery/drafts links and shows amber extra-charges trigger", () => {
    const onOpenExtra = vi.fn();
    act(() => {
      root.render(
        <ReceptionCartHeaderBar
          cartLength={2}
          cartCount={3}
          branchId={1}
          offline={false}
          canListDeliveryParties={true}
          rawOrderDelivery={null}
          extraChargeAmount={4500}
          onClearCart={vi.fn()}
          onOpenDelivery={vi.fn()}
          onOpenExtraCharges={onOpenExtra}
          me={{ isOwner: true, role: "admin" }}
        />,
      );
    });

    const links = Array.from(host.querySelectorAll("a"));
    const workflowLinks = links.filter((a) => a.getAttribute("href")?.startsWith("/reception/workflow?section=dispatch"));
    expect(workflowLinks).toHaveLength(1);
    expect(workflowLinks[0]?.textContent).toContain("التوصيل والإسناد");
    expect(host.textContent).not.toContain("المسودات");
    expect(host.textContent).not.toContain("إسناد وتوصيل");

    const extraBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("أجور إضافية (4,500)"),
    );
    expect(extraBtn).toBeDefined();
    expect(extraBtn?.hasAttribute("data-compact-control")).toBe(true);
    act(() => extraBtn!.click());
    expect(onOpenExtra).toHaveBeenCalledOnce();
  });

  it("PaymentPanel avoids duplicate COURIER total text, clarifies COUNTER equation, uses short labels, and marks %/IQD compact", () => {
    const baseProps = {
      payInput: "",
      setPayInput: vi.fn(),
      deferred: false,
      setDeferred: vi.fn(),
      deferredAvailable: true,
      deferredCustomerName: null,
      deferredDisabledReason: null,
      method: "CASH" as const,
      setMethod: vi.fn(),
      paymentReference: "",
      setPaymentReference: vi.fn(),
      needPaymentRef: false,
      grandTotal: 15000,
      expectedNow: 15000,
      cashRoundingDelta: 0,
      sumDirect: 15000,
      sumCustom: 0,
      heldDelivery: 0,
      cashDueNow: 15000,
      invoiceDiscountPct: "",
      setInvoiceDiscountPct: vi.fn(),
      invoiceDiscountAmount: 0,
      invoiceDiscountAllowed: true,
      invoiceDiscountMaxPct: 15,
      invoiceDiscountBaseAmount: 15000,
      orderDelivery: { fee: 5000, feeCollection: "COURIER" as const, partyName: "ابراهيم احمد" },
      heldDeposit: 0,
      paid: 0,
      change: 0,
      remaining: 15000,
      isChange: false,
      isOwing: false,
      hasCustom: false,
      depositMenuOpen: false,
      setDepositMenuOpen: vi.fn(),
      payAll: vi.fn(),
      couponCode: null,
      couponLabel: null,
      couponInput: "",
      setCouponInput: vi.fn(),
      couponOpen: false,
      setCouponOpen: vi.fn(),
      applyCoupon: vi.fn(),
      clearCoupon: vi.fn(),
      couponPending: false,
      submitting: false,
      cartEmpty: false,
      hasShift: true,
      onSubmit: vi.fn(),
    };

    act(() => {
      root.render(<PaymentPanel {...baseProps} />);
    });

    // COURIER total appears ONCE (no duplicated "إجمالي ما يدفعه الزبون")
    expect(host.textContent).not.toContain("إجمالي ما يدفعه الزبون");
    expect(host.textContent).toContain("يدفع الزبون شاملاً التوصيل");
    expect(host.textContent).toContain("20,000");

    // Concise button label
    expect(host.textContent).toContain("تثبيت للتوصيل");
    expect(host.textContent).not.toContain("تثبيت للتوصيل (الدفع عند الاستلام)");

    // % and د.ع have data-compact-control
    const modeGroup = host.querySelector('[aria-label="نوع خصم الفاتورة"]');
    const modeButtons = Array.from(modeGroup?.querySelectorAll("button") ?? []);
    expect(modeButtons.length).toBe(2);
    for (const btn of modeButtons) {
      expect(btn.hasAttribute("data-compact-control")).toBe(true);
    }

    // COUNTER equation clarity
    act(() => {
      root.render(
        <PaymentPanel
          {...baseProps}
          heldDelivery={2000}
          paid={15000}
          remaining={0}
          orderDelivery={{ fee: 2000, feeCollection: "COUNTER", partyName: "مندوب" }}
        />,
      );
    });
    expect(host.textContent).toContain("المواد:");
    expect(host.textContent).toContain("أمانة التوصيل:");
    expect(host.textContent).toContain("17,000");
  });

  it("ReceptionProductSearch uses step ٤., has zero SKU leak, and renders draftSlot inline", () => {
    act(() => {
      root.render(
        <ReceptionProductSearch
          searchWrapRef={{ current: null }}
          searchRef={{ current: null }}
          search=""
          setSearch={vi.fn()}
          setShowDrop={vi.fn()}
          handleSearchScan={vi.fn()}
          searchSettled={true}
          results={[]}
          addRow={vi.fn()}
          showDrop={false}
          debounced=""
          resultsEmpty={false}
          addManualService={vi.fn()}
          canActionRef={{ current: () => true }}
          setCardsOpen={vi.fn()}
          offline={false}
          canAction={() => true}
          draftSlot={<button data-testid="inline-draft">مسودات (2)</button>}
        />,
      );
    });

    expect(host.textContent).toContain("٤. الأصناف والخدمات");
    expect(host.textContent).not.toContain("٢.");
    expect(host.innerHTML).not.toContain("SKU");
    expect(host.querySelector('[data-testid="inline-draft"]')).not.toBeNull();
  });

  it("CollectScanPreviewCard renders unified WorkflowInquirySummaryCard with recipient, party, and financials", () => {
    const preview = {
      source: { kind: "invoice" as const, id: 101, number: "129901", canonicalKey: "invoice:101", branchId: 1, version: "1" },
      printSource: { kind: "invoice" as const, id: 101, number: "129901" },
      status: "UNPAID",
      recipient: { name: "علي حسين", phone: "07701234567", address: "الكرادة" },
      money: {
        currentTotal: "25000.00",
        paidAmount: "5000.00",
        remainingAmount: "20000.00",
        codAmount: "20000.00",
        deliveryFee: "3000.00",
        feeCollection: "COUNTER" as const,
        heldDeliveryFee: "3000.00",
        cashInCourierCustody: "0.00",
        pendingRefundReceiptIds: [],
        heldReceipts: [],
      },
      relations: { invoiceId: 101, consignmentId: 55 },
      summaries: {
        parcel: {
          parcelStatus: "IN_TRANSIT",
          partyName: "شركة البراق",
          driverName: "أحمد",
          shipmentNumber: "CN-55",
          externalTrackingRef: "TRK-99",
        },
      },
      actions: [],
    };

    act(() => {
      root.render(
        <CollectScanPreviewCard
          shift={{ id: 1 }}
          canCompletePartial={false}
          canWorkflowConfirm={false}
          confirmationUnresolved={false}
          cashierName="كاشير"
          scanContextRef={{ current: null }}
          scanContext={{ preview: preview as any, raw: "INV-129901" }}
          setScanContext={vi.fn()}
          partialCollection={null}
          setPartialCollection={vi.fn()}
          setPartialSettlementOpen={vi.fn()}
          pendingCustomerCollection={null}
          setPendingCustomerCollection={vi.fn()}
          setSelectedCourierShipments={vi.fn()}
          acceptedGroups={{ current: new Set() }}
          confirmRetry={{ current: null }}
          workflowConfirmPrintContext={{ current: null }}
          workflowConfirmMut={{ isPending: false, mutate: vi.fn() }}
        />,
      );
    });

    expect(host.textContent).toContain("علي حسين");
    expect(host.textContent).toContain("شركة البراق");
    expect(host.textContent).toContain("بالطريق");
    expect(host.textContent).toContain("أمانة توصيل بالمكتبة");
    expect(host.textContent).toContain("TRK-99");
  });

  it("WorkflowEditLookupPanel translates raw English consignmentStatus into Arabic", () => {
    act(() => {
      root.render(
        <WorkflowEditLookupPanel
          branchId={1}
          editRef={{ current: null }}
          editBarcodeInput=""
          setEditBarcodeInput={vi.fn()}
          editInvoiceNumber="106208"
          editScanned={{
            id: 50,
            invoiceNumber: "106208",
            status: "PAID",
            invoiceDate: "2026-12-21T10:00:00Z",
            updatedAt: "2026-12-21T10:00:00Z",
            customerName: "سعد",
            customerPhone: "07701112222",
            total: "15000.00",
            paidAmount: "15000.00",
            paymentMethod: "CASH",
            itemCount: 2,
            salespersonName: "موظف",
            shiftType: "RECEPTION",
            consignmentNumber: "CN-50",
            consignmentStatus: "IN_TRANSIT",
            canCorrect: true,
          }}
          editPreviewError={null}
          editPreviewFetching={false}
          editWorkflowFetching={false}
          editWorkflowError={null}
          editScanContext={null}
          currentEditContext={null}
          editBlockReason={null}
          resetBlocked={false}
          clearLookup={vi.fn()}
          lookupInvoiceForEdit={vi.fn()}
          onReviewCancelAssignment={vi.fn()}
          onOpenAftercare={vi.fn()}
          onStartEdit={vi.fn()}
        />,
      );
    });

    expect(host.textContent).toContain("فاتورة #106208");
    expect(host.textContent).toContain("بالطريق");
    expect(host.textContent).not.toContain("IN_TRANSIT");
    expect(host.textContent).toContain("مسح الاستعلام");
  });
});
