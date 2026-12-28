import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import {
  addQuantities,
  isQuantity,
  quantityDecimal,
  subtractQuantities,
} from "@shared/quantity";
import type { RefundRail } from "@shared/refundRail";
import { splitWorkOrderMaterialValue } from "@shared/workOrderMaterialCost";
import Decimal from "decimal.js";
import { and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import {
  customers,
  fulfillmentCharges,
  orderPayments,
  products,
  productUnits,
  productVariants,
  receipts,
  workOrderEvents,
  workOrderMaterials,
  workOrders,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  signedPostingLines,
} from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import { appliedCollectionsForWorkOrder } from "../deposits";
import {
  lockEconomicInventoryScope,
  readEconomicVariant,
} from "../inventory/economicOwnership";
import { assertStockedOwnedMaterials } from "../inventory/materialEligibility";
import { applyMovement, applyValuedInboundMovement } from "../inventoryService";
import { postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { exactRecipeMaterialQuantity } from "../serviceRecipeConsumption";
import { type Actor, withTx } from "../tx";
import { recordWorkOrderEvent } from "../workOrderEvents";
import { assertWorkOrderMaterialAvailabilityTx } from "./create";
import { refundWorkOrderDepositPartialInTx } from "./depositAdjust";
import { assertWorkOrderBranch, loadWorkOrder } from "./helpers";

export interface WorkOrderExcessDepositRefundOption {
  refundRail: RefundRail;
  refundShiftId?: number | null;
  refundReference?: string | null;
}

export interface WorkOrderBaseDispositionOption {
  returnBase: number;
  wasteBase: number;
}

export interface UpdateWorkOrderInput {
  workOrderId: number;
  expectedVersion?: number;
  reason?: string;
  title?: string;
  customizationText?: string | null;
  salePrice?: string;
  laborCost?: string;
  quantity?: number;
  baseVariantId?: number | null;
  baseProductUnitId?: number | null;
  oldBaseDisposition?: WorkOrderBaseDispositionOption | null;
  refundExcessDeposit?: WorkOrderExcessDepositRefundOption | null;
  dueDate?: string | null;
  priority?: "LOW" | "NORMAL" | "URGENT" | null;
  customerId?: number | null;
  contactName?: string | null;
  contactPhone?: string | null;
  receptionChannel?: "WALK_IN" | "WHATSAPP" | "INSTAGRAM" | "TIKTOK" | "PHONE" | "OTHER" | null;
  channelHandle?: string | null;
}

export interface ApprovedWorkOrderControl {
  /** لا يمرّ من الراوتر؛ يمرره controlRequests بعد قفل صف الطلب ومطابقة نسخته فقط. */
  approvedControlRequestId?: number;
  requestedByUserId?: number | null;
  /** يُفعَّل داخلياً عند استدعاء التعديل الذري مباشرةً عقب إعادة فتح أمر الشغل في نفس المعاملة. */
  skipVersionCheck?: boolean;
}

function requiredReason(reason: string | undefined): string {
  const normalized = reason?.trim() ?? "";
  if (normalized.length < 3 || normalized.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب تعديل أمر الشغل مطلوب",
        why: "يجب توثيق سبب واضح بين 3 و500 محرف لحفظ سجل التغييرات",
        doThis: "أدخل سبب التعديل ثم أعد الحفظ",
      }),
    });
  }
  return normalized;
}

