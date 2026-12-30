// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import path from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DispatchDialog, type DispatchParty } from "./DispatchDialog";
import { OrderDispatchDialog } from "../store-admin/OrderDispatchDialog";
import { DeliveryReadyForDispatchTab } from "@/pages/DeliveryReadyForDispatchTab";
import { InvoiceDispatchDialog } from "./InvoiceDispatchDialog";
import { CreditCollectionTermsEditor } from "./CreditCollectionTermsEditor";
import { ReceptionOrderDeliveryDialog } from "../reception/ReceptionOrderDeliveryDialog";
import { WorkflowDispatchStation } from "./workflow/WorkflowDispatchStation";
import type { OrderDeliveryValue } from "../reception/ReceptionTypes";

const mocks = vi.hoisted(() => ({ parties: [] as unknown[], ready: [] as unknown[], candidates: undefined as unknown, workflowBatch: undefined as unknown, workflowPreviewFetch: vi.fn(), workflowDispatch: vi.fn(), notify: vi.fn(), barcode: vi.fn(), woDispatch: vi.fn(), label: vi.fn(), slip: vi.fn(), departure: vi.fn(), readyContact: vi.fn(), invoiceDispatch: vi.fn(), reassign: vi.fn() }));
function makeUtilsProxy(): unknown {
  return new Proxy({}, {
    get: (_t, p) => {
      if (p === "invalidate") return vi.fn();
      if (p === "preview") return { fetch: mocks.workflowPreviewFetch };
      return makeUtilsProxy();
    },
  });
}
vi.mock("@/lib/trpc", () => ({ trpc: {
  useUtils: () => makeUtilsProxy(),
  auth: { me: { useQuery: () => ({ data: null }) } },
  delivery: {
    readyForDispatch: { useQuery: () => ({ data: mocks.ready }) },
    listParties: { useQuery: () => ({ data: mocks.parties }) },
    dispatch: { useMutation: () => ({ isPending: false, mutateAsync: mocks.woDispatch }) },
    dispatchInvoice: { useMutation: () => ({ isPending: false, mutate: mocks.invoiceDispatch }) },
    invoiceCandidates: { useQuery: () => ({ data: mocks.candidates, isLoading: false }) },
    reassignConsignment: { useMutation: () => ({ isPending: false, mutate: mocks.reassign }) },
    dispatchByBarcode: { useMutation: () => ({ isPending: false, mutateAsync: mocks.barcode }) },
    workflow: {
      previewBatch: { useQuery: () => ({ data: mocks.workflowBatch, isFetching: false, error: null, refetch: vi.fn() }) },
      dispatchBatch: { useMutation: () => ({ isPending: false, mutateAsync: mocks.workflowDispatch }) },
    },
  },
  fulfillment: {
    requests: {
      list: { useQuery: () => ({ data: { rows: [] }, isLoading: false }) },
    },
  },
  storeAdmin: { orders: { parties: { useQuery: () => ({ data: mocks.parties }) } } },
  sales: { verifyManager: { useMutation: () => ({ isPending: false, mutateAsync: vi.fn() }) } },
} }));
vi.mock("@/lib/notify", () => ({ notify: { err: mocks.notify, ok: vi.fn(), info: vi.fn() } }));
vi.mock("@/hooks/useOperationPermission", () => ({ useOperationPermission: () => ({ allowed: true }) }));
vi.mock("@/components/delivery/DeliveryDepartureOverlay", () => ({ DeliveryDepartureOverlay: (props: unknown) => { mocks.departure(props); return null; } }));
vi.mock("@/lib/printing/deliveryDocs", () => ({ printReadyOrderLabel: mocks.label, printDeliverySlip: mocks.slip }));
vi.mock("@/lib/printing/shippingLabel", () => ({ preopenShippingLabelWindow: () => null }));
vi.mock("@/components/data-table/DataTable", () => ({ DataTable: ({ columns, data }: any) => <div>{data.map((original: any) => <div key={original.id}>{columns.find((c: any) => c.id === "actions").cell({ row: { original } })}</div>)}</div> }));
vi.mock("@/components/list", () => ({ RowActions: ({ actions, contact }: any) => { mocks.readyContact(contact); return <div>{actions.map((a: any) => <button key={a.key} onClick={a.onSelect}>{a.label}</button>)}</div>; } }));
vi.mock("@/components/ui/AppSelect", () => ({ AppSelect: ({ children, onValueChange, ...props }: any) => <select {...props} onChange={e => onValueChange(e.target.value)}>{children}</select> }));
vi.mock("@/components/ui/dialog", () => ({ useDialogComposition: () => null, Dialog: ({ children }: any) => <div>{children}</div>, DialogContent: ({ children }: any) => <div>{children}</div>, DialogHeader: ({ children }: any) => <div>{children}</div>, DialogTitle: ({ children }: any) => <div>{children}</div>, DialogDescription: ({ children }: any) => <p>{children}</p>, DialogFooter: ({ children }: any) => <div>{children}</div> }));
vi.mock("@/components/fulfillment/FulfillmentSourceActions", () => ({ FulfillmentSourceActions: () => null }));
vi.mock("@/hooks/useWorkflowDocumentPrinter", () => ({ useWorkflowDocumentPrinter: () => ({ printShipmentAndLabel: vi.fn() }) }));
vi.mock("@/lib/printing/print", () => ({ preopenDocumentWindow: () => null }));
vi.mock("@/components/delivery/AnimatedDeliveryButton", () => ({ AnimatedDeliveryButton: ({ label, isDispatching: _pending, ...props }: any) => <button {...props}>{label}</button> }));
vi.mock("@/components/delivery/WhatsAppStageActionsMenu", () => ({ WhatsAppStageActionsMenu: () => null }));
vi.mock("@/components/form/IntlPhoneInput", () => ({ IntlPhoneInput: ({ value, onChange, ariaLabel }: any) => <input aria-label={ariaLabel} value={value} onChange={e => onChange(e.target.value)} /> }));
vi.mock("@/components/form/MoneyInput", () => ({ MoneyInput: ({ value, onChange, ariaLabel }: any) => <input aria-label={ariaLabel} value={value} onChange={e => onChange(e.target.value)} /> }));

