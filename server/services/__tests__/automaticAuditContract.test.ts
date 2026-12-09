import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ambientAuditContextFromRequest,
  auditScreenPath,
  automaticActorForProcedure,
  buildAutomaticAuditData,
  logAuditTx,
  noteIdempotentAuditReplay,
  runWithAmbientAuditContext,
  withMutationAuditScope,
} from "../auditService";
import { backgroundOperationEffectCount } from "../../lib/backgroundJobRunner";

describe("العقد العام لتتبّع الحركات", () => {
  it("ينسب الحركة إلى هدف النتيجة قبل معرّفات الأطراف في الإدخال", () => {
    const audit = buildAutomaticAuditData(
      "purchases.create",
      { supplierId: 8, branchId: 2, password: "لا يجوز تسجيلها" },
      { id: 91, purchaseNumber: "PO-91" },
    );

    expect(audit).toMatchObject({
      action: "rpc.purchases.create",
      entityType: "purchases",
      entityId: "91",
      newValue: {
        _auditContract: "operation.v1",
        procedure: "purchases.create",
        outcome: "SUCCESS",
      },
    });
    expect(JSON.stringify(audit)).not.toContain("لا يجوز تسجيلها");
    expect(JSON.stringify(audit)).not.toContain("supplierId");
  });

  it("يحفظ معرّف الهدف من الإدخال عند التعديل ولا يخلطه بهوية المنفّذ", () => {
    expect(
      buildAutomaticAuditData(
        "users.update",
        { userId: 42, branchId: 3 },
        undefined,
      ).entityId,
    ).toBe("42");
    expect(
      buildAutomaticAuditData(
        "tasks.assign",
        { taskId: 17, assignedTo: 42 },
        undefined,
      ).entityId,
    ).toBe("17");
    expect(
      buildAutomaticAuditData(
        "delivery.documents.prepareShipmentPrintBundle",
        {
          clientRequestId: "d24f0a02-1ee6-474c-ba76-564b7dff3b0d",
          requestId: "req-1",
          correlationId: "corr-1",
          idempotencyKey: "idem-1",
          deviceId: "dev-1",
          posDeviceId: "pos-1",
          sessionId: 99,
          cycleId: 12,
          externalPaymentAttemptId: 88,
          externalPaymentDeviceId: "edev-1",
          consignmentId: 3097,
        },
        undefined,
      ).entityId,
    ).toBe("3097");
  });

  it("يحترم حدود أعمدة السجل ويحفظ المسار الكامل داخل الحمولة الآمنة", () => {
    const path = `inventory.${"nested".repeat(30)}.update`;
    const audit = buildAutomaticAuditData(path, { id: 1 }, { ok: true });
    expect(audit.action.length).toBeLessThanOrEqual(100);
    expect((audit.newValue as { procedure: string }).procedure).toBe(path);
  });

  it("يميّز الفشل والقنوات العامة والأجهزة من دون اختلاق مستخدم", () => {
    const failed = buildAutomaticAuditData("storefront.createOrder", { id: 9 }, undefined, {
      outcome: "FAILURE",
      actor: automaticActorForProcedure("storefront.createOrder", false),
    });
    expect(failed).toMatchObject({
      outcome: "FAILURE",
      actor: { source: "external", label: "قناة عامة غير مؤكدة" },
      newValue: { outcome: "FAILURE" },
    });
    expect(automaticActorForProcedure("countPortal.submit", false)).toEqual({ source: "external", label: "قناة عامة غير مؤكدة" });
    expect(automaticActorForProcedure("sales.create", true)).toEqual({ source: "user" });

    const forbiddenFailure = buildAutomaticAuditData(
      "delivery.documents.prepareShipmentPrintBundle",
      { consignmentId: 3097 },
      undefined,
      {
        outcome: "FAILURE",
        actor: automaticActorForProcedure("delivery.documents.prepareShipmentPrintBundle", true),
        error: { code: "FORBIDDEN", messageAr: "صلاحيات غير كافية لهذا الإجراء." },
      },
    );
    expect(forbiddenFailure).toMatchObject({
      action: "rpc.delivery.documents.prepareShipmentPrintBundle",
      entityType: "delivery",
      entityId: "3097",
      outcome: "FAILURE",
      error: { code: "FORBIDDEN", messageAr: "صلاحيات غير كافية لهذا الإجراء." },
      newValue: {
        _auditContract: "operation.v1",
        procedure: "delivery.documents.prepareShipmentPrintBundle",
        outcome: "FAILURE",
        target: { entityType: "delivery", entityId: "3097" },
        errorCode: "FORBIDDEN",
        errorMessage: "صلاحيات غير كافية لهذا الإجراء.",
      },
    });
  });

  it("يرث سياق الطلب المحيط (IP والشاشة والجلسة ومعرّف الطلب) تلقائياً في logAuditTx للخدمات العميقة", async () => {
    const inserted: Array<Record<string, unknown>> = [];
    const fakeTx = {
      insert: () => ({
        values: async (row: Record<string, unknown>) => {
          inserted.push(row);
        },
      }),
    } as never;

    const req = {
      id: "req-hagar-1",
      ip: "169.224.9.234",
      headers: {
        "x-erp-screen-path": "/reception/workflow?tab=ready",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      },
    } as never;

    await runWithAmbientAuditContext(
      ambientAuditContextFromRequest(req, {
        user: { id: 22, branchId: 1 } as never,
        sessionId: 512,
      }),
      async () => {
        await logAuditTx(
          fakeTx,
          { userId: 22, branchId: 0 },
          {
            action: "fulfillment.request.create",
            entityType: "fulfillmentRequest",
            entityId: 1553,
            newValue: { partyId: 2 },
          },
        );
        await logAuditTx(
          fakeTx,
          { user: null },
          {
            action: "system.job.web_push_outbox",
            entityType: "systemJob",
            entityId: "web_push_outbox",
            actor: { source: "system", label: "عامل النظام" },
          },
        );
      },
    );

    expect(inserted).toHaveLength(2);
    expect(inserted[0]).toMatchObject({
      userId: 22,
      branchId: 1,
      action: "fulfillment.request.create",
      entityId: "1553",
      ipAddress: "169.224.9.234",
      screenPath: "/reception/workflow",
      operation: {
        version: "operation.v2",
        actor: { source: "user" },
        outcome: "SUCCESS",
        screenPath: "/reception/workflow",
        requestId: "req-hagar-1",
        sessionId: "512",
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      },
    });
    expect(inserted[1]).toMatchObject({
      userId: null,
      branchId: null,
      ipAddress: null,
      screenPath: null,
      operation: {
        version: "operation.v2",
        actor: { source: "system", label: "عامل النظام" },
        outcome: "SUCCESS",
      },
    });
  });

  it("يكتم سطر rpc.* المكرّر عند إعادة الإرسال المتكافئة ويحجب كل المفاتيح الحسّاسة دون حجب حقول الأعمال", async () => {
    const replayScope = await withMutationAuditScope(async () => {
      noteIdempotentAuditReplay();
      return { id: 101, replayed: true };
    });
    expect(replayScope).toEqual({
      value: { id: 101, replayed: true },
      specializedAuditWritten: true,
    });

    const inserted: Array<Record<string, unknown>> = [];
    const fakeTx = {
      insert: () => ({
        values: async (row: Record<string, unknown>) => {
          inserted.push(row);
        },
      }),
    } as never;

    const sample = ["fixture", "placeholder"].join("_");
    await logAuditTx(
      fakeTx,
      { userId: 7, branchId: -1 },
      {
        action: "security.redaction.check",
        entityType: "user",
        entityId: 7,
        newValue: {
          currentPassword: sample,
          managerPin: sample,
          pin: sample,
          totpSecret: sample,
          accessToken: sample,
          otpCode: sample,
          recoveryCodes: [sample],
          backupCode: sample,
          apiKey: sample,
          privateKey: sample,
          authorization: sample,
          cookie: sample,
          badgeBarcode: sample,
          codeHash: sample,
          turnstileResponse: sample,
          shipping: "DELIVERY",
          shippingCost: 5000,
          freeShipping: false,
          pinCount: 2,
          tokenCount: 120,
          promptTokens: 80,
          approvalAuthority: "MANAGER",
          barcode: "6281000000012",
        },
      },
    );

    expect(inserted[0]?.branchId).toBeNull();
    expect(inserted[0]?.newValue).toEqual({
      currentPassword: "[REDACTED]",
      managerPin: "[REDACTED]",
      pin: "[REDACTED]",
      totpSecret: "[REDACTED]",
      accessToken: "[REDACTED]",
      otpCode: "[REDACTED]",
      recoveryCodes: "[REDACTED]",
      backupCode: "[REDACTED]",
      apiKey: "[REDACTED]",
      privateKey: "[REDACTED]",
      authorization: "[REDACTED]",
      cookie: "[REDACTED]",
      badgeBarcode: "[REDACTED]",
      codeHash: "[REDACTED]",
      turnstileResponse: "[REDACTED]",
      shipping: "DELIVERY",
      shippingCost: 5000,
      freeShipping: false,
      pinCount: 2,
      tokenCount: 120,
      promptTokens: 80,
      approvalAuthority: "MANAGER",
      barcode: "6281000000012",
    });
  });

  it("يحفظ مسار الشاشة فقط ويختصر أثر العامل إلى عدد آمن", () => {
    expect(auditScreenPath({ headers: { "x-erp-screen-path": "/invoices?secret=1" } } as never)).toBe("/invoices");
    expect(auditScreenPath({ headers: { host: "erp.local", referer: "https://erp.local/sales?customerPhone=secret" } } as never)).toBe("/sales");
    expect(auditScreenPath({ headers: { host: "erp.local", referer: "https://evil.local/sales" } } as never)).toBeNull();
    expect(backgroundOperationEffectCount({ claimed: 2, sent: 2, candidates: 50, error: "لا يُسجّل" })).toBe(2);
    expect(backgroundOperationEffectCount({ balanced: true, findingCount: 9 })).toBe(0);
  });

  it("يجعل auditedProcedure الجذر الوحيد لكل إجراءات tRPC", () => {
    const source = readFileSync("server/trpc.ts", "utf8");
    const auditSource = readFileSync("server/services/auditService.ts", "utf8");
    const backgroundSource = readFileSync("server/lib/backgroundJobRunner.ts", "utf8");
    expect(source.match(/t\.procedure/g)).toHaveLength(1);
    expect(source).toContain("t.procedure.use(auditMutationOperation)");
    expect(source).toContain("withMutationAuditScope(() => next())");
    expect(source).toContain("await getRawInput()");
    expect(source).toContain("const shouldWriteAutomatic = result.ok ? !specializedAuditWritten : ctx.user != null");
    expect(source).toContain('outcome = result.ok ? "SUCCESS" : "FAILURE"');
    expect(source).not.toContain('type !== "mutation" || !ctx.user');
    expect(auditSource).toContain("newValue: redactAuditValue(data.newValue)");
    expect(auditSource).toContain("screenPath: operation.screenPath ?? null");
    expect(auditSource.slice(auditSource.indexOf("export async function logAuditTx"))).toContain("ipAddress: ip,");
    expect(backgroundSource).toContain("auditBackgroundFailure");
    expect(backgroundSource).toContain('outcome: "FAILURE"');
  });
});
