import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Decimal from "decimal.js";
import type { Tx } from "../../db";
import { money } from "../money";

const mocks = vi.hoisted(() => ({
  activeTx: null as unknown as Tx,
  postedEntries: [] as Array<Record<string, unknown>>,
  customerAdjustments: [] as Array<{ customerId: number; delta: string }>,
  deliveryAdjustments: [] as Array<{ partyId: number; delta: string }>,
  lockedCashSources: [] as Array<Record<string, unknown>>,
  shiftCalls: [] as Array<Record<string, unknown>>,
  shiftThrowsWhenCalled: false,
  confirmedCardAttempts: new Map<
    number,
    { id: number; amount: string; providerReference: string; channel: string }
  >(),
  consumedCardAllocations: [] as Array<Record<string, unknown>>,
  nextRemittanceNumber: 1,
}));

vi.mock("../tx", () => ({
  withTx: async <T>(fn: (tx: Tx) => Promise<T>) => fn(mocks.activeTx),
}));

vi.mock("../../realtime", () => ({
  publishRealtimeEvent: vi.fn(),
}));

vi.mock("../idempotency", () => ({
  checkIdempotency: vi.fn().mockResolvedValue(null),
  recordIdempotencyKey: vi.fn().mockResolvedValue(undefined),
  idempotencyHash: (payload: unknown) => JSON.stringify(payload),
}));

vi.mock("../auditService", () => ({
  logAuditTx: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../zakatSadaqah/invoiceHook", () => ({
  syncInvoiceSadaqahInTx: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../fulfillment/itemLifecycle", () => ({
  deactivateReleasedFulfillmentItemForConsignmentTx: vi
    .fn()
    .mockResolvedValue(undefined),
}));

vi.mock("../fulfillment/aftercareDelivery", () => ({
  assertAftercareAssignmentCancellationTx: vi.fn().mockResolvedValue(undefined),
  routeAftercareDeliveryResultTx: vi
    .fn()
    .mockResolvedValue({ handled: false, replay: false }),
}));

vi.mock("../fulfillment/chargeDelivery", () => ({
  attachUnattachedInvoiceChargesTx: vi.fn(
    async (tx: any, consignmentId: number) => {
      const store = tx.__store as MockStore;
      return store.consignments.find((c) => c.id === consignmentId);
    },
  ),
  loadAssignedChargeClaimsTx: vi
    .fn()
    .mockResolvedValue({ rows: [], total: new Decimal(0) }),
  loadConsignmentExtraChargesSummaryMap: vi
    .fn()
    .mockResolvedValue(new Map()),
  recordAssignedChargeRemittanceTx: vi
    .fn()
    .mockResolvedValue({ allocatedAmount: "0.00", allocations: [] }),
  settleLegacyRemittedChargesTx: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../ledgerService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ledgerService")>();
  return {
    ...actual,
    postEntry: vi.fn(async (_tx: unknown, entry: Record<string, unknown>) => {
      mocks.postedEntries.push(entry);
      return mocks.postedEntries.length;
    }),
    adjustCustomerBalance: vi.fn(
      async (_tx: unknown, customerId: number, delta: Decimal) => {
        mocks.customerAdjustments.push({ customerId, delta: delta.toFixed(2) });
      },
    ),
    adjustDeliveryBalance: vi.fn(
      async (_tx: unknown, partyId: number, delta: Decimal) => {
        mocks.deliveryAdjustments.push({ partyId, delta: delta.toFixed(2) });
      },
    ),
    adjustSupplierBalance: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../shiftService", () => ({
  openShiftIdTx: vi.fn().mockResolvedValue(77),
  shiftIdForCashTx: vi.fn(async (_tx: unknown, _actor: unknown, branchId: number) => {
    mocks.shiftCalls.push({ branchId });
    if (mocks.shiftThrowsWhenCalled) {
      throw new Error("NO_OPEN_CASH_DRAWER");
    }
    return { shiftId: 77, cashBucket: "DRAWER" as const };
  }),
}));

vi.mock("../cash/cashAvailability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cash/cashAvailability")>();
  return {
    ...actual,
    lockCashSourceForUpdate: vi.fn(async (_tx: unknown, arg: Record<string, unknown>) => {
      mocks.lockedCashSources.push(arg);
    }),
    assertCashOutAvailable: vi.fn().mockResolvedValue(undefined),
    assertTreasuryOutException: vi.fn(),
  };
});

vi.mock("../posExternalPayment", () => ({
  lockConfirmedExternalPaymentAttempt: vi.fn(
    async (_tx: unknown, binding: { attemptId?: number | null; amount: string }) => {
      const id = Number(binding.attemptId ?? 0);
      const found = mocks.confirmedCardAttempts.get(id);
      if (!found || found.amount !== binding.amount) {
        throw new Error(`UNCONFIRMED_OR_MISMATCHED_CARD_ATTEMPT:${id}`);
      }
      return {
        id: found.id,
        amount: found.amount,
        providerReference: found.providerReference,
        channel: found.channel,
      };
    },
  ),
  consumeExternalReceiptAllocationsTx: vi.fn(
    async (_tx: unknown, bindings: unknown, allocations: unknown) => {
      mocks.consumedCardAllocations.push({ bindings, allocations });
    },
  ),
}));

vi.mock("../delivery/numbering", () => ({
  nextConsignmentNumber: vi.fn(async () => "CN-9001"),
  nextRemittanceNumber: vi.fn(async () => `REM-${900 + mocks.nextRemittanceNumber++}`),
}));

vi.mock("../delivery/documentSnapshots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../delivery/documentSnapshots")>();
  return {
    ...actual,
    createShipmentDispatchDocumentSnapshotsTx: vi.fn().mockResolvedValue([501]),
    captureShipmentAssignmentDocumentsTx: vi.fn().mockResolvedValue([502]),
    createRemittanceDocumentSnapshotTx: vi.fn().mockResolvedValue(601),
    createPartySettlementDocumentSnapshotTx: vi.fn().mockResolvedValue(701),
    listDeliveryDocumentSnapshotsTx: vi.fn().mockResolvedValue([]),
  };
});

vi.mock("../delivery/custody", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../delivery/custody")>();
  return {
    ...actual,
    initializeConsignmentCustodyTx: vi.fn().mockResolvedValue(undefined),
    applyDeliveryCustodyEventTx: vi.fn().mockResolvedValue(undefined),
    repairDeliveryCustodyFromRecordedEventsTx: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../authorization/operationAuthority", () => ({
  assertOperationAuthorityTx: vi.fn().mockResolvedValue(undefined),
  hasServiceOperationAuthority: vi.fn().mockReturnValue(true),
}));

vi.mock("../delivery/driverValidation", () => ({
  validateDeliveryDriverTx: vi.fn().mockResolvedValue(null),
}));

vi.mock("../delivery/handoverEvidence", () => ({
  physicalHandoverConsignmentIdsTx: vi.fn().mockResolvedValue(new Set()),
}));

vi.mock("../delivery/openParcelPredicates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../delivery/openParcelPredicates")>();
  return {
    ...actual,
    shortfallAssignedForConsignmentTx: vi.fn(async (tx: any, consignmentId: number) => {
      const store = tx.__store as MockStore;
      const sum = store.ledgerEntries
        .filter(
          (e) =>
            e.consignmentId === consignmentId &&
            e.entryType === "SHORTFALL_ASSIGNED",
        )
        .reduce((acc, e) => acc.plus(new Decimal(String(e.amount))), new Decimal(0));
      return sum;
    }),
    unremittedCollectionForConsignmentTx: vi.fn(
      async (tx: any, consignmentId: number) => {
        const store = tx.__store as MockStore;
        return store.ledgerEntries
          .filter((e) => e.consignmentId === consignmentId)
          .reduce((acc, e) => {
            const amt = new Decimal(String(e.amount));
            if (e.entryType === "COD_COLLECTED") return acc.plus(amt);
            if (
              e.entryType === "COD_REMITTED" ||
              e.entryType === "COD_RETURNED" ||
              e.entryType === "COD_WRITTEN_OFF"
            ) {
              return acc.minus(amt);
            }
            return acc;
          }, new Decimal(0));
      },
    ),
    physicalReturnReceivedTx: vi.fn().mockResolvedValue(false),
  };
});