export async function updateWorkOrderInTx(
  tx: Tx,
  input: UpdateWorkOrderInput,
  actor: Actor & { role?: string },
  control: ApprovedWorkOrderControl = {},
) {
  const reason = requiredReason(input.reason);
  if (
    !control.skipVersionCheck &&
    (!Number.isInteger(input.expectedVersion) || Number(input.expectedVersion) <= 0)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "نسخة أمر الشغل المتوقعة مطلوبة",
        why: "يلزم تمرير رقم النسخة الحالية لمنع الكتابة فوق تعديل متزامن",
        doThis: "حدّث الصفحة ثم أعد محاولة التعديل",
      }),
    });
  }

  const wantsItemOrQtyChange =
    input.quantity !== undefined ||
    input.baseVariantId !== undefined ||
    input.baseProductUnitId !== undefined;

  // قفل نطاق الكتالوج قبل قفل أمر الشغل عند تغيير الكمية أو الصنف الأساس (منع انقلاب الأقفال)
  if (wantsItemOrQtyChange) {
    const [woHint] = await tx
      .select({
        baseVariantId: workOrders.baseVariantId,
      })
      .from(workOrders)
      .where(eq(workOrders.id, input.workOrderId))
      .limit(1);
    const existingBaseRows = await tx
      .select({ variantId: workOrderMaterials.variantId })
      .from(workOrderMaterials)
      .where(
        and(
          eq(workOrderMaterials.workOrderId, input.workOrderId),
          eq(workOrderMaterials.isBaseMaterial, true),
        ),
      );
    const lockIds = Array.from(
      new Set(
        [
          woHint?.baseVariantId != null ? Number(woHint.baseVariantId) : null,
          input.baseVariantId != null ? Number(input.baseVariantId) : null,
          ...existingBaseRows.map((r) => Number(r.variantId)),
        ].filter((id): id is number => id != null && Number.isInteger(id) && id > 0),
      ),
    ).sort((a, b) => a - b);
    if (lockIds.length > 0) {
      await lockEconomicInventoryScope(tx, lockIds);
    }
  }

  const wo = await loadWorkOrder(tx, input.workOrderId);
  assertWorkOrderBranch(wo, actor);
  const currentVersion = Number(wo.version);
  if (!control.skipVersionCheck && currentVersion !== Number(input.expectedVersion)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر حفظ التعديل لأن أمر الشغل تغيّر",
        why: "تم تعديل هذا الأمر من شاشة أو جلسة أخرى منذ فتحه",
        doThis: "حدّث الصفحة لترى أحدث البيانات ثم أعد حفظ تعديلك",
      }),
    });
  }
  if (wo.status === "DELIVERED" || wo.status === "CANCELLED") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: wo.status === "DELIVERED" ? "لا يمكن تعديل أمر شغل مُسلّم" : "لا يمكن تعديل أمر شغل ملغى",
        why: wo.status === "DELIVERED"
          ? "الأمر مُسلّم وصدرت فاتورته بالفعل"
          : "الأمر ملغى ونهائي ولا يقبل التعديل",
        doThis: wo.status === "DELIVERED"
          ? "استخدم «إعادة فتح أمر مفوتر» لفتح الأمر وتعديله بشكل نظامي"
          : "أنشئ أمر شغل جديداً إذا عاد العميل للطلب",
      }),
    });
  }
  if (wo.invoiceId != null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "صدرت فاتورة لهذا الأمر",
        why: "لا يمكن تعديل أمر شغل مرتبط بفاتورة نشطة مباشرةً",
        doThis: "استخدم «إعادة فتح أمر مفوتر» لعكس الفاتورة وإعادة فتح الأمر مع حفظ العربون",
      }),
    });
  }

  const appliedDeposits = await appliedCollectionsForWorkOrder(tx, input.workOrderId);
  const controlledEdit =
    wo.status !== "RECEIVED" ||
    money(wo.deposit ?? "0").gt(0) ||
    appliedDeposits.length > 0;
  if (controlledEdit && control.approvedControlRequestId == null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "التعديل المباشر غير متاح لهذه المرحلة",
        why: "الأمر يحتوي عربوناً مقبوضاً أو بدأ تنفيذه بالفعل ويتطلب اعتماداً رقابياً",
        doThis: "أرسل طلب تعديل تجاري ليتم اعتماده تلقائياً للمالك أو عبر مدير الفرع",
      }),
    });
  }

  const patch: Record<string, unknown> = {};
  const before: Record<string, unknown> = {};
  const extraNotes: Record<string, unknown> = {};

  if (input.title !== undefined) {
    const title = input.title.trim();
    if (!title) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "عنوان أمر الشغل مطلوب",
          why: "لا يمكن حفظ أمر شغل بعنوان فارغ",
          doThis: "أدخل عنواناً واضحاً للطلب ثم أعد الحفظ",
        }),
      });
    }
    if (title !== wo.title) patch.title = title;
  }

  if (input.customizationText !== undefined) {
    const nextText = input.customizationText?.trim() || null;
    if (nextText !== (wo.customizationText ?? null)) patch.customizationText = nextText;
  }

  if (input.laborCost !== undefined) {
    const isManagerOrOwner =
      actor.role === "admin" || actor.role === "manager" || actor.isOwner === true;
    if (!isManagerOrOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعديل تكلفة العمالة مخصّص للمدير أو المالك فقط",
          why: "حقل تكلفة العمالة يؤثر على هامش الربح الداخلي لأمر الشغل",
          doThis: "اطلب من مدير الفرع تعديل تكلفة العمالة أو احفظ باقي التعديلات بدونها",
        }),
      });
    }
    const nextLabor = round2(money(input.laborCost));
    if (nextLabor.lt(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تكلفة العمالة غير صالحة",
          why: "لا يمكن أن تكون تكلفة العمالة سالبة",
          doThis: "أدخل صفراً أو مبلغاً موجباً لتكلفة العمالة",
        }),
      });
    }
    if (!nextLabor.eq(money(wo.laborCost ?? "0"))) {
      patch.laborCost = toDbMoney(nextLabor);
    }
  }

  let excessRefundResult: Awaited<ReturnType<typeof refundWorkOrderDepositPartialInTx>> | null = null;
  if (input.salePrice !== undefined) {
    const newPrice = round2(money(input.salePrice));
    if (newPrice.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "سعر أمر الشغل غير صالح",
          why: "يجب أن يكون السعر أكبر من صفر",
          doThis: "أدخل سعراً موجباً للطلب",
        }),
      });
    }
    const currentDeposit = round2(money(wo.deposit ?? "0"));
    if (newPrice.lt(currentDeposit)) {
      if (!input.refundExcessDeposit) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `السعر الجديد (${newPrice.toFixed(2)}) أقل من العربون المقبوض (${currentDeposit.toFixed(2)})`,
            why: "لا يمكن تخفيض سعر الطلب تحت العربون المقبوض دون رد فرق العربون للعميل",
            doThis: "فعّل خيار «رد فرق العربون فوراً» واختر طريقة الرد (درج/خزينة/بطاقة) لتنفيذ التعديل بخطوة واحدة",
          }),
        });
      }
      const excessAmount = round2(currentDeposit.minus(newPrice));
      excessRefundResult = await refundWorkOrderDepositPartialInTx(
        tx,
        {
          workOrderId: input.workOrderId,
          amount: toDbMoney(excessAmount),
          refundRail: input.refundExcessDeposit.refundRail,
          refundShiftId: input.refundExcessDeposit.refundShiftId ?? null,
          refundReference: input.refundExcessDeposit.refundReference ?? null,
          reason: `رد فرق عربون تلقائي مع تخفيض السعر: ${reason}`.slice(0, 500),
          clientRequestId: `WO-EDIT-EXCESS:${input.workOrderId}:v${currentVersion}:${control.approvedControlRequestId ?? "direct"}`,
          skipVersionCheck: true,
        },
        actor,
      );
      if (round2(money(excessRefundResult.deposit)).gt(newPrice)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن تخفيض سعر الأمر دون تسوية فرق العربون فوراً",
            why: `يبقى العربون (${round2(money(excessRefundResult.deposit)).toFixed(2)} د.ع) أكبر من السعر الجديد (${newPrice.toFixed(2)} د.ع) لأن الرد غير النقدي يتطلب اعتماد المالك المباشر قبل التنفيذ`,
            doThis: "اطلب من المالك اعتماد التعديل مع مرجع رد البطاقة فوراً، أو أتمم رد فرق العربون أولاً ثم عدّل سعر الأمر",
          }),
        });
      }
      extraNotes.excessDepositRefunded = {
        amount: toDbMoney(excessAmount),
        refundRail: input.refundExcessDeposit.refundRail,
        receiptIds: excessRefundResult.refundReceiptIds,
      };
    }
    if (!newPrice.eq(money(wo.salePrice ?? "0"))) {
      patch.salePrice = toDbMoney(newPrice);
    }
  }

  if (input.dueDate !== undefined) {
    const currentDue = wo.dueDate
      ? wo.dueDate instanceof Date
        ? wo.dueDate.toISOString().slice(0, 10)
        : String(wo.dueDate).slice(0, 10)
      : null;
    if ((input.dueDate ?? null) !== currentDue) {
      patch.dueDate = input.dueDate ? new Date(input.dueDate) : null;
    }
  }
  if (input.priority !== undefined && (input.priority ?? "NORMAL") !== wo.priority) {
    patch.priority = input.priority ?? "NORMAL";
  }

  // ── تغيير العميل (بما في ذلك بعد العربون/البدء عبر COMMERCIAL_EDIT معتمد) ──
  let customerReassignedInfo: { fromCustomerId: number | null; toCustomerId: number | null } | null = null;
  if (input.customerId !== undefined) {
    const prevCustomerId = wo.customerId == null ? null : Number(wo.customerId);
    const nextCustomerId = input.customerId == null ? null : Number(input.customerId);
    if (prevCustomerId !== nextCustomerId) {
      if (nextCustomerId != null) {
        const [cust] = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(eq(customers.id, nextCustomerId))
          .limit(1);
        if (!cust) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "العميل الجديد غير موجود",
              why: `لم يُعثر على عميل بالمعرّف #${nextCustomerId}`,
              doThis: "اختر عميلاً مسجلاً صحيحاً ثم أعد الحفظ",
            }),
          });
        }
      }
      // التحقق من غياب أجور إضافية نشطة مربوطة بالأمر قبل نقل العميل حتى لا تبقى الذمة على العميل القديم
      const linkedChargeEvents = await tx
        .select({ payload: workOrderEvents.payload })
        .from(workOrderEvents)
        .where(
          and(
            eq(workOrderEvents.workOrderId, input.workOrderId),
            eq(workOrderEvents.eventType, "CHECKOUT_CHARGES_LINKED"),
          ),
        );
      const linkedChargeIds: number[] = [];
      for (const ev of linkedChargeEvents) {
        let parsed: unknown = ev.payload;
        if (typeof parsed === "string") {
          try {
            parsed = JSON.parse(parsed);
          } catch {
            parsed = null;
          }
        }
        const rawIds =
          parsed &&
          typeof parsed === "object" &&
          Array.isArray((parsed as { chargeIds?: unknown }).chargeIds)
            ? (parsed as { chargeIds: unknown[] }).chargeIds
            : [];
        for (const rawId of rawIds) {
          const numId = Number(rawId);
          if (
            Number.isSafeInteger(numId) &&
            numId > 0 &&
            !linkedChargeIds.includes(numId)
          ) {
            linkedChargeIds.push(numId);
          }
        }
      }
      const activeLinkedCharges =
        linkedChargeIds.length > 0
          ? await tx
              .select({ id: fulfillmentCharges.id })
              .from(fulfillmentCharges)
              .where(
                and(
                  inArray(fulfillmentCharges.id, linkedChargeIds),
                  sql`${fulfillmentCharges.status} NOT IN ('CANCELLED', 'VOIDED')`,
                ),
              )
              .limit(1)
          : [];
      if (activeLinkedCharges.length > 0) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تغيير عميل أمر الشغل لوجود أجور إضافية نشطة مرتبطة به",
            why: "الأجور الإضافية المقيّدة على الأمر تحمل ذمّة على العميل السابق ولا يجوز فصلها عنه تلقائياً.",
            doThis: "ألغِ أو سوِّ الأجور الإضافية المرتبطة بأمر الشغل أولاً ثم أعد تغيير العميل.",
          }),
        });
      }
      if (appliedDeposits.length > 0 && wo.draftId != null) {
        // تحقق هل مسودة الدفع مشتركة مع أوامر شغل أخرى أم تخص هذا الأمر وحده
        const siblingOrders = await tx
          .select({ id: workOrders.id })
          .from(workOrders)
          .where(
            and(
              eq(workOrders.draftId, Number(wo.draftId)),
              ne(workOrders.id, input.workOrderId),
            ),
          )
          .limit(1);
        if (siblingOrders.length > 0) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر نقل العميل لوجود دفعة عربون مشتركة مع أوامر أخرى",
              why: "عربون هذا الطلب مرتبط بمسودة سلة تضم أكثر من أمر شغل للعميل السابق",
              doThis: "افصل الطلب أو ألغه وأنشئ طلباً مستقلاً للعميل الجديد",
            }),
          });
        }
        await tx
          .update(orderPayments)
          .set({ customerId: nextCustomerId })
          .where(eq(orderPayments.draftId, Number(wo.draftId)));
      }
      // تحديث إيصالات الأمر غير المشتركة (المرتبطة مباشرة بـ workOrderId وبدون invoiceId)
      const directDepositAfter = excessRefundResult
        ? round2(money(excessRefundResult.deposit))
        : round2(money(wo.deposit ?? "0"));
      await tx
        .update(receipts)
        .set({
          partyType: nextCustomerId != null ? "CUSTOMER" : "OTHER",
          partyId: nextCustomerId,
        })
        .where(
          and(
            eq(receipts.workOrderId, input.workOrderId),
            or(eq(receipts.direction, "IN"), eq(receipts.direction, "OUT")),
          ),
        );
      if (directDepositAfter.gt(0)) {
        const reclassSource = {
          roleDebits: { OTHER_LIABILITY: directDepositAfter },
          roleCredits: { OTHER_LIABILITY: directDepositAfter },
        };
        await postEntry(tx, {
          entryType: "ADJUST",
          dedupeKey: `WO-CUST-REASSIGN:${input.workOrderId}:v${currentVersion}`,
          branchId: Number(wo.branchId),
          customerId: nextCustomerId,
          amount: directDepositAfter,
          notes: `نقل عميل أمر الشغل ${wo.orderNumber} من #${prevCustomerId ?? "عابر"} إلى #${nextCustomerId ?? "عابر"} — ${reason}`,
          createdBy: actor.userId,
          postingIntent: createPostingIntent(
            "ADJUST_WO_CUSTOMER_REASSIGN",
            "ADJUST",
            [
              debitLine("OTHER_LIABILITY", directDepositAfter),
              creditLine("OTHER_LIABILITY", directDepositAfter),
            ],
            reclassSource,
          ),
          postingSourceComponents: reclassSource,
        });
      }
      patch.customerId = nextCustomerId;
      customerReassignedInfo = { fromCustomerId: prevCustomerId, toCustomerId: nextCustomerId };
    }
  }

  if (input.contactName !== undefined) {
    const next = input.contactName?.trim() || null;
    if (next !== (wo.contactName ?? null)) patch.contactName = next;
  }
  if (input.contactPhone !== undefined) {
    const next = input.contactPhone?.trim() || null;
    if (next !== (wo.contactPhone ?? null)) patch.contactPhone = next;
  }
  if (input.receptionChannel !== undefined && (input.receptionChannel ?? "WALK_IN") !== wo.receptionChannel) {
    patch.receptionChannel = input.receptionChannel ?? "WALK_IN";
  }
  if (input.channelHandle !== undefined) {
    const next = input.channelHandle?.trim() || null;
    if (next !== (wo.channelHandle ?? null)) patch.channelHandle = next;
  }

  // ── تعديل الكمية والصنف الأساس ذرياً مع تسوية المخزون وWIP عند البدء ──
  const nextQuantity = input.quantity !== undefined ? Number(input.quantity) : Number(wo.quantity ?? 1);
  if (input.quantity !== undefined && (!Number.isSafeInteger(nextQuantity) || nextQuantity <= 0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "كمية أمر الشغل غير صالحة",
        why: "يجب أن تكون الكمية عدداً صحيحاً موجباً (1 فأكثر)",
        doThis: "أدخل كمية صحيحة موجبة ثم أعد الحفظ",
      }),
    });
  }

  const prevBaseVariantId = wo.baseVariantId == null ? null : Number(wo.baseVariantId);
  const prevBaseUnitId = wo.baseProductUnitId == null ? null : Number(wo.baseProductUnitId);
  const prevBaseBaseQty = wo.baseBaseQuantity == null ? null : Number(wo.baseBaseQuantity);
  const prevBaseConsumes = wo.baseConsumesInventory === true;

  const targetBaseVariantId =
    input.baseVariantId !== undefined ? input.baseVariantId : prevBaseVariantId;
  const targetBaseUnitIdInput =
    input.baseProductUnitId !== undefined
      ? input.baseProductUnitId
      : targetBaseVariantId === prevBaseVariantId
        ? prevBaseUnitId
        : null;

  const baseOrQtyChanged =
    nextQuantity !== Number(wo.quantity ?? 1) ||
    targetBaseVariantId !== prevBaseVariantId ||
    targetBaseUnitIdInput !== prevBaseUnitId;

  if (baseOrQtyChanged) {
    if (targetBaseVariantId == null && input.baseProductUnitId != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر حفظ وحدة بلا صنف أساس",
          why: "تم تحديد وحدة قياس دون تحديد صنف أساس للطلب",
          doThis: "اختر الصنف الأساس مع وحدته أو اتركهما معاً لخدمة طباعة خالصة",
        }),
      });
    }

    let nextBaseUnitId: number | null = null;
    let nextBaseBaseQty: number | null = null;
    let nextBaseConsumes: boolean | null = null;
    let nextVariantMaterialInfo: Awaited<ReturnType<typeof assertStockedOwnedMaterials>> | null = null;

    if (targetBaseVariantId != null) {
      const [variantRow] = await tx
        .select({
          id: productVariants.id,
          isService: products.isService,
          productName: products.name,
          productActive: products.isActive,
          variantActive: productVariants.isActive,
        })
        .from(productVariants)
        .innerJoin(products, eq(productVariants.productId, products.id))
        .where(eq(productVariants.id, targetBaseVariantId))
        .limit(1);
      if (!variantRow) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "الصنف الأساس المختار غير موجود",
            why: `لم يُعثر على متغيّر المنتج #${targetBaseVariantId}`,
            doThis: "اختر صنفاً نشطاً من الكتالوج ثم أعد الحفظ",
          }),
        });
      }
      if (variantRow.productActive !== true || variantRow.variantActive !== true) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `الصنف الأساس «${variantRow.productName}» معطّل`,
            why: "لا يمكن ربط أمر الشغل بصنف أو متغيّر غير نشط",
            doThis: "فعّل الصنف أولاً أو اختر صنفاً نشطاً آخر",
          }),
        });
      }
      nextBaseConsumes = variantRow.isService !== true;

      const selectedUnitRows =
        targetBaseUnitIdInput != null
          ? await tx
              .select({
                id: productUnits.id,
                variantId: productUnits.variantId,
                conversionFactor: productUnits.conversionFactor,
                isActive: productUnits.isActive,
              })
              .from(productUnits)
              .where(eq(productUnits.id, targetBaseUnitIdInput))
              .for("update")
              .limit(1)
          : await tx
              .select({
                id: productUnits.id,
                variantId: productUnits.variantId,
                conversionFactor: productUnits.conversionFactor,
                isActive: productUnits.isActive,
              })
              .from(productUnits)
              .where(
                and(
                  eq(productUnits.variantId, targetBaseVariantId),
                  eq(productUnits.isActive, true),
                ),
              )
              .orderBy(desc(productUnits.isBaseUnit), asc(productUnits.id))
              .for("update")
              .limit(1);
      const selectedUnit = selectedUnitRows[0];
      if (
        !selectedUnit ||
        Number(selectedUnit.variantId) !== targetBaseVariantId ||
        selectedUnit.isActive !== true
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تثبيت وحدة الصنف الأساس",
            why: "الوحدة المختارة لا تخص الصنف الأساس أو أنها معطلة",
            doThis: "اختر وحدة نشطة تابعة للصنف ثم أعد الحفظ",
          }),
        });
      }
      nextBaseUnitId = Number(selectedUnit.id);
      const computedBaseQty = exactRecipeMaterialQuantity(
        String(selectedUnit.conversionFactor),
        nextQuantity,
        "كمية الصنف الأساس",
      );
      if (!Number.isSafeInteger(computedBaseQty) || computedBaseQty <= 0) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "كمية الوحدة الأساسية الناتجة غير صالحة للفوترة",
            why: `حاصل تحويل الوحدة (${computedBaseQty}) ليس عدداً صحيحاً موجباً`,
            doThis: "اختر كمية أو وحدة تنتج عدداً صحيحاً موجباً بالوحدة الأساسية",
          }),
        });
      }
      nextBaseBaseQty = computedBaseQty;
      if (nextBaseConsumes) {
        nextVariantMaterialInfo = await assertStockedOwnedMaterials(
          tx,
          [targetBaseVariantId],
          "الصنف الأساس لأمر الشغل",
        );
      }
    }

    const existingBaseRow = (
      await tx
        .select()
        .from(workOrderMaterials)
        .where(
          and(
            eq(workOrderMaterials.workOrderId, input.workOrderId),
            eq(workOrderMaterials.isBaseMaterial, true),
          ),
        )
        .for("update")
        .limit(1)
    )[0];

    const isConsumed = wo.status === "IN_PROGRESS" || wo.status === "READY";
    if (!isConsumed) {
      // RECEIVED: لا استهلاك مخزني بعد — نحدث سطر المادة الأساس مع التحقق من التوفر
      if (nextBaseConsumes && targetBaseVariantId != null && nextBaseBaseQty != null && nextVariantMaterialInfo) {
        await assertWorkOrderMaterialAvailabilityTx(
          tx,
          Number(wo.branchId),
          [{ variantId: targetBaseVariantId, baseQuantity: nextBaseBaseQty }],
          nextVariantMaterialInfo,
          { excludeWorkOrderId: input.workOrderId },
        );
      }
      if (existingBaseRow) {
        // حذف السطر القديم أولاً قبل الإدراج احتراماً للقيد الفريد uq_wom_one_base_material
        await tx.delete(workOrderMaterials).where(eq(workOrderMaterials.id, Number(existingBaseRow.id)));
      }
      if (nextBaseConsumes && targetBaseVariantId != null && nextBaseBaseQty != null) {
        await tx.insert(workOrderMaterials).values({
          workOrderId: input.workOrderId,
          variantId: targetBaseVariantId,
          baseQuantity: nextBaseBaseQty,
          isBaseMaterial: true,
          unitCost: "0.00",
          lineCost: "0.00",
        });
      }
    } else {
      // IN_PROGRESS / READY: تسوية فرق المخزون وWIP ذرياً
      let materialsCostDelta = money(0);
      const samePhysicalVariant =
        prevBaseConsumes &&
        nextBaseConsumes === true &&
        existingBaseRow != null &&
        Number(existingBaseRow.variantId) === targetBaseVariantId;

      if (samePhysicalVariant && nextBaseBaseQty != null && targetBaseVariantId != null) {
        const oldQty = Number(existingBaseRow.baseQuantity);
        if (nextBaseBaseQty > oldQty) {
          const addQty = subtractQuantities(nextBaseBaseQty, oldQty);
          const [vRow] = await tx
            .select({ costPrice: productVariants.costPrice })
            .from(productVariants)
            .where(eq(productVariants.id, targetBaseVariantId))
            .limit(1);
          await applyMovement(tx, {
            variantId: targetBaseVariantId,
            branchId: Number(wo.branchId),
            movementType: "OUT",
            baseQuantity: addQty,
            referenceType: "WORK_ORDER",
            referenceId: input.workOrderId,
            documentNumber: wo.orderNumber,
            createdBy: actor.userId,
          });
          const addCost = round2(money(vRow?.costPrice ?? "0").mul(addQty));
          const newLineCost = round2(money(existingBaseRow.lineCost).plus(addCost));
          const newUnitCost = round2(newLineCost.div(nextBaseBaseQty));
          await tx
            .update(workOrderMaterials)
            .set({
              baseQuantity: nextBaseBaseQty,
              unitCost: toDbMoney(newUnitCost),
              lineCost: toDbMoney(newLineCost),
            })
            .where(eq(workOrderMaterials.id, Number(existingBaseRow.id)));
          if (addCost.gt(0)) {
            const src = { roleDebits: { WORK_IN_PROGRESS: addCost }, roleCredits: { INVENTORY: addCost } };
            await postEntry(tx, {
              entryType: "ADJUST",
              dedupeKey: `WO-BASE-ADD:${input.workOrderId}:v${currentVersion}`,
              branchId: Number(wo.branchId),
              cost: addCost,
              amount: addCost,
              notes: `زيادة كمية الصنف الأساس لأمر الشغل ${wo.orderNumber} — ${reason}`,
              createdBy: actor.userId,
              postingIntent: createPostingIntent(
                "ADJUST_WIP_CONSUME",
                "ADJUST",
                signedPostingLines("WORK_IN_PROGRESS", "INVENTORY", addCost),
                src,
              ),
              postingSourceComponents: src,
            });
            materialsCostDelta = materialsCostDelta.plus(addCost);
          }
        } else if (nextBaseBaseQty < oldQty) {
          const reduceQty = subtractQuantities(oldQty, nextBaseBaseQty);
          const disp = input.oldBaseDisposition ?? { returnBase: reduceQty, wasteBase: 0 };
          if (
            !isQuantity(disp.returnBase) ||
            !isQuantity(disp.wasteBase) ||
            disp.returnBase < 0 ||
            disp.wasteBase < 0 ||
            !quantityDecimal(disp.returnBase).plus(disp.wasteBase).eq(reduceQty)
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "توزيع الراجع والهدر لا يطابق الكمية المخفَّضة",
                why: `مجموع الراجع (${disp.returnBase}) والهدر (${disp.wasteBase}) يجب أن يساوي الفرق المخفَّض (${reduceQty})`,
                doThis: "حدّد بدقة كم يعود للمخزون صالحاً وكم يُسجّل هدراً",
              }),
            });
          }
          const reducedSplit = splitWorkOrderMaterialValue(existingBaseRow, reduceQty);
          const reducedVal = reducedSplit.returnedValue;
          const retRatio = reduceQty > 0 ? quantityDecimal(disp.returnBase).div(reduceQty) : new Decimal(0);
          const returnCost = disp.returnBase > 0 ? round2(reducedVal.mul(retRatio)) : money(0);
          const wasteCost = round2(Decimal.max(0, reducedVal.minus(returnCost)));

          if (disp.returnBase > 0) {
            await applyValuedInboundMovement(tx, {
              variantId: targetBaseVariantId,
              branchId: Number(wo.branchId),
              baseQuantity: disp.returnBase,
              historicalValue: returnCost,
              referenceType: "WORK_ORDER_CANCEL",
              referenceId: input.workOrderId,
              documentNumber: wo.orderNumber,
              createdBy: actor.userId,
            });
            if (returnCost.gt(0)) {
              const retSrc = { roleDebits: { INVENTORY: returnCost }, roleCredits: { WORK_IN_PROGRESS: returnCost } };
              await postEntry(tx, {
                entryType: "ADJUST",
                dedupeKey: `WO-BASE-RET:${input.workOrderId}:v${currentVersion}`,
                branchId: Number(wo.branchId),
                cost: returnCost,
                amount: returnCost,
                notes: `ردّ فرق الصنف الأساس لأمر الشغل ${wo.orderNumber} — ${reason}`,
                createdBy: actor.userId,
                postingIntent: createPostingIntent(
                  "ADJUST_WIP_CANCEL",
                  "ADJUST",
                  [debitLine("INVENTORY", returnCost), creditLine("WORK_IN_PROGRESS", returnCost)],
                  retSrc,
                ),
                postingSourceComponents: retSrc,
              });
            }
          }
          if (wasteCost.gt(0)) {
            const wasteSrc = { roleDebits: { LOSSES: wasteCost }, roleCredits: { WORK_IN_PROGRESS: wasteCost } };
            await postEntry(tx, {
              entryType: "ADJUST",
              dedupeKey: `WO-BASE-WASTE:${input.workOrderId}:v${currentVersion}`,
              branchId: Number(wo.branchId),
              cost: wasteCost,
              profit: wasteCost.neg(),
              amount: wasteCost,
              notes: `هدر فرق الصنف الأساس لأمر الشغل ${wo.orderNumber} — ${reason}`,
              createdBy: actor.userId,
              postingIntent: createPostingIntent(
                "ADJUST_WIP_WASTE",
                "ADJUST",
                [debitLine("LOSSES", wasteCost), creditLine("WORK_IN_PROGRESS", wasteCost)],
                wasteSrc,
              ),
              postingSourceComponents: wasteSrc,
            });
          }
          const remainingLineCost = round2(Decimal.max(0, money(existingBaseRow.lineCost).minus(reducedVal)));
          const remainingUnitCost = nextBaseBaseQty > 0 ? round2(remainingLineCost.div(nextBaseBaseQty)) : money(0);
          await tx
            .update(workOrderMaterials)
            .set({
              baseQuantity: nextBaseBaseQty,
              unitCost: toDbMoney(remainingUnitCost),
              lineCost: toDbMoney(remainingLineCost),
            })
            .where(eq(workOrderMaterials.id, Number(existingBaseRow.id)));
          materialsCostDelta = materialsCostDelta.minus(reducedVal);
        }
      } else {
        // استبدال الصنف الأساس بصنف آخر أو التحويل من/إلى خدمة
        if (existingBaseRow) {
          const oldQty = Number(existingBaseRow.baseQuantity);
          const oldVariantId = Number(existingBaseRow.variantId);
          const disp = input.oldBaseDisposition ?? { returnBase: oldQty, wasteBase: 0 };
          if (
            !isQuantity(disp.returnBase) ||
            !isQuantity(disp.wasteBase) ||
            disp.returnBase < 0 ||
            disp.wasteBase < 0 ||
            !quantityDecimal(disp.returnBase).plus(disp.wasteBase).eq(oldQty)
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "توزيع الراجع والهدر للصنف الأساس السابق غير متطابق",
                why: `مجموع الراجع (${disp.returnBase}) والهدر (${disp.wasteBase}) يجب أن يساوي الكمية المستهلكة السابقة (${oldQty})`,
                doThis: "حدّد كمية السليم العائد للمخزون والتالف المسجّل هدراً للصنف السابق",
              }),
            });
          }
          const oldLineVal = round2(money(existingBaseRow.lineCost));
          const retSplit = splitWorkOrderMaterialValue(existingBaseRow, disp.returnBase);
          const returnCost = disp.returnBase > 0 ? retSplit.returnedValue : money(0);
          const wasteCost = round2(Decimal.max(0, oldLineVal.minus(returnCost)));

          if (disp.returnBase > 0) {
            const oldScope = await lockEconomicInventoryScope(tx, [oldVariantId]);
            const oldVarInfo = await readEconomicVariant(tx, oldScope, oldVariantId);
            if (!oldVarInfo.product.isService && !oldVarInfo.product.isBundle) {
              await applyValuedInboundMovement(tx, {
                variantId: oldVariantId,
                branchId: Number(wo.branchId),
                baseQuantity: disp.returnBase,
                historicalValue: returnCost,
                referenceType: "WORK_ORDER_CANCEL",
                referenceId: input.workOrderId,
                documentNumber: wo.orderNumber,
                createdBy: actor.userId,
              });
            }
            if (returnCost.gt(0)) {
              const retSrc = { roleDebits: { INVENTORY: returnCost }, roleCredits: { WORK_IN_PROGRESS: returnCost } };
              await postEntry(tx, {
                entryType: "ADJUST",
                dedupeKey: `WO-BASE-SWAP-RET:${input.workOrderId}:v${currentVersion}`,
                branchId: Number(wo.branchId),
                cost: returnCost,
                amount: returnCost,
                notes: `ردّ الصنف الأساس السابق عند الاستبدال في أمر الشغل ${wo.orderNumber} — ${reason}`,
                createdBy: actor.userId,
                postingIntent: createPostingIntent(
                  "ADJUST_WIP_CANCEL",
                  "ADJUST",
                  [debitLine("INVENTORY", returnCost), creditLine("WORK_IN_PROGRESS", returnCost)],
                  retSrc,
                ),
                postingSourceComponents: retSrc,
              });
            }
          }
          if (wasteCost.gt(0)) {
            const wasteSrc = { roleDebits: { LOSSES: wasteCost }, roleCredits: { WORK_IN_PROGRESS: wasteCost } };
            await postEntry(tx, {
              entryType: "ADJUST",
              dedupeKey: `WO-BASE-SWAP-WASTE:${input.workOrderId}:v${currentVersion}`,
              branchId: Number(wo.branchId),
              cost: wasteCost,
              profit: wasteCost.neg(),
              amount: wasteCost,
              notes: `هدر الصنف الأساس السابق عند الاستبدال في أمر الشغل ${wo.orderNumber} — ${reason}`,
              createdBy: actor.userId,
              postingIntent: createPostingIntent(
                "ADJUST_WIP_WASTE",
                "ADJUST",
                [debitLine("LOSSES", wasteCost), creditLine("WORK_IN_PROGRESS", wasteCost)],
                wasteSrc,
              ),
              postingSourceComponents: wasteSrc,
            });
          }
          // حذف سطر الأساس القديم أولاً (قيد uq_wom_one_base_material)
          await tx.delete(workOrderMaterials).where(eq(workOrderMaterials.id, Number(existingBaseRow.id)));
          materialsCostDelta = materialsCostDelta.minus(oldLineVal);
        }

        if (nextBaseConsumes && targetBaseVariantId != null && nextBaseBaseQty != null) {
          const [vRow] = await tx
            .select({ costPrice: productVariants.costPrice })
            .from(productVariants)
            .where(eq(productVariants.id, targetBaseVariantId))
            .limit(1);
          await applyMovement(tx, {
            variantId: targetBaseVariantId,
            branchId: Number(wo.branchId),
            movementType: "OUT",
            baseQuantity: nextBaseBaseQty,
            referenceType: "WORK_ORDER",
            referenceId: input.workOrderId,
            documentNumber: wo.orderNumber,
            createdBy: actor.userId,
          });
          const newCost = round2(money(vRow?.costPrice ?? "0").mul(nextBaseBaseQty));
          const newUnitCost = nextBaseBaseQty > 0 ? round2(newCost.div(nextBaseBaseQty)) : money(0);
          await tx.insert(workOrderMaterials).values({
            workOrderId: input.workOrderId,
            variantId: targetBaseVariantId,
            baseQuantity: nextBaseBaseQty,
            isBaseMaterial: true,
            unitCost: toDbMoney(newUnitCost),
            lineCost: toDbMoney(newCost),
          });
          if (newCost.gt(0)) {
            const src = { roleDebits: { WORK_IN_PROGRESS: newCost }, roleCredits: { INVENTORY: newCost } };
            await postEntry(tx, {
              entryType: "ADJUST",
              dedupeKey: `WO-BASE-SWAP-CONSUME:${input.workOrderId}:v${currentVersion}`,
              branchId: Number(wo.branchId),
              cost: newCost,
              amount: newCost,
              notes: `استهلاك الصنف الأساس الجديد لأمر الشغل ${wo.orderNumber} — ${reason}`,
              createdBy: actor.userId,
              postingIntent: createPostingIntent(
                "ADJUST_WIP_CONSUME",
                "ADJUST",
                signedPostingLines("WORK_IN_PROGRESS", "INVENTORY", newCost),
                src,
              ),
              postingSourceComponents: src,
            });
            materialsCostDelta = materialsCostDelta.plus(newCost);
          }
        }
      }

      if (!materialsCostDelta.isZero()) {
        const nextMatCost = round2(Decimal.max(0, money(wo.materialsCost ?? "0").plus(materialsCostDelta)));
        patch.materialsCost = toDbMoney(nextMatCost);
      }
      patch.materialsEditedAt = new Date();
      patch.materialsEditedBy = actor.userId;
      patch.materialsEditCount = Number(wo.materialsEditCount ?? 0) + 1;
    }

    patch.quantity = nextQuantity;
    patch.baseVariantId = targetBaseVariantId;
    patch.baseProductUnitId = nextBaseUnitId;
    patch.baseBaseQuantity = nextBaseBaseQty;
    patch.baseConsumesInventory = nextBaseConsumes;
    extraNotes.baseSnapshotUpdated = {
      from: {
        quantity: Number(wo.quantity ?? 1),
        baseVariantId: prevBaseVariantId,
        baseProductUnitId: prevBaseUnitId,
        baseBaseQuantity: prevBaseBaseQty,
      },
      to: {
        quantity: nextQuantity,
        baseVariantId: targetBaseVariantId,
        baseProductUnitId: nextBaseUnitId,
        baseBaseQuantity: nextBaseBaseQty,
      },
    };
  }

  if (Object.keys(patch).length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا توجد تعديلات لحفظها",
        why: "جميع الحقول المرسلة تطابق القيم الحالية لأمر الشغل",
        doThis: "عدّل حقلاً واحداً على الأقل قبل الحفظ",
      }),
    });
  }
  for (const key of Object.keys(patch)) before[key] = (wo as Record<string, unknown>)[key];

  await tx.update(workOrders).set(patch).where(eq(workOrders.id, input.workOrderId));

  await recordWorkOrderEvent(tx, {
    workOrderId: input.workOrderId,
    eventType: "COMMERCIAL_UPDATED",
    payload: {
      before,
      patch,
      reason,
      controlRequestId: control.approvedControlRequestId ?? null,
      ...extraNotes,
    },
    actorUserId: actor.userId,
    branchId: Number(wo.branchId),
    seq:
      control.approvedControlRequestId != null
        ? `control-${control.approvedControlRequestId}`
        : `v${currentVersion}`,
  });

  if (customerReassignedInfo) {
    await recordWorkOrderEvent(tx, {
      workOrderId: input.workOrderId,
      eventType: "CUSTOMER_REASSIGNED",
      payload: {
        ...customerReassignedInfo,
        reason,
        controlRequestId: control.approvedControlRequestId ?? null,
      },
      actorUserId: actor.userId,
      branchId: Number(wo.branchId),
      seq:
        control.approvedControlRequestId != null
          ? `control-${control.approvedControlRequestId}`
          : `v${currentVersion}`,
    });
  }

  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: Number(wo.branchId) },
    {
      action: "workOrder.update",
      entityType: "workOrder",
      entityId: input.workOrderId,
      branchId: Number(wo.branchId),
      oldValue: before,
      newValue: {
        ...patch,
        reason,
        controlRequestId: control.approvedControlRequestId ?? null,
        ...extraNotes,
      },
    },
  );

  return {
    workOrderId: input.workOrderId,
    before,
    patch,
    excessDepositRefunded: excessRefundResult
      ? {
          amount: excessRefundResult.refundedAmount,
          newDeposit: excessRefundResult.deposit,
          receiptIds: excessRefundResult.refundReceiptIds,
        }
      : null,
    version: currentVersion + (excessRefundResult ? 2 : 1),
  };
}

export async function updateWorkOrder(
  input: UpdateWorkOrderInput,
  actor: Actor & { role?: string },
) {
  return withTx((tx) => updateWorkOrderInTx(tx, input, actor));
}
