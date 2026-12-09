import { describe, expect, it } from "vitest";
import { allDecisions } from "../decisionRegistry";
import { OPERATION_PERMISSIONS } from "../operationPermissions";
import {
  auditRefKey,
  buildAuditDiffRowsAr,
  buildExecutiveAuditSentenceAr,
  findMatchingActionCodesForArabicQuery,
  findMatchingEntityTypesForArabicQuery,
  isRoutineAutomationAuditAction,
  parseUserAgentAr,
  refKey,
  resolveAuditActionAr,
  resolveAuditCategoryAr,
  resolveAuditEntityAr,
  resolveScreenPathAr,
  summarizeAuditChangeAr,
} from "../auditPresentation";
import {
  AUDIT_DYNAMIC_SCREEN_PATTERNS,
  AUDIT_HUB_QUERY_SUBSCREENS,
  AUDIT_STATIC_SCREENS,
} from "../auditScreenData";
import {
  AUDIT_ACTION_AR,
  AUDIT_ENTITY_AR,
  AUDIT_SYSTEM_JOB_AR,
} from "../auditTaxonomyData";

const ALLOWED_ACRONYMS_RE = /\b(?:2FA|PDF|PIN|FIFO|API|CRM|QR|IP|IBAN|A4|ABC|iOS|iPadOS|macOS)\b/g;

function assertPureArabicPresentation(label: string, context: string): void {
  expect(label.trim().length, `Empty label for ${context}`).toBeGreaterThan(0);
  expect(label.includes("›"), `Raw chevron arrow leaked in ${context}: "${label}"`).toBe(false);
  const stripped = label.replace(ALLOWED_ACRONYMS_RE, "");
  expect(/[A-Za-z]/.test(stripped), `Latin characters leaked in ${context}: "${label}"`).toBe(false);
}

