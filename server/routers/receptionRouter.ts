import { receptionComposedPaymentsSchema } from "../services/reception/splitPayments";
import { recipeSelectionsSchema } from "@shared/recipeVariantSelection";
import {checkoutChargesFields,checkoutChargesIntentSchema,checkoutChargeOptionsSchema,listCheckoutChargeOptions,chargeOnlyCheckoutSchema,createChargeOnlyCheckout,readCheckoutChargesMetadataTx} from "../services/checkoutCharges";
import { initiateExternalPaymentAttempt, confirmExternalPaymentAttempt } from "../services/posExternalPayment";
// راوتر محطة خدمة الزبائن — ش١ من docs/reception-cashier-system-design-2026-08-05.md §٦.
//
// تستعمل المحطة صلاحيات الاستقبال القائمة؛ فحص التشابه القرائي وحده يقبل أيضاً صلاحية
// تجهيز المتجر القائمة لأنه يخدم شاشة تجهيز الطلبات. لا يفتح ذلك تحرير المسوّدات أو المال.
// workordersReadProcedure مرفوضة هنا عمداً — V9: بوّابة خريطةٍ بلا قائمة أدوار تفتح الطابور
// لـwarehouse/user/auditor.
import { WORK_ORDER_CHANNELS } from "@shared/receptionChannel";
import { isQuantity } from "@shared/quantity";
import { PRINT_MATERIAL_CONSUMPTION_BASES } from "@shared/workOrderInvoiceContract";
import { appErrorMessage } from "@shared/errors";
import { canUserWaiveDeliveryFee } from "@shared/deliveryFeeCollection";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { nonNegMoneyString, positiveMoneyString } from "../lib/schemas";
import { money } from "../services/money";
import { assertValidImageDataUrl } from "../lib/imageValidation";
import {
  cancelDraft,
  collectDeposit,
  collectOnReceptionInvoice,
  convertHandoverInvoiceToCredit,
  commitDraft,
  getDraft,
  getReceptionInvoiceBranchId,
  listDraftPayments,
  listDrafts,
  listReceptionInvoices,
  promoteDraft,
  resolvePromotedDraft,
  refundDeposit,
  syncDraft,
} from "../services/reception";
import { verifyManagerApproval } from "./saleRouter";
import { managerApprovalSchema } from "@shared/managerApproval";
import { retryOnDeadlock } from "../lib/retryDeadlock";
import { retryOnDup } from "../lib/retryDup";
import { canCrossBranches } from "../lib/branchAuthority";
import { router, workordersCashierProcedure, workordersExecProcedure,
  receptionDuplicateReadProcedure,
} from "../trpc";
import { auditMetadataFromContext, logAudit } from "../services/auditService";
import { POS_EXTERNAL_PAYMENT_DISABLED_MESSAGE, isPosPaymentMethodEnabled,
} from "@shared/posPaymentPolicy";
import { getReceptionDuplicateOrders } from "../services/reception/duplicateOrders";
import { onlineOrderCommandSummary } from "../services/storeAdmin/orderFulfillmentService";
import { RECEPTION_CHANNELS } from "@shared/receptionChannel";
import {withTx} from "../services/tx";

/** عزل الفرع (نمط deliveryRouter.effectiveBranch): المرتفعون يعبرون بـbranchId صريح؛
 *  غيرهم يُجبَرون على فرعهم، وغيابه = FORBIDDEN. */
function effectiveBranch(
  ctx: { user: { role?: string | null; isOwner?: boolean | null; branchId?: number | null } },
  requested?: number | null,
) {
  const elevated = canCrossBranches(ctx.user);
  if (elevated) {
    return requested ?? (ctx.user.branchId != null ? Number(ctx.user.branchId) : null);
  }
  if (requested != null && ctx.user.branchId != null && Number(requested) !== Number(ctx.user.branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر تنفيذ العملية على فرع اخر",
        why: "حسابك مقيد بفرعه المسند ولا يملك صلاحية عبور الفروع",
        doThis: "استخدم الفرع المسند لحسابك او راجع مسؤول النظام",
      }),
    });
  }
  return ctx.user.branchId != null ? Number(ctx.user.branchId) : null;
}

// ش٥: TELECOM (رصيد زين) يبقى في **فلتر القراءة** فقط — قبضُه على الفاتورة مرفوض بنيوياً
// (مساره شاشة البطاقات الرقمية). أمّا البطاقة/التحويل/المحفظة فمقبوضة بمرجع العملية.
const payMethodEnum = z.enum(["CASH", "CARD", "TRANSFER", "WALLET", "TELECOM"]);
// المحطة لا تقبض بالصكوك (قرار المالك ٢٢/٧) فلا CHECK هنا؛ والـrefine يبقى حارساً على TELECOM.
const inboundPaymentMethod = payMethodEnum
  .refine(isPosPaymentMethodEnabled, { message: POS_EXTERNAL_PAYMENT_DISABLED_MESSAGE,
});

// ش٢ — عقود المسوّدة (§٦): بوّابة **exec** (كاشير/مدير/فنّي طباعة — المسوّدة بلا مالٍ فتُحرَّر
// بأوسع أدوار المحطة)؛ التثبيت والمال يبقيان خلف بوّابة الكاشير (ش٣/ش٤).
const quantityString = z.string().regex(/^\d+(\.\d{1,3})?$/, "كمية غير صالحة");
const draftMaterialItemSchema = z.object({
  variantId: z.number().int().positive(),
  productUnitId: z.number().int().positive().nullish(),
  baseQuantity: z
    .number()
    .positive("كمية المادة يجب أن تكون أكبر من صفر")
    .refine(isQuantity, "كمية المادة تقبل حتى ٤ منازل عشرية"),
  quantity: z.union([z.string().max(32), z.number()]).nullish(),
  labelSnapshot: z.string().trim().max(255).nullish(),
  unitNameSnapshot: z.string().trim().max(64).nullish(),
  source: z
    .enum(["MANUAL", "RECIPE", "PRINT_CALCULATOR", "BASE_ITEM"])
    .nullish(),
  consumptionBasis: z.enum(PRINT_MATERIAL_CONSUMPTION_BASES).nullish(),
});

