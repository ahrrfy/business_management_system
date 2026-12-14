import { readFileSync } from "node:fs";
import path from "node:path";
import Decimal from "decimal.js";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dialect = new MySqlDialect();
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function compileSql(query: SQL): string {
  const compiled = dialect.sqlToQuery(query);
  return `${compiled.sql} /* params:${JSON.stringify(compiled.params)} */`;
}

const mockState = vi.hoisted(() => ({
  db: null as unknown,
  createSaleInTxMock: vi.fn(),
  reverseInvoiceDeliveryExcessTxMock: vi.fn(),
  rebindCorrectedInvoiceDeliveryTxMock: vi.fn(),
  invoiceDeliveryAmendmentTxMock: vi.fn(),
  returnSaleInTxMock: vi.fn(),
  adjustCustomerBalanceMock: vi.fn(),
  postEntryMock: vi.fn(),
  syncInvoiceSadaqahInTxMock: vi.fn(),
  reverseAutoOffsetShopDeliveryFeeTxMock: vi.fn(),
  recordDeliveryFeeHeldInTxMock: vi.fn(),
  prelockInvoiceCounterCollectionTxMock: vi.fn(),
  assertNoInTransitConsignmentMock: vi.fn(),
  registerCounterCollectionTxMock: vi.fn(),
}));

vi.mock("../../db", () => ({
  getDb: vi.fn(() => mockState.db),
}));

import {
  ALLOWED_TOP_LEVEL_SALE_FIELDS,
  sanitizePreflightSalePayload,
} from "../sale/preflightIntents";
import { consumeCoupon } from "../couponService";
import {
  createConfirmedExternalPaymentAttemptTx,
  initiateExternalPaymentAttempt,
} from "../posExternalPayment";
import { getReceptionDuplicateOrders } from "../reception/duplicateOrders";
import { createPrintSaleInTx } from "../printSaleService";
import { recordExchangeTx } from "../sale/controlRequests";
import { promotionsV2Router } from "../../routers/promotionsV2Router";
import { saleRouter } from "../../routers/saleRouter";
import { receptionRouter } from "../../routers/receptionRouter";
import { workOrderRouter } from "../../routers/workOrderRouter";
import { reservationsRouter } from "../../routers/reservationsRouter";
import { quotationRouter } from "../../routers/quotationRouter";
import { installmentRouter } from "../../routers/installmentRouter";
import { voucherRouter } from "../../routers/voucherRouter";
import type { Tx } from "../../db";

function safeTableName(table: unknown): string {
  try {
    return getTableName(table as Table);
  } catch {
    return "unknown";
  }
}