describe("محرّك العرض والتعريب الموحّد لسجلّ التدقيق (shared/auditPresentation)", () => {
  describe("1. تغطية شاملة بلا أي تسريب إنجليزي عبر القواميس والمسارات الحيّة", () => {
    it("يُعرّب جميع الأفعال الموثّقة (1,692 فعلاً تشمل الـ 679 فعلاً حيّاً والـ 803 إجراءات tRPC) بلا حرف لاتيني أو سهم خام", () => {
      const entries = Object.keys(AUDIT_ACTION_AR);
      expect(entries.length).toBeGreaterThanOrEqual(1690);
      for (const action of entries) {
        assertPureArabicPresentation(resolveAuditActionAr(action, "SUCCESS"), `action:${action}`);
        const failed = resolveAuditActionAr(action, "FAILURE");
        assertPureArabicPresentation(failed, `failed-action:${action}`);
        expect(failed.startsWith("محاولة فاشلة — محاولة ")).toBe(false);
        expect(failed.startsWith("محاولة فاشلة — فشل ")).toBe(false);
      }
    });

    it("يُعرّب جميع إجراءات الكتابة الحيّة في كتالوج الصلاحيات (OPERATION_PERMISSIONS mutations) عبر مسار rpc.*", () => {
      const mutations = OPERATION_PERMISSIONS.filter((op) => op.kind === "mutation");
      expect(mutations.length).toBeGreaterThanOrEqual(750);
      for (const op of mutations) {
        const rpcCode = `rpc.${op.path}`;
        assertPureArabicPresentation(resolveAuditActionAr(rpcCode, "SUCCESS"), rpcCode);
        assertPureArabicPresentation(resolveAuditActionAr(rpcCode, "FAILURE"), `${rpcCode}:FAILURE`);
      }
    });

    it("يُعرّب جميع الكيانات الموثّقة (374 كياناً تشمل الـ 174 كياناً حيّاً وكافة أنواع decisionRegistry)", () => {
      const entities = Object.keys(AUDIT_ENTITY_AR);
      expect(entities.length).toBeGreaterThanOrEqual(370);
      for (const et of entities) {
        const resolved = resolveAuditEntityAr(et, 105);
        assertPureArabicPresentation(resolved.typeLabelAr, `entity:${et}`);
      }
      for (const dec of allDecisions()) {
        const resolved = resolveAuditEntityAr(dec.kind, 42, "decisions.approve");
        assertPureArabicPresentation(resolved.typeLabelAr, `decision:${dec.kind}`);
      }
    });

    it("يُعرّب جميع الشاشات الثابتة والديناميكية وتبويبات المحاور بلا تسريب روابط إنجليزية", () => {
      for (const routePath of Object.keys(AUDIT_STATIC_SCREENS)) {
        assertPureArabicPresentation(resolveScreenPathAr(routePath), `static:${routePath}`);
      }
      for (const [hubPath, spec] of Object.entries(AUDIT_HUB_QUERY_SUBSCREENS)) {
        for (const val of Object.keys(spec.values)) {
          assertPureArabicPresentation(
            resolveScreenPathAr(`${hubPath}?${spec.param}=${val}`),
            `hub:${hubPath}?${spec.param}=${val}`,
          );
        }
      }
      for (const dyn of AUDIT_DYNAMIC_SCREEN_PATTERNS) {
        const samplePath = dyn.pattern.replace(/:[A-Za-z0-9_]+/g, "52737");
        assertPureArabicPresentation(resolveScreenPathAr(samplePath), `dynamic:${samplePath}`);
      }
    });

    it("يتعامل بأمان مع أفعال وكيانات ومسارات مستقبلية غير مسجّلة دون تسريب أي حرف لاتيني أو سهم ›", () => {
      assertPureArabicPresentation(
        resolveAuditActionAr("rpc.futureWarehouseModule.approveSpecialTransferBatch", "FAILURE"),
        "unknown-future-rpc",
      );
      assertPureArabicPresentation(
        resolveAuditActionAr("customModule.subFeature. totallyNewVerbXyz", "SUCCESS"),
        "unknown-future-explicit",
      );
      const unknownEntity = resolveAuditEntityAr("totallyUnseenWidgetXyz", "99");
      assertPureArabicPresentation(unknownEntity.typeLabelAr, "unknown-entity");
      expect(unknownEntity.displayId).toBe("99");

      assertPureArabicPresentation(
        resolveScreenPathAr("/totally-unseen-route/subpage/123"),
        "unknown-route",
      );
    });
  });

  describe("2. إعادة إنتاج وتحقق حرفي من صفوف لقطة الإنتاج الحيّة (سلسلة الموظفة هاجر سعد والعمليات الآلية)", () => {
    const refs = {
      [refKey("party", 2)]: "شركة التوصيل السريع",
      [auditRefKey("invoice", 52737)]: "INV-2026-52737",
      [refKey("consignment", 3097)]: "CN-2026-3097",
      [refKey("branch", 1)]: "الفرع الرئيسي",
    };

    it("يُعرّب سطر fulfillment.request.create (#1553) ويهزم ترتيب MySQL Binary JSON القصير والحقول الفارغة", () => {
      expect(resolveAuditActionAr("fulfillment.request.create", "SUCCESS")).toBe(
        "إنشاء طلب تجهيز وتسليم",
      );
      const entity = resolveAuditEntityAr("fulfillmentRequest", "1553", "fulfillment.request.create");
      expect(entity.typeLabelAr).toBe("طلب تجهيز وتسليم");
      expect(entity.displayId).toBe("1553");
      expect(entity.defaultHref).toBe("/reception/handover?requestId=1553");

      // ترتيب MySQL Binary JSON يضع المفاتيح القصيرة والفارغة أولاً (notes, partyId, sources, branchId)
      const mysqlOrderedPayload = {
        notes: null,
        partyId: 2,
        sources: [{ invoiceId: 52737 }],
        branchId: 1,
        deliveryFee: "5000.00",
        recipientName: "علي محمد",
        recipientPhone: "07701234567",
        deliveryAddress: "بغداد - الكرادة",
        futureFeeDecision: null,
      };

      const summary = summarizeAuditChangeAr(null, mysqlOrderedPayload, {
        action: "fulfillment.request.create",
        outcome: "SUCCESS",
        resolvedRefs: refs,
      });

      expect(summary).toContain("علي محمد");
      expect(summary).toContain("5,000 د.ع");
      expect(summary).toContain("شركة التوصيل السريع");
      expect(summary).not.toContain("notes:");
      expect(summary).not.toContain("futureFeeDecision");
      expect(summary).not.toContain("[{");
      assertPureArabicPresentation(summary.replace(/INV-2026-52737/g, "52737"), "fulfillment-summary");
    });

    it("يُعرّب سطر delivery.dispatchInvoiceShipment (deliveryShipment #3097) ويحلّ مصفوفات المعرّفات", () => {
      expect(resolveAuditActionAr("delivery.dispatchInvoiceShipment", undefined)).toBe(
        "إصدار أمر شحن وتوصيل لفاتورة",
      );
      const entity = resolveAuditEntityAr("deliveryShipment", "3097", "delivery.dispatchInvoiceShipment", refs);
      expect(entity.typeLabelAr).toBe("شحنة توصيل");
      expect(entity.displayId).toBe("CN-2026-3097");
      expect(entity.defaultHref).toBe("/delivery?consignmentId=3097");

      const summary = summarizeAuditChangeAr(
        null,
        {
          notes: null,
          partyId: 2,
          codAmount: "45000.00",
          invoiceIds: [52737],
          deliveryFee: "5000.00",
          consignmentIds: [3097],
          leaderInvoiceId: 52737,
        },
        {
          action: "delivery.dispatchInvoiceShipment",
          resolvedRefs: refs,
        },
      );

      expect(summary).toContain("45,000 د.ع");
      expect(summary).toContain("5,000 د.ع");
      expect(summary).toContain("INV-2026-52737");
      expect(summary).not.toContain("notes");
      expect(summary).not.toContain("partyId");
    });

    it("يُعرّب سطر invoice.print_authorized (#52737) ويخفي requestId UUID من الملخّص مع إبقائه تقنياً للدرج", () => {
      expect(resolveAuditActionAr("invoice.print_authorized", "SUCCESS")).toBe(
        "تفويض الطباعة الأولى لفاتورة مبيعات",
      );
      expect(resolveAuditActionAr("invoice.reprint_authorized", "SUCCESS")).toBe(
        "تفويض إعادة طباعة فاتورة مبيعات",
      );

      const payload = {
        mode: "PRINT",
        status: "AUTHORIZED_ONLY",
        purpose: "THERMAL",
        requestId: "f9082e9f-f7a1-4cbb-b86e-efe8feccbaa4",
        invoiceNumber: "INV-2026-52737",
      };

      const summary = summarizeAuditChangeAr(null, payload, {
        action: "invoice.print_authorized",
        outcome: "SUCCESS",
      });
      // رقم الفاتورة يتصدّر، والقيم الرمزية معرّبة، و requestId UUID مخفي من السطر المختصر
      expect(summary.startsWith("رقم الفاتورة: INV-2026-52737")).toBe(true);
      expect(summary).toContain("مصرّح بالطباعة");
      expect(summary).toContain("إيصال حراري");
      expect(summary).toContain("طباعة أصلية");
      expect(summary).not.toContain("f9082e9f");

      const diffRows = buildAuditDiffRowsAr(null, payload, { action: "invoice.print_authorized" });
      const reqRow = diffRows.find((r) => r.key === "requestId");
      expect(reqRow?.isTechnical).toBe(true);
    });

    it("يُعرّب المحاولتين الفاشلتين prepareShipmentPrintBundle و push.subscribe ويعرض سبب الفشل أولاً", () => {
      expect(
        resolveAuditActionAr("rpc.delivery.documents.prepareShipmentPrintBundle", "FAILURE"),
      ).toBe("محاولة فاشلة — تجهيز حزمة طباعة مستندات الشحنة");

      expect(resolveAuditActionAr("rpc.push.subscribe", "FAILURE")).toBe(
        "محاولة فاشلة — تفعيل إشعارات المتصفح للجهاز",
      );

      expect(resolveScreenPathAr("/reception/workflow", "user")).toBe(
        "التوصيل والإسناد بالباركود (الاستقبال)",
      );

      // سجل فشل تاريخي بمظروف operation.v1 فقط دون سبب مفصّل: لا يطبع target/outcome/procedure الخام
      const legacyFailedSummary = summarizeAuditChangeAr(
        null,
        {
          _auditContract: "operation.v1",
          procedure: "push.subscribe",
          outcome: "FAILURE",
          target: { entityType: "push" },
        },
        { action: "rpc.push.subscribe", outcome: "FAILURE" },
      );
      expect(legacyFailedSummary).toBe("لم يُسجّل سبب الفشل التفصيلي (سجل تاريخي)");
      assertPureArabicPresentation(legacyFailedSummary, "legacy-failure");

      // سجل فشل موثّق بالسبب العربي الجديد
      const enrichedFailedSummary = summarizeAuditChangeAr(
        null,
        {
          _auditContract: "operation.v1",
          procedure: "delivery.documents.prepareShipmentPrintBundle",
          outcome: "FAILURE",
          target: { entityType: "delivery", entityId: "3097" },
        },
        {
          action: "rpc.delivery.documents.prepareShipmentPrintBundle",
          outcome: "FAILURE",
          operation: {
            version: "operation.v2",
            outcome: "FAILURE",
            error: {
              code: "FORBIDDEN",
              messageAr: "صلاحية طباعة حزمة الشحنة غير ممنوحة لهذا الحساب",
            },
          },
        },
      );
      expect(enrichedFailedSummary).toBe(
        "سبب الفشل: صلاحية طباعة حزمة الشحنة غير ممنوحة لهذا الحساب",
      );
    });

    it("يُعرّب المهام الآلية للنظام (system.job.web_push_outbox) ويحذف الكود #web_push_outbox تماماً من العرض", () => {
      expect(resolveAuditActionAr("system.job.web_push_outbox", "SUCCESS")).toBe(
        "تشغيل تلقائي — إرسال دفعة إشعارات متصفح",
      );

      for (const slug of Object.keys(AUDIT_SYSTEM_JOB_AR)) {
        const entity = resolveAuditEntityAr("systemJob", slug, `system.job.${slug}`);
        expect(entity.displayId).toBeNull();
        expect(entity.technicalId).toBe(slug);
        assertPureArabicPresentation(entity.typeLabelAr, `systemJob:${slug}`);
      }

      const webPushEntity = resolveAuditEntityAr("systemJob", "web_push_outbox");
      expect(webPushEntity.typeLabelAr).toBe("مهمّة نظام تلقائية — طابور إشعارات المتصفح");
      expect(webPushEntity.displayId).toBeNull();
      expect(webPushEntity.technicalId).toBe("web_push_outbox");

      expect(resolveScreenPathAr(null, "system", "system.job.web_push_outbox")).toBe(
        "مهمّة خلفية تلقائية",
      );
      expect(resolveScreenPathAr(null, "device", "kiosk.deviceLogin")).toBe(
        "جهاز خارجي مباشر",
      );
      expect(resolveScreenPathAr(null, "user", "fulfillment.request.create")).toBe(
        "غير موثّقة",
      );

      expect(
        summarizeAuditChangeAr(
          null,
          { effectCount: 7 },
          { action: "system.job.web_push_outbox", outcome: "SUCCESS" },
        ),
      ).toBe("عدد العناصر المعالجة: 7");
    });
  });

  describe("3. فكّ JSON المزدوج، الفروقات غير المتماثلة، وإخفاء معرّفات الكيانات الوهمية", () => {
    it("يفكّ نصوص JSON المزدوجة التشفير تلقائياً (مثل reception.deferredDirect و reception.splitPayments)", () => {
      const doubleEncoded = JSON.stringify({
        invoiceNumber: "INV-8812",
        total: "125000",
        paymentMethod: "CASH",
        clientRequestId: "ffedf081-d753-4135-bcd3-d5edb4904f0e",
      });

      const summary = summarizeAuditChangeAr(null, doubleEncoded, {
        action: "reception.deferredDirect",
        outcome: "SUCCESS",
      });

      expect(summary).toContain("رقم الفاتورة: INV-8812");
      expect(summary).toContain("125,000 د.ع");
      expect(summary).toContain("نقدي");
      expect(summary).not.toContain("ffedf081");
      expect(summary).not.toContain("{");
    });

    it("يحسب فروقات قبل ← بعد الحقيقية فقط ويتعامل مع تسطيح wage.* غير المتماثل", () => {
      const oldVal = {
        name: "أحمد كريم",
        department: "المطبعة",
        salary: "600000",
      };
      const newVal = {
        name: "أحمد كريم",
        department: "المطبعة",
        wage: {
          salary: "750000",
        },
      };

      const summary = summarizeAuditChangeAr(oldVal, newVal, {
        action: "employee.update",
        outcome: "SUCCESS",
      });

      expect(summary).toBe("الراتب الأساسي: 600,000 د.ع ← 750,000 د.ع");
      expect(summary).not.toContain("أحمد كريم");
      expect(summary).not.toContain("المطبعة");
    });

    it("يخفي معرّفات الكيان الوهمية (0، bulk، UUID، وبصمات BSA) من displayId مع حفظها في technicalId", () => {
      expect(resolveAuditEntityAr("invoice", "0").displayId).toBeNull();
      expect(resolveAuditEntityAr("invoice", "0").technicalId).toBe("0");

      expect(resolveAuditEntityAr("productImageJob", "bulk").displayId).toBeNull();
      expect(resolveAuditEntityAr("productImageJob", "bulk").technicalId).toBe("bulk");

      const uuid = "ffc6dff9-18c3-4a60-af47-6c4df9d332a5";
      const salesUuid = resolveAuditEntityAr("sales", uuid);
      expect(salesUuid.typeLabelAr).toBe("فواتير المبيعات");
      expect(salesUuid.displayId).toBeNull();
      expect(salesUuid.technicalId).toBe(uuid);

      const bsa = resolveAuditEntityAr(
        "supplierBookSettlement",
        "BSA:ee40b2f5344fcb757b5c9c281dfcfa8e5364fc86",
      );
      expect(bsa.displayId).toBeNull();

      // في المقابل، الفترة المحاسبية 2026-09 تبقى مقروءة
      const period = resolveAuditEntityAr("financialPeriod", "2026-09");
      expect(period.displayId).toBe("2026-09");
      expect(period.fullLabelAr).toBe("فترة محاسبية (2026-09)");
    });
  });

  describe("4. الدوال المساعدة للفلترة والبحث العربي وتحليل المتصفح والجملة التنفيذية", () => {
    it("يعزل الضجيج الآلي الروتيني بدقة ولا يخفي أي محاولة فاشلة", () => {
      expect(isRoutineAutomationAuditAction("system.job.web_push_outbox", "SUCCESS")).toBe(true);
      expect(isRoutineAutomationAuditAction("system.job.web_push_outbox", "FAILURE")).toBe(false);
      expect(isRoutineAutomationAuditAction("rpc.push.subscribe", "SUCCESS")).toBe(true);
      expect(isRoutineAutomationAuditAction("rpc.push.subscribe", "FAILURE")).toBe(false);
      expect(isRoutineAutomationAuditAction("rpc.storefront.trackBanner", "SUCCESS")).toBe(true);
      expect(isRoutineAutomationAuditAction("rpc.productStudio.heartbeatLock", "SUCCESS")).toBe(true);
      expect(isRoutineAutomationAuditAction("sale.create", "SUCCESS")).toBe(false);
      expect(isRoutineAutomationAuditAction("auth.login.failed", "FAILURE")).toBe(false);
    });

    it("يجد أكواد الأفعال والكيانات عند البحث بالعربية مع تطبيع الهمزات والتاء المربوطة", () => {
      const shipmentActions = findMatchingActionCodesForArabicQuery("اصدار امر شحن");
      expect(shipmentActions).toContain("delivery.dispatchInvoiceShipment");

      const reprintActions = findMatchingActionCodesForArabicQuery("اعادة طباعه فاتوره");
      expect(reprintActions).toContain("invoice.reprint_authorized");

      const entityMatches = findMatchingEntityTypesForArabicQuery("تجهيز وتسليم");
      expect(entityMatches).toContain("fulfillmentRequest");
    });

    it("يحلّل User-Agent إلى وصف عربي واضح", () => {
      expect(parseUserAgentAr(null)).toBeNull();
      expect(
        parseUserAgentAr(
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        ),
      ).toBe("متصفح كروم على نظام ويندوز");
      expect(
        parseUserAgentAr(
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
        ),
      ).toBe("متصفح إيدج على نظام ويندوز");
      expect(
        parseUserAgentAr(
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1",
        ),
      ).toBe("متصفح سفاري على هاتف آيفون (iOS)");
    });

    it("يصوغ الجملة التنفيذية العربية وتصنيف القسم بوضوح", () => {
      expect(resolveAuditCategoryAr("delivery.dispatchInvoiceShipment", "deliveryShipment")).toBe(
        "التجهيز والتوصيل",
      );
      expect(resolveAuditCategoryAr("system.job.web_push_outbox", "systemJob")).toBe(
        "المهام الآلية للنظام",
      );

      const sentence = buildExecutiveAuditSentenceAr({
        actorName: "هاجر سعد",
        branchName: "الفرع الرئيسي",
        screenPath: "/reception/workflow",
        actorSource: "user",
        action: "rpc.delivery.documents.prepareShipmentPrintBundle",
        entityType: "deliveryShipment",
        entityId: "3097",
        outcome: "FAILURE",
        atFormatted: "2026-12-09 13:14",
      });
      expect(sentence).toContain("هاجر سعد");
      expect(sentence).toContain("الفرع الرئيسي");
      expect(sentence).toContain("التوصيل والإسناد بالباركود (الاستقبال)");
      expect(sentence).toContain("تجهيز حزمة طباعة مستندات الشحنة");
      expect(sentence).toContain("شحنة توصيل #3097");
      expect(sentence).toContain("فشلت المحاولة");
    });
  });
});