const internal = { id: 1, name: "internal", partyType: "INDIVIDUAL", defaultFee: "0", userId: 7, hasActiveDriverMembership: true, linkedUserDriverEligible: true, linkedUserBranchId: 3, linkedUserName: "same branch", drivers: [{ userId: 7, name: "same branch", branchId: 3 }, { userId: 8, name: "other branch", branchId: 4 }] };
const company = { ...internal, id: 2, name: "company", partyType: "COMPANY", userId: null, drivers: [], hasActiveDriverMembership: false, linkedUserDriverEligible: false };
const order = { id: 4, branchId: 3, orderNumber: "ORDER-4", title: "order", salePrice: "1000", total: "1000", customerName: "customer" };
let host: HTMLDivElement, root: Root;
type Station = "workorder" | "store";
function render(station: Station, onConfirm = vi.fn()) {
  act(() => root.render(station === "workorder"
    ? <DispatchDialog order={order} parties={mocks.parties as DispatchParty[]} pending={false} onClose={vi.fn()} onConfirm={onConfirm} />
    : <OrderDispatchDialog order={order} pending={false} onCancel={vi.fn()} onConfirm={onConfirm} />));
  return onConfirm;
}
function select(element: HTMLSelectElement, value: string) {
  act(() => { element.value = value; element.dispatchEvent(new Event("change", { bubbles: true })); });
}
function chooseParty(station: Station, id: string) {
  if (station === "workorder") select(host.querySelector("select")!, id);
  else act(() => host.querySelectorAll<HTMLInputElement>('input[type="radio"]')[Number(id) - 1].click());
}
function confirmButton() { return Array.from(host.querySelectorAll("button")).find(button => /تأكيد (الإرسال|التسليم)/.test(button.textContent ?? ""))!; }

beforeEach(() => {
  Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });
  mocks.parties = [internal, company]; vi.clearAllMocks();
  mocks.ready = [];
  mocks.candidates = undefined;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("credit delivery collection choice", () => {
  const creditOrder = { ...order, paymentMode: "CREDIT", salePrice: "35000", deposit: "30000", deliveryCost: "5000" };
  function renderCredit(id = creditOrder.id, onConfirm = vi.fn()) {
    act(() => root.render(<DispatchDialog order={{ ...creditOrder, id }} parties={[{ ...internal, defaultFee: "5000" }] as DispatchParty[]} pending={false} onClose={vi.fn()} onConfirm={onConfirm} />));
    return onConfirm;
  }
  function prepareCredit() {
    chooseParty("workorder", "1");
    select(host.querySelector<HTMLSelectElement>('select[aria-label="المندوب الموظف المحدد"]')!, "7");
  }
  it.each([["collect", true, "10,000"], ["account", false, "5,000"]] as const)("requires an explicit %s decision and forwards its actual meaning", (choice, collect, expected) => {
    const onConfirm = renderCredit(); prepareCredit();
    expect(confirmButton().disabled).toBe(true);
    const picker = host.querySelector<HTMLSelectElement>('select[aria-label="تحصيل الرصيد الآجل مع المندوب"]')!;
    expect(picker).not.toBeNull();
    select(picker, choice);
    expect(host.querySelector('[data-testid="credit-at-door"]')!.textContent).toBe(`${expected} د.ع`);
    expect(host.querySelector('[data-testid="credit-goods-due"]')!.textContent).toBe(collect ? "5,000 د.ع" : "0 د.ع");
    expect(confirmButton().disabled).toBe(false);
    act(() => confirmButton().click());
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ collectCreditOnDelivery: collect, fee: "5000.00" }));
  });
  it("clears the prior invoice decision when opening another order", () => {
    renderCredit(); prepareCredit();
    select(host.querySelector<HTMLSelectElement>('select[aria-label="تحصيل الرصيد الآجل مع المندوب"]')!, "collect");
    renderCredit(99); prepareCredit();
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="تحصيل الرصيد الآجل مع المندوب"]')!.value).toBe("");
    expect(confirmButton().disabled).toBe(true);
  });
});

