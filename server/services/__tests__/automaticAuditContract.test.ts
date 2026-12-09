import { readFileSync } from "node:fs";
import { TRPCError } from "@trpc/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AUDIT_FIELD_AR,
  AUDIT_PRIORITY_SUMMARY_FIELDS,
} from "@shared/auditTaxonomyData";
import * as auditService from "../auditService";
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
import {
  COALESCED_OUTBOX_JOBS,
  OUTBOX_ROLLUP_WINDOW_MS,
  backgroundOperationEffectCount,
  configureBackgroundAuditCoalescingForTests,
  flushCoalescedBackgroundAudits,
  pendingCoalescedBackgroundAuditCount,
  runBackgroundJob,
} from "../../lib/backgroundJobRunner";
import {
  EPHEMERAL_NOOP_SUCCESS_AUDIT_EXEMPT_PATHS,
  protectedProcedure,
  router,
} from "../../trpc";

afterEach(() => {
  vi.restoreAllMocks();
  configureBackgroundAuditCoalescingForTests({ reset: true });
});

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

    const indexSource = readFileSync("server/index.ts", "utf8");
    const flushIdx = indexSource.indexOf("await flushCoalescedBackgroundAudits()");
    const closeDbIdx = indexSource.indexOf("await closeDb({ permanent: true })");
    expect(flushIdx).toBeGreaterThan(-1);
    expect(closeDbIdx).toBeGreaterThan(flushIdx);
  });

  it("يجمّع نبضات الطوابير عالية التردّد في نافذة ساعية بينما يبقي الكنّاسات منخفضة التردّد فورية", async () => {
    let nowMs = 1_700_000_000_000;
    configureBackgroundAuditCoalescingForTests({
      reset: true,
      clock: () => nowMs,
    });
    const auditSpy = vi.spyOn(auditService, "logAudit").mockResolvedValue(true);

    expect(COALESCED_OUTBOX_JOBS.has("web_push_outbox")).toBe(true);
    expect(COALESCED_OUTBOX_JOBS.has("online_order_reservation_expiry")).toBe(false);

    // نبضتان خلال نفس الساعة: تبقى في الذاكرة بلا كتابة للقاعدة
    await runBackgroundJob("web_push_outbox", async () => ({ sent: 3 }));
    nowMs += 20 * 60 * 1000;
    await runBackgroundJob("web_push_outbox", async () => ({ sent: 5 }));
    expect(auditSpy).not.toHaveBeenCalled();

    // كنّاس حالة منخفض التردّد: يكتب فوراً بلا انتظار
    nowMs += 5 * 60 * 1000;
    await runBackgroundJob("online_order_reservation_expiry", async () => ({ expired: 2 }));
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy).toHaveBeenLastCalledWith(
      { user: null },
      expect.objectContaining({
        action: "system.job.online_order_reservation_expiry",
        entityType: "systemJob",
        entityId: "online_order_reservation_expiry",
        actor: { source: "system", label: "عامل النظام" },
        newValue: { effectCount: 2 },
      }),
    );

    // عند اكتمال نافذة الساعة (60 دقيقة): يُكتب صفٌّ مجمّع واحد بكامل الحصيلة
    nowMs = 1_700_000_000_000 + OUTBOX_ROLLUP_WINDOW_MS;
    await runBackgroundJob("web_push_outbox", async () => ({ sent: 4 }));
    expect(auditSpy).toHaveBeenCalledTimes(2);
    expect(auditSpy).toHaveBeenLastCalledWith(
      { user: null },
      expect.objectContaining({
        action: "system.job.web_push_outbox",
        entityType: "systemJob",
        entityId: "web_push_outbox",
        actor: { source: "system", label: "عامل النظام" },
        newValue: {
          effectCount: 12,
          runsCount: 3,
          windowMinutes: 60,
        },
      }),
    );

    expect(AUDIT_FIELD_AR.runsCount).toBe("عدد دورات التشغيل المجمّعة");
    expect(AUDIT_FIELD_AR.windowMinutes).toBe("مدّة التجميع (بالدقائق)");
    const effectIdx = AUDIT_PRIORITY_SUMMARY_FIELDS.indexOf("effectCount");
    expect(effectIdx).toBeGreaterThan(-1);
    expect(AUDIT_PRIORITY_SUMMARY_FIELDS[effectIdx + 1]).toBe("runsCount");
    expect(AUDIT_PRIORITY_SUMMARY_FIELDS[effectIdx + 2]).toBe("windowMinutes");
  });

  it("يفرّغ الدلاء المجمّعة بلا فقدان عند الإغلاق الرشيق أو قبل تسجيل أي فشل فوري بترتيب زمني سليم", async () => {
    let nowMs = 1_700_010_000_000;
    configureBackgroundAuditCoalescingForTests({
      reset: true,
      clock: () => nowMs,
    });
    const auditSpy = vi.spyOn(auditService, "logAudit").mockResolvedValue(true);

    // ١) تفريغ الإغلاق الرشيق قبل انتهاء الساعة
    await runBackgroundJob("delivery_outbox", async () => ({ dispatched: 4 }));
    nowMs += 10 * 60 * 1000;
    await runBackgroundJob("delivery_outbox", async () => ({ dispatched: 2 }));
    await runBackgroundJob("whatsapp_outbox", async () => ({ sent: 7 }));
    expect(auditSpy).not.toHaveBeenCalled();

    nowMs += 5 * 60 * 1000;
    const flushedCount = await flushCoalescedBackgroundAudits();
    expect(flushedCount).toBe(2);
    expect(auditSpy).toHaveBeenCalledTimes(2);
    expect(auditSpy).toHaveBeenNthCalledWith(
      1,
      { user: null },
      expect.objectContaining({
        action: "system.job.delivery_outbox",
        newValue: { effectCount: 6, runsCount: 2, windowMinutes: 15 },
      }),
    );
    expect(auditSpy).toHaveBeenNthCalledWith(
      2,
      { user: null },
      expect.objectContaining({
        action: "system.job.whatsapp_outbox",
        newValue: { effectCount: 7, runsCount: 1, windowMinutes: 5 },
      }),
    );
    // تفريغ ثانٍ مباشر لا يكرر أي كتابة
    expect(await flushCoalescedBackgroundAudits()).toBe(0);
    expect(auditSpy).toHaveBeenCalledTimes(2);

    // ٢) الفشل الفوري (0ms): يفرّغ النجاحات المجمّعة أولاً ثم يكتب صفّ FAILURE بالترتيب
    auditSpy.mockClear();
    await runBackgroundJob("app_notification_outbox", async () => ({ sent: 9 }));
    expect(auditSpy).not.toHaveBeenCalled();

    nowMs += 3 * 60 * 1000;
    await expect(
      runBackgroundJob("app_notification_outbox", async () => {
        throw new Error("انقطاع قناة الإرسال");
      }),
    ).rejects.toThrow("انقطاع قناة الإرسال");

    expect(auditSpy).toHaveBeenCalledTimes(2);
    expect(auditSpy.mock.calls[0]?.[1]).toMatchObject({
      action: "system.job.app_notification_outbox",
      entityType: "systemJob",
      entityId: "app_notification_outbox",
      actor: { source: "system", label: "عامل النظام" },
      newValue: { effectCount: 9, runsCount: 1, windowMinutes: 3 },
    });
    expect(auditSpy.mock.calls[0]?.[1]?.outcome).toBeUndefined();
    expect(auditSpy.mock.calls[1]?.[1]).toMatchObject({
      action: "system.job.app_notification_outbox",
      entityType: "systemJob",
      entityId: "app_notification_outbox",
      actor: { source: "system", label: "عامل النظام" },
      outcome: "FAILURE",
    });

    // ٣) عند تعثّر القاعدة في المحاولة الأولى أثناء الإغلاق: يُحفظ الدلو ويُعاد تفريغه بلا فقدان
    auditSpy.mockClear();
    await runBackgroundJob("web_push_outbox", async () => ({ sent: 11 }));
    expect(pendingCoalescedBackgroundAuditCount()).toBe(1);

    auditSpy.mockResolvedValueOnce(false);
    const failedOnce = await flushCoalescedBackgroundAudits(nowMs, {
      maxAttempts: 1,
      retryDelayMs: 0,
    });
    expect(failedOnce).toBe(0);
    expect(pendingCoalescedBackgroundAuditCount()).toBe(1);

    auditSpy.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const recoveredOnRetry = await flushCoalescedBackgroundAudits(nowMs, {
      maxAttempts: 2,
      retryDelayMs: 1,
    });
    expect(recoveredOnRetry).toBe(1);
    expect(pendingCoalescedBackgroundAuditCount()).toBe(0);
  });

  it("يكتم السطر الاحتياطي الناجح لمسارات الأقفال والمعاينات العابرة بينما يدقّق كل فشل أو رفض صلاحية فيها", async () => {
    const auditSpy = vi.spyOn(auditService, "logAudit").mockResolvedValue(true);

    expect(EPHEMERAL_NOOP_SUCCESS_AUDIT_EXEMPT_PATHS.size).toBe(18);
    expect(EPHEMERAL_NOOP_SUCCESS_AUDIT_EXEMPT_PATHS.has("workOrders.heartbeatLock")).toBe(true);
    expect(
      EPHEMERAL_NOOP_SUCCESS_AUDIT_EXEMPT_PATHS.has("delivery.documents.prepareShipmentPrintBundle"),
    ).toBe(true);
    expect(EPHEMERAL_NOOP_SUCCESS_AUDIT_EXEMPT_PATHS.has("printAudit.requestPurchase")).toBe(true);
    expect(EPHEMERAL_NOOP_SUCCESS_AUDIT_EXEMPT_PATHS.has("printAudit.requestReport")).toBe(true);

    const testAppRouter = router({
      workOrders: router({
        heartbeatLock: protectedProcedure
          .input(z.object({ workOrderId: z.number(), fail: z.boolean().optional() }))
          .mutation(async ({ input }) => {
            if (input.fail) {
              throw new TRPCError({ code: "CONFLICT", message: "القفل مملوك لموظف آخر" });
            }
            return { locked: true };
          }),
      }),
      delivery: router({
        documents: router({
          prepareShipmentPrintBundle: protectedProcedure
            .input(z.object({ consignmentId: z.number() }))
            .mutation(async ({ input }) => ({ consignmentId: input.consignmentId, ready: true })),
        }),
      }),
      customers: router({
        receptionResolveByPhone: protectedProcedure
          .input(z.object({ phone: z.string(), createNew: z.boolean() }))
          .mutation(async ({ input, ctx }) => {
            if (input.createNew) {
              await auditService.logAudit(ctx, {
                action: "customer.receptionResolveCreate",
                entityType: "customer",
                entityId: 88,
                newValue: { phone: input.phone },
              });
              return { created: true, customerId: 88 };
            }
            noteIdempotentAuditReplay();
            return { created: false, customerId: 12 };
          }),
      }),
    });

    const ownerCaller = testAppRouter.createCaller({
      req: { id: "req-ephemeral-1", ip: "169.224.9.234", headers: { "x-erp-screen-path": "/work-orders" } },
      res: {},
      sessionId: 77,
      nativeClientId: null,
      user: {
        id: 22,
        role: "admin",
        branchId: 1,
        isOwner: true,
        operationPolicyEnabled: false,
      },
    } as never);

    // ١) نجاح قفل عابر + نجاح تحضير حزمة الطباعة + بحث هاتف بدون إنشاء: صفر صفوف rpc.*
    await expect(ownerCaller.workOrders.heartbeatLock({ workOrderId: 501 })).resolves.toEqual({
      locked: true,
    });
    await expect(
      ownerCaller.delivery.documents.prepareShipmentPrintBundle({ consignmentId: 3097 }),
    ).resolves.toEqual({ consignmentId: 3097, ready: true });
    await expect(
      ownerCaller.customers.receptionResolveByPhone({ phone: "07701234567", createNew: false }),
    ).resolves.toEqual({ created: false, customerId: 12 });
    expect(auditSpy).not.toHaveBeenCalled();

    // ٢) فشل على مسار قفل عابر (CONFLICT): يُدقَّق فوراً بنسبة 100%
    await expect(
      ownerCaller.workOrders.heartbeatLock({ workOrderId: 501, fail: true }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]?.[1]).toMatchObject({
      action: "rpc.workOrders.heartbeatLock",
      entityType: "workOrders",
      entityId: "501",
      outcome: "FAILURE",
      error: expect.objectContaining({ code: "CONFLICT" }),
    });

    // ٣) رفض صلاحية FORBIDDEN على prepareShipmentPrintBundle لموظف مقيّد: يُدقَّق فوراً بنسبة 100%
    auditSpy.mockClear();
    const deniedCaller = testAppRouter.createCaller({
      req: { id: "req-denied-1", ip: "169.224.9.234", headers: { "x-erp-screen-path": "/reception/workflow" } },
      res: {},
      sessionId: 78,
      nativeClientId: null,
      user: {
        id: 22,
        role: "cashier",
        branchId: 1,
        isOwner: false,
        operationPolicyEnabled: true,
        resolvedOperationPolicy: { version: 1, grants: {} },
      },
    } as never);
    await expect(
      deniedCaller.delivery.documents.prepareShipmentPrintBundle({ consignmentId: 3097 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]?.[1]).toMatchObject({
      action: "rpc.delivery.documents.prepareShipmentPrintBundle",
      entityType: "delivery",
      entityId: "3097",
      outcome: "FAILURE",
      error: expect.objectContaining({ code: "FORBIDDEN" }),
    });
  });
});