vi.mock("../delivery/cashSource", () => ({
  partyCashInHandTx: vi.fn(async (_tx: any, party: { currentBalance?: string }) => ({
    effective: new Decimal(String(party?.currentBalance ?? "0")),
  })),
}));

import { dispatchInvoiceInTx } from "../delivery/dispatchInvoice";
import {
  autoOffsetShopDeliveryFeeOnDispatchTx,
  reverseAutoOffsetShopDeliveryFeeTx,
} from "../delivery/shopFeeAutoOffset";
import {
  isWithholdableDeliveryFee,
  planDetachedShipmentFees,
  quoteWithholdableDeliveryFee,
} from "../delivery/detachedShipmentFees";
import {
  assertNoInTransitConsignment,
  prelockInvoiceCounterCollectionTx,
} from "../delivery/guards";
import { registerCounterCollectionTx } from "../delivery/counterCollection";
import { normalizeInboundDeliveryTenders } from "../delivery/inboundTenders";
import { recordDeliveryRemittanceInTx } from "../delivery/remittance";
import { assertFloatLimitTx, reassignDeliveryConsignment } from "../delivery/parties";
import { reconcileDeliveryOnReturnTx } from "../delivery/returnReconciliation";
import { cancelDeliveryAssignment } from "../delivery/cancellation";
import { applyCourierReturnTripFeeOrRefundHeldTx } from "../delivery/returns";
import {
  deliveryFeeHeldPayoutIntent,
  deliveryFeeSettlementIntent,
  deliveryRemitIntent,
} from "../delivery/posting";

interface MockStore {
  parties: Array<Record<string, any>>;
  consignments: Array<Record<string, any>>;
  shipmentMembers: Array<Record<string, any>>;
  invoices: Array<Record<string, any>>;
  receipts: Array<Record<string, any>>;
  events: Array<Record<string, any>>;
  ledgerEntries: Array<Record<string, any>>;
  zones: Array<Record<string, any>>;
  pricingRules: Array<Record<string, any>>;
  commissionRules: Array<Record<string, any>>;
  externalAttempts: Array<Record<string, any>>;
  remittances: Array<Record<string, any>>;
  remittanceLines: Array<Record<string, any>>;
  workOrders: Array<Record<string, any>>;
  onlineOrders: Array<Record<string, any>>;
  accountingEntries: Array<Record<string, any>>;
  fulfillmentCharges: Array<Record<string, any>>;
  fulfillmentRequests: Array<Record<string, any>>;
  branches: Array<Record<string, any>>;
  exposure?: string;
}

const DRIZZLE_NAME = Symbol.for("drizzle:Name");

function tableNameOf(table: unknown): string {
  if (!table || typeof table !== "object") return "";
  return String((table as Record<symbol, unknown>)[DRIZZLE_NAME] ?? "");
}

function createMockStore(overrides: Partial<MockStore> = {}): MockStore {
  return {
    parties: [],
    consignments: [],
    shipmentMembers: [],
    invoices: [],
    receipts: [],
    events: [],
    ledgerEntries: [],
    zones: [],
    pricingRules: [],
    commissionRules: [],
    externalAttempts: [],
    remittances: [],
    remittanceLines: [],
    workOrders: [],
    onlineOrders: [],
    accountingEntries: [],
    fulfillmentCharges: [],
    fulfillmentRequests: [],
    branches: [{ id: 1, name: "الفرع الرئيسي" }],
    ...overrides,
  };
}

function rowsForTable(store: MockStore, tableName: string): Array<Record<string, any>> {
  switch (tableName) {
    case "deliveryParties":
      return store.parties;
    case "deliveryConsignments":
      return store.consignments;
    case "deliveryShipmentMembers":
      return store.shipmentMembers;
    case "invoices":
      return store.invoices;
    case "receipts":
      return store.receipts;
    case "deliveryEvents":
      return store.events;
    case "deliveryLedgerEntries":
      return store.ledgerEntries;
    case "deliveryZones":
      return store.zones;
    case "deliveryPricingRules":
      return store.pricingRules;
    case "deliveryCommissionRules":
      return store.commissionRules;
    case "externalPaymentAttempts":
      return store.externalAttempts;
    case "deliveryRemittances":
      return store.remittances;
    case "deliveryRemittanceLines":
      return store.remittanceLines;
    case "workOrders":
      return store.workOrders;
    case "onlineOrders":
      return store.onlineOrders;
    case "accountingEntries":
      return store.accountingEntries;
    case "fulfillmentCharges":
      return store.fulfillmentCharges;
    case "fulfillmentRequests":
      return store.fulfillmentRequests;
    case "branches":
      return store.branches;
    default:
      return [];
  }
}

function extractTopLevelFilters(
  node: any,
): Array<{ col: string; vals: unknown[] }> {
  const out: Array<{ col: string; vals: unknown[] }> = [];
  const visit = (n: any) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n.queryChunks)) {
      const chunks = n.queryChunks;
      const joinedText = chunks
        .map((c: any) =>
          c && typeof c === "object" && Array.isArray(c.value)
            ? c.value.join("")
            : "",
        )
        .join("");
      // Do not flatten branches inside an OR(...) group into mandatory AND filters
      if (/\bor\s*\(/i.test(joinedText) && !/\band\s*\(/i.test(joinedText)) {
        return;
      }
      for (let i = 0; i < chunks.length; i++) {
        const ch = chunks[i];
        if (ch && typeof ch === "object" && typeof ch.name === "string") {
          const opChunk = chunks[i + 1];
          const opStr =
            opChunk && typeof opChunk === "object" && Array.isArray(opChunk.value)
              ? String(opChunk.value.join(""))
              : "";
          if (opStr.includes("=") && !opStr.includes("!=") && chunks[i + 2] !== undefined) {
            const nextVal = chunks[i + 2];
            const rawVal =
              nextVal && typeof nextVal === "object" && "value" in nextVal
                ? (nextVal as { value: unknown }).value
                : nextVal;
            if (
              rawVal !== undefined &&
              !Array.isArray(rawVal) &&
              !(rawVal && typeof rawVal === "object" && "name" in (rawVal as any))
            ) {
              out.push({ col: ch.name, vals: [rawVal] });
            }
          } else if (/\bin\b/i.test(opStr)) {
            const vals: unknown[] = [];
            const collectVals = (nodeItem: any) => {
              if (Array.isArray(nodeItem)) {
                for (const sub of nodeItem) collectVals(sub);
                return;
              }
              if (nodeItem && typeof nodeItem === "object") {
                if ("name" in nodeItem && "table" in nodeItem) {
                  return;
                }
                if (Array.isArray(nodeItem.queryChunks)) {
                  for (const sub of nodeItem.queryChunks) collectVals(sub);
                  return;
                }
                if ("value" in nodeItem && !Array.isArray(nodeItem.value)) {
                  vals.push(nodeItem.value);
                  return;
                }
              } else if (
                typeof nodeItem === "number" ||
                typeof nodeItem === "string"
              ) {
                vals.push(nodeItem);
              }
            };
            for (let j = i + 2; j < chunks.length; j++) {
              const item = chunks[j];
              if (item && typeof item === "object" && "name" in item && "table" in item) {
                break;
              }
              if (
                item &&
                typeof item === "object" &&
                Array.isArray(item.value) &&
                String(item.value.join("")).includes(")")
              ) {
                break;
              }
              collectVals(item);
            }
            if (vals.length > 0) {
              out.push({ col: ch.name, vals });
            }
          }
        } else if (ch && typeof ch === "object" && Array.isArray(ch.queryChunks)) {
          const subText = ch.queryChunks
            .map((c: any) =>
              c && typeof c === "object" && Array.isArray(c.value)
                ? c.value.join("")
                : "",
            )
            .join("");
          if (!/\bor\b/i.test(subText)) {
            visit(ch);
          }
        }
      }
    }
  };
  visit(node);
  return out;
}