describe("credit invoice dispatch and current claim amendment", () => {
  const invoice = { id: 29218, invoiceNumber: "101567", branchId: 3, total: "35000", paidAmount: "30000", paymentMode: "CREDIT", customerName: "ليلى", customerPhone: "07701234567", deliveryAddress: "النجف" };
  function typeInput(input: HTMLInputElement, value: string) {
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
  }
  it.each([["collect", true, "10,000"], ["account", false, "5,000"]] as const)("sends the %s invoice instruction with the displayed at-door amount", (choice, collect, expected) => {
    mocks.parties = [{ ...company, defaultFee: "5000" }];
    mocks.candidates = { anchor: invoice, candidates: [], requiredInvoiceIds: [], retainedDispatch: null };
    act(() => root.render(<InvoiceDispatchDialog invoice={invoice} open onOpenChange={vi.fn()} />));
    select(host.querySelector<HTMLSelectElement>('select[aria-label="جهة التوصيل"]')!, "2");
    typeInput(host.querySelector<HTMLInputElement>('#invoice-dispatch-tracking')!, "WAYBILL-101567");
    expect(confirmButton().disabled).toBe(true);
    select(host.querySelector<HTMLSelectElement>('select[aria-label="تحصيل الرصيد الآجل مع المندوب"]')!, choice);
    expect(host.querySelector('[data-testid="credit-at-door"]')!.textContent).toBe(`${expected} د.ع`);
    expect(host.querySelector('[data-testid="credit-goods-due"]')!.textContent).toBe(collect ? "5,000 د.ع" : "0 د.ع");
    act(() => confirmButton().click());
    expect(mocks.invoiceDispatch).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: 29218, collectCreditOnDelivery: collect, deliveryFee: "5000.00" }));
  });
  it("amends the current claim using its reviewed version and reason without a driver change", () => {
    const consignment = { id: 1461, partyId: 2, status: "DISPATCHED", parcelStatus: "OUT_FOR_DELIVERY", invoicePaymentMode: "CREDIT", invoiceRemainingAmount: "5000", deliveryFee: "5000", feeCollection: "COURIER", collectedAmount: "0", counterSettledAmount: "0", codClaimVersion: 3, collectCreditOnDelivery: false };
    const renderEditor = (version: number) => act(() => root.render(<CreditCollectionTermsEditor consignment={{ ...consignment, codClaimVersion: version }} canEdit />));
    renderEditor(3);
    act(() => host.querySelector<HTMLButtonElement>('button')!.click());
    const save = () => Array.from(host.querySelectorAll('button')).find((button) => button.textContent === "حفظ تعليمات التحصيل")!;
    select(host.querySelector<HTMLSelectElement>('select[aria-label="تحصيل الرصيد الآجل مع المندوب"]')!, "collect");
    expect(save().disabled).toBe(true);
    typeInput(host.querySelector<HTMLInputElement>('input[aria-label="سبب تعديل تحصيل الآجل"]')!, "العميل يسدد المتبقي للمندوب");
    expect(host.querySelector('[data-testid="credit-at-door"]')!.textContent).toBe("10,000 د.ع");
    act(() => save().click());
    expect(mocks.reassign).toHaveBeenCalledWith(expect.objectContaining({ consignmentId: 1461, partyId: 2, expectedClaimVersion: 3, collectCreditOnDelivery: true, collectionReason: "العميل يسدد المتبقي للمندوب" }));
    expect(mocks.reassign.mock.calls[0][0]).not.toHaveProperty("assignedUserId");
    renderEditor(4);
    expect(host.querySelector('select[aria-label="تحصيل الرصيد الآجل مع المندوب"]')).toBeNull();
    act(() => host.querySelector<HTMLButtonElement>('button')!.click());
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="تحصيل الرصيد الآجل مع المندوب"]')!.value).toBe("");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="سبب تعديل تحصيل الآجل"]')!.value).toBe("");
  });
  it.each(["group", "request"])("explains why an existing %s claim cannot be amended independently", (kind) => {
    const consignment = { id: 1461, partyId: 2, status: "DISPATCHED", parcelStatus: "OUT_FOR_DELIVERY", invoicePaymentMode: "CREDIT", invoiceRemainingAmount: "5000", deliveryFee: "5000", feeCollection: "COURIER", collectedAmount: "0", codClaimVersion: 3, ...(kind === "request" ? { fulfillmentRequestId: 44 } : {}) };
    act(() => root.render(<CreditCollectionTermsEditor consignment={consignment} canEdit grouped={kind === "group"} />));
    expect(host.textContent).toContain("متاح للإرسالية المفردة فقط");
    expect(host.querySelector('button')).toBeNull();
    expect(mocks.reassign).not.toHaveBeenCalled();
  });
});