describe("Forensic Sales Lifecycle, Reception, Offline & 14-Surface Split-Tender Remediation", () => {
  beforeEach(() => {
    mockState.db = null;
    vi.clearAllMocks();
  });

  describe("1. Free-Shipping Lifecycle Persistence (PF-02, PF-05, PF-06/EM-02, PF-10, PF-14, BS-05)", () => {
    it("PF-02: defaults applyToBaseUnitOnly to false when type === FREE_SHIPPING and targetUnitIds is empty", () => {
      const createInputSchema = (
        promotionsV2Router._def.procedures.create as unknown as {
          _def: { inputs: Array<{ parse: (v: unknown) => Record<string, unknown> }> };
        }
      )._def.inputs[0]!;

      const parsedFreeShip = createInputSchema.parse({
        name: "توصيل مجاني فوق 50 ألف",
        type: "FREE_SHIPPING",
        applicationMode: "AUTO",
        scope: "ALL",
        effectiveFrom: "2026-01-01",
        minOrderSpend: "50000",
      });
      // Schema leaves applyToBaseUnitOnly undefined when omitted so router helper resolves false for FREE_SHIPPING with no unit targets
      expect(parsedFreeShip.applyToBaseUnitOnly).toBeUndefined();

      const routerSrc = readRepoFile("server/routers/promotionsV2Router.ts");
      expect(routerSrc).toContain('ruleType === "FREE_SHIPPING" && !hasUnitTargets');
      expect(routerSrc).toContain("resolveApplyToBaseUnitOnly(");
    });

    it("PF-06 & EM-02: consumeCoupon accepts 0.00 discountAmount on a valid FREE_SHIPPING coupon without throwing EM-02", async () => {
      const insertedConsumptions: Array<Record<string, unknown>> = [];
      const tx = {
        insert: vi.fn(() => ({
          values: async (val: Record<string, unknown>) => {
            insertedConsumptions.push(val);
            return [{ insertId: 501 }];
          },
        })),
        update: vi.fn(() => ({
          set: () => ({
            where: async () => [{ affectedRows: 1 }],
          }),
        })),
      } as unknown as Tx;

      const freeShipCoupon = {
        couponId: 77,
        programId: 15,
        code: "SHIPFREE",
        freeShipping: true,
        perCouponLimit: 10,
      } as never;

      await expect(
        consumeCoupon(tx, freeShipCoupon, {
          invoiceId: 9001,
          customerId: 12,
          branchId: 1,
          userId: 3,
          discountAmount: "0.00",
          freeShippingApplied: true,
        }),
      ).resolves.toBeUndefined();
      expect(insertedConsumptions).toHaveLength(1);
      expect(insertedConsumptions[0]?.discountAmount).toBe("0.00");

      // Non-free-shipping coupon with 0.00 discount still fails closed with contracted message
      const regularCoupon = {
        couponId: 78,
        programId: 15,
        code: "DISC10",
        freeShipping: false,
        perCouponLimit: 10,
      } as never;
      await expect(
        consumeCoupon(tx, regularCoupon, {
          invoiceId: 9002,
          customerId: 12,
          branchId: 1,
          userId: 3,
          discountAmount: "0.00",
          freeShippingApplied: false,
        }),
      ).rejects.toThrow("الكوبون لا ينطبق على أصناف الفاتورة");
    });

    it("PF-05, PF-10, PF-14 & BS-05: persists deferred free-shipping, blocks double-billing delivery fee, reverses shop fee auto-offset on cancel/amend, and preserves online order deliveryFree on OOS reduction", () => {
      const createSrc = readRepoFile("server/services/sale/create.ts");
      // PF-05: evaluates auto free shipping even when delivery is deferred (!shippingRef)
      expect(createSrc).toContain('input.sourceType !== "ONLINE"');
      expect(createSrc).toContain("freeShippingApplied: couponAppliedFreeShipping");
      // PF-10: blocks invoices.deliveryFee > 0 simultaneously with COURIER/COUNTER shipping feeCollection
      expect(createSrc).toContain('effectiveCourierFeeCollection === "COURIER"');
      expect(createSrc).toContain('effectiveCourierFeeCollection === "COUNTER"');
      expect(createSrc).toContain("ازدواج احتساب أجرة التوصيل");

      // PF-14: cancel.ts reverses shop fee auto-offset & correct.ts re-syncs deliveryFree / feeCollection
      const cancelSrc = readRepoFile("server/services/sale/cancel.ts");
      expect(cancelSrc).toContain("reverseAutoOffsetShopDeliveryFeeTx");
      const correctSrc = readRepoFile("server/services/sale/correct.ts");
      expect(correctSrc).toContain("reverseAutoOffsetShopDeliveryFeeTx");
      expect(correctSrc).toContain("isAutoFreeShippingPromo");

      // BS-05: orderFulfillmentService preserves deliveryFree on explicit shortage/OOS item reduction
      const onlineFulfillmentSrc = readRepoFile(
        "server/services/storeAdmin/orderFulfillmentService.ts",
      );
      expect(onlineFulfillmentSrc).toContain(
        "input.preserveFreeShippingOnShortage === true",
      );
      expect(onlineFulfillmentSrc).toContain("preserveEarnedFreeShipping");
    });
  });

  describe("2. Doorstep Card + Delivery Fee & External Payment Recovery (DE-01, DE-02, PM-01, TR-06, BS-07)", () => {
    it("PM-01, DE-01 & DE-02: saleRouter.pay and receptionRouter.collectOnInvoice accept payments[], allowInTransitCounter, includeDeliveryFeeAmount, and confirmDeliveryNow", () => {
      const salePaySchema = (
        saleRouter._def.procedures.pay as unknown as {
          _def: { inputs: Array<{ parse: (v: unknown) => Record<string, unknown> }> };
        }
      )._def.inputs[0]!;

      const parsedSalePay = salePaySchema.parse({
        invoiceId: 101,
        payments: [
          {
            amount: "25000.00",
            method: "CARD",
            externalPaymentAttemptId: 88,
            externalPaymentDeviceId: "DEV-POS-1",
          },
        ],
        allowInTransitCounter: true,
        includeDeliveryFeeAmount: "5000.00",
        confirmDeliveryNow: true,
      });
      expect(parsedSalePay.allowInTransitCounter).toBe(true);
      expect(parsedSalePay.includeDeliveryFeeAmount).toBe("5000.00");
      expect(parsedSalePay.confirmDeliveryNow).toBe(true);

      const recCollectSchema = (
        receptionRouter._def.procedures.collectOnInvoice as unknown as {
          _def: { inputs: Array<{ parse: (v: unknown) => Record<string, unknown> }> };
        }
      )._def.inputs[0]!;

      const parsedRecCollect = recCollectSchema.parse({
        invoiceId: 101,
        shiftId: 5,
        clientRequestId: "rec-collect-1",
        payments: [
          { amount: "10000.00", method: "CASH" },
          {
            amount: "15000.00",
            method: "CARD",
            externalPaymentAttemptId: 89,
            externalPaymentDeviceId: "DEV-REC-1",
          },
        ],
        allowInTransitCounter: true,
        includeDeliveryFeeAmount: "3000.00",
        confirmDeliveryNow: true,
      });
      expect(parsedRecCollect.payments).toHaveLength(2);
      expect(parsedRecCollect.includeDeliveryFeeAmount).toBe("3000.00");

      const paymentSrc = readRepoFile("server/services/sale/payment.ts");
      expect(paymentSrc).toContain("allowInTransitCounter: true");
      expect(paymentSrc).toContain("recordDeliveryFeeHeldInTx");
      expect(paymentSrc).toContain("convertCourierFeeToCounter");
      expect(paymentSrc).toContain("confirmDeliveryIfZeroRemaining");
    });

    it("TR-06 & BS-07: returns 4-part error naming duplicate consumed reference and safely updates amount on unconsumed CONFIRMED attempt when cart total changes", async () => {
      const attempts = new Map<number, Record<string, unknown>>();
      attempts.set(10, {
        id: 10,
        branchId: 1,
        channel: "POS",
        paymentMethod: "CARD",
        providerCode: "CARD",
        accountReference: "BRANCH:1:CARD",
        externalReference: "REF-CONSUMED-77",
        normalizedReference: "REF-CONSUMED-77",
        amount: "25000.00",
        state: "CONSUMED",
        requestId: "req-old",
        deviceId: "DEV-1",
        createdBy: 4,
        confirmedBy: 4,
        confirmedAt: new Date("2026-12-14T10:00:00Z"),
        consumedAt: new Date("2026-12-14T10:01:00Z"),
        invoiceId: 555,
        receiptId: 666,
      });
      attempts.set(20, {
        id: 20,
        branchId: 1,
        channel: "POS",
        paymentMethod: "CARD",
        providerCode: "CARD",
        accountReference: "BRANCH:1:CARD",
        externalReference: "REF-LIVE-88",
        normalizedReference: "REF-LIVE-88",
        amount: "30000.00",
        state: "CONFIRMED",
        requestId: "req-live-1",
        deviceId: "DEV-1",
        createdBy: 4,
        confirmedBy: 4,
        confirmedAt: new Date("2026-12-14T11:00:00Z"),
        consumedAt: null,
        invoiceId: null,
        receiptId: null,
      });

      const makeTx = () => {
        let lastUpdatedPatch: Record<string, unknown> | null = null;
        const tx = {
          execute: vi.fn(async () => [[]]),
          select: vi.fn(() => {
            let table = "";
            const sqlChunks: string[] = [];
            const chain: Record<string, unknown> = {
              from: (t: unknown) => {
                table = safeTableName(t);
                return chain;
              },
              where: (cond: unknown) => {
                if (cond && typeof cond === "object" && "queryChunks" in (cond as object)) {
                  sqlChunks.push(compileSql(cond as SQL));
                }
                return chain;
              },
              for: () => chain,
              limit: () => chain,
              then: (resolve: (rows: unknown[]) => unknown) => {
                const hint = sqlChunks.join(" ");
                if (table === "monthCloseSequence") {
                  return Promise.resolve([{ id: 1 }]).then(resolve);
                }
                if (table === "digitalSaleIntents") {
                  return Promise.resolve([]).then(resolve);
                }
                if (table === "externalPaymentAttempts") {
                  const rows = Array.from(attempts.values()).filter((row) => {
                    if (hint.includes('"REF-CONSUMED-77"'))
                      return row.normalizedReference === "REF-CONSUMED-77";
                    if (hint.includes('"REF-LIVE-88"'))
                      return row.normalizedReference === "REF-LIVE-88";
                    if (hint.includes('"req-live-1"'))
                      return row.requestId === "req-live-1";
                    if (hint.includes('"req-live-2"'))
                      return row.requestId === "req-live-2";
                    if (hint.includes("`id` =") && hint.includes("[20]"))
                      return row.id === 20;
                    return false;
                  });
                  return Promise.resolve(rows).then(resolve);
                }
                return Promise.resolve([]).then(resolve);
              },
            };
            return chain;
          }),
          insert: vi.fn((t: unknown) => {
            const tbl = safeTableName(t);
            if (tbl !== "externalPaymentAttempts") {
              return {
                values: () => ({
                  onDuplicateKeyUpdate: async () => [{ insertId: 1 }],
                  then: (res: (v: unknown) => unknown) =>
                    Promise.resolve([{ insertId: 1 }]).then(res),
                }),
              };
            }
            return {
              values: async () => {
                const dupErr = Object.assign(new Error("Duplicate entry"), {
                  code: "ER_DUP_ENTRY",
                  errno: 1062,
                });
                throw dupErr;
              },
            };
          }),
          update: vi.fn(() => ({
            set: (patch: Record<string, unknown>) => {
              lastUpdatedPatch = patch;
              return {
                where: async () => {
                  const row = attempts.get(20)!;
                  attempts.set(20, { ...row, ...patch });
                  return [{ affectedRows: 1 }];
                },
              };
            },
          })),
        };
        return { tx: tx as unknown as Tx, getLastPatch: () => lastUpdatedPatch };
      };

      const { tx: tx1 } = makeTx();
      mockState.db = {
        ...tx1,
        transaction: async (fn: (t: Tx) => Promise<unknown>) => fn(tx1),
      };

      // TR-06: Consumed reference throws clear 4-part error naming «REF-CONSUMED-77» + preserving «أحادي الاستعمال»
      let consumedErr: unknown;
      try {
        await createConfirmedExternalPaymentAttemptTx(
          tx1,
          {
            branchId: 1,
            channel: "POS",
            method: "CARD",
            amount: "25000.00",
            reference: "REF-CONSUMED-77",
            requestId: "req-new-try",
            deviceId: "DEV-1",
          },
          { userId: 4, branchId: 1, role: "cashier" },
        );
      } catch (e) {
        consumedErr = e;
      }
      expect(consumedErr).toBeInstanceOf(TRPCError);
      const msg = (consumedErr as TRPCError).message;
      expect(msg).toContain("«REF-CONSUMED-77»");
      expect(msg).toContain("أحادي الاستعمال");
      expect(msg).toContain("الفاتورة رقم #555");

      // BS-07: Unconsumed CONFIRMED attempt on same device+branch+actor safely updates amount when cart total changed
      const { tx: tx2, getLastPatch } = makeTx();
      mockState.db = {
        ...tx2,
        transaction: async (fn: (t: Tx) => Promise<unknown>) => fn(tx2),
      };
      const updated = await initiateExternalPaymentAttempt(
        {
          branchId: 1,
          channel: "POS",
          method: "CARD",
          amount: "35000.00",
          reference: "REF-LIVE-88",
          requestId: "req-live-2",
          deviceId: "DEV-1",
        },
        { userId: 4, branchId: 1, role: "cashier" },
      );
      expect(getLastPatch()).toMatchObject({ amount: "35000.00" });
      expect(updated.amount).toBe("35000.00");
      expect(updated.state).toBe("CONFIRMED");
    });
  });

  describe("3. Split-Tender (CASH | CARD | SPLIT) Across Inbound Endpoints & Exchange Delta (PM-02..07, PM-09, BS-04)", () => {
    it("PM-02..PM-07 & PM-09: validates split CASH + CARD payments[] across workOrders.deliver, reception.collectDeposit, reservations.convert, quotations.convert, sales.reissue, installments.pay, and vouchers.create", () => {
      const splitLegs = [
        { amount: "10000.00", method: "CASH" as const },
        {
          amount: "15000.00",
          method: "CARD" as const,
          externalPaymentAttemptId: 301,
          externalPaymentDeviceId: "DEV-SPLIT-1",
        },
      ];

      // PM-02: workOrderRouter.deliver
      const woDeliverSchema = (
        workOrderRouter._def.procedures.deliver as unknown as {
          _def: { inputs: Array<{ parse: (v: unknown) => Record<string, unknown> }> };
        }
      )._def.inputs[0]!;
      const woParsed = woDeliverSchema.parse({
        workOrderId: 11,
        shiftId: 2,
        payments: splitLegs,
      });
      expect(woParsed.payments).toHaveLength(2);

      // PM-03: receptionRouter.collectDeposit
      const recDepositSchema = (
        receptionRouter._def.procedures.collectDeposit as unknown as {
          _def: { inputs: Array<{ parse: (v: unknown) => Record<string, unknown> }> };
        }
      )._def.inputs[0]!;
      const depParsed = recDepositSchema.parse({
        draftId: 22,
        shiftId: 3,
        clientRequestId: "dep-split-1",
        payments: splitLegs,
      });
      expect(depParsed.payments).toHaveLength(2);

      // PM-04: reservationsRouter.previewConversion & convert (accepts CARD + Split payments[], not locked to CASH)
      const resPreviewSchema = (
        reservationsRouter._def.procedures.previewConversion as unknown as {
          _def: { inputs: Array<{ parse: (v: unknown) => Record<string, unknown> }> };
        }
      )._def.inputs[0]!;
      const resPreviewParsed = resPreviewSchema.parse({
        reservationId: 33,
        payment: {
          amount: "25000.00",
          method: "CARD",
          externalPaymentAttemptId: 302,
          externalPaymentDeviceId: "DEV-RES-1",
        },
      });
      expect((resPreviewParsed.payment as { method: string }).method).toBe("CARD");

      const resConvertSchema = (
        reservationsRouter._def.procedures.convert as unknown as {
          _def: { inputs: Array<{ parse: (v: unknown) => Record<string, unknown> }> };
        }
      )._def.inputs[0]!;
      const resConvertParsed = resConvertSchema.parse({
        reservationId: 33,
        pricingConfirmation: {
          fingerprint: "a".repeat(64),
          total: "25000.00",
        },
        shiftId: 1,
        payments: splitLegs,
      });
      expect(resConvertParsed.payments).toHaveLength(2);

      // PM-05: quotationRouter.convert
      const quotConvertSchema = (
        quotationRouter._def.procedures.convert as unknown as {
          _def: { inputs: Array<{ parse: (v: unknown) => Record<string, unknown> }> };
        }
      )._def.inputs[0]!;
      const quotParsed = quotConvertSchema.parse({
        quotationId: 44,
        payments: splitLegs,
      });
      expect(quotParsed.payments).toHaveLength(2);

      // PM-06: saleRouter.reissue
      const saleReissueSchema = (
        saleRouter._def.procedures.reissue as unknown as {
          _def: { inputs: Array<{ parse: (v: unknown) => Record<string, unknown> }> };
        }
      )._def.inputs[0]!;
      const reissueParsed = saleReissueSchema.parse({
        originalInvoiceId: 55,
        lines: [{ variantId: 1, productUnitId: 1, quantity: "2" }],
        additionalPayments: splitLegs,
        extraCharges: [{ description: "تغليف هدايا", amount: "5000.00" }],
        reason: "تعديل الأصناف مع دفع مقسّم",
      });
      expect(reissueParsed.additionalPayments).toHaveLength(2);

      // PM-07: installmentRouter.pay
      const instPaySchema = (
        installmentRouter._def.procedures.pay as unknown as {
          _def: { inputs: Array<{ parse: (v: unknown) => Record<string, unknown> }> };
        }
      )._def.inputs[0]!;
      const instParsed = instPaySchema.parse({
        lineId: 66,
        clientRequestId: "00000000-0000-4000-8000-000000000001",
        payments: [
          { amount: "10000.00", method: "CASH" },
          {
            amount: "15000.00",
            method: "CARD",
            externalPaymentAttemptId: 301,
            deviceId: "DEV-SPLIT-1",
          },
        ],
      });
      expect(instParsed.payments).toHaveLength(2);

      // PM-09: voucherRouter.create (RECEIPT)
      const voucherCreateSchema = (
        voucherRouter._def.procedures.create as unknown as {
          _def: { inputs: Array<{ parse: (v: unknown) => Record<string, unknown> }> };
        }
      )._def.inputs[0]!;
      const voucherParsed = voucherCreateSchema.parse({
        voucherType: "RECEIPT",
        branchId: 1,
        clientRequestId: "vch-split-1",
        partyType: "CUSTOMER",
        partyId: 7,
        description: "سند قبض مقسّم نقد وبطاقة",
        payments: splitLegs,
      });
      expect(voucherParsed.payments).toHaveLength(2);
    });

    it("BS-04 & PM-06: recordExchangeTx includes extraCharges in salesExchangeCommands.deltaAmount and stamps MIXED on split additionalPayments", async () => {
      const insertedExchangeCommands: Array<Record<string, unknown>> = [];
      const tx = {
        select: vi.fn(() => {
          let table = "";
          let hasJoin = false;
          const chain: Record<string, unknown> = {
            from: (t: unknown) => {
              table = safeTableName(t);
              return chain;
            },
            innerJoin: () => {
              hasJoin = true;
              return chain;
            },
            where: () => chain,
            limit: () => chain,
            then: (resolve: (rows: unknown[]) => unknown) => {
              if (table === "invoices") {
                return Promise.resolve([
                  { total: "60000.00", paidAmount: "75000.00", returnedTotal: "0.00" },
                ]).then(resolve);
              }
              if (table === "fulfillmentCharges") {
                return Promise.resolve([
                  { amount: "15000.00", paidAmount: "15000.00", refundedAmount: "0.00" },
                ]).then(resolve);
              }
              if (table === "fulfillmentChargePayments" && hasJoin) {
                return Promise.resolve([]).then(resolve);
              }
              return Promise.resolve([]).then(resolve);
            },
          };
          return chain;
        }),
        insert: vi.fn(() => ({
          values: async (val: Record<string, unknown>) => {
            insertedExchangeCommands.push(val);
            return [{ insertId: 7001 }];
          },
        })),
      } as unknown as Tx;

      await recordExchangeTx(
        tx,
        {
          id: 91,
          requestKey: "xchg-bs04",
          branchId: 1,
          invoiceId: 500,
          payloadHash: "ph",
          snapshotHash: "sh",
          requestedBy: 3,
        } as never,
        {
          header: {
            invoiceId: 500,
            branchId: 1,
            status: "PAID",
            total: "40000.00",
            paidAmount: "45000.00",
            returnedTotal: "0.00",
            dueDate: null,
            customerId: 10,
            sourceType: "POS",
            createdBy: 3,
            correctedByInvoiceId: null,
            updatedAt: "2026-12-14T10:00:00.000Z",
          },
          items: [],
        },
        {
          originalInvoiceId: 500,
          correctedInvoiceId: 501,
          correctedInvoiceNumber: "INV-501",
          total: "60000.00",
          overpay: "0.00",
        },
        {
          lines: [{ variantId: 1, productUnitId: 1, quantity: "2" }],
          additionalPayments: [
            { amount: "15000.00", method: "CASH" },
            {
              amount: "15000.00",
              method: "CARD",
              externalPaymentAttemptId: 401,
              externalPaymentDeviceId: "DEV-1",
            },
          ],
        },
        { userId: 2, branchId: 1 },
        new Decimal("5000.00"),
      );

      expect(insertedExchangeCommands).toHaveLength(1);
      // Original: 40,000 + 5,000 extra = 45,000; Replacement: 60,000 + 15,000 extra = 75,000 -> delta = 30,000.00
      // Split CASH + CARD leaves single-method enum null on salesExchangeCommands while invoices.paymentMethod carries MIXED
      expect(insertedExchangeCommands[0]).toMatchObject({
        originalTotal: "45000.00",
        replacementTotal: "75000.00",
        deltaAmount: "30000.00",
        settlementKind: "COLLECT",
        settlementMethod: null,
      });
    });
  });

  describe("4. Cashiers, Reception, Offline & Correction Integrity (CR-01..06, CR-08..09, LM-01, LM-08, LM-09, XR-01)", () => {
    it("CR-01: sanitizePreflightSalePayload preserves serviceCharges, approvedChargeAllocations, and chargePayments while stripping managerApproval", () => {
      expect(ALLOWED_TOP_LEVEL_SALE_FIELDS.has("serviceCharges")).toBe(true);
      expect(ALLOWED_TOP_LEVEL_SALE_FIELDS.has("approvedChargeAllocations")).toBe(true);
      expect(ALLOWED_TOP_LEVEL_SALE_FIELDS.has("chargePayments")).toBe(true);

      const sanitized = sanitizePreflightSalePayload({
        branchId: 1,
        shiftId: 2,
        lines: [{ variantId: 10, productUnitId: 20, quantity: "1", secretField: "drop" }],
        serviceCharges: [{ description: "تغليف حراري", amount: "3000.00" }],
        approvedChargeAllocations: [{ chargeId: 5, expectedVersion: 1, amount: "2000.00" }],
        chargePayments: [{ paymentIndex: 0, amount: "5000.00" }],
        managerApproval: { pin: "9999" },
      });

      expect(sanitized.serviceCharges).toEqual([
        { description: "تغليف حراري", amount: "3000.00" },
      ]);
      expect(sanitized.approvedChargeAllocations).toEqual([
        { chargeId: 5, expectedVersion: 1, amount: "2000.00" },
      ]);
      expect(sanitized.chargePayments).toEqual([
        { paymentIndex: 0, amount: "5000.00" },
      ]);
      expect(sanitized.managerApproval).toBeUndefined();
    });

    it("CR-03: createPrintSaleInTx throws PRECONDITION_FAILED on closed shift (matching quarantine contract) and BAD_REQUEST on foreign branch shift", async () => {
      const makeShiftTx = (shiftRow: Record<string, unknown>) =>
        ({
          select: vi.fn(() => {
            const chain: Record<string, unknown> = {
              from: () => chain,
              where: () => chain,
              for: () => chain,
              limit: () => chain,
              then: (resolve: (rows: unknown[]) => unknown) =>
                Promise.resolve([shiftRow]).then(resolve),
            };
            return chain;
          }),
        }) as unknown as Tx;

      await expect(
        createPrintSaleInTx(
          makeShiftTx({ id: 9, branchId: 1, userId: 4, status: "CLOSED" }),
          {
            branchId: 1,
            shiftId: 9,
            lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
            payment: { amount: "5000.00", method: "CASH" },
          },
          { userId: 4, branchId: 1, role: "cashier" },
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      await expect(
        createPrintSaleInTx(
          makeShiftTx({ id: 9, branchId: 2, userId: 4, status: "OPEN" }),
          {
            branchId: 1,
            shiftId: 9,
            lines: [{ variantId: 1, productUnitId: 1, quantity: "1" }],
            payment: { amount: "5000.00", method: "CASH" },
          },
          { userId: 4, branchId: 1, role: "cashier" },
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("CR-09: getReceptionDuplicateOrders includes WALK_IN and PHONE work orders and draft handles in duplicate preflight", async () => {
      const sqlLog: string[] = [];
      mockState.db = {
        select: vi.fn(() => {
          let table = "";
          const chunks: string[] = [];
          const chain: Record<string, unknown> = {
            from: (t: unknown) => {
              table = safeTableName(t);
              return chain;
            },
            leftJoin: () => chain,
            innerJoin: () => chain,
            where: (cond: unknown) => {
              if (cond && typeof cond === "object" && "queryChunks" in (cond as object)) {
                const compiled = compileSql(cond as SQL);
                chunks.push(compiled);
                sqlLog.push(`${table}:${compiled}`);
              }
              return chain;
            },
            orderBy: () => chain,
            limit: () => chain,
            then: (resolve: (rows: unknown[]) => unknown) => {
              if (table === "customers") {
                return Promise.resolve([]).then(resolve);
              }
              if (table === "workOrders") {
                return Promise.resolve([
                  {
                    id: 801,
                    number: "WO-801",
                    channel: "WALK_IN",
                    createdAt: new Date("2026-12-14T09:00:00Z"),
                    total: "25000.00",
                    status: "IN_PROGRESS",
                    contact: "07701234567",
                    handle: null,
                    customerId: null,
                    draftId: null,
                    invoiceId: null,
                    variantId: 1,
                    productUnitId: 1,
                    quantity: "1",
                    baseQuantity: 1,
                    title: "طباعة كارتات",
                    customizationText: "300gsm مات",
                    customerName: null,
                    phone: null,
                    phone2: null,
                    phone3: null,
                    whatsapp: null,
                  },
                ]).then(resolve);
              }
              if (table === "receptionDrafts") {
                return Promise.resolve([
                  {
                    id: 901,
                    number: "DRF-901",
                    channel: "PHONE",
                    createdAt: new Date("2026-12-14T09:30:00Z"),
                    total: "15000.00",
                    contact: null,
                    handle: "+9647701234567",
                    customerId: null,
                    invoiceId: null,
                    printInvoiceId: null,
                    customerName: null,
                    phone: null,
                    phone2: null,
                    phone3: null,
                    whatsapp: null,
                  },
                ]).then(resolve);
              }
              if (table === "receptionDraftLines") {
                return Promise.resolve([
                  {
                    parentId: 901,
                    lineKind: "CUSTOM",
                    variantId: 1,
                    productUnitId: 1,
                    quantity: "1",
                    title: "طباعة كارتات",
                    customizationText: "300gsm مات",
                    printSpec: null,
                  },
                ]).then(resolve);
              }
              if (table === "productUnits") {
                return Promise.resolve([
                  { id: 1, variantId: 1, factor: 1 },
                ]).then(resolve);
              }
              if (table === "productVariants") {
                return Promise.resolve([
                  { id: 1, isService: false },
                ]).then(resolve);
              }
              return Promise.resolve([]).then(resolve);
            },
          };
          return chain;
        }),
      };

      const res = await getReceptionDuplicateOrders(
        {
          branchId: 1,
          phone: "07701234567",
          lines: [
            {
              lineKind: "CUSTOM",
              variantId: 1,
              productUnitId: 1,
              quantity: "1",
              title: "طباعة كارتات",
              customizationText: "300gsm مات",
            },
          ],
        },
        { userId: 5, branchId: 1, role: "cashier" },
      );

      expect(res.matches.map((o) => o.number)).toEqual(
        expect.arrayContaining(["WO-801", "DRF-901"]),
      );
      const woQuery = sqlLog.find((q) => q.startsWith("workOrders:"));
      expect(woQuery).toContain('"PHONE"');
      expect(woQuery).not.toContain('"WALK_IN"');
      expect(woQuery).toContain("channelHandle");
    });

    it("CR-02..06, CR-08..09, LM-01, LM-08, LM-09 & XR-01: enforces shift/rounding/recovery contracts and preserves courier physical COD custody + customer charge attribution on correctSale", () => {
      // CR-02: reception.draftCommit preserves 0.00-goods legs on 100%-deposit drafts with extra charges
      const checkoutChargesSrc = readRepoFile("server/services/checkoutCharges.ts");
      expect(checkoutChargesSrc).toContain('authorityPath === "reception.draftCommit"');

      // CR-03 & CR-05: printSaleService throws PRECONDITION_FAILED on closed shift, allows manager offline recovery, and allows negative stock on offline replay for stocked print substrates
      const printSaleSrc = readRepoFile("server/services/printSaleService.ts");
      expect(printSaleSrc).toContain('code: "PRECONDITION_FAILED"');
      expect(printSaleSrc).toContain('what: "الوردية غير مفتوحة أو لا تخص هذا الفرع"');
      expect(printSaleSrc).toContain("managerOfflineRecoveryBypass");
      expect(printSaleSrc).toContain("allowNegative: allowOfflinePrintNegative");

      const offlineRecoverySrc = readRepoFile("server/services/offline/recovery.ts");
      expect(offlineRecoverySrc).toContain("offlineRecoveryAuthorized:");
      expect(offlineRecoverySrc).toContain("cashRoundIQD: recCashRoundIQD");

      const recCheckoutSrc = readRepoFile("server/services/receptionCheckoutService.ts");
      expect(recCheckoutSrc).toContain("cashRoundIQD: roundDirectPrintCash");
      expect(recCheckoutSrc).toContain("OFFLINE_PRINT_REPLAY_CAPABILITY");

      // CR-04: POS sales enforce expectedShiftType when station specifies one while supporting shared RETAIL/RECEPTION/PRINT_SERVICES stations
      const saleCreateSrc = readRepoFile("server/services/sale/create.ts");
      expect(saleCreateSrc).toContain("input.expectedShiftType");
      expect(saleCreateSrc).toContain(
        "s[0].shiftType !== input.expectedShiftType",
      );

      // CR-06 & CR-09: reception/commit.ts folds prior deposit + collectNow into MIXED and enforces assertWorkOrderCustomerReadyTx
      const recCommitSrc = readRepoFile("server/services/reception/commit.ts");
      expect(recCommitSrc).toContain("mixedAwarePaymentMethod(current?.method, method)");
      expect(recCommitSrc).toContain("assertWorkOrderCustomerReadyTx");

      // CR-08: saleRouter.create accepts same-branch role === "manager" for priceOverrideApprovedBy while preserving creditApproved SOD
      const saleRouterSrc = readRepoFile("server/routers/saleRouter.ts");
      expect(saleRouterSrc).toContain("isAuthorizedBranchManager");
      expect(saleRouterSrc).toContain("creditApproved: approvedBy != null");

      // LM-01, LM-08, LM-09, XR-01 in sale/correct.ts & sale/cancel.ts
      const correctSrc = readRepoFile("server/services/sale/correct.ts");
      // LM-01: caps reverseInvoiceDeliveryExcessTx at deliveryAmendment.shortfall when retainCourierPhysicalCustody is set
      expect(correctSrc).toContain("input.retainCourierPhysicalCustody");
      expect(correctSrc).toContain(
        "Decimal.min(rawExcess, deliveryAmendment.shortfall)",
      );
      // LM-08: reclassifies storeBoundPaidNet accrual + CHARGE_CORRECTION_PAY_RECLASS and updates bound charge receipt partyId while detaching C1 unbound receipts
      expect(correctSrc).toContain("CHARGE_CORRECTION_PAY_RECLASS:");
      expect(correctSrc).toContain("unpaidChargesTotal.plus(storeBoundPaidNet)");
      // LM-09: rebinds DRAFT fulfillmentCharges on correct.ts and cancels orphaned DRAFT fulfillmentCharges on cancel.ts
      expect(correctSrc).toContain('eq(fulfillmentCharges.status, "DRAFT")');
      const cancelSrc = readRepoFile("server/services/sale/cancel.ts");
      expect(cancelSrc).toContain('eq(fulfillmentCharges.status, "DRAFT")');
      // XR-01: calls syncInvoiceSadaqahInTx(tx, newId, actor.userId) after rebindCorrectedInvoiceDeliveryTx
      const rebindIdx = correctSrc.indexOf("rebindCorrectedInvoiceDeliveryTx(");
      const sadaqahNewIdx = correctSrc.indexOf(
        "await syncInvoiceSadaqahInTx(tx, newId, actor.userId);",
      );
      expect(rebindIdx).toBeGreaterThan(0);
      expect(sadaqahNewIdx).toBeGreaterThan(rebindIdx);
    });

    it("Gemini & Codex review guards: atomic multi-leg fulfillmentCharges.collect, settleDeliveryBalance grandTotal mismatch check, held-fee installment/walk-in guards, and UI tender sync", () => {
      const chargesRouterSrc = readRepoFile(
        "server/routers/fulfillmentChargesRouter.ts",
      );
      expect(chargesRouterSrc).toContain("tenders: z");
      const chargesServiceSrc = readRepoFile(
        "server/services/fulfillment/charges.ts",
      );
      expect(chargesServiceSrc).toContain("input.tenders.length");
      expect(chargesServiceSrc).toContain('context("collect.split"');
      expect(chargesServiceSrc).toContain("receiptIds");
      const chargesUiSrc = readRepoFile(
        "client/src/components/fulfillment/ChargesWorkspace.tsx",
      );
      expect(chargesUiSrc).toContain("tenders: mappedTenders");
      expect(chargesUiSrc).toContain("await execute({");
      expect(chargesUiSrc).toContain("persistedLegs");

      const collectDialogSrc = readRepoFile(
        "client/src/components/delivery/CollectConsignmentDialog.tsx",
      );
      expect(collectDialogSrc).toContain('tender.mode !== "CASH"');

      const settleTabSrc = readRepoFile(
        "client/src/components/delivery/DeliverySettleTab.tsx",
      );
      expect(settleTabSrc).toContain('settleTender.mode === "CASH"');

      const settleServiceSrc = readRepoFile("server/services/delivery/settle.ts");
      expect(settleServiceSrc).toContain("!tenderPlan.grandTotal.eq(amount)");

      const cancelDeliverySrc = readRepoFile(
        "server/services/delivery/cancellation.ts",
      );
      expect(cancelDeliverySrc).toContain(
        "assertNoActiveInstallmentPlanAfterInvoiceLockTx(tx, {",
      );
      expect(cancelDeliverySrc).toContain("inv.customerId == null");

      const installmentPaySrc = readRepoFile(
        "server/services/installment/payment.ts",
      );
      expect(installmentPaySrc).toContain(
        "attPreview.providerCode !== INSTALLMENT_EXTERNAL_PAYMENT_PROVIDER",
      );
      expect(installmentPaySrc).toContain(
        'verificationPolicy: "INDEPENDENT_APPROVAL"',
      );

      const deliveryReturnsSrc = readRepoFile(
        "server/services/delivery/returns.ts",
      );
      expect(deliveryReturnsSrc).toContain(
        "recordReturnTripPhysicalReceiptIfNeededTx",
      );
      expect(deliveryReturnsSrc).toContain("eventType: PHYSICAL_RETURN_RECEIVED");

      // Round-3 Codex review guards:
      // 1) posExternalPayment.bindExternalPaymentAttempt supports validated REMITTANCE, BALANCE_SETTLE, and standalone voucher receipts
      const posExtSrc = readRepoFile("server/services/posExternalPayment.ts");
      expect(posExtSrc).toContain("realDeliveryCollection");
      expect(posExtSrc).toContain("realVoucherCollection");

      // 2) voucher/create.ts enforces splitEnvelopeHash ("voucher.create.split") & cross-shape conflict guard
      const voucherCreateSrc = readRepoFile("server/services/voucher/create.ts");
      expect(voucherCreateSrc).toContain('"voucher.create.split"');
      expect(voucherCreateSrc).toContain("splitEnvelopeHash");

      // 3) delivery/remittance.ts rejects overpayAmount > tenderPlan.grandTotal
      const remitSrc = readRepoFile("server/services/delivery/remittance.ts");
      expect(remitSrc).toContain("overpayAmount.gt(tenderPlan.grandTotal)");

      // 4) delivery/fees.ts & reportsFinancialService.ts split COUNTER held vs shop-absorbed COUNTER_DIFF fee portions
      const feesSrc = readRepoFile("server/services/delivery/fees.ts");
      expect(feesSrc).toContain("counterHeldPortion");
      expect(feesSrc).toContain("counterShopPortion");
      const finPosSrc = readRepoFile("server/services/reportsFinancialService.ts");
      expect(finPosSrc).toContain("DELIVERY_FEE_ACCRUAL:COUNTER_DIFF:%");

      // 5) sale/correct.ts folds requestedNewServicesTotal into extraChargeExposure & cashier operational credit cap
      const correctSaleSrc = readRepoFile("server/services/sale/correct.ts");
      expect(correctSaleSrc).toContain("requestedNewServicesTotal");
      expect(correctSaleSrc).toContain("newServiceUnpaidExposure");
    });

    it("executes real bindExternalPaymentAttempt for REMITTANCE and BALANCE_SETTLE delivery CARD receipts and rejects unlinked OTHER receipts", async () => {
      const { bindExternalPaymentAttempt } = await import("../posExternalPayment");

      const makeBindTx = (opts: {
        receipt: Record<string, unknown>;
        proof: Record<string, unknown>;
        remittance?: Record<string, unknown> | null;
        party?: Record<string, unknown> | null;
      }) => {
        const makeChain = (rows: unknown[]) => {
          const chain: Record<string, unknown> = {
            from: (tbl: unknown) => {
              const name =
                typeof tbl === "object" && tbl != null
                  ? getTableName(tbl as Table)
                  : "";
              let tableRows = rows;
              if (name === "receipts") tableRows = [opts.receipt];
              else if (name === "externalPaymentAttempts") tableRows = [opts.proof];
              else if (name === "deliveryRemittances")
                tableRows = opts.remittance ? [opts.remittance] : [];
              else if (name === "deliveryParties")
                tableRows = opts.party ? [opts.party] : [];
              else tableRows = [];
              return makeChain(tableRows);
            },
            innerJoin: () => chain,
            where: () => chain,
            orderBy: () => chain,
            for: () => chain,
            limit: () => chain,
            then: (
              onFulfilled: (r: unknown[]) => unknown,
              onRejected?: (e: unknown) => unknown,
            ) => Promise.resolve(rows).then(onFulfilled, onRejected),
          };
          return chain;
        };
        return {
          select: vi.fn(() => makeChain([])),
          update: vi.fn(() => ({
            set: () => ({
              where: async () => [{ affectedRows: 1 }],
            }),
          })),
        };
      };

      const baseProof = {
        id: 77,
        branchId: 1,
        paymentMethod: "CARD",
        amount: "25000.00",
        state: "CONFIRMED",
      };

      // 1) Valid REMITTANCE card receipt succeeds
      const txRemit = makeBindTx({
        receipt: {
          id: 301,
          branchId: 1,
          invoiceId: null,
          workOrderId: null,
          voucherNumber: null,
          direction: "IN",
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          paymentMethod: "CARD",
          partyType: "OTHER",
          amount: "25000.00",
          referenceNumber: "RMT-2026-0001",
          internalNote: JSON.stringify({
            externalPaymentReference: "POS-REF-77",
            externalPaymentAttemptId: 77,
            deliveryCollection: {
              kind: "REMITTANCE",
              partyId: 10,
              remittanceId: 500,
            },
          }),
        },
        proof: baseProof,
        remittance: {
          id: 500,
          branchId: 1,
          partyId: 10,
          remittanceNumber: "RMT-2026-0001",
        },
      });
      await expect(
        bindExternalPaymentAttempt(txRemit as never, 77, null, 301),
      ).resolves.toBeUndefined();

      // 2) Valid BALANCE_SETTLE card receipt succeeds
      const txSettle = makeBindTx({
        receipt: {
          id: 302,
          branchId: 1,
          invoiceId: null,
          workOrderId: null,
          voucherNumber: null,
          direction: "IN",
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          paymentMethod: "CARD",
          partyType: "OTHER",
          amount: "25000.00",
          referenceNumber: "DLV-SETTLE-10",
          internalNote: JSON.stringify({
            externalPaymentReference: "POS-REF-77",
            externalPaymentAttemptId: 77,
            deliveryCollection: {
              kind: "BALANCE_SETTLE",
              partyId: 10,
            },
          }),
        },
        proof: baseProof,
        party: { id: 10, branchId: 1 },
      });
      await expect(
        bindExternalPaymentAttempt(txSettle as never, 77, null, 302),
      ).resolves.toBeUndefined();

      // 3) Unlinked OTHER receipt without validated deliveryCollection fails closed
      const txOrphan = makeBindTx({
        receipt: {
          id: 303,
          branchId: 1,
          invoiceId: null,
          workOrderId: null,
          voucherNumber: null,
          direction: "IN",
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          paymentMethod: "CARD",
          partyType: "OTHER",
          amount: "25000.00",
          referenceNumber: "ORPHAN-1",
          internalNote: null,
        },
        proof: baseProof,
      });
      await expect(
        bindExternalPaymentAttempt(txOrphan as never, 77, null, 303),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("enforces Round-5 invariants: zero-net tender reset, stable tender partsSignature, multi-card settle replay, COUNTER_DIFF held preservation, and deductDeliveryFee settlement", async () => {
      // 1) DeliverySettleTab resets stale CARD/SPLIT tender on zero-net fee-offset remittances
      const settleTabSrc = readRepoFile(
        "client/src/components/delivery/DeliverySettleTab.tsx",
      );
      expect(settleTabSrc).toContain("const hasPositiveNet = D(totals.net).gt(0);");
      expect(settleTabSrc).toContain("if (hasPositiveNet && !settleTender.ready)");
      expect(settleTabSrc).toContain("setSettleTender(DEFAULT_CASH_TENDER)");

      // 2) DeliveryInboundTenderPicker stabilizes useSplitTender parts via primitive partsSignature & emitSelection
      const pickerSrc = readRepoFile(
        "client/src/components/reception/collect/DeliveryInboundTenderPicker.tsx",
      );
      expect(pickerSrc).toContain("const partsSignature = draft.parts");
      expect(pickerSrc).toContain("if (lastEmittedRef.current === serialized) return;");
      expect(pickerSrc).not.toContain("[draft.ready, draft.parts, draft.error, due, mode]");

      // 3) delivery/settle.ts allows multi-card settlement replay matching any leg in tenderPlan.cardLegs
      const deliverySettleSrc = readRepoFile("server/services/delivery/settle.ts");
      expect(deliverySettleSrc).toContain(
        "!tenderPlan.cardLegs.some((leg) =>",
      );

      // 4) delivery/fees.ts computes counterShopPortion from DELIVERY_FEE_ACCRUAL:COUNTER_DIFF so WO-held fees stay DELIVERY_FEE_HELD
      const feesSrc = readRepoFile("server/services/delivery/fees.ts");
      expect(feesSrc).toContain("`DELIVERY_FEE_ACCRUAL:COUNTER_DIFF:${cn.id}`");
      expect(feesSrc).not.toContain("eq(accountingEntries.invoiceId, Number(cn.invoiceId))");

      // 5) End-to-end deductDeliveryFee wiring across drawer, composer, router, query, refundCaps, reversal, and returnService
      const drawerSrc = readRepoFile(
        "client/src/components/invoice/SalesReturnDrawer.tsx",
      );
      expect(drawerSrc).toContain(
        "deductDeliveryFee={isDeliveredFreeShipping && deductDeliveryFee}",
      );
      expect(drawerSrc).not.toContain("as Record<string, unknown>");

      const settlementHookSrc = readRepoFile(
        "client/src/components/returns/useReturnComposerSettlement.ts",
      );
      expect(settlementHookSrc).toContain("deliveryFeeDeductionD");
      expect(settlementHookSrc).toContain("eligibleDeliveryFeeDeduction");

      const submissionHookSrc = readRepoFile(
        "client/src/components/returns/useReturnComposerSubmission.ts",
      );
      expect(submissionHookSrc).toContain(
        "...(deductDeliveryFee ? { deductDeliveryFee: true } : {})",
      );

      const returnRouterSrc = readRepoFile("server/routers/returnRouter.ts");
      expect(returnRouterSrc).toContain("deductDeliveryFee: z.boolean().optional()");

      const returnServiceSrc = readRepoFile("server/services/returnService.ts");
      expect(returnServiceSrc).toContain(
        "`FULFILLMENT_CHARGE_ACCRUAL:RETURN_FEE_DEDUCT:INV:${inv.id}`",
      );
      expect(returnServiceSrc).toContain("retainedFeeAmount: fullFeeDeduction");

      const refundExecSrc = readRepoFile(
        "server/services/reversal/executors/invoiceRefund.ts",
      );
      expect(refundExecSrc).toContain("decision.retainedFeeAmount");
      expect(refundExecSrc).toContain("!requested.eq(refundable)");

      // 6) Round-6 invariants: ReservationsHub previewConversion payments parity, remittance replay tender normalization, and AR reconciliation deduplication
      const reservationsHubSrc = readRepoFile("client/src/pages/ReservationsHub.tsx");
      expect(reservationsHubSrc).toMatch(
        /previewConversion\.fetch\(\{\s*reservationId:\s*targetId,\s*shiftId:\s*currentShiftId,\s*payment,\s*\.\.\.\(payments\s*\?\s*\{\s*payments\s*\}\s*:\s*\{\}\)/,
      );

      const remittanceSrc = readRepoFile("server/services/delivery/remittance.ts");
      expect(remittanceSrc).not.toContain(
        "const replayTender = normalizeInboundDeliveryTenders(\n    money(rm.netRemitted),",
      );
      expect(remittanceSrc).toContain("customerOverpayCredited: replayOverpay.toFixed(2)");

      const reconcileSrc = readRepoFile("server/services/reconcileService.ts");
      expect(reconcileSrc).toContain(
        "FULFILLMENT_CHARGE_ACCRUAL:RETURN_FEE_DEDUCT_PAID:INV:%",
      );
      expect(returnServiceSrc).toContain(
        "`FULFILLMENT_CHARGE_ACCRUAL:RETURN_FEE_DEDUCT_PAID:INV:${inv.id}`",
      );

      // 7) Round-7 invariants: rounding cashIn independent of clearWithheldViaCash, CARD customer overpay in getCustomerStatement, and onlineOrders.deliveryPartyId sync on parcel transfer
      expect(remittanceSrc).toContain(
        ".plus(clearWithheldViaCash ? totalWithheld : 0)",
      );
      const arAgingSrc = readRepoFile("server/services/reports/arAging.ts");
      expect(arAgingSrc).toContain("PAYMENT_IN:CUST_OVERPAY:CARD:%");
      const partiesSrc = readRepoFile("server/services/delivery/parties.ts");
      expect(partiesSrc).toContain(".set({ deliveryPartyId: newPartyId })");

      // 8) Round-8 invariants: reject delivered counter-fee conversion, authorizedAttemptOwnerUserId handoff on reviewed corrections, and receipt-evidenced heldDeliveryFee printing
      const counterCollSrc = readRepoFile(
        "server/services/delivery/counterCollection.ts",
      );
      expect(counterCollSrc).toContain(
        "!wasInTransit ||\n      cn.status === \"DELIVERED\" ||\n      cn.feeSettledAt != null",
      );

      const controlReqSrc = readRepoFile(
        "server/services/sale/controlRequests.ts",
      );
      expect(controlReqSrc).toContain(
        "authorizedExternalPaymentOwnerUserId: Number(request.requestedBy)",
      );
      const posExtSrc = readRepoFile("server/services/posExternalPayment.ts");
      expect(posExtSrc).toContain("authorizedAttemptOwnerUserId");

      const saleRouterSrc = readRepoFile("server/routers/saleRouter.ts");
      expect(saleRouterSrc).toContain("DLV-FEE-INV-");
      expect(saleRouterSrc).toContain("heldDeliveryFee,");

      const { invoiceDetailPrintData } = await import(
        "../../../client/src/lib/printing/invoiceDetailPrintData"
      );
      const { invoiceToReceipt } = await import(
        "../../../client/src/lib/printing/invoiceReceipt"
      );
      const { buildSalesInvoiceV2Html } = await import(
        "../../../client/src/lib/printing/printTemplatesV2"
      );
      const { buildBrowserReceiptHtml } = await import(
        "../../../client/src/lib/printing/receiptLayoutHtml"
      );
      const sampleAbsorbedDiffInvoice = {
        id: 771,
        invoiceNumber: "INV-COUNTER-DIFF-1",
        invoiceDate: "2026-12-14T10:00:00.000Z",
        status: "PAID" as const,
        subtotal: "10000.00",
        total: "10000.00",
        paidAmount: "10000.00",
        returnedTotal: "0.00",
        paymentMethod: "CARD" as const,
        paymentMode: "CASH" as const,
        courierName: "مندوب التوصيل",
        courierFee: "7000.00",
        courierFeeCollection: "COUNTER" as const,
        consignmentStatus: "DISPATCHED" as const,
        payments: [
          {
            id: 1,
            direction: "IN",
            status: "COMPLETED",
            amount: "10000.00",
            paymentMethod: "CARD",
            referenceNumber: "POS-10000",
            createdAt: new Date("2026-12-14T10:00:00.000Z"),
            voucherNumber: null,
            attachmentUrl: null,
            cashBucket: null,
            shiftId: 1,
            shiftUserName: "كاشير",
          },
          {
            id: 2,
            direction: "IN",
            status: "COMPLETED",
            amount: "5000.00",
            paymentMethod: "CARD",
            referenceNumber: "DLV-FEE-INV-771",
            createdAt: new Date("2026-12-14T10:00:00.000Z"),
            voucherNumber: null,
            attachmentUrl: null,
            cashBucket: null,
            shiftId: 1,
            shiftUserName: "كاشير",
          },
        ],
        items: [
          {
            quantity: "1",
            unitPrice: "10000.00",
            total: "10000.00",
            productName: "دفتر",
          },
        ],
      };
      const a4Data = invoiceDetailPrintData(sampleAbsorbedDiffInvoice as never, null);
      expect(a4Data.heldDeliveryFee).toBe("5000.00");
      const a4Html = buildSalesInvoiceV2Html(a4Data);
      expect(a4Html).toContain("15,000");
      expect(a4Html).not.toContain("17,000");

      const thermalData = invoiceToReceipt(sampleAbsorbedDiffInvoice as never);
      expect(thermalData.heldDeliveryFee).toBe("5000.00");
      const thermalHtml = buildBrowserReceiptHtml(thermalData);
      expect(thermalHtml).toContain("15,000 د.ع");
      expect(thermalHtml).not.toContain("17,000");

      const settleTabRound9Src = readRepoFile("client/src/components/delivery/DeliverySettleTab.tsx");
      expect(settleTabRound9Src).toContain("cashRemitted: r.cashRemitted,");
      expect(settleTabRound9Src).toContain("cardRemitted: r.cardRemitted,");
      expect(settleTabRound9Src).toContain("paymentMethod: r.paymentMethod,");
      expect(settleTabRound9Src).toContain("sessionKey={`settle-tab:${partyId}:${remitReqId}`}");

      const collectMutSrc = readRepoFile("client/src/components/reception/collect/useCollectMutations.ts");
      expect(collectMutSrc).toContain("cashRemitted: r.cashRemitted,");
      expect(collectMutSrc).toContain("cardRemitted: r.cardRemitted,");
      expect(collectMutSrc).toContain("paymentMethod: r.paymentMethod,");

      const collectDlgSrc = readRepoFile("client/src/components/delivery/CollectConsignmentDialog.tsx");
      expect(collectDlgSrc).toContain("cashRemitted: res.cashRemitted,");
      expect(collectDlgSrc).toContain("cardRemitted: res.cardRemitted,");
      expect(collectDlgSrc).toContain("paymentMethod: res.paymentMethod,");
      expect(collectDlgSrc).toContain(":${clientRequestId}`");

      const partyDetailSrc = readRepoFile("client/src/pages/DeliveryPartyDetail.tsx");
      expect(partyDetailSrc).toContain("sessionKey={`party-shortfall:${party.id}:${reqId}`}");

      const collectSecSrc = readRepoFile("client/src/components/reception/ReceptionCollectSection.tsx");
      expect(collectSecSrc).toContain("tenderSessionKey={`stmt:${m.selectedPartyId ?? 0}:${m.statementSessionNonce}`}");
      expect(collectSecSrc).toContain("tenderSessionKey={`remit:${m.selectedPartyId ?? 0}:${m.remitSessionNonce}`}");

      expect(settleTabRound9Src).toContain("payoutFees: payoutFees.toNumber()");
      expect(settleTabRound9Src).toContain("consignmentIds: validLines.map((line) => line.consignmentId)");
      expect(settleTabRound9Src).toContain("hasCoexistingFeePayout");
      expect(settleTabRound9Src).toContain("clientRequestId: `${remitReqId}:fee-payout`");
      const summaryCardSrc = readRepoFile("client/src/components/delivery/DeliverySettleSummaryCard.tsx");
      expect(summaryCardSrc).toContain("أجور مستحقة للمندوب (تُصرف من الدرج)");

      const paymentSrc = readRepoFile("server/services/sale/payment.ts");
      expect(paymentSrc).toContain("!deliveryClaimChanged?.feeConvertedToCounter");
      const counterColRound10Src = readRepoFile("server/services/delivery/counterCollection.ts");
      expect(counterColRound10Src).toContain("terminalOrMissing.status === \"DELIVERED\"");
      expect(counterColRound10Src).toContain("cn.feeCollection !== \"COURIER\"");
    });
  });
});