const draftLineSchema = z.object({
  lineKind: z.enum(["GOODS", "PRINT", "CUSTOM"]),
  sortOrder: z.number().int().min(0).optional(),
  variantId: z.number().int().positive().nullish(),
  productUnitId: z.number().int().positive().nullish(),
  quantity: quantityString,
  unitPrice: nonNegMoneyString,
  discountAmount: nonNegMoneyString.nullish(),
  promotionId: z.number().int().positive().nullish(),
  promotionDiscount: nonNegMoneyString.nullish(),
  title: z.string().trim().max(255).nullish(),
  customizationText: z.string().max(5000).nullish(),
  /** JSON نصّي [{url,caption,sortOrder}] — يُتحقَّق من كل صورة فيه أدناه. */
  designImages: z.string().max(8_000_000).nullish(),
  printSpec: z.string().max(20_000).nullish(),
  recipeSelections: recipeSelectionsSchema.optional(),
  materials: z.array(draftMaterialItemSchema).max(100).nullish(),
  materialsJson: z.array(draftMaterialItemSchema).max(100).nullish(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  assignedTo: z.number().int().positive().nullish(),
  priceOverride: z.boolean().optional(),
  lineRequestId: z.string().max(64).nullish(),
});
const draftHeaderSchema = z.object({
  checkoutCharges:checkoutChargesIntentSchema.nullish(),
  orderDelivery: z.object({
    partyId: z.number().int().min(0).nullish(),
    partyName: z.string().trim().max(255).nullish(),
    fee: nonNegMoneyString,
    feeCollection: z.enum(["COUNTER", "COURIER", "SHOP"]),
    recipientPhone: z.string().trim().max(32).nullish(),
    recipientName: z.string().trim().max(255).nullish(),
    address: z.string().trim().max(500).nullish(),
    governorate: z.string().trim().max(40).nullish(),
    externalTrackingRef: z.string().trim().max(100).nullish(),
  }).nullish(),
  customerId: z.number().int().positive().nullish(),
  contactName: z.string().trim().max(255).nullish(),
  contactPhone: z.string().trim().max(32).nullish(),
  priceTier: z.enum(["RETAIL", "WHOLESALE", "GOVERNMENT"]).nullish(),
  // القناة من القاموس الحاكم لا نصّاً حرّاً (١٩/٨): كان `z.string().max(20)` يقبل أيّ شيءٍ
  // ثمّ يصُبّه `commit.ts` بـ`as never` إلى عمود enum يرفضه ⤇ خطأ قاعدةٍ عند التثبيت
  // لا عند الإدخال، بعد أن أتمّ الموظّف السلّة كلّها.
  channel: z.enum(WORK_ORDER_CHANNELS).nullish(),
  channelHandle: z.string().trim().max(120).nullish(),
  conversationId: z.number().int().positive().nullish(),
  notes: z.string().max(2000).nullish(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
});
const draftPrintSpecObjectSchema = z.object({
  recipeSelections: recipeSelectionsSchema.optional(),
  selectedMaterials: z.array(draftMaterialItemSchema).max(100).optional(),
  paymentReceiptUrl: z.string().nullish(),
  paymentReceiptImages: z.array(z.object({ dataUrl: z.string(), name: z.string().nullish() }).passthrough()).optional(),
}).passthrough();

function assertDraftImages(lines: Array<{ designImages?: string | null; printSpec?: string | null }>) {
  for (const line of lines) {
    if (line.designImages) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.designImages);
      } catch {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "صور المسودة بصيغة غير صالحة",
            why: "تعذر قراءة مرفقات التصميم المرسلة ضمن سطر المسودة",
            doThis: "اعد ارفاق صورة التصميم ثم احفظ المسودة مجددا",
          }),
        });
      }
      if (!Array.isArray(parsed) || parsed.length > 11) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تجاوز الحد الاقصى لصور المسودة",
            why: "لا يسمح باكثر من 10 صور تصميم وايصال دفع واحد لكل سطر",
            doThis: "قلل عدد الصور المرفقة بالسطر ثم اعد المحاولة",
          }),
        });
      }
      for (const img of parsed as Array<{ url?: string }>) {
        if (img?.url) assertValidImageDataUrl(img.url, undefined, true);
      }
    }
    if (line.printSpec) {
      let parsedSpec: unknown;
      try {
        parsedSpec = JSON.parse(line.printSpec);
      } catch {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "مواصفات الطباعة او التخصيص غير صالحة",
            why: "تعذر تحليل بيانات المواصفات المرفقة بسطر المسودة",
            doThis: "افتح نافذة تخصيص السطر واعد حفظ المواصفات ثم حاول مجددا",
          }),
        });
      }
      const checked = draftPrintSpecObjectSchema.safeParse(parsedSpec);
      if (!checked.success || Array.isArray(parsedSpec)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "بنية مواصفات الطباعة غير صالحة",
            why: "تحتوي مواصفات السطر على حقول غير متوافقة مع عقد المسودة",
            doThis: "راجع مواصفات الطباعة للسطر واعد حفظها بشكل سليم",
          }),
        });
      }
      if (checked.data.paymentReceiptUrl) {
        assertValidImageDataUrl(checked.data.paymentReceiptUrl, undefined, true);
      }
      for (const recImg of checked.data.paymentReceiptImages ?? []) {
        if (recImg.dataUrl) assertValidImageDataUrl(recImg.dataUrl, undefined, true);
      }
    }
  }
}