describe("online ready dispatch money", () => {
  it.each([false, true])("direct-store redispatch displays only the persisted remainder (free=%s)", deliveryFree => {
    act(() => root.render(<OrderDispatchDialog order={{ ...order, total: deliveryFree ? "40000.00" : "45000.00", amountDueAtDoor: deliveryFree ? "0.00" : "5000.00", deliveryFree, deliveryWaivedAmount: "5000.00" }} pending={false} onCancel={vi.fn()} onConfirm={vi.fn()} />));
    const description = Array.from(host.querySelectorAll("p")).find(p => p.textContent?.includes("يُحصّل المندوب"))!;
    expect(description.querySelector("b")?.textContent).toBe(deliveryFree ? "0 د.ع" : "5,000 د.ع");
    expect(description.textContent).not.toMatch(/40,000|45,000|قيمة البضاعة كاملة/);
  });

  it.each(["COURIER", "SHOP"] as const)("locks the saved online fee across party changes for %s", collection => {
    const onConfirm = vi.fn();
    act(() => root.render(<DispatchDialog order={{ ...order, sourceType: "ONLINE_ORDER", salePrice: "40000", deliveryCost: "5000", deliveryFeeCollection: collection }} parties={[{ ...internal, defaultFee: "9000" }, company] as DispatchParty[]} pending={false} onClose={vi.fn()} onConfirm={onConfirm} />));
    chooseParty("workorder", "1");
    select(host.querySelector<HTMLSelectElement>('select[aria-label="المندوب الموظف المحدد"]')!, "7");
    expect(host.querySelector('input[aria-label="أجرة التوصيل"]')).toBeNull();
    expect(host.querySelector('[aria-label="أجرة التوصيل المثبتة"]')?.textContent).toBe("5,000 د.ع");
    const due = Array.from(host.querySelectorAll("span")).find(span => span.textContent === "يدفعه العميل للمندوب")!.parentElement!;
    expect(due.textContent).toContain(collection === "COURIER" ? "45,000" : "40,000");
    expect(due.textContent).not.toContain("50,000");
    act(() => confirmButton().click());
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ fee: "5000.00", assignedUserId: 7 }));
  });

  it("keeps the non-online fee editable with the party default", () => {
    act(() => root.render(<DispatchDialog order={{ ...order, deliveryCost: "5000" }} parties={[{ ...internal, defaultFee: "9000" }] as DispatchParty[]} pending={false} onClose={vi.fn()} onConfirm={vi.fn()} />));
    chooseParty("workorder", "1");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="أجرة التوصيل"]')?.value).toBe("9000.00");
  });

  it("forwards the recipient and driver then prints and displays persisted parcel facts", async () => {
    mocks.ready = [{ ...order, sourceType: "ONLINE_ORDER", orderNumber: "ORD-4", hasDelivery: true, quantity: 1, salePrice: "40000", deposit: "0", deliveryCost: "5000", deliveryFeeCollection: "COURIER", deliveryAddress: "old address" }];
    mocks.barcode.mockResolvedValue({ sourceType: "ONLINE_ORDER", sourceId: 4, sourceNumber: "ORD-4", invoiceId: 12, invoiceNumber: "INV-12", consignmentNumber: "CN-12", codAmount: "40000.00", deliveryFee: "5000.00", feeCollection: "SHOP", recipientName: "saved recipient", recipientPhone: "07709999999", deliveryAddress: "saved address" });
    act(() => root.render(<DeliveryReadyForDispatchTab />));
    expect(mocks.readyContact.mock.lastCall![0].message).toContain("45,000");
    expect(mocks.readyContact.mock.lastCall![0].message).not.toContain("50,000");
    act(() => Array.from(host.querySelectorAll("button")).find(button => button.textContent === "تسليم لمندوب")!.click());
    chooseParty("workorder", "1");
    select(host.querySelector<HTMLSelectElement>('select[aria-label="المندوب الموظف المحدد"]')!, "7");
    const phone = host.querySelector<HTMLInputElement>('input[aria-label="هاتف المستلم"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(phone, "07701234567");
      phone.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { confirmButton().click(); });
    expect(mocks.barcode).toHaveBeenCalledWith(expect.objectContaining({ barcode: "ORD-4", recipientName: "customer", recipientPhone: "07701234567", assignedUserId: 7, deliveryFee: "5000.00" }));
    expect(mocks.label).toHaveBeenCalledWith(expect.objectContaining({ customerName: "saved recipient", customerPhone: "07709999999", deliveryAddress: "saved address", deliveryCost: "5000.00", deliveryFeeCollection: "SHOP" }), expect.objectContaining({ cod: "40000.00" }));
    expect(mocks.slip).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ sourceType: "ONLINE_ORDER", sourceId: 4, invoiceId: 12, feeCollection: "SHOP", recipientName: "saved recipient" }));
    expect(mocks.departure).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ customerName: "saved recipient", customerPhone: "07709999999", deliveryAddress: "saved address", deliveryFee: "5000.00", feeCollection: "SHOP" }) }));
  });

  it("forwards collectedFee collected at dispatch as heldDeliveryFee to printReadyOrderLabel for COUNTER work orders", async () => {
    mocks.label.mockClear();
    mocks.woDispatch.mockReset();
    mocks.ready = [{ ...order, sourceType: "WORK_ORDER", orderNumber: "WO-91", hasDelivery: true, quantity: 1, salePrice: "40000", deposit: "0", deliveryCost: "5000", deliveryFeeCollection: "COUNTER", heldDeliveryFee: null, deliveryAddress: "الكرادة" }];
    mocks.woDispatch.mockResolvedValue({ consignmentId: 91, consignmentNumber: "CN-91", invoiceId: 191, invoiceNumber: "INV-191", codAmount: "40000.00", deliveryFee: "5000.00", feeCollection: "COUNTER", collectedFee: "5000.00", branchId: 3 });
    act(() => root.render(<DeliveryReadyForDispatchTab />));
    act(() => Array.from(host.querySelectorAll("button")).find(button => button.textContent === "تسليم لمندوب")!.click());
    chooseParty("workorder", "1");
    select(host.querySelector<HTMLSelectElement>('select[aria-label="المندوب الموظف المحدد"]')!, "7");
    const phone = host.querySelector<HTMLInputElement>('input[aria-label="هاتف المستلم"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(phone, "07701234567");
      phone.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { confirmButton().click(); });
    expect(mocks.label).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryFeeCollection: "COUNTER",
        heldDeliveryFee: "5000.00",
      }),
      expect.objectContaining({ trackingNumber: "CN-91", cod: "40000.00" }),
    );
  });
});