function createMockTx(store: MockStore): Tx & { __store: MockStore } {
  let autoId = 500;
  const txObj: any = {
    __store: store,
    select: (fields?: Record<string, any>) => {
      let currentTable = "";
      let joinedTable = "";
      let whereNode: any = null;
      let limitCount: number | null = null;
      const resolveRows = () => {
        if (fields && "exposure" in fields) {
          return [{ exposure: store.exposure ?? "0.00" }];
        }
        if (fields && "pending" in fields && currentTable === "deliveryLedgerEntries") {
          const filters = extractTopLevelFilters(whereNode);
          const cnFilter = filters.find((f) => f.col === "consignmentId");
          const entries = cnFilter
            ? store.ledgerEntries.filter((e) =>
                cnFilter.vals.some((v) => Number(e.consignmentId) === Number(v)),
              )
            : store.ledgerEntries;
          const pending = entries.reduce((sum, e) => {
            const amt = new Decimal(String(e.amount));
            if (e.entryType === "COD_COLLECTED") return sum.plus(amt);
            if (["COD_REMITTED", "COD_RETURNED", "COD_WRITTEN_OFF"].includes(e.entryType)) {
              return sum.minus(amt);
            }
            return sum;
          }, new Decimal(0));
          return [{ pending: pending.toFixed(2) }];
        }
        if (fields && "staleCount" in fields) {
          return [{ staleCount: 0, oldestDispatchedAt: null }];
        }
        let base = [...rowsForTable(store, currentTable)];
        const filters = extractTopLevelFilters(whereNode);
        if (filters.length > 0) {
          base = base.filter((row) =>
            filters.every(
              (f) =>
                !(f.col in row) ||
                f.vals.some((v) => String(row[f.col]) === String(v)),
            ),
          );
        }
        if (joinedTable === "deliveryShipmentMembers" && currentTable === "deliveryConsignments") {
          base = base.filter((row) =>
            store.shipmentMembers.some((m) => Number(m.consignmentId) === Number(row.id)),
          );
        }
        let projected: any[] = base;
        if (joinedTable === "deliveryConsignments" && currentTable === "deliveryShipmentMembers") {
          projected = base
            .map((m) => {
              const cn = store.consignments.find((c) => c.id === m.consignmentId);
              if (!cn) return null;
              const matchesJoined = filters.every(
                (f) => !(f.col in cn) || f.vals.some((v) => String(cn[f.col]) === String(v)),
              );
              return matchesJoined ? { leaderId: m.leaderConsignmentId, cn, shortfall: "0.00" } : null;
            })
            .filter(Boolean);
        } else if (fields && Object.keys(fields).length > 0) {
          projected = base.map((row) => {
            const out: Record<string, any> = {};
            for (const [alias, colObj] of Object.entries(fields)) {
              if (colObj && typeof colObj === "object" && typeof (colObj as any).name === "string") {
                out[alias] = row[(colObj as any).name];
              } else if (alias in row) {
                out[alias] = row[alias];
              } else {
                out[alias] = row;
              }
            }
            return out;
          });
        }
        return limitCount != null ? projected.slice(0, limitCount) : projected;
      };
      const chain: any = {
        from: (tbl: unknown) => {
          currentTable = tableNameOf(tbl);
          return chain;
        },
        innerJoin: (tbl: unknown) => {
          joinedTable = tableNameOf(tbl);
          return chain;
        },
        leftJoin: () => chain,
        where: (w: unknown) => {
          whereNode = w;
          return chain;
        },
        orderBy: () => chain,
        groupBy: () => chain,
        for: () => chain,
        limit: (n: number) => {
          limitCount = n;
          return chain;
        },
        then: (onFulfilled: any, onRejected?: any) =>
          Promise.resolve().then(resolveRows).then(onFulfilled, onRejected),
      };
      return chain;
    },
    insert: (tbl: unknown) => {
      const tName = tableNameOf(tbl);
      return {
        values: async (vals: Record<string, any> | Array<Record<string, any>>) => {
          const target = rowsForTable(store, tName);
          const items = Array.isArray(vals) ? vals : [vals];
          let firstId = 0;
          for (const item of items) {
            const id = item.id ?? ++autoId;
            if (!firstId) firstId = id;
            target.push({ id, ...item });
          }
          return [{ insertId: firstId }];
        },
      };
    },
    update: (tbl: unknown) => {
      const tName = tableNameOf(tbl);
      return {
        set: (patch: Record<string, any>) => ({
          where: async (whereNode: unknown) => {
            const target = rowsForTable(store, tName);
            const filters = extractTopLevelFilters(whereNode);
            for (const row of target) {
              const matches =
                filters.length === 0 ||
                filters.every(
                  (f) =>
                    !(f.col in row) ||
                    f.vals.some((v) => String(row[f.col]) === String(v)),
                );
              if (matches) {
                for (const [k, v] of Object.entries(patch)) {
                  if (v && typeof v === "object" && Array.isArray((v as any).queryChunks)) {
                    if (k === "codClaimVersion") {
                      row[k] = Number(row[k] ?? 1) + 1;
                    }
                  } else {
                    row[k] = v;
                  }
                }
              }
            }
            return [{ affectedRows: 1 }];
          },
        }),
      };
    },
  };
  return txObj;
}