export const receptionRouter = router({
  checkoutRecovery:workordersCashierProcedure.input(z.object({draftId:z.number().int().positive(),branchId:z.number().int().positive()})).query(async({input,ctx})=>{
    const branchId=effectiveBranch(ctx,input.branchId);
    if(branchId==null)throw new TRPCError({code:"FORBIDDEN",message:appErrorMessage({what:"تعذر استرجاع القبض",why:"لا فرع فعلي للحساب",doThis:"اختر الفرع المخول"})});
    const actor={userId:ctx.user.id,branchId,role:ctx.user.role,isOwner:ctx.user.isOwner};
    const draft=await getDraft(input.draftId,actor);
    if(draft.status!=="COMMITTED"||!draft.checkoutCharges)throw new TRPCError({code:"PRECONDITION_FAILED",message:appErrorMessage({what:"تعذر استرجاع القبض الموحد",why:"الطلب لا يحمل تثبيت أجور موحداً",doThis:"راجع مستند الطلب الأصلي قبل أي قبض جديد"})});
    const metadata=await withTx(tx=>readCheckoutChargesMetadataTx(tx,{branchId:Number(draft.branchId),clientRequestId:draft.commitRequestId},actor,"reception.draftCommit"),{gate:"NONE"});
    if(!metadata.checkoutPaymentSummary||!metadata.checkoutReceipts||!metadata.chargeAllocations)throw new TRPCError({code:"CONFLICT",message:appErrorMessage({what:"دليل القبض غير مكتمل",why:"الإيصال الأصلي لا يحمل التخصيصات المحفوظة",doThis:"راجع محاسب الفرع ولا تكرر القبض"})});
    return {recoveryToken:draft.commitRequestId,checkoutPaymentSummary:metadata.checkoutPaymentSummary,checkoutReceipts:metadata.checkoutReceipts,chargeAllocations:metadata.chargeAllocations};
  }),
  checkoutCharges:workordersCashierProcedure.input(chargeOnlyCheckoutSchema).mutation(({input,ctx})=>{
    const branchId=effectiveBranch(ctx,input.branchId);
    if(branchId==null)throw new TRPCError({code:"FORBIDDEN",message:appErrorMessage({what:"تعذر قبض أجور الاستقبال",why:"لا فرع فعلي مسند للحساب",doThis:"اختر الفرع المخول قبل القبض"})});
    return createChargeOnlyCheckout({...input,branchId},{userId:ctx.user.id,branchId,role:ctx.user.role,isOwner:ctx.user.isOwner},"PRINT_POS","workOrders.receptionCheckout");
  }),
  checkoutChargeOptions:workordersCashierProcedure.input(checkoutChargeOptionsSchema).query(({input,ctx})=>{
    const branchId=effectiveBranch(ctx,input.branchId);
    if(branchId==null)throw new TRPCError({code:"FORBIDDEN",message:appErrorMessage({what:"تعذر عرض أجور الاستقبال",why:"لا فرع فعلي مسند للحساب",doThis:"اختر الفرع المخول قبل عرض المطالبات"})});
    return listCheckoutChargeOptions({...input,branchId},{userId:ctx.user.id,branchId,role:ctx.user.role,isOwner:ctx.user.isOwner},"workOrders.receptionCheckout");
  }),
  initiateExternalPayment: workordersCashierProcedure.input(z.object({
    branchId:z.number().int().positive(),method:z.enum(["CARD","TRANSFER","WALLET"]),channel:z.enum(["PRINT_POS","SALES_COLLECTION"]).optional(),
    amount:positiveMoneyString,reference:z.string().trim().min(1).max(100),
    requestId:z.string().trim().min(1).max(80),deviceId:z.string().trim().min(1).max(64),
  })).mutation(({ctx,input})=>{
    const branchId=effectiveBranch(ctx,input.branchId);
    if(branchId==null)throw new TRPCError({code:"FORBIDDEN",message:appErrorMessage({what:"تعذّر تأكيد قبض الاستقبال",why:"لا فرع فعلي مسند للمستخدم",doThis:"اختر الفرع المخول أو اطلب إسناد حسابك إلى فرع قبل القبض"})});
    return initiateExternalPaymentAttempt({...input,branchId,channel:input.channel??"PRINT_POS"},{userId:ctx.user.id,branchId,role:ctx.user.role});
  }),
  confirmExternalPayment: workordersCashierProcedure.input(z.object({
    branchId:z.number().int().positive(),attemptId:z.number().int().positive(),deviceId:z.string().trim().min(1).max(64),channel:z.enum(["PRINT_POS","SALES_COLLECTION"]).optional(),
  })).mutation(({ctx,input})=>{
    const branchId=effectiveBranch(ctx,input.branchId);
    if(branchId==null)throw new TRPCError({code:"FORBIDDEN",message:appErrorMessage({what:"تعذّر تأكيد قبض الاستقبال",why:"لا فرع فعلي مسند للمستخدم",doThis:"اختر الفرع المخول أو اطلب إسناد حسابك إلى فرع قبل القبض"})});
    return confirmExternalPaymentAttempt({...input,branchId,channel:input.channel??"PRINT_POS"},{userId:ctx.user.id,branchId,role:ctx.user.role});
  }),

  onlineQueueSummary: receptionDuplicateReadProcedure
    .input(z.object({ branchId: z.number().int().positive().nullish() }).optional())
    .query(({ input, ctx }) => {
      const branchId = canCrossBranches(ctx.user)
        ? (input?.branchId ?? (ctx.user.branchId != null ? Number(ctx.user.branchId) : null))
        : (ctx.user.branchId != null ? Number(ctx.user.branchId) : null);
      return onlineOrderCommandSummary(branchId);
    }),

  duplicateOrders: receptionDuplicateReadProcedure
    .input(z.object({
      branchId: z.number().int().positive().nullish(),
      reference: z.object({
        kind: z.enum(["DRAFT", "ONLINE", "WORK_ORDER"]),
        id: z.number().int().positive(),
      }).optional(),
      phone: z.string().max(32).optional(),
      customerId: z.number().int().positive().optional(),
      channel: z.enum(RECEPTION_CHANNELS).optional(),
      lines: z.array(z.object({
        lineKind: z.enum(["GOODS", "PRINT", "CUSTOM"]).optional(),
        variantId: z.number().int().positive().nullish(),
        productUnitId: z.number().int().positive().nullish(),
        quantity: quantityString,
        title: z.string().max(255).nullish(),
        customizationText: z.string().max(5000).nullish(),
        printSpec: z.string().max(20000).nullish(),
      })).max(100).optional(),
      total: nonNegMoneyString.optional(),
      excludeDraftId: z.number().int().positive().optional(),
    }))
    .query(({ input, ctx }) => {
      const branchId = canCrossBranches(ctx.user)
        ? (input.branchId ?? (ctx.user.branchId != null ? Number(ctx.user.branchId) : null))
        : (ctx.user.branchId != null ? Number(ctx.user.branchId) : null);
      if (!branchId) throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر فحص تشابه الطلبات",
          why: "لا يوجد فرع مسند للمستخدم",
          doThis: "اختر الفرع المصرح لك به ثم أعد الفحص",
        }),
      });
      return getReceptionDuplicateOrders(
        { ...input, branchId },
        { userId: ctx.user.id, branchId, role: ctx.user.role },
      );
    }),

  /** طابور فواتير المحطة: قراءة/إعادة طباعة فقط. بوابة exec تُدرج مشغّل الطباعة وتبقي
   *  القبض/الاسترداد والطفرات المالية أدناه خلف workordersCashierProcedure. */
  invoiceQueue: workordersExecProcedure
    .input(
      z.object({
        branchId: z.number().int().positive().nullish(),
        shiftIds: z.array(z.number().int().positive()).max(20).optional(),
        sinceDays: z.number().int().min(0).max(3650).optional(),
        q: z.string().trim().max(500).optional(),
        deliveryState: z.enum(["ALL", "NOT_DISPATCHED", "DISPATCHED", "DELIVERED"]).optional(),
        paymentState: z.enum(["ALL", "UNSETTLED", "UNPAID", "PARTIAL", "PAID"]).optional(),
        method: payMethodEnum.optional(),
        cursor: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = effectiveBranch(ctx, input.branchId);
      if (!branchId) throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم",
        });
      return listReceptionInvoices({ ...input, branchId });
    }),

  /** تسديد دفعة على فاتورة المحطة — ح٥ (V8): تفويضٌ إلى processPayment نفسها بحصرٍ بنيويّ
   *  (وردية إنشاء الفاتورة RECEPTION)، والدفعة تدخل درج **القابض** الحاليّ. */
  collectOnInvoice: workordersCashierProcedure
    .input(
      z.object({
        invoiceId: z.number().int().positive(),
        amount: nonNegMoneyString.optional(),
        method: inboundPaymentMethod.optional(),
        reference: z.string().trim().max(100).nullish(),
        externalPaymentAttemptId: z.number().int().positive().nullish(),
        externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
        allowInTransitCounter: z.boolean().optional(),
        includeDeliveryFeeAmount: positiveMoneyString.optional(),
        confirmDeliveryNow: z.boolean().optional(),
        payments: z
          .array(
            z.object({
              amount: nonNegMoneyString,
              method: inboundPaymentMethod,
              reference: z.string().trim().max(100).nullish(),
              externalPaymentAttemptId: z.number().int().positive().nullish(),
              externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
            }),
          )
          .min(1)
          .max(10)
          .optional(),
        clientRequestId: z.string().min(1).max(60),
      })
        .superRefine((input, refinement) => {
          const hasFeeIncluded = money(input.includeDeliveryFeeAmount ?? "0").gt(0);
          if (input.payments && input.payments.length > 0) {
            for (let idx = 0; idx < input.payments.length; idx++) {
              const leg = input.payments[idx]!;
              const allowZeroFeeOnly =
                input.payments.length === 1 &&
                hasFeeIncluded &&
                money(leg.amount).isZero();
              if (!allowZeroFeeOnly && money(leg.amount).lte(0)) {
                refinement.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["payments", idx, "amount"],
                  message: "المبلغ يجب أن يكون أكبر من صفر",
                });
              }
              if (leg.method !== "CASH" && !leg.externalPaymentAttemptId) {
                refinement.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["payments", idx, "externalPaymentAttemptId"],
                  message: "أكّد الدفع الخارجي قبل تسجيل الدفعة",
                });
              }
              if (
                leg.method !== "CASH" &&
                !leg.externalPaymentDeviceId &&
                !input.externalPaymentDeviceId
              ) {
                refinement.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["payments", idx, "externalPaymentDeviceId"],
                  message: "جهاز محاولة الدفع مطلوب",
                });
              }
              if (
                leg.method === "CASH" &&
                (leg.externalPaymentAttemptId != null ||
                  leg.externalPaymentDeviceId != null)
              ) {
                refinement.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["payments", idx, "externalPaymentAttemptId"],
                  message: "الدفع النقدي لا يحمل محاولة دفع خارجية",
                });
              }
            }
            return;
          }
          if (!input.amount && !hasFeeIncluded) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["amount"],
              message: "المبلغ مطلوب",
            });
          } else if (
            input.amount != null &&
            money(input.amount).lte(0) &&
            !hasFeeIncluded
          ) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["amount"],
              message: "المبلغ يجب أن يكون أكبر من صفر",
            });
          }
          if (!input.method) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["method"],
              message: "طريقة الدفع مطلوبة",
            });
            return;
          }
          if (input.method !== "CASH" && !input.externalPaymentAttemptId) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["externalPaymentAttemptId"],
              message: "أكّد الدفع الخارجي قبل تسجيل الدفعة",
            });
          }
          if (input.method !== "CASH" && !input.externalPaymentDeviceId) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["externalPaymentDeviceId"],
              message: "جهاز محاولة الدفع مطلوب",
            });
          }
          if (
            input.method === "CASH" &&
            (input.externalPaymentAttemptId != null ||
              input.externalPaymentDeviceId != null)
          ) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["externalPaymentAttemptId"],
              message: "الدفع النقدي لا يحمل محاولة دفع خارجية",
            });
          }
        }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
        canWaiveShipping: canUserWaiveDeliveryFee(ctx.user),
      };
      const result = await collectOnReceptionInvoice(input, actor as never);
      // إفصاح «قَبَضَها» (§٩.٣): كل تسديدٍ يسمّي فاعله ووردية درجه — الرقابة اللاحقة أرخص من المنع.
      await logAudit(ctx, {
        action: "reception.collectOnInvoice",
        entityType: "invoice",
        entityId: input.invoiceId,
        newValue: {
          amount:
            input.amount ??
            (input.payments
              ? input.payments.map((p) => p.amount).join("+")
              : "0.00"),
          method:
            input.method ??
            (input.payments && input.payments.length > 1
              ? "MIXED"
              : (input.payments?.[0]?.method ?? "CASH")),
          collectedIntoShiftId: result.collectedIntoShiftId,
        },
      });
      return result;
    }),

  convertHandoverInvoiceToCredit: workordersCashierProcedure
    .input(
      z.object({
        invoiceId: z.number().int().positive(),
        managerApproval: managerApprovalSchema.optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      let approvedByManagerId: number | null = null;
      if (input.managerApproval) {
        const targetBranchId = await getReceptionInvoiceBranchId(input.invoiceId);
        const effectiveBranchId =
          targetBranchId != null
            ? targetBranchId
            : ctx.user.role === "admin"
              ? (ctx.user.branchId ?? undefined)
              : (ctx.user.branchId ?? 1);
        approvedByManagerId = await verifyManagerApproval(
          input.managerApproval,
          ctx,
          effectiveBranchId,
        );
      }
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
      };
      const result = await convertHandoverInvoiceToCredit(
        { invoiceId: input.invoiceId, managerOverrideByUserId: approvedByManagerId },
        actor as never,
      );
      await logAudit(ctx, {
        action: "reception.convertHandoverInvoiceToCredit",
        entityType: "invoice",
        entityId: input.invoiceId,
        newValue: {
          paymentMode: result.paymentMode,
          remainingAmount: result.remainingAmount,
          approvalMode: result.approvalMode,
          managerOverrideByUserId: approvedByManagerId,
        },
      });
      return result;
    }),

  // ── ش٤ — العرابين (المال): بوّابة **الكاشير** حصراً (print_operator محجوبٌ بنيوياً) ──
  /** قبض عربون على طلبٍ محفوظ — بوردية استقبالٍ مُلزَمة بنوعها (V12، حتى للمدير).
   *  بلا version عمداً: قبضُ مالٍ لا يفشل لأنّ زميلاً أضاف سطراً — حاميه clientRequestId. */
  collectDeposit: workordersCashierProcedure
    .input(
      z.object({
        draftId: z.number().int().positive(),
        amount: positiveMoneyString.optional(),
        method: inboundPaymentMethod.optional(),
        reference: z.string().trim().max(64).nullish(),
        externalPaymentAttemptId: z.number().int().positive().nullish(),
        externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
        /** ش٥ — هاتف مُرسِل رصيد زين (اختياريّ؛ يُطبَّع خادمياً E.164). */
        telecomSenderPhone: z.string().trim().max(32).nullish(),
        payments: z
          .array(
            z.object({
              amount: positiveMoneyString,
              method: inboundPaymentMethod,
              reference: z.string().trim().max(64).nullish(),
              externalPaymentAttemptId: z.number().int().positive().nullish(),
              externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
              telecomSenderPhone: z.string().trim().max(32).nullish(),
            }),
          )
          .min(1)
          .max(10)
          .optional(),
        clientRequestId: z.string().min(8).max(80),
      }).superRefine((input, refinement) => {
        if (!input.payments?.length) {
          if (!input.amount) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["amount"],
              message: "مبلغ العربون مطلوب",
            });
          }
          if (!input.method) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["method"],
              message: "طريقة الدفع مطلوبة",
            });
          }
        }
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const legsToCheck =
        input.payments && input.payments.length > 0
          ? input.payments.map((l) => ({
              ...l,
              externalPaymentDeviceId:
                l.externalPaymentDeviceId ?? input.externalPaymentDeviceId ?? null,
            }))
          : [
              {
                amount: input.amount!,
                method: input.method!,
                reference: input.reference ?? null,
                externalPaymentAttemptId: input.externalPaymentAttemptId ?? null,
                externalPaymentDeviceId: input.externalPaymentDeviceId ?? null,
                telecomSenderPhone: input.telecomSenderPhone ?? null,
              },
            ];
      for (const leg of legsToCheck) {
        if (leg.method !== "CASH" && !leg.reference?.trim() && !leg.externalPaymentAttemptId) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "لا يمكن قبض العربون بلا مرجع",
              why: "قبض العربون بوسيلة غير نقدية يتطلب ادخال رقم العملية او اشعار التحويل",
              doThis: "ادخل رقم قسيمة الجهاز او اشعار التحويل اولا",
            }),
          });
        }
        if (leg.method === "CARD" && (!leg.externalPaymentAttemptId || !leg.externalPaymentDeviceId)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذر قبض العربون دون محاولة دفع خارجية مؤكدة",
              why: "جميع مقبوضات البطاقة والتحويل والمحفظة تخضع لتوثيق محاولة الدفع الخارجي المرتبطة بالجهاز",
              doThis: "اكد نجاح عملية الدفع من نافذة العربون اولا ثم احفظ السند",
            }),
          });
        }
      }
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
        canWaiveShipping: canUserWaiveDeliveryFee(ctx.user),
      };
      const result = await retryOnDeadlock(() =>
        collectDeposit(
          {
            ...input,
            reference: input.reference ?? null,
            telecomSenderPhone: input.telecomSenderPhone ?? null,
            payments: input.payments?.map((l) => ({
              ...l,
              externalPaymentDeviceId:
                l.externalPaymentDeviceId ?? input.externalPaymentDeviceId ?? null,
            })),
            enforceExternalPaymentProof: true,
          },
          actor as never,
        ),
      );
      if (!result.idempotentReplay) {
        // تدقيقٌ إلحاقيّ best-effort خارج معاملة الخدمة (نمط المحطة كلّها — collectOnInvoice ش١):
        // الأثر الماليّ البنيويّ (receipts + orderPayments بshiftId وcreatedBy) داخل المعاملة أصلاً.
        await logAudit(ctx, {
          action: "reception.collectDeposit",
          entityType: "receptionDraft",
          entityId: input.draftId,
          oldValue: { heldBefore: result.heldBefore },
          newValue: {
            paymentId: result.paymentId,
            paymentIds: result.paymentIds,
            amount:
              input.amount ??
              legsToCheck
                .reduce((acc, l) => acc.plus(money(l.amount)), money(0))
                .toFixed(2),
            method:
              input.method ??
              (legsToCheck.length > 1 ? "MIXED" : legsToCheck[0]?.method),
            collectedIntoShiftId: result.shiftId,
            collectedTotal: result.collectedTotal,
          },
        });
      }
      return result;
    }),

  /** ردّ عربونٍ محتجز — بطريقة القبض حتماً، مربوطاً بأمّه، بمبلغٍ <= المتبقّي (I17).
   *  refundShiftId: عند تعدّد الدرج النقديّ المفتوح بالفرع يلزم تحديد أيّها يخرج منه النقد
   *  (مراجعة ش٤ — كان الردّ النقديّ ميتاً طوال ساعات العمل بورديتين، نمط workOrderRouter). */
  refundDeposit: workordersCashierProcedure
    .input(
      z.object({
        paymentId: z.number().int().positive(),
        amount: positiveMoneyString,
        reason: z.string().trim().min(5).max(300),
        cashBucket: z.enum(["DRAWER", "TREASURY"]).optional(),
        reference: z.string().trim().max(120).optional(),
        refundShiftId: z.number().int().positive().optional(),
        clientRequestId: z.string().min(8).max(80),
        // قرار المالك (ب، ٨/٨): ردّ العربون النقديّ عبر ورديةٍ أخرى/بعد الإغلاق يلزمه اعتماد
        // مدير. الكاشير يُمرّر بيانات مديرٍ آخر فتُتحقَّق خادمياً بنفس مسار تجاوز الخصم/الائتمان.
        managerApproval: managerApprovalSchema.optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
        canWaiveShipping: canUserWaiveDeliveryFee(ctx.user),
      };
      // اعتماد المدير (اختياريّ): يُتحقَّق بالمُتحقِّق القانونيّ الوحيد verifyManagerApproval
      // (حدّ معدّل + توقيت ثابت + SOD «لا اعتماد ذاتيّ» + عزل فرع). تُمرّر الهوية للخدمة
      // كي تعيد تثبيت نشاط المدير ودوره وفرعه وانتهاء حسابه داخل معاملة الرد نفسها.
      let approvedByManagerId: number | null = null;
      if (input.managerApproval) {
        approvedByManagerId = await verifyManagerApproval(
          input.managerApproval,
          ctx,
          ctx.user.role === "admin" || ctx.user.isOwner === true
            ? undefined
            : ctx.user.branchId != null ? Number(ctx.user.branchId) : undefined,
        );
      }
      const result = await retryOnDeadlock(() =>
        refundDeposit(input, actor as never, {
          refundShiftId: input.refundShiftId ?? null,
          approvedByManagerId,
        }),
      );
      if (!result.idempotentReplay) {
        await logAudit(ctx, {
          action: "reception.refundDeposit",
          entityType: "orderPayment",
          entityId: input.paymentId,
          oldValue: { refundableBefore: result.refundableBefore },
          newValue: {
            amount: input.amount,
            reason: input.reason,
            refundReceiptId: result.refundReceiptId,
            refundShiftId: result.shiftId,
            ...(approvedByManagerId != null ? { approvedByManagerId } : {}),
          },
        });
      }
      return result;
    }),

  /** سجلّ عرابين طلبٍ محفوظ (القبض/التطبيق/الردّ) + الصافي المحتجز — بعزل الفرع (IDOR). */
  paymentsOf: workordersCashierProcedure
    .input(z.object({ draftId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
        canWaiveShipping: canUserWaiveDeliveryFee(ctx.user),
      };
      return listDraftPayments(input.draftId, actor as never);
    }),

  // ── ش٢ — المسوّدة المُرقّاة (§٨.٢: السلّة محليّةٌ بالافتراض؛ الترقية عند أوّل سببٍ حقيقيّ) ──
  draftPromote: workordersExecProcedure
    .input(z.object({
      branchId: z.number().int().positive().nullish(),
      shiftId: z.number().int().positive().nullish(),
      clientRequestId: z.string().min(8).max(64),
      header: draftHeaderSchema,
      lines: z.array(draftLineSchema).max(100),
    }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = effectiveBranch(ctx, input.branchId);
      if (!branchId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: "تعذر تحديد فرع الاستقبال",
        why: "لا يوجد فرع مسند او مختار لتنفيذ عملية حفظ المسودة",
        doThis: "اختر فرع الاستقبال اولا او اطلب من المدير اسناد فرع لحسابك",
      }) });
      assertDraftImages(input.lines);
      const actor = { userId: ctx.user.id, branchId, role: ctx.user.role, isOwner: ctx.user.isOwner };
      const res = await retryOnDup(() => promoteDraft({ branchId, shiftId: input.shiftId, clientRequestId: input.clientRequestId, header: input.header, lines: input.lines,
        }, actor as never,
        auditMetadataFromContext(ctx),
      ));
      return res;
    }),

  draftResolvePromotion: workordersExecProcedure
    .input(z.object({ branchId: z.number().int().positive().nullish(), shiftId: z.number().int().positive().nullish(), clientRequestId: z.string().min(8).max(64), header: draftHeaderSchema, lines: z.array(draftLineSchema).max(100) }))
    .mutation(async ({ input, ctx }) => {
      const branchId = effectiveBranch(ctx, input.branchId);
      if (!branchId) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({
        what: "تعذّر حسم محاولة حفظ الطلب",
        why: "لا يوجد فرع مسند لهذا المستخدم",
        doThis: "اختر فرعاً مسموحاً أو اطلب من المدير إسناد فرع ثم أعد المحاولة",
      }) });
      assertDraftImages(input.lines);
      return resolvePromotedDraft({ branchId, shiftId: input.shiftId, clientRequestId: input.clientRequestId, header: input.header, lines: input.lines }, { userId: ctx.user.id, branchId, role: ctx.user.role } as never);
    }),

  draftGet: workordersExecProcedure
    .input(z.object({ draftId: z.number().int().positive() }))
    .query(({ input, ctx }) => {
      const actor = { userId: ctx.user.id, branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null, role: ctx.user.role, isOwner: ctx.user.isOwner };
      return getDraft(input.draftId, actor as never);
    }),

  draftList: workordersExecProcedure
    .input(z.object({
      branchId: z.number().int().positive().nullish(),
      mine: z.boolean().optional(),
      status: z.enum(["OPEN", "COMMITTED", "CANCELLED", "EXPIRED"]).optional(),
      fundedOnly: z.boolean().optional(),
      staleOnly: z.boolean().optional(),
      q: z.string().trim().max(80).optional(),
      cursor: z.number().int().positive().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    )
    .query(({ input, ctx }) => {
      const branchId = effectiveBranch(ctx, input.branchId);
      if (!branchId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: "تعذر عرض مسودات الاستقبال",
        why: "لا يوجد فرع مسند او مختار لعرض المسودات",
        doThis: "اختر فرع الاستقبال اولا او راجع مسؤول النظام لاسناد فرع",
      }) });
      const actor = { userId: ctx.user.id, branchId, role: ctx.user.role, isOwner: ctx.user.isOwner };
      return listDrafts({ ...input, branchId }, actor as never);
    }),

  draftSync: workordersExecProcedure
    .input(z.object({
      draftId: z.number().int().positive(),
      version: z.number().int().min(0),
      header: draftHeaderSchema,
      lines: z.array(draftLineSchema).max(100),
    }),
    )
    .mutation(async ({ input, ctx }) => {
      assertDraftImages(input.lines);
      const actor = { userId: ctx.user.id, branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null, role: ctx.user.role, isOwner: ctx.user.isOwner };
      const res = await syncDraft(input, actor as never);
      // I22: تدقيقٌ بقبل/بعد للمبالغ والعناوين فقط — لا designImages/printSpec في الحمولة أبداً.
      await logAudit(ctx, {
        action: "reception.draftSync",
        entityType: "receptionDraft",
        entityId: input.draftId,
        oldValue: res.auditBefore,
        newValue: { total: res.totals.total, lines: input.lines.length },
      });
      return { version: res.version, totals: res.totals };
    }),

  /** ش٣ — التثبيت: المسوّدة تصير مساراً إنتاجياً بذرّيةٍ كاملة (§٧.٣). خلف بوّابة **الكاشير**
   *  (المال) لا exec — فنّي الطباعة يحرّر ولا يثبّت (V7: treasury=NONE ⇒ لا وردية أصلاً). */
  draftCommit: workordersCashierProcedure
    .input(z.object({
      ...checkoutChargesFields,
      payments: receptionComposedPaymentsSchema.optional(),
      draftId: z.number().int().positive(),
      version: z.number().int().min(0),
      expectedTotal: positiveMoneyString,
      shiftId: z.number().int().positive(),
      collectNow: z.object({
        amount: positiveMoneyString,
        method: inboundPaymentMethod,
        reference: z.string().trim().max(100).nullish(),
        externalPaymentAttemptId:z.number().int().positive().nullish(),
        externalPaymentDeviceId:z.string().trim().min(1).max(64).nullish(),
      }).nullish(),
      cashRoundIQD: z.boolean().optional(),
      // ش٦ (V15): أجرة توصيل الطلب المقبوضة الآن أمانةً للمندوب — نقداً في الدرج حتماً.
      deliveryFeeHeld: positiveMoneyString.nullish(),
  deliveryFeeTender: z.object({
  method: z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]),
  reference: z.string().trim().max(100).nullish(),
  externalPaymentAttemptId: z.number().int().positive().nullish(),
  externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
  combinedWithPaymentIndex: z.number().int().min(0).nullish(),
}).nullish(),
      // ش٧: إسناد الطلب لمندوبٍ داخل معاملة التثبيت — المتبقّي عهدةٌ عليه لا نقدٌ في الدرج.
      delivery: z.object({
        partyId: z.number().int().min(0).nullish(),
        assignedUserId: z.number().int().positive().nullish(),
        fee: nonNegMoneyString.nullish(),
        feeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).nullish(),
        recipientName: z.string().trim().max(255).nullish(),
        recipientPhone: z.string().trim().max(32).nullish(),
        address: z.string().trim().max(500).nullish(),
        governorate: z.string().trim().max(40).nullish(),
        externalTrackingRef: z.string().trim().max(100).nullish(),
      }).nullish(),
      // ملاحظة ١.٨: الكوبون **مرفوض** على مسار التثبيت في v1 — يُطبَّق داخل createSaleInTx
      // فينسف expectedTotal وأرضية moneyLocked. الحقل موجود ليُرفض برسالةٍ صريحة لا صمتاً.
      couponCode: z.string().nullish(),
      // الاستقبال (٨/٨): تأكيد الموظّف توفّر الأصناف غير المجرودة فيزيائياً (بيع بالسالب لطلب COD في وضع الافتتاح).
      openingSellUnavailableConfirmed: z.boolean().optional(),
      paymentMode: z.enum(["PREPAID", "COD", "CREDIT"]).nullish(),
      managerApproval: managerApprovalSchema.optional(),
    }),
    )
    .mutation(async ({ input, ctx }) => {
      if (input.couponCode?.trim()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "الكوبونات غير مدعومة على تثبيت الطلب المحفوظ — طبّق الكوبون في طلبٍ مباشرٍ من السلة",
        });
      }
      if (input.collectNow && input.collectNow.method !== "CASH" && !input.collectNow.reference?.trim()) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "مرجع عملية البطاقة/التحويل مطلوب",
        });
      }
      if (
        input.collectNow &&
        input.collectNow.method !== "CASH" &&
        !input.collectNow.externalPaymentAttemptId
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تثبيت دفعة البطاقة أو التحويل دون محاولة دفع خارجية مؤكدة",
            why: "التحصيل الإلكتروني في الاستقبال يتطلب تسجيل وتأكيد محاولة الدفع الخارجي قبل التثبيت",
            doThis: "أكّد عملية البطاقة أو التحويل من حقل مرجع الدفع أولاً ثم أعد التثبيت",
          }),
        });
      }
      const elevated = canCrossBranches(ctx.user);
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر تثبيت مسودة الاستقبال",
            why: "لا يوجد فرع مسند لهذا الحساب",
            doThis: "اطلب من مسؤول النظام اسناد فرع لحسابك ثم اعد المحاولة",
          }),
        });
      }
      let approvedBy: number | null = null;
      if (input.managerApproval) {
        approvedBy = await verifyManagerApproval(
          input.managerApproval,
          ctx,
          elevated ? undefined : (ctx.user.branchId != null ? Number(ctx.user.branchId) : undefined),
        );
      }
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
        canWaiveShipping: canUserWaiveDeliveryFee(ctx.user) || approvedBy != null,
      };
      // ش٥ (مراجعة عدائية ٦/٨): سلّتا زين متزامنتان تتصادمان حتماً على قفل فجوة نطاق TELECOM
      // (فحص الكود الأحاديّ على نطاقٍ فارغ) — retryOnDeadlock يعيد الخاسرة نظيفةً (المفاتيح
      // تُكتب داخل المعاملة المُدحرَجة فلا أثر، والمحاولة التالية تمرّ أو تعود replay).
      const result = await retryOnDeadlock(() => commitDraft(
        {
          draftId: input.draftId,
          version: input.version,
          expectedTotal: input.expectedTotal,
          shiftId: input.shiftId,
          collectNow: input.collectNow ?? null,
          ...(input.payments === undefined ? {} : { payments: input.payments }),
          serviceCharges:input.serviceCharges,approvedChargeAllocations:input.approvedChargeAllocations,chargePayments:input.chargePayments,
          cashRoundIQD: input.cashRoundIQD,
          deliveryFeeHeld: input.deliveryFeeHeld ?? null,
          deliveryFeeTender: input.deliveryFeeTender ?? null,
          delivery: input.delivery ?? null,
          paymentMode: input.paymentMode ?? undefined,
          openingSellUnavailableConfirmed: input.openingSellUnavailableConfirmed === true,
          priceOverrideApproved: elevated || ctx.user.role === "manager" || approvedBy != null,
          // ش٦ (§٩.٣): هويّة المُقِرّ — المدير المصادِق، أو الفاعل المرتفع/مدير الفرع نفسه (سلطة ذاتية).
          priceApprovedBy: approvedBy ?? ((elevated || ctx.user.role === "manager") ? ctx.user.id : null),
        },
        actor as never,
      ),
      );
      if (!result.idempotentReplay) {
        await logAudit(ctx, {
          action: "reception.draftCommit",
          entityType: "receptionDraft",
          entityId: input.draftId,
          newValue: {
            draftNumber: result.draftNumber,
            invoiceId: result.regularSale?.invoiceId ?? null,
            printInvoiceId: result.printSale?.invoiceId ?? null,
            workOrderIds: result.workOrders.map((w) => w.workOrderId),
            collected: input.collectNow?.amount ?? null,
            method: input.collectNow?.method ?? null,
            ...(approvedBy != null ? { discountApprovedBy: approvedBy } : {}),
          },
        });
      }
      return result;
    }),

  draftCancel: workordersExecProcedure
    .input(z.object({
      draftId: z.number().int().positive(),
      version: z.number().int().min(0),
      reason: z.string().trim().min(3).max(500),
    }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = { userId: ctx.user.id, branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null, role: ctx.user.role, isOwner: ctx.user.isOwner };
      const res = await cancelDraft(input, actor as never);
      await logAudit(ctx, {
        action: "reception.draftCancel",
        entityType: "receptionDraft",
        entityId: input.draftId,
        newValue: { reason: input.reason },
      });
      return res;
    }),
});