describe.each<Station>(["workorder", "store"])("%s dispatch uses explicit source-branch drivers", station => {
  it("requires a choice, excludes other branches, and forwards the chosen employee", () => {
    const onConfirm = render(station); chooseParty(station, "1");
    const driver = host.querySelector<HTMLSelectElement>('select[aria-label="المندوب الموظف المحدد"]')!;
    expect(driver.value).toBe(""); expect(confirmButton().disabled).toBe(true);
    expect(Array.from(driver.options).map(option => option.value)).toEqual(["", "7"]);
    select(driver, "7"); expect(confirmButton().disabled).toBe(false);
    act(() => confirmButton().click()); expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ partyId: 1, assignedUserId: 7 }));
  });
  it("keeps an internal party blocked when its current driver is ineligible or leaves the source branch", () => {
    const onConfirm = render(station); chooseParty(station, "1");
    select(host.querySelector<HTMLSelectElement>('select[aria-label="المندوب الموظف المحدد"]')!, "7");
    mocks.parties = [{ ...internal, linkedUserDriverEligible: false, drivers: [{ userId: 8, name: "other branch", branchId: 4 }] }, company];
    render(station, onConfirm); expect(confirmButton().disabled).toBe(true);
    expect(host.textContent).toContain("لا يوجد حساب مندوب نشط مؤهل في فرع الطلب");
    act(() => confirmButton().click()); expect(onConfirm).not.toHaveBeenCalled();
  });
  it("clears the old driver on a party change and permits an external company only with its waybill", () => {
    const onConfirm = render(station); chooseParty(station, "1");
    select(host.querySelector<HTMLSelectElement>('select[aria-label="المندوب الموظف المحدد"]')!, "7");
    chooseParty(station, "2"); expect(confirmButton().disabled).toBe(true);
    const tracking = host.querySelector<HTMLInputElement>('input[maxlength="100"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(tracking, "WAYBILL-001");
      tracking.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(confirmButton().disabled).toBe(false); act(() => confirmButton().click());
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ partyId: 2, assignedUserId: undefined, externalTrackingRef: "WAYBILL-001" }));
  });
});