beforeEach(() => {
  mocks.postedEntries.length = 0;
  mocks.customerAdjustments.length = 0;
  mocks.deliveryAdjustments.length = 0;
  mocks.lockedCashSources.length = 0;
  mocks.shiftCalls.length = 0;
  mocks.shiftThrowsWhenCalled = false;
  mocks.confirmedCardAttempts.clear();
  mocks.consumedCardAllocations.length = 0;
  mocks.nextRemittanceNumber = 1;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("1. Post-Checkout Dispatch & Free-Shipping Enforcement (PF-09, BS-02, Zero Dead-Ends)", () => {
  it("enforces feeCollection = SHOP on deliveryFree invoices even when caller sent COURIER, resolves tariff/default fee > 0, and updates deliveryWaivedAmount", async () => {
    const store = createMockStore({
      parties: [
        {
          id: 10,
          name: "مندوب بغداد",
          partyType: "INDIVIDUAL",
          branchId: 1,
          isActive: true,
          defaultFee: "5000.00",
          currentBalance: "0.00",
          floatLimit: null,
        },
      ],
      invoices: [
        {
          id: 101,
          invoiceNumber: "INV-101",
          branchId: 1,
          customerId: 55,
          total: "40000.00",
          paidAmount: "40000.00",
          returnedTotal: "0.00",
          status: "PAID",
          paymentMode: "CASH",
          sourceType: "POS",
          deliveryFree: true,
          deliveryWaivedAmount: "0.00",
          deliveryFee: "0.00",
          contactName: "أحمد",
          contactPhone: "07701234567",
        },
      ],
    });
    const tx = createMockTx(store);

    const res = await dispatchInvoiceInTx(
      tx,
      {
        invoiceId: 101,
        partyId: 10,
        feeCollection: "COURIER",
        deliveryFee: "0",
        governorate: "baghdad",
        recipientName: "أحمد",
        recipientPhone: "07701234567",
        deliveryAddress: "المنصور",
      },
      { userId: 1, branchId: 1, role: "admin" },
    );

    expect(res.codAmount).toBe("0.00");
    expect(res.deliveryFee).toBe("5000.00");
    const created = store.consignments[0]!;
    expect(created.feeCollection).toBe("SHOP");
    expect(created.deliveryFee).toBe("5000.00");
    expect(created.governorate).toBe("baghdad");
    expect(store.invoices[0]!.deliveryWaivedAmount).toBe("5000.00");
  });

  it("allows grouped follower members under groupDeliveryFree to keep SHOP with 0.00 fee without doubling courier fee (BS-02)", async () => {
    const store = createMockStore({
      parties: [
        {
          id: 10,
          name: "مندوب بغداد",
          partyType: "INDIVIDUAL",
          branchId: 1,
          isActive: true,
          defaultFee: "5000.00",
          currentBalance: "0.00",
          floatLimit: null,
        },
      ],
      invoices: [
        {
          id: 102,
          invoiceNumber: "INV-102",
          branchId: 1,
          customerId: 55,
          total: "25000.00",
          paidAmount: "0.00",
          returnedTotal: "0.00",
          status: "UNPAID",
          paymentMode: "COD",
          sourceType: "POS",
          deliveryFree: false,
          deliveryWaivedAmount: "0.00",
        },
      ],
      consignments: [
        {
          id: 900,
          consignmentNumber: "CN-9001",
          partyId: 10,
          branchId: 1,
          invoiceId: 101,
          feeCollection: "SHOP",
          deliveryFee: "5000.00",
          status: "DISPATCHED",
          parcelStatus: "OUT_FOR_DELIVERY",
          moneyStatus: "NOT_APPLICABLE",
        },
      ],
      shipmentMembers: [{ leaderConsignmentId: 900, consignmentId: 900 }],
    });
    const tx = createMockTx(store);

    const res = await dispatchInvoiceInTx(
      tx,
      {
        invoiceId: 102,
        partyId: 10,
        deliveryFee: "0.00",
        feeCollection: "SHOP",
        recipientName: "أحمد",
        recipientPhone: "07701234567",
        deliveryAddress: "المنصور",
      },
      { userId: 1, branchId: 1, role: "admin" },
      {
        sharedTrackingLeaderId: 900,
        shipmentLeaderConsignmentId: 900,
        groupDeliveryFree: true,
      },
    );

    expect(res.deliveryFee).toBe("0.00");
    const followerCn = store.consignments.find((c) => c.invoiceId === 102)!;
    expect(followerCn.feeCollection).toBe("SHOP");
    expect(followerCn.deliveryFee).toBe("0.00");
  });

  it("surfaces 4-part error when courier fee exceeds held DLV-FEE-INV-* receipt, and allows controlled shop absorption when absorbHeldFeeDifferenceByShop is true", async () => {
    const baseStore = () =>
      createMockStore({
        parties: [
          {
            id: 10,
            name: "شركة التوصيل",
            partyType: "COMPANY",
            branchId: 1,
            isActive: true,
            defaultFee: "6000.00",
            currentBalance: "0.00",
            floatLimit: null,
          },
        ],
        invoices: [
          {
            id: 103,
            invoiceNumber: "INV-103",
            branchId: 1,
            customerId: 55,
            total: "30000.00",
            paidAmount: "30000.00",
            returnedTotal: "0.00",
            status: "PAID",
            paymentMode: "CARD",
            sourceType: "POS",
            deliveryFree: false,
          },
        ],
        receipts: [
          {
            id: 801,
            invoiceId: 103,
            branchId: 1,
            direction: "IN",
            amount: "4000.00",
            paymentMethod: "CARD",
            status: "COMPLETED",
            approvalStatus: "APPROVED",
            referenceNumber: "DLV-FEE-INV-103",
          },
        ],
      });

    const txReject = createMockTx(baseStore());
    await expect(
      dispatchInvoiceInTx(
        txReject,
        {
          invoiceId: 103,
          partyId: 10,
          feeCollection: "COUNTER",
          deliveryFee: "6000.00",
          externalTrackingRef: "WB-103",
        },
        { userId: 1, branchId: 1, role: "admin" },
      ),
    ).rejects.toThrow(/لاختلاف أمانة أجرة التوصيل/);

    const storeAccept = baseStore();
    const txAccept = createMockTx(storeAccept);
    const res = await dispatchInvoiceInTx(
      txAccept,
      {
        invoiceId: 103,
        partyId: 10,
        feeCollection: "COUNTER",
        deliveryFee: "6000.00",
        externalTrackingRef: "WB-103",
        absorbHeldFeeDifferenceByShop: true,
      },
      { userId: 1, branchId: 1, role: "admin" },
    );

    expect(res.deliveryFee).toBe("6000.00");
    expect(storeAccept.consignments[0]!.feeCollection).toBe("COUNTER");
    expect(storeAccept.consignments[0]!.deliveryFee).toBe("6000.00");
  });
});

describe("2. Decommissioned Dispatch Auto-Offset & Universal SHOP/COUNTER Netting Across ALL sourceTypes", () => {
  it("keeps autoOffsetShopDeliveryFeeOnDispatchTx a safe zero-offset no-op while preserving reverseAutoOffsetShopDeliveryFeeTx for historical cycles", async () => {
    const store = createMockStore({
      parties: [{ id: 10, name: "مندوب", currentBalance: "50000.00" }],
      consignments: [
        {
          id: 201,
          consignmentNumber: "CN-201",
          partyId: 10,
          branchId: 1,
          feeCollection: "SHOP",
          deliveryFee: "5000.00",
          status: "DISPATCHED",
          parcelStatus: "OUT_FOR_DELIVERY",
        },
      ],
    });
    const tx = createMockTx(store);

    const dispatchOffset = await autoOffsetShopDeliveryFeeOnDispatchTx(tx, {
      consignmentId: 201,
      actor: { userId: 1, branchId: 1, role: "admin" },
      operationKey: "dispatch:201",
    });

    expect(dispatchOffset).toEqual({ offsetAmount: "0.00", fullySettled: false });
    expect(mocks.postedEntries).toHaveLength(0);
    expect(mocks.deliveryAdjustments).toHaveLength(0);

    // Historical cycle reversal remains functional
    store.consignments.push({
      id: 200,
      consignmentNumber: "CN-200",
      partyId: 10,
      branchId: 1,
      status: "DELIVERED",
      moneyStatus: "SETTLED",
      collectedAmount: "5000.00",
    });
    store.events.push({
      id: 1,
      consignmentId: 201,
      eventType: "SHOP_FEE_AUTO_OFFSET",
      payload: {
        cycleKey: "hist-cycle-1",
        partyId: 10,
        branchId: 1,
        invoiceId: 99,
        offsetAmount: "5000.00",
        totalFee: "5000.00",
        remitAccountingAmount: "5000.00",
        fromShortfall: "0.00",
        fromPartyLedgerCash: "5000.00",
        parcelAllocations: [
          {
            consignmentId: 200,
            amount: "5000.00",
            prevStatus: "DISPATCHED",
            prevMoneyStatus: "UNSETTLED",
            prevSettledAt: null,
          },
        ],
      },
    });

    const reversed = await reverseAutoOffsetShopDeliveryFeeTx(tx, {
      consignmentId: 201,
      actor: { userId: 1, branchId: 1, role: "admin" },
      operationKey: "cancel:201",
      reason: "إلغاء إسناد تاريخي",
    });

    expect(reversed).toEqual({ restoredAmount: "5000.00" });
    expect(mocks.deliveryAdjustments).toContainEqual({
      partyId: 10,
      delta: "5000.00",
    });
  });

  it("treats both SHOP and COUNTER as withholdable across INVOICE, WORK_ORDER, ONLINE_ORDER, and FULFILLMENT_REQUEST, excluding AFTERCARE_EXECUTION", async () => {
    for (const sourceType of [
      "INVOICE",
      "WORK_ORDER",
      "ONLINE_ORDER",
      "FULFILLMENT_REQUEST",
    ] as const) {
      expect(isWithholdableDeliveryFee({ sourceType, feeCollection: "SHOP" })).toBe(true);
      expect(isWithholdableDeliveryFee({ sourceType, feeCollection: "COUNTER" })).toBe(true);
      expect(isWithholdableDeliveryFee({ sourceType, feeCollection: "COURIER" })).toBe(false);
    }
    expect(
      isWithholdableDeliveryFee({
        sourceType: "AFTERCARE_EXECUTION",
        feeCollection: "SHOP",
      }),
    ).toBe(false);

    // COUNTER always withholds exact held trust fee without commission replacement distortion
    const quotedCounter = quoteWithholdableDeliveryFee(
      { sourceType: "INVOICE", feeCollection: "COUNTER" },
      money("5000.00"),
      money("40000.00"),
      () => money("2000.00"),
    );
    expect(quotedCounter.toFixed(2)).toBe("5000.00");

    // Detached grouped shipment projects zero-COD SHOP leader fee onto cash-bearing INVOICE follower
    const store = createMockStore({
      consignments: [
        {
          id: 301,
          consignmentNumber: "CN-301",
          partyId: 10,
          branchId: 1,
          invoiceId: 1001,
          sourceType: "INVOICE",
          feeCollection: "SHOP",
          deliveryFee: "5000.00",
          codAmount: "0.00",
          collectedAmount: "0.00",
          counterSettledAmount: "0.00",
          status: "DELIVERED",
          parcelStatus: "DELIVERED",
          moneyStatus: "NOT_APPLICABLE",
          feeSettledAt: null,
        },
        {
          id: 302,
          consignmentNumber: "CN-302",
          partyId: 10,
          branchId: 1,
          invoiceId: 1002,
          sourceType: "WORK_ORDER",
          feeCollection: "SHOP",
          deliveryFee: "0.00",
          codAmount: "30000.00",
          collectedAmount: "0.00",
          counterSettledAmount: "0.00",
          status: "DISPATCHED",
          parcelStatus: "DELIVERED",
          moneyStatus: "UNSETTLED",
          feeSettledAt: null,
        },
      ],
      shipmentMembers: [
        { leaderConsignmentId: 301, consignmentId: 301 },
        { leaderConsignmentId: 301, consignmentId: 302 },
      ],
      invoices: [
        { id: 1001, total: "20000.00", returnedTotal: "0.00", status: "PAID" },
        { id: 1002, total: "30000.00", returnedTotal: "0.00", status: "UNPAID" },
      ],
      ledgerEntries: [
        {
          id: 1,
          eventKey: "CN:301:FEE_EARNED",
          consignmentId: 301,
          partyId: 10,
          branchId: 1,
          entryType: "FEE_EARNED",
          amount: "5000.00",
          createdAt: new Date("2026-12-14T10:00:00Z"),
        },
        {
          id: 2,
          eventKey: "CN:302:COD_COLLECTED",
          consignmentId: 302,
          partyId: 10,
          branchId: 1,
          entryType: "COD_COLLECTED",
          amount: "30000.00",
          createdAt: new Date("2026-12-14T10:01:00Z"),
        },
      ],
    });
    const tx = createMockTx(store);
    const plan = await planDetachedShipmentFees(tx, {
      partyId: 10,
      branchId: 1,
      consignmentIds: [302],
      useCommission: false,
      includePending: false,
    });

    expect(plan.blocked).toBe(false);
    expect(plan.allocations.get(302)?.toFixed(2)).toBe("5000.00");
    expect(plan.sources).toEqual([
      expect.objectContaining({
        cn: expect.objectContaining({ id: 301 }),
      }),
    ]);
    expect(plan.sources[0]?.cash.toFixed(2)).toBe("5000.00");
  });

  it("maps CASH vs CARD payment methods cleanly to DRAWER_CASH / CARD_BANK and COURIER_PAYABLE in posting intents", () => {
    const cardRemit = deliveryRemitIntent(money("85000.00"), "DRAWER", "CARD");
    expect(cardRemit.lines).toEqual([
      expect.objectContaining({ role: "CARD_BANK", debit: "85000.00", credit: "0.00" }),
      expect.objectContaining({ role: "DELIVERY_FLOAT", debit: "0.00", credit: "85000.00" }),
    ]);

    const cardFeeSettle = deliveryFeeSettlementIntent(money("5000.00"), "DRAWER", "CARD");
    expect(cardFeeSettle.lines).toEqual([
      expect.objectContaining({ role: "COURIER_PAYABLE", debit: "5000.00", credit: "0.00" }),
      expect.objectContaining({ role: "CARD_BANK", debit: "0.00", credit: "5000.00" }),
    ]);

    const heldPayout = deliveryFeeHeldPayoutIntent(money("-5000.00"), "DRAWER", "CARD");
    expect(heldPayout.lines).toEqual([
      expect.objectContaining({ role: "COURIER_PAYABLE", debit: "5000.00", credit: "0.00" }),
      expect.objectContaining({ role: "CARD_BANK", debit: "0.00", credit: "5000.00" }),
    ]);
  });
});

describe("3. Doorstep Card / In-Transit Counter Collection Contract (DE-01, DE-02)", () => {
  it("blocks un-prelocked in-transit invoices and allows universal in-transit counter collection after prelock, converting COURIER fee -> COUNTER and confirming DELIVERED on zero remaining", async () => {
    const store = createMockStore({
      parties: [{ id: 10, name: "مندوب", branchId: 1, isActive: true }],
      invoices: [
        {
          id: 401,
          invoiceNumber: "INV-401",
          branchId: 1,
          customerId: 70,
          paymentMode: "COD",
          total: "40000.00",
          paidAmount: "40000.00",
          returnedTotal: "0.00",
        },
      ],
      consignments: [
        {
          id: 410,
          consignmentNumber: "CN-410",
          partyId: 10,
          branchId: 1,
          invoiceId: 401,
          fulfillmentRequestId: null,
          sourceType: "INVOICE",
          status: "DISPATCHED",
          parcelStatus: "OUT_FOR_DELIVERY",
          moneyStatus: "UNSETTLED",
          codAmount: "40000.00",
          collectedAmount: "0.00",
          counterSettledAmount: "0.00",
          deliveryFee: "5000.00",
          feeCollection: "COURIER",
          feeSettledAt: null,
          codClaimVersion: 1,
          returnDeclaredAt: null,
        },
        {
          id: 409,
          consignmentNumber: "CN-409",
          partyId: 10,
          branchId: 1,
          invoiceId: 400,
          fulfillmentRequestId: null,
          sourceType: "INVOICE",
          status: "DISPATCHED",
          parcelStatus: "OUT_FOR_DELIVERY",
          moneyStatus: "NOT_APPLICABLE",
          codAmount: "0.00",
          collectedAmount: "0.00",
          counterSettledAmount: "0.00",
          deliveryFee: "0.00",
          feeCollection: "COURIER",
          codClaimVersion: 2,
          returnDeclaredAt: null,
        },
      ],
      shipmentMembers: [
        { leaderConsignmentId: 409, consignmentId: 409 },
        { leaderConsignmentId: 409, consignmentId: 410 },
      ],
      receipts: [
        {
          id: 901,
          invoiceId: 401,
          branchId: 1,
          direction: "IN",
          amount: "40000.00",
          paymentMethod: "CARD",
          status: "COMPLETED",
          createdBy: 5,
        },
        {
          id: 902,
          invoiceId: 401,
          branchId: 1,
          direction: "IN",
          amount: "5000.00",
          paymentMethod: "CARD",
          status: "COMPLETED",
          referenceNumber: "DLV-FEE-INV-401",
          createdBy: 5,
        },
      ],
    });

    const tx = createMockTx(store);

    // Without prelock, assertNoInTransitConsignment blocks in-transit invoice
    await expect(assertNoInTransitConsignment(tx, 401)).rejects.toThrow(
      /الفاتورة بالطريق مع المندوب/,
    );

    // With prelock(allowInTransitCounter: true), assertNoInTransitConsignment passes for any invoice
    await prelockInvoiceCounterCollectionTx(tx, 401, {
      allowInTransitCounter: true,
    });
    await expect(
      assertNoInTransitConsignment(tx, 401, { allowInTransitCounter: true }),
    ).resolves.toBeUndefined();

    // Register doorstep card collection + courier fee conversion + instant DELIVERED confirmation
    const result = await registerCounterCollectionTx(tx, {
      invoiceId: 401,
      amount: "40000.00",
      actorUserId: 5,
      refKey: "doorstep-card-401",
      receiptIds: [901, 902],
      allowInTransitCounter: true,
      convertCourierFeeToCounter: { receiptId: 902, amount: "5000.00" },
      confirmDeliveryIfZeroRemaining: true,
    });

    expect(result).toMatchObject({
      consignmentId: 410,
      applied: "40000.00",
      liveRemaining: "0.00",
      closed: true,
      feeConvertedToCounter: true,
      deliveryConfirmed: true,
      claimVersion: 3,
    });

    const updatedCn = store.consignments.find((c) => c.id === 410)!;
    const updatedLeader = store.consignments.find((c) => c.id === 409)!;
    expect(updatedCn.feeCollection).toBe("COUNTER");
    expect(updatedCn.deliveryFee).toBe("5000.00");
    expect(updatedCn.parcelStatus).toBe("DELIVERED");
    expect(updatedCn.status).toBe("DELIVERED");
    expect(updatedCn.moneyStatus).toBe("SETTLED");
    expect(updatedCn.codClaimVersion).toBe(2);
    // Leader codClaimVersion also bumped!
    expect(updatedLeader.codClaimVersion).toBe(3);

    // FEE_EARNED accrued for courier payout/netting, and COD_RELEASED recorded
    expect(store.ledgerEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          consignmentId: 410,
          entryType: "COD_RELEASED",
          amount: "40000.00",
        }),
        expect.objectContaining({
          consignmentId: 410,
          entryType: "FEE_EARNED",
          amount: "5000.00",
        }),
      ]),
    );
  });
});

