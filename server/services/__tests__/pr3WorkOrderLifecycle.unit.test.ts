import { describe, expect, it } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import {
  WORK_ORDER_CONTROL_TYPES,
  workOrderControlDeniedMessage,
} from "@shared/workOrderControlAuthority";
import {
  WORK_ORDER_EVENT_LABEL,
  WORK_ORDER_EVENT_TYPES,
} from "@shared/workOrderEventType";
import {
  ALL_POSTING_PROFILES,
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { customerEntryArNetExprSql } from "../customerReceiptSettlement";
import { requireWorkOrderBaseSnapshot } from "../workOrder/baseInventorySnapshot";
import { money } from "../money";

const mysqlDialect = new MySqlDialect();

describe("PR #3: Work Orders Full Lifecycle & Accounting Contracts", () => {
  it("registers REOPEN_STATUS in workOrderControlAuthority with clear Arabic denial message", () => {
    expect(WORK_ORDER_CONTROL_TYPES).toContain("REOPEN_STATUS");
    const msg = workOrderControlDeniedMessage("REOPEN_STATUS");
    expect(msg.length).toBeGreaterThan(10);
  });

  it("registers all new Work Order lifecycle event types with Arabic labels", () => {
    const expected = [
      "STATUS_REOPENED",
      "DEPOSIT_ADDED",
      "DEPOSIT_REFUNDED",
      "CUSTOMER_REASSIGNED",
      "DELIVERY_RECLASSIFIED",
      "CHECKOUT_CHARGES_LINKED",
    ] as const;
    for (const ev of expected) {
      expect(WORK_ORDER_EVENT_TYPES).toContain(ev);
      expect(WORK_ORDER_EVENT_LABEL[ev]).toBeTruthy();
    }
  });

  it("validates balanced posting intents for ADJUST_WO_CUSTOMER_REASSIGN and ADJUST_WO_REISSUE_DEPOSIT_CARRYOVER", () => {
    expect(ALL_POSTING_PROFILES).toContain("ADJUST_WO_CUSTOMER_REASSIGN");
    expect(ALL_POSTING_PROFILES).toContain("ADJUST_WO_REISSUE_DEPOSIT_CARRYOVER");

    const amt = money("25000.00");
    const reassignIntent = createPostingIntent(
      "ADJUST_WO_CUSTOMER_REASSIGN",
      "ADJUST",
      [debitLine("OTHER_LIABILITY", amt), creditLine("OTHER_LIABILITY", amt)],
      { roleDebits: { OTHER_LIABILITY: amt }, roleCredits: { OTHER_LIABILITY: amt } },
    );
    expect(reassignIntent.profile).toBe("ADJUST_WO_CUSTOMER_REASSIGN");

    const carryoverIntent = createPostingIntent(
      "ADJUST_WO_REISSUE_DEPOSIT_CARRYOVER",
      "ADJUST",
      [debitLine("AR", amt), creditLine("OTHER_LIABILITY", amt)],
      { roleDebits: { AR: amt }, roleCredits: { OTHER_LIABILITY: amt } },
    );
    expect(carryoverIntent.profile).toBe("ADJUST_WO_REISSUE_DEPOSIT_CARRYOVER");
  });

  it("includes WO_REISSUE_DEPOSIT_CARRYOVER in customerEntryArNetExprSql to balance AR on reopened delivery", () => {
    const compiled = mysqlDialect.sqlToQuery(customerEntryArNetExprSql());
    expect(compiled.sql).toContain("WO_REISSUE_DEPOSIT_CARRYOVER:%");
  });

  it("accepts fractional base quantities in requireWorkOrderBaseSnapshot", () => {
    const snap = requireWorkOrderBaseSnapshot({
      baseVariantId: 10,
      baseProductUnitId: 20,
      baseBaseQuantity: "1.5000",
      baseConsumesInventory: true,
    });
    expect(snap).toEqual({
      variantId: 10,
      productUnitId: 20,
      baseQuantity: 1.5,
      consumesInventory: true,
    });
  });
});