it("preserves the explicit driver across the online-order caller, validated router and native dispatch bridge", () => {
  const read = (file: string) => readFileSync(path.resolve(file), "utf8");
  const router = read("server/routers/storeAdminRouter.ts");
  const dispatch = router.slice(router.indexOf("dispatch: deliveryCashierProcedure"));
  expect(dispatch).toContain("assignedUserId: z.number().int().positive().nullish()");
  expect(dispatch).toContain("assignedUserId: input.assignedUserId ?? null");
  const caller = read("client/src/pages/OrderFulfillment.tsx");
  expect(caller).toMatch(/onConfirm=\{\(\{ partyId, assignedUserId, externalTrackingRef \}\) => dispatchM\.mutate\(\{\s*id: dispatchTarget\.id,\s*partyId,\s*assignedUserId,/);
  expect(caller).toContain("branchId: o.branchId");
  expect(read("client/src/components/store-admin/OrderQuickViewDrawer.tsx")).toContain("branchId: order.branchId");
  expect(read("server/services/storeAdmin/orderFulfillmentService.ts")).toContain("branchId: onlineOrders.branchId");
  expect(read("server/services/storeAdmin/dispatchOnlineOrder.ts")).toContain("assignedUserId: input.assignedUserId");
});

describe("Round 2 UX & Poka-Yoke: governorate tariff refresh, TrackingBarcodeInput, modal dialog guard, and workflow summary equation", () => {
  function setInputVal(el: HTMLInputElement, value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  it("ReceptionOrderDeliveryDialog refreshes tariff across governorate switches, keeps structured governorate without double-prepending address, exposes aria-modal dialog + z-[160] manager prompt, and decodes QR/Arabic tracking scans", () => {
    let saved: OrderDeliveryValue | null = null;
    const onSave = vi.fn((v: OrderDeliveryValue | null) => {
      saved = v;
    });
    const qc = new QueryClient();
    const renderReceptionDialog = (val: OrderDeliveryValue | null) => {
      act(() => {
        root.render(
          <QueryClientProvider client={qc}>
            <ReceptionOrderDeliveryDialog
              open
              value={val}
              parties={[{ id: 2, name: "شركة البرق", partyType: "COMPANY", defaultFee: "5000" }]}
              defaultRecipientName="أحمد"
              defaultRecipientPhone="07801234567"
              canWaiveShipping={false}
              onClose={vi.fn()}
              onSave={onSave}
            />
          </QueryClientProvider>,
        );
      });
    };

    // Legacy value with duplicated governorate prefixes in address
    renderReceptionDialog({
      partyId: 2,
      partyName: "شركة البرق",
      fee: "5000.00",
      feeCollection: "COURIER",
      recipientName: "أحمد",
      recipientPhone: "07801234567",
      address: "البصرة - بغداد - الكرادة الشرقية",
      externalTrackingRef: null,
    });

    const dialogRoot = host.querySelector('[role="dialog"][aria-modal="true"]');
    expect(dialogRoot).not.toBeNull();

    // Clicking "اعتماد مدير للتوصيل المجاني" opens ManagerApprovalDialog at z-[160] outside z-50 container
    const mgrBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("اعتماد مدير للتوصيل المجاني"),
    )!;
    act(() => mgrBtn.click());
    const mgrDialog = host.querySelector('[data-manager-approval-dialog="open"]')!;
    expect(mgrDialog).not.toBeNull();
    expect(mgrDialog.className).toContain("z-[160]");
    expect(dialogRoot!.contains(mgrDialog)).toBe(false);
    act(() => {
      mgrDialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    const addrInput = host.querySelector<HTMLInputElement>("#rec-dlv-addr")!;
    expect(addrInput.value).toBe("الكرادة الشرقية");

    const govSelect = host.querySelector<HTMLSelectElement>("#rec-dlv-gov")!;
    const feeInput = host.querySelector<HTMLInputElement>('input[aria-label="اجرة التوصيل"]')!;

    // Switch Baghdad (5000) -> Karbala (7000) -> Basra (8000)
    select(govSelect, "baghdad");
    expect(feeInput.value).toBe("5000.00");
    select(govSelect, "karbala");
    expect(feeInput.value).toBe("7000.00");
    select(govSelect, "basra");
    expect(feeInput.value).toBe("8000.00");

    // Manual override (4500.00) must NOT be clobbered on subsequent governorate switch
    setInputVal(feeInput, "4500.00");
    select(govSelect, "baghdad");
    expect(feeInput.value).toBe("4500.00");

    // Reset fee to Baghdad quote (5000.00), then switch back to Basra (8000.00)
    setInputVal(feeInput, "5000.00");
    select(govSelect, "basra");
    expect(feeInput.value).toBe("8000.00");

    // TrackingBarcodeInput canonicalizes Arabic digits / QR tracking URL without closing dialog on Enter
    const trackInput = host.querySelector<HTMLInputElement>("#rec-dlv-track")!;
    setInputVal(trackInput, "https://carrier.iq/track?awb=٠٤٦٨٢٨٦");
    act(() => {
      trackInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(trackInput.value).toBe("0468286");
    expect(onSave).not.toHaveBeenCalled();

    // Save -> structured governorate + clean address (no "البصرة - ..." prepended!)
    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("حفظ التوصيل"))!;
    act(() => saveBtn.click());
    expect(saved).toMatchObject({
      governorate: "basra",
      address: "الكرادة الشرقية",
      fee: "8000.00",
      externalTrackingRef: "0468286",
    });

    // Re-open with saved value and switch governorate again -> still zero address prefix duplication
    renderReceptionDialog(saved);
    select(host.querySelector<HTMLSelectElement>("#rec-dlv-gov")!, "karbala");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="اجرة التوصيل"]')!.value).toBe("7000.00");
    act(() => Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("حفظ التوصيل"))!.click());
    expect(saved).toMatchObject({
      governorate: "karbala",
      address: "الكرادة الشرقية",
      fee: "7000.00",
    });
  });

  it("DispatchDialog and InvoiceDispatchDialog refresh governorate tariff from party defaultFee (5000) / Baghdad (5000) to Basra (8000), preserve active governorate tariff across party pick, strip WO governorate prefix, and decode tracking scans via TrackingBarcodeInput", () => {
    const companyWithDefault = { ...company, defaultFee: "5000" };
    mocks.parties = [companyWithDefault];
    act(() =>
      root.render(
        <DispatchDialog
          order={{ ...order, deliveryAddress: "بغداد - الكرادة", deliveryCost: "5000" }}
          parties={mocks.parties as DispatchParty[]}
          pending={false}
          onClose={vi.fn()}
          onConfirm={vi.fn()}
        />,
      ),
    );
    expect(host.querySelector('[role="dialog"][data-state="open"]')).not.toBeNull();
    expect(host.querySelector<HTMLInputElement>("#dispatch-address")!.value).toBe("الكرادة");
    chooseParty("workorder", "2");

    const woGov = host.querySelector<HTMLSelectElement>("#dispatch-gov")!;
    const woFee = host.querySelector<HTMLInputElement>('input[aria-label="أجرة التوصيل"]')!;
    expect(woGov.value).toBe("baghdad");
    expect(woFee.value).toBe("5000.00");
    select(woGov, "basra");
    expect(woFee.value).toBe("8000.00");

    // Picking company party first when no initial governorate was set still refreshes when picking Basra (8000)
    act(() =>
      root.render(
        <DispatchDialog
          order={{ ...order, id: 401 }}
          parties={mocks.parties as DispatchParty[]}
          pending={false}
          onClose={vi.fn()}
          onConfirm={vi.fn()}
        />,
      ),
    );
    chooseParty("workorder", "2");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="أجرة التوصيل"]')!.value).toBe("5000.00");
    select(host.querySelector<HTMLSelectElement>("#dispatch-gov")!, "basra");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="أجرة التوصيل"]')!.value).toBe("8000.00");

    // Manual custom fee (4500.00) is preserved across governorate switches
    setInputVal(host.querySelector<HTMLInputElement>('input[aria-label="أجرة التوصيل"]')!, "4500.00");
    select(host.querySelector<HTMLSelectElement>("#dispatch-gov")!, "karbala");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="أجرة التوصيل"]')!.value).toBe("4500.00");

    const woTrack = host.querySelector<HTMLInputElement>("#dispatch-tracking-ref")!;
    setInputVal(woTrack, "https://track.example/waybill?code=٠٩٩١١");
    expect(woTrack.value).toBe("09911");

    const inv = { id: 77, invoiceNumber: "INV-77", branchId: 3, total: "25000", paidAmount: "0", paymentMode: "COD", customerName: "سالم", customerPhone: "07701234567", deliveryAddress: "المنصور" };
    mocks.candidates = { anchor: inv, candidates: [], requiredInvoiceIds: [], retainedDispatch: null };
    act(() => root.render(<InvoiceDispatchDialog invoice={inv} open onOpenChange={vi.fn()} />));
    select(host.querySelector<HTMLSelectElement>('select[aria-label="جهة التوصيل"]')!, "2");
    const invGov = host.querySelector<HTMLSelectElement>("#inv-dispatch-gov")!;
    const invFee = host.querySelector<HTMLInputElement>('input[aria-label="أجرة التوصيل"]')!;
    expect(invFee.value).toBe("5000.00");
    select(invGov, "karbala");
    expect(invFee.value).toBe("7000.00");

    const invTrack = host.querySelector<HTMLInputElement>("#invoice-dispatch-tracking")!;
    setInputVal(invTrack, "٠٤٦٨٢٨٦");
    expect(invTrack.value).toBe("0468286");
  });

  it("WorkflowDispatchStation renders the explicit summary equation above confirm, refreshes governorate tariff, and wires TrackingBarcodeInput", async () => {
    window.sessionStorage.clear();
    mocks.parties = [company];
    mocks.workflowPreviewFetch.mockResolvedValue({
      status: "READY",
      actions: [],
      relations: {},
      source: { kind: "invoice", id: 501, number: "INV-501", canonicalKey: "invoice:501", version: "1", branchId: 3 },
      customer: { id: 10 },
      recipient: { name: "زينب", phone: "07701234567", address: "بغداد - المنصور" },
      money: {
        currentTotal: "65000.00",
        paidAmount: "65000.00",
        remainingAmount: "0.00",
        codAmount: "0.00",
        heldDeliveryFee: "0.00",
        serviceCharges: "0.00",
        deliveryFee: "0.00",
        feeCollection: "COURIER",
        paymentMode: "PREPAID",
        pendingRefundReceiptIds: [],
        heldReceipts: [],
      },
    });
    mocks.workflowBatch = {
      sources: [],
      blockedReasons: [],
      summary: {
        currentTotal: "65000.00",
        paidAmount: "65000.00",
        remainingAmount: "0.00",
        codAmount: "0.00",
        heldDeliveryFee: "0.00",
        serviceCharges: "0.00",
        goodsCodAmount: "0.00",
        courierFeeAmount: "0.00",
      },
    };

    const qc = new QueryClient();
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <WorkflowDispatchStation
            userId={7}
            parties={[{ ...company, defaultFee: "5000" } as never]}
            branchId={3}
            onNavigateToStation={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });

    const scanInput = host.querySelector<HTMLInputElement>('input[placeholder*="باركود الفاتورة"]')!;
    setInputVal(scanInput, "INV-501");
    await act(async () => {
      scanInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    // Select company party
    const selects = Array.from(host.querySelectorAll("select"));
    const partySelect = selects.find((s) => Array.from(s.options).some((o) => o.value === "2" && o.textContent?.includes("company")))!;
    select(partySelect, "2");

    // TrackingBarcodeInput decodes Arabic digits
    const trackingInput = host.querySelector<HTMLInputElement>('input[aria-label="رقم بوليصة شركة التوصيل"]')!;
    setInputVal(trackingInput, "٠٤٦٨٢٨٦");
    expect(trackingInput.value).toBe("0468286");

    // Switch governorate from detected baghdad (5000) -> karbala (7000)
    const govSelect = selects.find((s) => Array.from(s.options).some((o) => o.value === "karbala"))!;
    expect(govSelect.value).toBe("baghdad");
    select(govSelect, "karbala");

    const eq = host.querySelector('[data-testid="workflow-dispatch-summary-equation"]');
    expect(eq).not.toBeNull();
    expect(eq!.textContent).toContain("المطلوب قبضه من الزبون:");
    expect(eq!.textContent).toContain("0 د.ع");
    expect(eq!.textContent).toContain("أجرة شركة التوصيل على المكتبة:");
    expect(eq!.textContent).toContain("7,000 د.ع");

    // Address input stripped "بغداد - " on initial scan so switching governorate never produces "كربلاء - بغداد - المنصور"
    const inputs = Array.from(host.querySelectorAll("input"));
    expect(inputs.some((i) => i.value === "المنصور")).toBe(true);
    expect(inputs.some((i) => i.value.includes("بغداد - المنصور"))).toBe(false);
  });
});