describe("4. Inbound Tenders (CASH | CARD | SPLIT), Remittance Netting, Shortfall, Cash Rounding & Overpay Credit", () => {
  it("normalizes CASH, CARD, and SPLIT (CASH+CARD) inbound tenders and rejects unsupported methods or mismatched totals", () => {
    const cashOnly = normalizeInboundDeliveryTenders(money("85000.00"), {});
    expect(cashOnly.effectiveMethod).toBe("CASH");
    expect(cashOnly.cashTotal.toFixed(2)).toBe("85000.00");
    expect(cashOnly.cardTotal.toFixed(2)).toBe("0.00");

    const cardOnly = normalizeInboundDeliveryTenders(money("85000.00"), {
      paymentMethod: "CARD",
      reference: "POS-REF-1",
      externalPaymentAttemptId: 71,
      externalPaymentDeviceId: "DEV-1",
    });
    expect(cardOnly.effectiveMethod).toBe("CARD");
    expect(cardOnly.cashTotal.toFixed(2)).toBe("0.00");
    expect(cardOnly.cardTotal.toFixed(2)).toBe("85000.00");
    expect(cardOnly.cardLegs).toHaveLength(1);

    const split = normalizeInboundDeliveryTenders(money("85000.00"), {
      payments: [
        { method: "CASH", amount: "35000.00" },
        {
          method: "CARD",
          amount: "50000.00",
          reference: "POS-REF-2",
          externalPaymentAttemptId: 72,
          externalPaymentDeviceId: "DEV-1",
        },
      ],
    });
    expect(split.effectiveMethod).toBe("MIXED");
    expect(split.cashTotal.toFixed(2)).toBe("35000.00");
    expect(split.cardTotal.toFixed(2)).toBe("50000.00");

    expect(() =>
      normalizeInboundDeliveryTenders(money("85000.00"), {
        payments: [
          { method: "CASH", amount: "20000.00" },
          { method: "CARD", amount: "50000.00" },
        ],
      }),
    ).toThrow(/مجموع تقسيم الدفع لا يطابق/);
  });

  it("executes 100% CARD remittance with ZERO open cash drawer, netting SHOP (INVOICE) + COUNTER (WORK_ORDER, COD=0) fees against COD parcel", async () => {
    mocks.shiftThrowsWhenCalled = true; // Proves NO open cash shift/drawer is touched when CASH == 0!
    mocks.confirmedCardAttempts.set(331, {
      id: 331,
      amount: "90000.00",
      providerReference: "TERM-90000",
      channel: "SALES_COLLECTION",
    });

    const store = createMockStore({
      parties: [
        {
          id: 10,
          name: "مندوب الكرخ",
          partyType: "INDIVIDUAL",
          branchId: 1,
          isActive: true,
          currentBalance: "100000.00",
          useCommissionForSettlement: false,
        },
      ],
      invoices: [
        { id: 501, total: "100000.00", paidAmount: "100000.00", returnedTotal: "0.00" },
        { id: 502, total: "45000.00", paidAmount: "45000.00", returnedTotal: "0.00" },
      ],
      consignments: [
        {
          id: 601,
          consignmentNumber: "CN-601",
          partyId: 10,
          branchId: 1,
          invoiceId: 501,
          sourceType: "INVOICE",
          feeCollection: "SHOP",
          deliveryFee: "5000.00",
          codAmount: "100000.00",
          collectedAmount: "0.00",
          counterSettledAmount: "0.00",
          status: "DISPATCHED",
          parcelStatus: "DELIVERED",
          moneyStatus: "UNSETTLED",
          feeSettledAt: null,
        },
        {
          id: 602,
          consignmentNumber: "CN-602",
          partyId: 10,
          branchId: 1,
          invoiceId: 502,
          sourceType: "WORK_ORDER",
          feeCollection: "COUNTER",
          deliveryFee: "5000.00",
          codAmount: "0.00",
          collectedAmount: "0.00",
          counterSettledAmount: "0.00",
          status: "DELIVERED",
          parcelStatus: "DELIVERED",
          moneyStatus: "NOT_APPLICABLE",
          feeSettledAt: null,
        },
      ],
      ledgerEntries: [
        {
          id: 1,
          eventKey: "CN:601:COD_COLLECTED",
          consignmentId: 601,
          partyId: 10,
          branchId: 1,
          entryType: "COD_COLLECTED",
          amount: "100000.00",
          createdAt: new Date("2026-12-14T10:00:00Z"),
        },
        {
          id: 2,
          eventKey: "CN:601:FEE_EARNED",
          consignmentId: 601,
          partyId: 10,
          branchId: 1,
          entryType: "FEE_EARNED",
          amount: "5000.00",
          createdAt: new Date("2026-12-14T10:01:00Z"),
        },
        {
          id: 3,
          eventKey: "CN:602:FEE_EARNED",
          consignmentId: 602,
          partyId: 10,
          branchId: 1,
          entryType: "FEE_EARNED",
          amount: "5000.00",
          createdAt: new Date("2026-12-14T10:02:00Z"),
        },
      ],
      accountingEntries: [
        {
          id: 1,
          entryType: "PAYMENT_IN",
          dedupeKey: "PAYMENT_IN:COURIER_DELIVERY:601",
          amount: "100000.00",
        },
      ],
      externalAttempts: [{ id: 331, channel: "SALES_COLLECTION" }],
    });
    const tx = createMockTx(store);

    const res = await recordDeliveryRemittanceInTx(
      tx,
      {
        partyId: 10,
        branchId: 1,
        lines: [
          { consignmentId: 601, collectedAmount: "100000.00" },
          { consignmentId: 602, collectedAmount: "0.00" },
        ],
        countedCash: "90000.00",
        paymentMethod: "CARD",
        reference: "TERM-90000",
        externalPaymentAttemptId: 331,
        externalPaymentDeviceId: "DEV-POS-1",
      },
      { userId: 1, branchId: 1, role: "cashier" },
    );

    expect(mocks.shiftCalls).toHaveLength(0);
    expect(mocks.lockedCashSources).toHaveLength(0);
    expect(mocks.consumedCardAllocations).toHaveLength(1);
    expect(res.collectedTotal).toBe("100000.00");
    expect(res.feesTotal).toBe("10000.00");
    expect(res.netRemitted).toBe("90000.00");
    expect(res.cashRemitted).toBe("0.00");
    expect(res.cardRemitted).toBe("90000.00");
    expect(res.paymentMethod).toBe("CARD");
    expect(store.receipts[0]).toMatchObject({
      paymentMethod: "CARD",
      cashBucket: null,
      amount: "90000.00",
    });
    expect(
      store.ledgerEntries.filter((e) => e.entryType === "FEE_OFFSET"),
    ).toHaveLength(2);
  });

  it("supports shortfall on requireFullShipment (LM-09), <= 250 IQD cash rounding (BS-06), and registered customerOverpayCredit (TR-03)", async () => {
    const buildStore = () =>
      createMockStore({
        parties: [
          {
            id: 10,
            name: "مندوب",
            partyType: "INDIVIDUAL",
            branchId: 1,
            isActive: true,
            currentBalance: "47100.00",
            useCommissionForSettlement: false,
          },
        ],
        invoices: [
          {
            id: 701,
            invoiceNumber: "INV-701",
            branchId: 1,
            customerId: 88,
            total: "47100.00",
            paidAmount: "47100.00",
            returnedTotal: "0.00",
          },
        ],
        consignments: [
          {
            id: 710,
            consignmentNumber: "CN-710",
            partyId: 10,
            branchId: 1,
            invoiceId: 701,
            sourceType: "INVOICE",
            feeCollection: "COURIER",
            deliveryFee: "0.00",
            codAmount: "47100.00",
            collectedAmount: "0.00",
            counterSettledAmount: "0.00",
            status: "DISPATCHED",
            parcelStatus: "DELIVERED",
            moneyStatus: "UNSETTLED",
          },
        ],
        ledgerEntries: [
          {
            id: 1,
            eventKey: "CN:710:COD_COLLECTED",
            consignmentId: 710,
            partyId: 10,
            branchId: 1,
            entryType: "COD_COLLECTED",
            amount: "47100.00",
            createdAt: new Date("2026-12-14T10:00:00Z"),
          },
        ],
        accountingEntries: [
          {
            id: 1,
            entryType: "PAYMENT_IN",
            dedupeKey: "PAYMENT_IN:COURIER_DELIVERY:710",
            amount: "47100.00",
          },
        ],
      });

    // Case A: LM-09 shortfall with requireFullShipment: true
    const txShortfall = createMockTx(buildStore());
    const resShortfall = await recordDeliveryRemittanceInTx(
      txShortfall,
      {
        partyId: 10,
        branchId: 1,
        requireFullShipment: true,
        lines: [{ consignmentId: 710, collectedAmount: "47100.00" }],
        countedCash: "45000.00",
        shortfall: { reason: "OTHER", notes: "فرق عجز على المندوب" },
      },
      { userId: 1, branchId: 1, role: "admin" },
    );
    expect(resShortfall.shortfallTotal).toBe("2100.00");
    expect(resShortfall.cashRemitted).toBe("45000.00");

    // Case B: BS-06 IQD cash rounding (100 IQD <= 250 IQD)
    const txRounding = createMockTx(buildStore());
    const resRounding = await recordDeliveryRemittanceInTx(
      txRounding,
      {
        partyId: 10,
        branchId: 1,
        requireFullShipment: true,
        lines: [{ consignmentId: 710, collectedAmount: "47100.00" }],
        countedCash: "47000.00",
        allowCashRounding: true,
      },
      { userId: 1, branchId: 1, role: "admin" },
    );
    expect(resRounding.cashRoundingAmount).toBe("100.00");
    expect(resRounding.shortfallTotal).toBe("0.00");
    expect(resRounding.cashRemitted).toBe("47000.00");

    // Case C: TR-03 customerOverpayCredit (+2900 IQD when customer hands 50,000 for 47,100)
    const txOverpay = createMockTx(buildStore());
    const resOverpay = await recordDeliveryRemittanceInTx(
      txOverpay,
      {
        partyId: 10,
        branchId: 1,
        requireFullShipment: true,
        lines: [{ consignmentId: 710, collectedAmount: "47100.00" }],
        countedCash: "50000.00",
        customerOverpayCredit: {
          invoiceId: 701,
          customerId: 88,
          amount: "2900.00",
        },
      },
      { userId: 1, branchId: 1, role: "admin" },
    );
    expect(resOverpay.customerOverpayCredited).toBe("2900.00");
    expect(mocks.customerAdjustments).toContainEqual({
      customerId: 88,
      delta: "-2900.00",
    });
  });

  it("exempts COD = 0 prepaid parcels from assertFloatLimitTx even when party exposure exceeds floatLimit (BS-09)", async () => {
    vi.stubEnv("ROLLOUT_COURIER_LEDGER_DERIVED", "OFF");
    const tx = createMockTx(createMockStore({ exposure: "250000.00" }));
    const overLimitParty = {
      id: 10,
      name: "مندوب متجاوز للسقف",
      currentBalance: "250000.00",
      floatLimit: "100000.00",
    };

    // COD = 0 prepaid parcel passes without blocking
    await expect(
      assertFloatLimitTx(tx, overLimitParty, money("0.00")),
    ).resolves.toBeUndefined();

    // COD > 0 parcel is still blocked
    await expect(
      assertFloatLimitTx(tx, overLimitParty, money("5000.00")),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("5. Counterparty Custody & Triangle Edge Cases (LM-04, TR-01, TR-02, TR-07)", () => {
  it("prevents double COD_RELEASED in reconcileDeliveryOnReturnTx when counterSettledAmount > 0 or returnDeclaredAt != null (LM-04)", async () => {
    const store = createMockStore({
      consignments: [
        {
          id: 801,
          consignmentNumber: "CN-801",
          partyId: 10,
          branchId: 1,
          invoiceId: 8001,
          codAmount: "50000.00",
          collectedAmount: "0.00",
          counterSettledAmount: "20000.00",
          status: "DISPATCHED",
          parcelStatus: "OUT_FOR_DELIVERY",
          moneyStatus: "UNSETTLED",
          returnDeclaredAt: null,
        },
        {
          id: 802,
          consignmentNumber: "CN-802",
          partyId: 10,
          branchId: 1,
          invoiceId: 8002,
          codAmount: "50000.00",
          collectedAmount: "0.00",
          counterSettledAmount: "0.00",
          status: "DISPATCHED",
          parcelStatus: "OUT_FOR_DELIVERY",
          moneyStatus: "UNSETTLED",
          returnDeclaredAt: new Date("2026-12-14T10:00:00Z"),
        },
      ],
    });
    const tx = createMockTx(store);

    // Parcel 801: 50,000 COD - 20,000 counterSettled => releases ONLY 30,000!
    const res1 = await reconcileDeliveryOnReturnTx(tx, {
      invoiceId: 8001,
      returnedTotal: "50000.00",
      isFullReturn: true,
      actor: { userId: 1, branchId: 1, role: "admin" },
      clientRequestId: "ret-8001",
    });
    expect(res1?.amountReleased).toBe("30000.00");

    // Parcel 802: returnDeclaredAt != null => releases 0.00 (no second COD_RELEASED)!
    const res2 = await reconcileDeliveryOnReturnTx(tx, {
      invoiceId: 8002,
      returnedTotal: "50000.00",
      isFullReturn: true,
      actor: { userId: 1, branchId: 1, role: "admin" },
      clientRequestId: "ret-8002",
    });
    expect(res2?.amountReleased).toBe("0.00");
    expect(
      store.ledgerEntries.filter((e) => e.consignmentId === 802 && e.entryType === "COD_RELEASED"),
    ).toHaveLength(0);
  });

  it("releases held COUNTER fee (COURIER_PAYABLE 2631) to invoice/customer credit on walk-in cancelAssignment, or keeps it for redispatch (TR-01)", async () => {
    const makeCancelStore = () =>
      createMockStore({
        parties: [{ id: 10, name: "مندوب", branchId: 1, isActive: true }],
        invoices: [
          {
            id: 901,
            invoiceNumber: "INV-901",
            branchId: 1,
            customerId: 99,
            total: "40000.00",
            paidAmount: "25000.00",
            returnedTotal: "0.00",
            status: "PARTIAL",
          },
        ],
        consignments: [
          {
            id: 910,
            consignmentNumber: "CN-910",
            partyId: 10,
            branchId: 1,
            invoiceId: 901,
            sourceType: "INVOICE",
            feeCollection: "COUNTER",
            deliveryFee: "5000.00",
            feeSettledAt: null,
            codAmount: "15000.00",
            collectedAmount: "0.00",
            counterSettledAmount: "0.00",
            status: "DISPATCHED",
            parcelStatus: "ASSIGNED",
            moneyStatus: "UNSETTLED",
            returnDeclaredAt: null,
            pickedUpAt: null,
            remittanceId: null,
          },
        ],
        receipts: [
          {
            id: 950,
            invoiceId: 901,
            branchId: 1,
            direction: "IN",
            amount: "5000.00",
            paymentMethod: "CARD",
            status: "COMPLETED",
            approvalStatus: "APPROVED",
            referenceNumber: "DLV-FEE-INV-901",
          },
        ],
      });

    // Mode 1: switchToWalkIn / APPLY_TO_INVOICE_OR_CREDIT => debits COURIER_PAYABLE, credits AR, applies +5000 to invoice
    const storeWalkIn = makeCancelStore();
    mocks.activeTx = createMockTx(storeWalkIn);
    const walkInRes = await cancelDeliveryAssignment(
      {
        consignmentId: 910,
        reason: "تحول الزبون للاستلام من المكتبة",
        clientRequestId: "cancel-walkin-910",
        physicalHeldConfirmed: true,
        switchToWalkIn: true,
      },
      { userId: 1, branchId: 1, role: "admin" },
    );

    expect(walkInRes).toMatchObject({
      consignmentId: 910,
      heldFeeReleasedAmount: "5000.00",
      heldFeeAppliedToInvoice: "5000.00",
      heldFeeCreditedToCustomer: "0.00",
    });
    expect(storeWalkIn.invoices[0]!.paidAmount).toBe("30000.00");
    expect(mocks.postedEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entryType: "PAYMENT_IN",
          dedupeKey: "PAYMENT_IN:WALKIN_FEE_APPLY:910:cancel-walkin-910",
        }),
        expect.objectContaining({
          entryType: "DELIVERY_FEE_HELD",
          dedupeKey: "DELIVERY_FEE_HELD_WALKIN_RELEASE:910:cancel-walkin-910",
        }),
      ]),
    );

    // Mode 2: KEEP_FOR_REDISPATCH => preserves held fee untouched for next courier
    mocks.postedEntries.length = 0;
    const storeKeep = makeCancelStore();
    mocks.activeTx = createMockTx(storeKeep);
    const keepRes = await cancelDeliveryAssignment(
      {
        consignmentId: 910,
        reason: "إعادة إسناد لمندوب آخر",
        clientRequestId: "cancel-redispatch-910",
        physicalHeldConfirmed: true,
        heldFeeDisposition: "KEEP_FOR_REDISPATCH",
      },
      { userId: 1, branchId: 1, role: "admin" },
    );

    expect(keepRes).toMatchObject({
      consignmentId: 910,
      heldFeeReleasedAmount: "0.00",
    });
    expect(storeKeep.invoices[0]!.paidAmount).toBe("25000.00");
    expect(mocks.postedEntries).toHaveLength(0);
  });

  it("grants courier return trip fee on doorstep refusal when courierReturnTripFee.earnForCourier is true (TR-02)", async () => {
    const store = createMockStore({
      consignments: [
        {
          id: 920,
          consignmentNumber: "CN-920",
          partyId: 10,
          branchId: 1,
          invoiceId: 902,
          sourceType: "INVOICE",
          feeCollection: "COURIER",
          deliveryFee: "5000.00",
          feeSettledAt: null,
        },
      ],
    });
    const tx = createMockTx(store);

    await applyCourierReturnTripFeeOrRefundHeldTx(
      tx,
      store.consignments[0] as any,
      {
        userId: 1,
        branchId: 1,
        role: "admin",
        clientRequestId: "ret-trip-920",
        courierReturnTripFee: { earnForCourier: true, borneBy: "SHOP" },
      },
      null,
    );

    expect(store.consignments[0]!.feeCollection).toBe("SHOP");
    expect(store.ledgerEntries).toContainEqual(
      expect.objectContaining({
        consignmentId: 920,
        partyId: 10,
        entryType: "FEE_EARNED",
        amount: "5000.00",
      }),
    );
    expect(mocks.postedEntries).toContainEqual(
      expect.objectContaining({
        entryType: "DELIVERY_FEE",
        dedupeKey: "DELIVERY_FEE_ACCRUAL:RETURN_TRIP:920:ret-trip-920",
      }),
    );
  });

  it("transfers COD custody (COD_RELEASED old / COD_ASSIGNED new), bumps codClaimVersion, and transfers SHOP/COUNTER fee entitlement on cross-party courier reassignment (TR-07)", async () => {
    const store = createMockStore({
      parties: [
        {
          id: 10,
          name: "المندوب الأول",
          partyType: "INDIVIDUAL",
          branchId: 1,
          isActive: true,
          currentBalance: "0.00",
          floatLimit: null,
        },
        {
          id: 20,
          name: "المندوب الثاني",
          partyType: "INDIVIDUAL",
          branchId: 1,
          isActive: true,
          currentBalance: "0.00",
          floatLimit: null,
        },
      ],
      consignments: [
        {
          id: 930,
          consignmentNumber: "CN-930",
          partyId: 10,
          branchId: 1,
          invoiceId: 903,
          sourceType: "INVOICE",
          feeCollection: "SHOP",
          deliveryFee: "5000.00",
          codAmount: "35000.00",
          collectedAmount: "0.00",
          counterSettledAmount: "0.00",
          status: "DISPATCHED",
          parcelStatus: "OUT_FOR_DELIVERY",
          moneyStatus: "UNSETTLED",
          codClaimVersion: 1,
          returnDeclaredAt: null,
          remittanceId: null,
        },
      ],
    });
    const tx = createMockTx(store);

    await reassignDeliveryConsignment(
      {
        consignmentId: 930,
        partyId: 20,
        clientRequestId: "reassign-930-to-20",
      },
      { userId: 1, branchId: 1, role: "admin" },
      tx,
    );

    const updated = store.consignments[0]!;
    expect(updated.partyId).toBe(20);
    expect(updated.codClaimVersion).toBe(2);
    expect(updated.feeCollection).toBe("SHOP");
    expect(updated.deliveryFee).toBe("5000.00");
    expect(store.ledgerEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          partyId: 10,
          consignmentId: 930,
          entryType: "COD_RELEASED",
          amount: "35000.00",
        }),
        expect.objectContaining({
          partyId: 20,
          consignmentId: 930,
          entryType: "COD_ASSIGNED",
          amount: "35000.00",
        }),
      ]),
    );
  });
});
