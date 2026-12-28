import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, gte, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { resolvePermissions, type AccessLevel, type RoleKey } from "@shared/permissions";
import type { ProductBarcodeMatch } from "@shared/productScan";
import { appErrorMessage } from "@shared/errors";
import { actorSuffix } from "@shared/notificationActorLabel";
import { canonicalizeBarcodeInput } from "@shared/barcodeNormalize";
import {
  COST_WAVE_MAX_CHANGE_VALUE,
  COST_WAVE_MAX_REASON_LENGTH,
  COST_WAVE_MAX_SELECTED_ITEMS,
  COST_WAVE_MIN_REASON_LENGTH,
} from "@shared/costWave";
import { paginateKeyset, countIfOffset } from "../lib/paginateKeyset";
import { nonNegMoneyString } from "../lib/schemas";
import { alias } from "drizzle-orm/mysql-core";

// استخدام ! كحرف هروب بـ ESCAPE '!' — بديل آمن عن \ (لا يُصاب بـNO_BACKSLASH_ESCAPES MySQL mode).
const escLike = (s: string) => s.replace(/[!%_]/g, "!$&");
import { z } from "zod";
import { addQuantities, isQuantity, subtractQuantities } from "@shared/quantity";
import { branches, branchStock, bundleComponents, goodsReceipts, inventoryMovements, invoiceItems, invoices, productVariants, products, stockAdjustmentRequests, stockTransfers, users, variantBranchThresholds } from "../../drizzle/schema";
import { getDb } from "../db";
import { logger } from "../logger";
import { enqueueAppNotificationOutboxStandalone } from "../services/appNotificationOutboxService";
import { noteIdempotentAuditReplay } from "../services/ambientAuditContext";
import { logAudit } from "../services/auditService";
import {
  cancelStockTransfer,
  createStockTransfer,
  getStockTransfer,
  listStockTransfers,
  pendingIncomingCount,
  receiveStockTransfer,
} from "../services/transferService";
import {
  clearBranchThresholds,
  countReorderAlerts,
  createReorderDraft,
  effectiveMinStockSql,
  effectiveReorderPointSql,
  listBranchLowStockSummary,
  listBranchThresholds,
  listReorderAlerts,
  setBranchThresholds,
  setReorderThresholds,
} from "../services/inventory/reorder";
import { countSeasonBelowTarget, listSeasonPlan, searchSeasonCandidates, setSeasonTarget } from "../services/inventory/seasonPlanning";
import { signedMoveQty } from "../services/inventoryService";
import { buildVariantCatalogSearchWhere } from "../services/catalog/search";
import { barcodeAmbiguityMessage, resolveBarcodeOwnerResult } from "../services/catalog/barcodeAliases";
import { loadProductIdentificationImages } from "../services/catalog/productIdentification";
import {
  ADJUSTMENT_REASONS,
  requestStockAdjustment,
  approveStockAdjustment,
  rejectStockAdjustment,
  withdrawStockAdjustment,
  listStockAdjustmentRequests,
  readAdjustmentAttachment,
} from "../services/inventory/adjustmentApproval";
import {
  requestCostRevaluation,
  approveCostRevaluation,
  rejectCostRevaluation,
  withdrawCostRevaluation,
  listCostRevaluations,
  getCostRevaluationPreview,
} from "../services/inventory/costRevaluationRequest";
import {
  approveCostWave,
  getCostWave,
  listCostWaves,
  previewCostWave,
  rejectCostWave,
  submitCostWave,
  withdrawCostWave,
} from "../services/inventory/costWaveService";
import { withTx } from "../services/tx";
import { retryOnDup } from "../lib/retryDup";
import { canCrossBranches, resolveActorBranchId } from "../lib/branchAuthority";
import { assertCostAuthorized, canSeeCostForUser, inventoryManagerProcedure, inventoryReadProcedure, inventoryWarehouseProcedure, protectedProcedure, router } from "../trpc";
import { listBackorderShortfall } from "../services/inventory/backorderShortfall";
import { loadMovementStocktakeSources } from "../services/inventory/movementSources";

function stripMovementCostSnapshot(notes: string | null | undefined): string | null {
  if (notes == null) return null;
  const cleaned = notes.replace(/\s*\[COST_SNAPSHOT:[^\]]*\]/g, "").trim();
  return cleaned.length > 0 ? cleaned : null;
}

const MOVEMENT_TYPES = ["IN", "OUT", "ADJUST", "RETURN", "TRANSFER_IN", "TRANSFER_OUT"] as const;

/** أسباب التحويل بين الفروع — تُكتب في notes الحركة (سند تحويل، بلا قيد محاسبي). */
const TRANSFER_REASONS = {
  REBALANCE: "إعادة توزيع المخزون",
  STOCKOUT: "نفاد في الفرع المستلم",
  BRANCH_REQ: "طلب من الفرع",
  SEASONAL: "تجهيز موسمي",
  RETURN_HQ: "إرجاع للمخزن الرئيسي",
  OTHER: "أخرى",
} as const;
type TransferReason = keyof typeof TRANSFER_REASONS;
const TRANSFER_REASON_KEYS = Object.keys(TRANSFER_REASONS) as [TransferReason, ...TransferReason[]];

const costWaveFiltersSchema = z.object({
  scope: z.enum(["FILTERED", "SELECTED", "ALL"]),
  categoryId: z.number().int().positive().nullable().optional(),
  productSearch: z.string().trim().max(200).nullable().optional(),
  variantIds: z
    .array(z.number().int().positive())
    .max(COST_WAVE_MAX_SELECTED_ITEMS)
    .nullable()
    .optional(),
});
const costWavePreviewSchema = z.object({
  branchId: z.number().int().positive().nullable().optional(),
  purpose: z.enum(["CORRECTION", "IMPAIRMENT"]),
  ruleType: z.enum([
    "SET_COST",
    "INCREASE_AMOUNT",
    "DECREASE_AMOUNT",
    "INCREASE_PERCENT",
    "DECREASE_PERCENT",
  ]),
  changeValue: z
    .string()
    .trim()
    .regex(/^\d{1,11}(?:\.\d{1,4})?$/, {
      message: "القيمة يجب ألا تتجاوز " + COST_WAVE_MAX_CHANGE_VALUE,
    }),
  filters: costWaveFiltersSchema,
});

function costWaveActor(user: {
  id: number;
  branchId?: number | null;
  role: string;
  isOwner?: boolean | null;
}, requestedBranchId?: number | null, requireBranch = false) {
  const branchId = requireBranch
    ? resolveActorBranchId({ user }, requestedBranchId)
    : Number(user.branchId ?? 0);
  return {
    userId: Number(user.id),
    branchId,
    role: user.role,
    isOwner: user.isOwner ?? false,
  };
}

/**
 * سجلّ سندات التحويل ببحثٍ برقم السند + مدى تاريخ — امتدادٌ محليّ لـ`listStockTransfers`
 * (transferService.ts مملوكٌ لجلسةٍ أخرى اليوم فلا نلمسه). يُستدعى فقط حين يُرسِل العميل
 * q/fromDate/toDate؛ خلاف ذلك يبقى المسار القديم `listStockTransfers` كما هو بلا أثرٍ جانبيّ.
 * نطاق العزل مطابقٌ حرفياً لـ`listStockTransfers` (isElevated/scopeBranch/dir) كي لا ينحرف
 * سلوك التصفية بالفرع/الاتجاه بين المسارين.
 */
async function listStockTransfersFiltered(a: {
  actor: { userId: number; role: string; branchId: number | null };
  branchId?: number | null;
  direction?: "in" | "out" | "all";
  status?: "IN_TRANSIT" | "RECEIVED" | "CANCELLED" | "all";
  cursor?: number | null;
  limit?: number;
  q?: string;
  fromDate?: string;
  toDate?: string;
}) {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const limit = Math.min(a.limit ?? 30, 100);
  const elevated = a.actor.role === "admin"; // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران

  let scopeBranch: number | null;
  if (elevated) {
    scopeBranch = a.branchId ?? null;
  } else {
    if (a.actor.branchId == null) throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
    scopeBranch = Number(a.actor.branchId);
  }

  const conds: any[] = [];
  if (scopeBranch != null) {
    const dir = a.direction ?? "all";
    if (dir === "in") conds.push(eq(stockTransfers.toBranchId, scopeBranch));
    else if (dir === "out") conds.push(eq(stockTransfers.fromBranchId, scopeBranch));
    else conds.push(or(eq(stockTransfers.fromBranchId, scopeBranch), eq(stockTransfers.toBranchId, scopeBranch)));
  }
  if (a.status && a.status !== "all") conds.push(eq(stockTransfers.status, a.status));
  if (a.cursor) conds.push(lt(stockTransfers.id, a.cursor));
  const q = a.q?.trim();
  if (q) {
    const pat = `%${escLike(q)}%`;
    conds.push(sql`${stockTransfers.transferNumber} LIKE ${pat} ESCAPE '!'`);
  }
  if (a.fromDate) {
    const fromStr = a.fromDate.trim();
    const from = /^\d{4}-\d{2}-\d{2}$/.test(fromStr)
      ? new Date(`${fromStr}T00:00:00.000+03:00`)
      : new Date(fromStr);
    if (!isNaN(from.getTime())) conds.push(gte(stockTransfers.createdAt, from));
  }
  if (a.toDate) {
    const toStr = a.toDate.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(toStr)) {
      const endBaghdadExclusive = new Date(new Date(`${toStr}T23:59:59.999+03:00`).getTime() + 1);
      if (!isNaN(endBaghdadExclusive.getTime())) conds.push(lt(stockTransfers.createdAt, endBaghdadExclusive));
    } else {
      const to = new Date(toStr);
      if (!isNaN(to.getTime())) {
        const isExplicitEnd = to.getUTCMilliseconds() === 999 || to.getUTCSeconds() === 59;
        const bound = isExplicitEnd ? new Date(to.getTime() + 1) : new Date(to.getTime() + 86_400_000);
        conds.push(lt(stockTransfers.createdAt, bound));
      }
    }
  }

  const fromB = sql`(SELECT name FROM branches WHERE id = ${stockTransfers.fromBranchId})`;
  const rows = await db
    .select({
      id: stockTransfers.id,
      transferNumber: stockTransfers.transferNumber,
      fromBranchId: stockTransfers.fromBranchId,
      toBranchId: stockTransfers.toBranchId,
      status: stockTransfers.status,
      reason: stockTransfers.reason,
      totalSentBase: stockTransfers.totalSentBase,
      totalReceivedBase: stockTransfers.totalReceivedBase,
      createdAt: stockTransfers.createdAt,
      receivedAt: stockTransfers.receivedAt,
      fromBranchName: fromB.mapWith(String).as("fromBranchName"),
      toBranchName: sql`(SELECT name FROM branches WHERE id = ${stockTransfers.toBranchId})`.mapWith(String).as("toBranchName"),
      linesCount: sql`(SELECT COUNT(*) FROM stockTransferLines WHERE transferId = ${stockTransfers.id})`.mapWith(Number).as("linesCount"),
    })
    .from(stockTransfers)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(stockTransfers.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { rows: page, nextCursor: hasMore ? Number(page[page.length - 1].id) : null };
}

export const inventoryRouter = router({
  /**
   * تحويل سند بأسطر متعددة بين فرعين — ذرّي (كل الأسطر في معاملة واحدة، إمّا تُطبَّق كلها أو
   * لا شيء). يعيد استخدام transferBetweenBranches (قفل ثنائي تصاعدي لكل متغيّر) بلا قيد محاسبي.
   * عزل الفرع: warehouse يُجبَر على فرعه مصدراً؛ admin/manager يحوّلان بين أي فرعين.
   */
  transferBatch: inventoryWarehouseProcedure
    .input(
      z.object({
        // م٤ (الاستنتاج قبل السؤال): المصدرُ اختياريّ — يُشتقّ من فرع الفاعل حين يغيب؛ الأدمن
        // يمرّره لفرعٍ آخر بقصدٍ صريح، وغيرُه لا يُقبَل منه إلّا فرعُه.
        fromBranchId: z.number().int().positive().optional(),
        toBranchId: z.number().int().positive(),
        reason: z.enum(TRANSFER_REASON_KEYS).optional(),
        notes: z.string().max(500).optional(),
        items: z
          .array(
            z.object({
              variantId: z.number().int().positive(),
              baseQuantity: z.number().positive().refine(isQuantity, "كمية المخزون تقبل أربع منازل عشرية أو أقل"),
            })
          )
          .min(1, "أضف صنفاً واحداً على الأقل")
          .max(200, "حدّ الأصناف في السند الواحد 200"),
        // idempotency (تدقيق ٢٣/٦/٢٦): نقرة مزدوجة كانت تنقل المخزون بين الفروع مرّتين ⇒
        // عجز/فائض ظاهر في الجرد. المفتاح يَحرس ضدّ النقر المزدوج وإعادة المحاولة الشبكية.
        clientRequestId: z.string().min(1).max(80).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin"; // «كتابة فرعه»: المدير لم يعُد عابر الفروع كتابةً (قرار المالك ٢٣/٧)
      const assignedBranchId = ctx.user.branchId == null ? null : Number(ctx.user.branchId);
      let fromBranchId: number;
      if (!elevated) {
        if (assignedBranchId == null) {
          throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
        }
        if (input.fromBranchId != null && input.fromBranchId !== assignedBranchId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن نقل بضاعة من فرع ليس فرعك" });
        }
        fromBranchId = assignedBranchId;
      } else {
        const chosen = input.fromBranchId ?? assignedBranchId;
        if (chosen == null) {
          // أدمنٌ بلا فرعٍ مُسنَد لم يُرسل مصدراً: لا فرعَ افتراضيّ (حارس check:branch) — اختيارٌ صريح.
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذّر تحديد الفرع المصدر",
              why: "حسابك بلا فرعٍ مُسنَد ولم تُرسل الشاشة فرعاً مصدراً",
              doThis: "اختر الفرع المصدر من القائمة في شاشة التحويل ثم أعِد الإرسال",
            }),
          });
        }
        fromBranchId = chosen;
      }
      // منذ ١٤/٧ (تحويل بخطوتين): الإنشاء يخصم المصدر ويضع السند «بالطريق»؛ الوجهة تستلم
      // بمطابقة عبر transferReceive. الذرّية والقفل الحتمي وidempotency داخل الخدمة.
      const res = await retryOnDup(() =>
        withTx((tx) =>
          createStockTransfer(tx, {
            fromBranchId,
            toBranchId: input.toBranchId,
            items: input.items,
            reason: input.reason,
            notes: input.notes,
            clientRequestId: input.clientRequestId,
            createdBy: ctx.user.id,
          }),
        ),
      );

      // لا نَكتب audit log على replay (السند مُسجَّل مسبقاً) — يَمنع تضخّم السجلّ بمحاولات مكرّرة.
      if (!res.idempotentReplay) {
        await logAudit(ctx, {
          action: "inventory.transferBatch",
          entityType: "transfer",
          entityId: res.transferId,
          newValue: {
            transferNumber: res.transferNumber,
            fromBranchId,
            toBranchId: input.toBranchId,
            reason: input.reason ?? null,
            notes: input.notes ?? null,
            itemCount: res.lines,
            items: input.items,
          },
        });
      } else {
        noteIdempotentAuditReplay();
      }
      return res;
    }),

  /** قائمة سندات التحويل بنطاق الفرع (وارد/صادر/الكل) — قراءة، keyset. */
  transfersList: inventoryReadProcedure
    .input(
      z.object({
        branchId: z.number().int().positive().nullish(),
        // «dir» لا «direction» — tRPC يحجز مفتاح direction في useInfiniteQuery (ReservedInfiniteQueryKeys).
        dir: z.enum(["in", "out", "all"]).optional(),
        status: z.enum(["IN_TRANSIT", "RECEIVED", "CANCELLED", "all"]).optional(),
        cursor: z.number().int().positive().nullish(),
        limit: z.number().int().min(1).max(100).optional(),
        // بحث برقم السند + مدى تاريخ (اختياريان) — عند غيابهما يبقى المسار القديم كما هو حرفياً.
        q: z.string().max(60).optional(),
        fromDate: z.string().optional(),
        toDate: z.string().optional(),
      })
    )
    .query(({ input, ctx }) => {
      const actor = { userId: ctx.user.id, role: ctx.user.role, branchId: ctx.user.branchId == null ? null : Number(ctx.user.branchId) };
      if (input.q?.trim() || input.fromDate || input.toDate) {
        return listStockTransfersFiltered({
          actor,
          branchId: input.branchId,
          direction: input.dir,
          status: input.status,
          cursor: input.cursor,
          limit: input.limit,
          q: input.q,
          fromDate: input.fromDate,
          toDate: input.toDate,
        });
      }
      return listStockTransfers({
        actor,
        branchId: input.branchId,
        direction: input.dir,
        status: input.status,
        cursor: input.cursor,
        limit: input.limit,
      });
    }),

  /** تفاصيل سند بأسطره — بنفس نطاق عزل القائمة (السند يخصّ أحد فرعَي المستخدم غير المرفوع). */
  transferGet: inventoryReadProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      getStockTransfer(input.id, {
        userId: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId == null ? null : Number(ctx.user.branchId),
      })
    ),

  /** عدد الوارد «بالطريق» — شارة بانتظار الاستلام في شاشة التحويلات. */
  transfersPendingIncoming: inventoryReadProcedure
    .input(z.object({ branchId: z.number().int().positive().nullish() }).optional())
    .query(({ input, ctx }) => {
      const elevated = ctx.user.role === "admin"; // عزل مدير الفرع (قرار المالك ١٢/٨ يُلغي سماح ٢٣/٧): المالك/الأدمن فقط
      const own = ctx.user.branchId == null ? null : Number(ctx.user.branchId);
      const scope = elevated ? (input?.branchId ?? null) : own;
      if (!elevated && scope == null) return 0;
      return pendingIncomingCount(scope);
    }),

  /**
   * استلام سند «بالطريق» في الفرع الوجهة بمطابقة فعلية: كمية مستلَمة لكل سطر (0..المرسَل)
   * وملاحظة إلزامية عند الفرق. يُقفل السند نهائياً (RECEIVED) والعجز يبقى موثَّقاً عليه.
   */
  transferReceive: inventoryWarehouseProcedure
    .input(
      z.object({
        transferId: z.number().int().positive(),
        lines: z
          .array(
            z.object({
              lineId: z.number().int().positive(),
              quantityReceived: z.number().min(0).refine(isQuantity, "كمية المخزون تقبل أربع منازل عشرية أو أقل"),
              note: z.string().max(255).optional(),
            })
          )
          .min(1)
          .max(200),
        receiveNotes: z.string().max(500).optional(),
        clientRequestId: z.string().min(1).max(80).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDup(() =>
        withTx((tx) =>
          receiveStockTransfer(tx, {
            ...input,
            actor: { userId: ctx.user.id, role: ctx.user.role, branchId: ctx.user.branchId == null ? null : Number(ctx.user.branchId) },
          }),
        ),
      );
      if (!res.idempotentReplay) {
        await logAudit(ctx, {
          action: "inventory.transferReceive",
          entityType: "transfer",
          entityId: input.transferId,
          newValue: { lines: input.lines, discrepancyUnits: res.discrepancyUnits, receiveNotes: input.receiveNotes ?? null },
        });
      } else {
        noteIdempotentAuditReplay();
      }
      return res;
    }),

  /** إلغاء سند «بالطريق» (المرسل تراجع) — يعيد الكمية كاملة لرصيد المصدر. */
  transferCancel: inventoryWarehouseProcedure
    .input(z.object({ transferId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await withTx((tx) =>
        cancelStockTransfer(tx, {
          transferId: input.transferId,
          actor: { userId: ctx.user.id, role: ctx.user.role, branchId: ctx.user.branchId == null ? null : Number(ctx.user.branchId) },
        }),
      );
      await logAudit(ctx, {
        action: "inventory.transferCancel",
        entityType: "transfer",
        entityId: input.transferId,
        newValue: { transferNumber: res.transferNumber },
      });
      return res;
    }),

  // فصل مهام #٦ (الشريحة ٢، قرار المالك ١٨/٧): التسوية المباشرة عملية حسّاسة ⇒ لم تعُد تُطبَّق فوراً؛
  // تُنشئ **طلباً معلَّقاً** (بلا تغيير مخزون) يعتمده مديرٌ آخر عبر approveAdjustment (SOD-04).
  adjust: inventoryWarehouseProcedure
    .input(
      z.object({
        variantId: z.number().int().positive(),
        branchId: z.number().int().positive(),
        targetQuantity: z.number().min(0).refine(isQuantity, "كمية المخزون تقبل أربع منازل عشرية أو أقل"),
        notes: z.string().optional(),
        // سببُ التسوية (P2-#3، ٢٥/٨) — اختياريٌّ للتوافق الخلفيّ مع مستدعياتٍ قديمة، لكنّ الشاشات
        // الجديدة تُلزمه. الأسبابُ الحسّاسة (DAMAGE/LOSS/THEFT) تُلزم `attachmentUrl`.
        reason: z.enum(ADJUSTMENT_REASONS).optional(),
        // مرفق إثبات بصريّ (data URL لصورة). التحقّق من الصيغة/الحجم على مستوى الخدمة.
        attachmentUrl: z.string().max(8 * 1024 * 1024).optional(),
        // مفتاح تكرار من الشاشة (P2-#1): إعادةُ الإرسال بنفس المفتاح والحمولة تُرجع الطلب الأوّل بلا
        // إنشاءِ ثانٍ (يمنع الاعتمادَ المضاعف الناتج عن نقرٍ مضاعف أو انقطاعِ شبكة).
        clientRequestId: z.string().min(8).max(128).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      // عزل الفرع: warehouse يُجبَر على فرعه — يمنع طلب تسوية فرع آخر عبر API مباشر.
      const elevated = ctx.user.role === "admin"; // «كتابة فرعه»: المدير لم يعُد عابر الفروع كتابةً (قرار المالك ٢٣/٧)
      let branchId = input.branchId;
      if (!elevated) {
        if (ctx.user.branchId == null) {
          throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
        }
        branchId = Number(ctx.user.branchId);
      }
      const res = await requestStockAdjustment(
        {
          variantId: input.variantId,
          branchId,
          targetQuantity: input.targetQuantity,
          notes: input.notes,
          reason: input.reason ?? null,
          attachmentUrl: input.attachmentUrl ?? null,
          clientRequestId: input.clientRequestId ?? null,
          rejectDuplicatePending: true,
        },
        { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1, role: ctx.user.role },
      );
      if (res.idempotentReplay) {
        // إعادةُ إرسالٍ لطلبٍ قائم — لا سجلَّ تدقيقٍ ولا إشعارَ اعتمادٍ ثانياً.
        noteIdempotentAuditReplay();
        return { requestId: res.requestId, status: res.status, idempotentReplay: true as const };
      }
      await logAudit(ctx, { action: "inventory.adjustRequest", entityType: "stockAdjustmentRequest", entityId: res.requestId, newValue: { variantId: input.variantId, branchId, target: input.targetQuantity } });
      if (res.status === "APPROVED") {
        return { requestId: res.requestId, status: res.status };
      }
      const db = getDb();
      if (db) {
        const candidates = await db
          .select({ id: users.id, role: users.role, permissionsOverride: users.permissionsOverride })
          .from(users)
          .where(and(eq(users.isActive, true), or(eq(users.role, "admin"), and(eq(users.role, "manager"), eq(users.branchId, branchId)))));
        const targets = candidates.filter((user) =>
          user.id !== ctx.user.id &&
          resolvePermissions(user.role as RoleKey, (user.permissionsOverride ?? null) as Record<string, AccessLevel> | null).inventory === "FULL",
        );
        if (targets.length > 0) {
          await enqueueAppNotificationOutboxStandalone(
            targets.map((user) => ({
              branchId,
              streamKey: `stock-adjustment:${res.requestId}`,
              occurrenceId: `stock-adjustment:${res.requestId}:approval:${user.id}`,
              notification: {
                userId: user.id,
                kind: "APPROVAL_REQUIRED",
                family: "APPROVAL",
                title: "تسوية مخزون بانتظار قرار",
                body: `طلب #${res.requestId} · الفرع ${branchId}${actorSuffix(ctx.user.name)}`,
                route: "/inventory?tab=stocktakes",
                eventKey: `stock-adjustment:${res.requestId}:approval:${user.id}`,
                entityType: "stockAdjustmentRequest",
                entityId: res.requestId,
                requiresAction: true,
              },
            })),
          ).catch((err) => {
            logger.warn({ err, requestId: res.requestId }, "inventory.adjustRequest.notify_outbox_failed");
          });
        }
      }
      return { requestId: res.requestId, status: res.status };
    }),

  // اعتماد طلب تسوية معلَّق — مديرٌ آخر (SOD-04) ⇒ يطبّق setStock + قيد ADJUST.
  approveAdjustment: inventoryManagerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await approveStockAdjustment(input.id, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1, role: ctx.user.role });
      await logAudit(ctx, { action: "inventory.adjustApprove", entityType: "stockAdjustmentRequest", entityId: input.id, newValue: { movementId: res.movementId, delta: res.delta } });
      const db = getDb();
      const [request] = db
        ? await db.select({ createdBy: stockAdjustmentRequests.createdBy }).from(stockAdjustmentRequests).where(eq(stockAdjustmentRequests.id, input.id)).limit(1)
        : [];
      if (request?.createdBy) {
        await enqueueAppNotificationOutboxStandalone([
          {
            branchId: ctx.user.branchId ?? 1,
            streamKey: `stock-adjustment:${input.id}`,
            occurrenceId: `stock-adjustment:${input.id}:approved`,
            notification: {
              userId: request.createdBy,
              kind: "APPROVAL_REQUIRED",
              family: "EMPLOYEE",
              title: "تم اعتماد تسوية المخزون",
              body: `الطلب #${input.id}${actorSuffix(ctx.user.name)}`,
              route: "/inventory",
              eventKey: `stock-adjustment:${input.id}:approved`,
              entityType: "stockAdjustmentRequest",
              entityId: input.id,
              push: false,
            },
          },
        ]).catch((err) => {
          logger.warn({ err, requestId: input.id }, "inventory.adjustApprove.notify_outbox_failed");
        });
      }
      return res;
    }),

  rejectAdjustment: inventoryManagerProcedure
    .input(z.object({ id: z.number().int().positive(), reason: z.string().min(1).max(500) }))
    .mutation(async ({ input, ctx }) => {
      await rejectStockAdjustment(input.id, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1, role: ctx.user.role }, input.reason);
      await logAudit(ctx, { action: "inventory.adjustReject", entityType: "stockAdjustmentRequest", entityId: input.id, newValue: { reason: input.reason } });
      const db = getDb();
      const [request] = db
        ? await db.select({ createdBy: stockAdjustmentRequests.createdBy }).from(stockAdjustmentRequests).where(eq(stockAdjustmentRequests.id, input.id)).limit(1)
        : [];
      if (request?.createdBy) {
        await enqueueAppNotificationOutboxStandalone([
          {
            branchId: ctx.user.branchId ?? 1,
            streamKey: `stock-adjustment:${input.id}`,
            occurrenceId: `stock-adjustment:${input.id}:rejected`,
            notification: {
              userId: request.createdBy,
              kind: "APPROVAL_REQUIRED",
              family: "EMPLOYEE",
              title: "تم تحديث طلب تسوية المخزون",
              body: `الطلب #${input.id}${actorSuffix(ctx.user.name)}`,
              route: "/inventory",
              eventKey: `stock-adjustment:${input.id}:rejected`,
              entityType: "stockAdjustmentRequest",
              entityId: input.id,
              push: false,
            },
          },
        ]).catch((err) => {
          logger.warn({ err, requestId: input.id }, "inventory.adjustReject.notify_outbox_failed");
        });
      }
      return { ok: true };
    }),

  withdrawAdjustment: inventoryWarehouseProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        reason: z.string().trim().min(1).max(500).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await withdrawStockAdjustment(
        input.id,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId == null ? null : Number(ctx.user.branchId),
          role: ctx.user.role,
          isOwner: ctx.user.isOwner === true,
        },
        input.reason,
      );
      await logAudit(ctx, {
        action: "inventory.adjustWithdraw",
        entityType: "stockAdjustmentRequest",
        entityId: input.id,
        newValue: { reason: input.reason ?? "سحب الطلب من المنشئ قبل الاعتماد" },
      });
      return { ok: true };
    }),

  // قائمة طلبات التسوية (المعلَّقة افتراضياً) — معزولةٌ بالفرع (admin يرى الكل).
  /* ── إعادة تقييم تكلفة المخزون (حوكمة التكلفة — تدقيق ٢٧/٧ H3/H4/H5) ─────────────────
   * التعديل اليدويّ لتكلفة صنفٍ **له رصيد** مُغلقٌ بنيوياً (`services/costRevaluation.ts`) لأنّه
   * يحرّك أصل المخزون بلا قيدٍ مقابل. هذا هو المسار المحكوم البديل: طلبٌ معلَّق بغرضٍ محاسبيّ
   * وسببٍ مكتوب، يعتمده مديرٌ ثانٍ فيُرحَّل قيد ADJUST لكل فرعٍ له رصيد — ومنه يسري حارس الفترة.
   */
  requestCostRevaluation: inventoryManagerProcedure
    .input(
      z.object({
        variantId: z.number().int().positive(),
        newCost: nonNegMoneyString,
        purpose: z.enum(["CORRECTION", "IMPAIRMENT"]),
        reason: z.string().min(10).max(500),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const res = await requestCostRevaluation(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
      });
      await logAudit(ctx, {
        action: "inventory.costRevaluationRequest",
        entityType: "costRevaluationRequest",
        entityId: res.requestId,
        newValue: {
          variantId: input.variantId,
          oldCost: res.oldCost,
          newCost: res.newCost,
          purpose: input.purpose,
          expectedValueDelta: res.expectedValueDelta,
        },
      });
      // إشعار المُعتمِدين المؤهَّلين فقط إذا بقي الطلب معلّقاً (المالك النشط يعتمده تلقائياً فور الإنشاء).
      if (res.status === "PENDING_APPROVAL") {
        const db = getDb();
        if (db) {
          const branchId = Number(ctx.user.branchId ?? 1);
          const candidates = await db
            .select({ id: users.id, role: users.role, permissionsOverride: users.permissionsOverride })
            .from(users)
            .where(and(eq(users.isActive, true), or(eq(users.role, "admin"), and(eq(users.role, "manager"), eq(users.branchId, branchId)))));
          const targets = candidates.filter((user) =>
            user.id !== ctx.user.id &&
            resolvePermissions(user.role as RoleKey, (user.permissionsOverride ?? null) as Record<string, AccessLevel> | null).inventory === "FULL",
          );
          if (targets.length > 0) {
            await enqueueAppNotificationOutboxStandalone(
              targets.map((user) => ({
                branchId,
                streamKey: `cost-revaluation:${res.requestId}`,
                occurrenceId: `cost-revaluation:${res.requestId}:approval:${user.id}`,
                notification: {
                  userId: user.id,
                  kind: "APPROVAL_REQUIRED",
                  family: "APPROVAL",
                  title: "إعادة تقييم تكلفة بانتظار قرار",
                  body: `طلب #${res.requestId} · ${res.oldCost} ← ${res.newCost} · أثر ${res.expectedValueDelta}${actorSuffix(ctx.user.name)}`,
                  route: "/inventory",
                  eventKey: `cost-revaluation:${res.requestId}:approval:${user.id}`,
                  entityType: "costRevaluationRequest",
                  entityId: res.requestId,
                  requiresAction: true,
                },
              })),
            ).catch((err) => {
              logger.warn({ err, requestId: res.requestId }, "inventory.costRevaluationRequest.notify_outbox_failed");
            });
          }
        }
      }
      return res;
    }),

  approveCostRevaluation: inventoryManagerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await approveCostRevaluation(input.id, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
      });
      await logAudit(ctx, {
        action: "inventory.costRevaluationApprove",
        entityType: "costRevaluationRequest",
        entityId: input.id,
        newValue: { newCost: res.newCost, postedEntries: res.postedEntries, totalValueDelta: res.totalValueDelta },
      });
      return res;
    }),

  rejectCostRevaluation: inventoryManagerProcedure
    .input(z.object({ id: z.number().int().positive(), reason: z.string().min(1).max(500) }))
    .mutation(async ({ input, ctx }) => {
      await rejectCostRevaluation(
        input.id,
        { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1, role: ctx.user.role },
        input.reason,
      );
      await logAudit(ctx, {
        action: "inventory.costRevaluationReject",
        entityType: "costRevaluationRequest",
        entityId: input.id,
        newValue: { reason: input.reason },
      });
      return { ok: true };
    }),

  withdrawCostRevaluation: inventoryManagerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        reason: z.string().trim().min(1).max(500).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await withdrawCostRevaluation(
        input.id,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId == null ? null : Number(ctx.user.branchId),
          role: ctx.user.role,
          isOwner: ctx.user.isOwner === true,
        },
        input.reason,
      );
      await logAudit(ctx, {
        action: "inventory.costRevaluationWithdraw",
        entityType: "costRevaluationRequest",
        entityId: input.id,
        newValue: { reason: input.reason ?? "سحب الطلب من المنشئ قبل الاعتماد" },
      });
      return { ok: true };
    }),

  /** سجلّ إعادة التقييم — نطاق القراءة = نطاق الاعتماد (نمط pendingAdjustments). */
  costRevaluations: inventoryReadProcedure
    .input(
      z
        .object({ status: z.enum(["PENDING_APPROVAL", "APPROVED", "REJECTED"]).optional() })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user);
      const elevated = canCrossBranches(ctx.user);
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد — لا يمكن عرض طلبات إعادة التقييم" });
      }
      const branchId = elevated ? null : Number(ctx.user.branchId);
      return listCostRevaluations(
        { branchId, status: input?.status ?? "PENDING_APPROVAL" },
        { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1, role: ctx.user.role },
      );
    }),

  /** حالة الصنف قبل الطلب: التكلفة الحالية وكميّاته لكل فرع ⇒ أثر القيمة يُعرَض قبل الإرسال. */
  costRevaluationPreview: inventoryReadProcedure
    .input(z.object({ variantId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user);
      return getCostRevaluationPreview(input.variantId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
      });
    }),

  /* ── موجات التكلفة: مستند جماعي + اعتمادان مستقلان + تطبيق ذري ─────────────── */
  previewCostWave: inventoryManagerProcedure
    .input(costWavePreviewSchema)
    .mutation(({ input, ctx }) =>
      previewCostWave(input, costWaveActor(ctx.user, input.branchId, true)),
    ),

  submitCostWave: inventoryManagerProcedure
    .input(
      costWavePreviewSchema.extend({
        name: z.string().trim().min(3).max(255),
        description: z.string().trim().max(2000).nullable().optional(),
        reason: z
          .string()
          .trim()
          .min(COST_WAVE_MIN_REASON_LENGTH)
          .max(COST_WAVE_MAX_REASON_LENGTH),
        previewFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .mutation(({ input, ctx }) => {
      const actor = costWaveActor(ctx.user, input.branchId, true);
      return submitCostWave(input, actor);
    }),

  costWaves: inventoryManagerProcedure
    .input(
      z
        .object({
          view: z.enum(["AWAITING_MINE", "MY_REQUESTS", "HISTORY"]).optional(),
          status: z.enum(["PENDING_APPROVAL", "APPLIED", "REJECTED", "CONFLICTED"]).optional(),
          limit: z.number().int().min(1).max(100).optional(),
          cursor: z.number().int().positive().nullable().optional(),
          search: z.string().trim().max(200).nullable().optional(),
        })
        .optional(),
    )
    .query(({ input, ctx }) => listCostWaves(input ?? {}, costWaveActor(ctx.user))),

  costWave: inventoryManagerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(({ input, ctx }) => getCostWave(input.id, costWaveActor(ctx.user))),

  approveCostWave: inventoryManagerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(({ input, ctx }) =>
      approveCostWave(input.id, costWaveActor(ctx.user)),
    ),

  rejectCostWave: inventoryManagerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        reason: z
          .string()
          .trim()
          .min(COST_WAVE_MIN_REASON_LENGTH)
          .max(COST_WAVE_MAX_REASON_LENGTH),
      }),
    )
    .mutation(({ input, ctx }) =>
      rejectCostWave(input.id, input.reason, costWaveActor(ctx.user)),
    ),

  withdrawCostWave: inventoryManagerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        reason: z
          .string()
          .trim()
          .max(COST_WAVE_MAX_REASON_LENGTH)
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await withdrawCostWave(
        input.id,
        input.reason,
        costWaveActor(ctx.user),
      );
      await logAudit(ctx, {
        action: "inventory.costWaveWithdraw",
        entityType: "costUpdateWave",
        entityId: input.id,
        newValue: {
          status: res.status,
          reason: input.reason?.trim() || "سحب موجة التكلفة من المنشئ قبل التطبيق",
        },
      });
      return res;
    }),

  pendingAdjustments: inventoryReadProcedure
    .input(z.object({ status: z.enum(["PENDING_APPROVAL", "APPROVED", "REJECTED"]).optional() }).optional())
    .query(async ({ input, ctx }) => {
      const elevated = canCrossBranches(ctx.user);
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد — لا يمكن عرض طلبات التسوية" });
      }
      const branchId = elevated ? null : Number(ctx.user.branchId);
      return listStockAdjustmentRequests({ branchId, status: input?.status ?? "PENDING_APPROVAL" });
    }),

  /**
   * قراءةُ مرفق الإثبات لطلبِ تسوية (P2-#3، ٢٥/٨) — يُعاد data URL كاملاً لعرض الصورة في الشاشة.
   * منفصلٌ عن `pendingAdjustments` كي لا نغرق القائمة بحمولاتٍ ضخمة. عزلُ الفرع: نُعيد فحصاً على
   * الطلب نفسه (`branchId` عمود قائم) — غير admin لا يقرأ مرفقَ فرعٍ آخر.
   */
  adjustmentAttachment: inventoryReadProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
      const [row] = await db
        .select({ branchId: stockAdjustmentRequests.branchId })
        .from(stockAdjustmentRequests)
        .where(eq(stockAdjustmentRequests.id, input.id))
        .limit(1);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "طلب التسوية غير موجود" });
      if (ctx.user.role !== "admin" && ctx.user.branchId != null && Number(row.branchId) !== Number(ctx.user.branchId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن قراءة مرفق فرعٍ آخر" });
      }
      return readAdjustmentAttachment(input.id);
    }),

  /**
   * الأرصدة الحالية لكل متغيّر في فرع، بالأسماء + علم «تحت الحد الأدنى».
   * عزل الفرع: الكاشير/المخزن يُقيَّدان بفرعهما؛ المدير/الأدمن يختاران (افتراضي فرعهما).
   * لا تُعاد التكلفة (لا تسريب هامش الربح).
   *
   * ⛔ **بلاغ المالك ٢٤/٨ + سبب الاستبدال البنيويّ (لا `?? 1` على الرصيد):**
   * كان هذا الاستعلام يبدأ من `branchStock` بـINNER JOIN ⇒ يُخفي كل متغيّرٍ لم يُلامَس بحركةٍ
   * في الفرع (لا صفَّ له). لكن `listStockByUnitIds` في الكاشير يبدأ من الكتالوج بـLEFT JOIN
   * فيعرضه «مخزون 0» — وشاشة تسوية المخزون في Inventory.tsx تستعمل هذا الاستعلام ⇒ لم يكن
   * المدير يستطيع أن يفتح تسويةً على المنتج الذي يشتكيه المالك (مثال: «ظرف ابيض 110×220
   * COLDEN 8S8643P-AA1»). الفئة نفسها أوّل من كشفها إصلاحُ منتقي MANUAL بالجرد قبل ساعات
   * (#763)، وبقيَ هذا الأخ عالقاً — الدرس في [[sweep-siblings-when-fixing-shared-concept-drift]].
   *
   * الإصلاح: بدء من كتالوج `productVariants` + INNER JOIN products + **LEFT JOIN branchStock**
   * (شرط الفرع في `ON` لا `WHERE` كي لا يُقلَب إلى INNER). المتغيّر بلا صفٍّ يظهر بـ`quantity=0`
   * (COALESCE في الإسقاط).
   *
   * **قاعدة الرؤية = اتّحاد** (مراجعة Codex — ثلاث ملاحظات P2 على الإصدار الأوّل من هذا الإصلاح):
   *   (١) أيّ صفٍّ حقيقيّ في `branchStock` يبقى ظاهراً بلا استثناء — حتى لو صار المنتج/المتغيّر
   *       غير نشط، أو تحوّل النوع إلى خدمة/بكج لاحقاً. هذا التزامٌ عكسيٌّ بالسلوك السابق: قبل
   *       الإصلاح كانت الأرصدة تظهر دائماً؛ لا يجوز إخفاؤها بمنطقٍ جديد وإلّا فقد المدير قدرة
   *       التسوية على صنفٍ مُعطَّل يحمل رصيداً فعلياً.
   *   (٢) **زائداً** كتالوجٌ نشطٌ قابلٌ للجرد (متغيّر + منتج نشطان، غير خدميّ، غير بكج) حتى بلا
   *       صفّ رصيد — بـ`quantity=0` — لتُغلَق ثغرة البلاغ. الخدمة والبكج لا يُضافان زوراً كصفٍّ
   *       صفريّ لأنّ `inventory.adjust` يرفضهما (فيفشل الزرّ المعروض)؛ ويأتيان فقط إن كان لهما
   *       صفّ رصيدٍ حقيقيّ (شرط ١).
   * `lowOnly` و`negativeOnly` يبقيان **صارمَي دلالة** بمقارنة `branchStock.quantity` الخام
   * (NULL ⇒ يسقط) — لا فيضان بصفريّات كتالوجيّة. و`isLow` في الإسقاط يشترط وجود الصفّ (`hasStockRow`)
   * كي يتطابق مع فلتر `lowOnly` (كلاهما دلالياً «تحت الحدّ لصنفٍ له رصيدٌ فعليّ»).
   */
  onHand: inventoryReadProcedure
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          q: z.string().optional(),
          lowOnly: z.boolean().default(false),
          negativeOnly: z.boolean().default(false),
          // فلترة بالفئة (نمط catalog.adminList): رقم = فئة محدّدة، 0 = «بلا فئة» (categoryId NULL)، غياب = الكل.
          categoryId: z.number().int().min(0).optional(),
          limit: z.number().int().positive().max(1000).default(300),
          // ترقيم offset — الشكل المُعاد يبقى مصفوفةً صرفة (توافق عكسي: StocktakeNew واختبارات onHand
          // تعتمد المصفوفة). صفحة مكتملة (rows.length === limit) = مؤشّر «هناك المزيد» للعميل —
          // نفس تقريب paginateKeyset في وضع offset، بلا COUNT ثانٍ كامل.
          offset: z.number().int().min(0).default(0),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return [];
      // «قراءة الكل» (قرار المالك ٢٣/٧): المدير يقرأ مخزون أيّ فرع (إشراف) — scopedBranchId=null له فيمرّ
      // input.branchId؛ الأدمن كذلك. الكاشير/المخزن مُجبَران على فرعهما عبر scopedBranchId. (الكتابة تبقى على الفرع.)
      const branchId = ctx.scopedBranchId ?? input?.branchId ?? ctx.user.branchId ?? 1;

      // ملاحظة (٢٤/٨): كان هنا `eq(branchStock.branchId, branchId)` في WHERE ⇒ عاد INNER
      // ضمنياً حتى بعد LEFT JOIN. شرط الفرع صار في `ON` أدناه.
      //
      // قاعدة الرؤية = اتّحاد (انظر الشرح أعلى): أيّ صفّ branchStock قائم يظهر (شرط ١، للمحافظة
      // على أرصدة المنتجات المُعطَّلة/المُحوَّلة)، **أو** كتالوجٌ نشطٌ قابلٌ للجرد (شرط ٢). بدون
      // OR هذا كانت مراجعة Codex محقّة: (أ) الخدمة/البكج تظهر زوراً كصفر ⇒ الزرّ يفشل، (ب) الصنف
      // المُعطَّل ذو الرصيد يختفي ⇒ لا سبيل لتسوية رصيدٍ حقيقيّ من هذه الشاشة.
      const conds: any[] = [
        sql`(${branchStock.variantId} IS NOT NULL OR (${productVariants.isActive} = true AND ${products.isActive} = true AND ${products.isService} = false AND ${products.isBundle} = false))`,
      ];
      // المسحُ هويةٌ قاطعة لا بحثٌ ضبابيّ: حلّ المالك أولاً بعقد الباركود المركزي، ثم
      // احصر الصفّ في متغيّره. هذا يمنع اسمَ منتجٍ عَرَضياً يحتوي الرمز من أن يسبق المالك
      // عند limit=1، ويشفي الإرث الملوّث وتكافؤ UPC-A/EAN-13 في شاشة الجرد نفسها.
      const scannedBarcode = canonicalizeBarcodeInput(input?.q ?? "");
      const scanResolution = scannedBarcode
        // المطابقة المطبعة مفهرسة الآن؛ شكل الحروف وحده لا يميّز الاسم عن باركود المورد.
        ? await resolveBarcodeOwnerResult(db, scannedBarcode)
        : { status: "NOT_FOUND" as const };
      if (scanResolution.status === "AMBIGUOUS") {
        throw new TRPCError({ code: "CONFLICT", message: barcodeAmbiguityMessage("تعذّر تحديد صنف الجرد من الباركود") });
      }
      const scanOwner = scanResolution.status === "FOUND" ? scanResolution.owner : null;
      if (scanOwner) {
        conds.push(eq(productVariants.id, scanOwner.variantId));
      } else {
        const search = buildVariantCatalogSearchWhere(input?.q);
        if (search) conds.push(search);
      }
      // «تحت الحدّ» و«سالب فقط»: مقارنةٌ على الحقل الخام دون COALESCE — المتغيّر بلا صفٍّ
      // (quantity = NULL) لا يُصنّف «تحت الحدّ» ولا «سالباً»، فلا يُفيض هذان الفلتران بمنتجاتٍ
      // كتالوجيّة صفريّة. من يريد رؤيتها يفتح القائمة بلا فلتر «تحت الحدّ».
      // ⭐ P1-#4 (٢٥/٨): «الحدّ» = العتبةُ الفعّالة (override الفرعيّ أو الافتراض العام) عبر
      // effectiveMinStockSql — نفسُ ما يُظهره العمود أدناه. المقارنةُ على `> 0 AND <= X` تبقى
      // على الحقل الخام: صفرٌ (لا حدّ محدَّد) لا يُعدّ تحت الحدّ ولو كان الرصيد صفراً.
      if (input?.lowOnly) {
        const effMin = effectiveMinStockSql();
        conds.push(sql`${effMin} > 0 AND ${branchStock.quantity} <= ${effMin}`);
      }
      // «وضع الافتتاح» (١٨/٧): السوالب فقط — كميات بلا تكلفة (أمين المخزن يقود بها العدّ الافتتاحي؛
      // تقرير الانكشاف بالقيمة خلف بوّابة التقارير الحمراء reports.negativeStock).
      if (input?.negativeOnly) {
        conds.push(sql`${branchStock.quantity} < 0`);
      }
      if (input?.categoryId != null) {
        conds.push(input.categoryId === 0 ? isNull(products.categoryId) : eq(products.categoryId, input.categoryId));
      }

      const rows = await db
        .select({
          variantId: productVariants.id,
          productId: products.id,
          quantity: branchStock.quantity,
          sku: productVariants.sku,
          variantName: productVariants.variantName,
          color: productVariants.color,
          colorHex: productVariants.colorHex,
          size: productVariants.size,
          variantKind: productVariants.variantKind,
          // العتبةُ الفعّالة (override الفرعيّ أو الافتراض العام) — نفسُ منطق فلتر lowOnly أعلاه.
          minStock: effectiveMinStockSql(),
          reorderPoint: effectiveReorderPointSql(),
          productName: products.name,
          // باركود العرض في بطاقة التحقق: وحدة الأساس النشطة أولاً، ثم أصغر وحدة لها باركود.
          // الباركود الذي مسحه العامل نفسه يأتي من الواجهة ويظلّ أولوية العرض فوق هذه القيمة.
          primaryBarcode: sql<string | null>`(
            SELECT inventory_identity_unit.barcode
            FROM productUnits AS inventory_identity_unit
            WHERE inventory_identity_unit.variantId = ${productVariants.id}
              AND inventory_identity_unit.isActive = true
              AND inventory_identity_unit.barcode IS NOT NULL
              AND TRIM(inventory_identity_unit.barcode) <> ''
            ORDER BY inventory_identity_unit.isBaseUnit DESC,
                     inventory_identity_unit.conversionFactor ASC,
                     inventory_identity_unit.id ASC
            LIMIT 1
          )`,
          // آخر جرد معتمد شمل الصنف — يبني الثقة بالأرقام ويغذّي الجرد الدوري ABC.
          lastCountedAt: branchStock.lastCountedAt,
          // شارةُ «مخصّص لهذا الفرع» في الشاشة — تُميّز العتبةَ الموروثة عن المخصَّصة.
          hasBranchOverride: sql<number>`CASE WHEN ${variantBranchThresholds.id} IS NOT NULL THEN 1 ELSE 0 END`,
        })
        .from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId))
        // شرط الفرع في ON — وضعُه في WHERE يُلغي معنى LEFT (يُسقط الصفوف NULL).
        .leftJoin(
          branchStock,
          and(eq(branchStock.variantId, productVariants.id), eq(branchStock.branchId, branchId)),
        )
        // override الفرعيّ إن وُجد — نفس شرط الاتّحاد في ON (وضعُه في WHERE يُلغي معنى LEFT).
        .leftJoin(
          variantBranchThresholds,
          and(
            eq(variantBranchThresholds.variantId, productVariants.id),
            eq(variantBranchThresholds.branchId, branchId),
          ),
        )
        .where(and(...conds))
        .orderBy(asc(products.name), asc(productVariants.sku), asc(productVariants.id))
        .limit(input?.limit ?? 300)
        .offset(input?.offset ?? 0);

      const imageUrls = await loadProductIdentificationImages(
        db,
        rows.map((row) => ({
          productId: Number(row.productId),
          variantId: Number(row.variantId),
        })),
        { kind: "inventory" },
      );
      return rows.map((r) => {
        // hasStockRow = صفٌّ فعليّ في branchStock (LEFT JOIN التقط الرصيد). المتغيّرات
        // الكتالوجيّة الصفريّة (لا صفَّ) تخرج بـ`quantity = 0` لكنّ isLow=false — كي يتطابق
        // مع فلتر lowOnly (الذي يقارن الحقل الخام NULL فيسقطها). دلالياً: «تحت الحدّ» تُطبَّق
        // على صنفٍ **له رصيدٌ فعليّ** لا على كتالوجٍ لم يُلامَس بعد (مراجعة Codex P2 لتطابق الفلتر والشارة).
        const hasStockRow = r.quantity != null;
        const quantity = Number(r.quantity ?? 0);
        const minStock = r.minStock == null ? null : Number(r.minStock);
        const scanMatch: ProductBarcodeMatch | null =
          scanOwner && Number(r.variantId) === scanOwner.variantId
            ? {
                kind: scanOwner.matchKind,
                scannedBarcode,
                primaryBarcode: scanOwner.primaryBarcode,
                unitName: scanOwner.unitName,
                factor: scanOwner.factor,
              }
            : null;
        return {
          variantId: Number(r.variantId),
          branchId,
          quantity,
          sku: r.sku,
          variantName: r.variantName,
          hasBranchOverride: Number(r.hasBranchOverride) === 1,
          color: r.color,
          size: r.size,
          minStock,
          reorderPoint: r.reorderPoint == null ? null : Number(r.reorderPoint),
          productName: r.productName,
          primaryBarcode: r.primaryBarcode ?? null,
          scanMatch,
          imageUrl: imageUrls.get(Number(r.variantId)) ?? null,
          lastCountedAt: r.lastCountedAt ?? null,
          isLow: hasStockRow && (minStock ?? 0) > 0 && quantity <= (minStock ?? 0),
        };
      });
    }),

  movements: inventoryReadProcedure
    .input(z.object({ variantId: z.number().int().positive().optional(), branchId: z.number().int().positive().optional(), limit: z.number().int().positive().max(500).default(100) }))
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return [];
      const conds = [];
      // «قراءة الكل» (قرار المالك ٢٣/٧): المدير يقرأ حركات أيّ فرع (إشراف) — الافتراضيّ فرعه عند غياب branchId (أدناه).
      // عزل المدير (تدقيق ١٧/٧): scopedBranchId=null للمدير ⇒ عند غياب input.branchId كان يمسح حركات
      // كل الفروع. الافتراضي فرعه المُسنَد (لا سقوط إلى null)؛ admin وحده يرى الكل بلا فرع صريح.
      const branchId =
        ctx.scopedBranchId ??
        input.branchId ??
        (ctx.user.role === "manager" ? Number(ctx.user.branchId) : undefined);
      if (input.variantId) conds.push(eq(inventoryMovements.variantId, input.variantId));
      if (branchId) conds.push(eq(inventoryMovements.branchId, branchId));
      const q = db.select().from(inventoryMovements);
      const rows = await (conds.length ? q.where(and(...conds)) : q).orderBy(desc(inventoryMovements.id)).limit(input.limit);
      if (canSeeCostForUser(ctx.user)) return rows;
      return rows.map((r) => ({ ...r, notes: stripMovementCostSnapshot(r.notes) }));
    }),

  /**
   * حركات المخزون الغنيّة بالأسماء (Manager/Warehouse/Cashier) — لشاشة عرض الحركات.
   * فلاتر: نوع، فرع (مع عزل صارم لغير المدير)، متغيّر، بحث نصّي، نطاق تاريخ، نوع المرجع.
   * يُعيد إجمالي الصفوف للترقيم.
   */
  movementsRich: inventoryReadProcedure
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          movementType: z.enum(MOVEMENT_TYPES).optional(),
          variantId: z.number().int().positive().optional(),
          productId: z.number().int().positive().optional(),
          q: z.string().optional(),
          fromDate: z.string().optional(),
          toDate: z.string().optional(),
          referenceType: z.string().max(24).optional(),
          // فلتر منشئ الحركة — مطابقة جزئية على اسم المستخدم (لا معرّفاً رقمياً: users.list
          // adminProcedure حصراً، وهذه الشاشة يفتحها مخزن/كاشير أيضاً فلا يصحّ الاعتماد عليه).
          createdByName: z.string().max(120).optional(),
          limit: z.number().int().positive().max(500).default(200),
          offset: z.number().int().min(0).default(0),
          // S3 (٣٠/٦): cursor (id) اختياري لـkeyset — يُتجاوز COUNT الكامل عند تمريره.
          cursor: z.number().int().positive().optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return { rows: [], total: 0, hasMore: false, nextCursor: null as number | null, focusedItem: null };
      const i = input ?? { limit: 200, offset: 0 };

      // «قراءة الكل» (قرار المالك ٢٣/٧): المدير يقرأ حركات أيّ فرع (إشراف) — scopedBranchId=null له فيمرّ i.branchId (null=الكل).
      const branchFilter = ctx.scopedBranchId ?? i.branchId ?? null;

      const conds: any[] = [];
      if (branchFilter != null) conds.push(eq(inventoryMovements.branchId, branchFilter));
      if (i.movementType) conds.push(eq(inventoryMovements.movementType, i.movementType));
      if (i.variantId) conds.push(eq(inventoryMovements.variantId, i.variantId));
      if (i.productId) conds.push(eq(productVariants.productId, i.productId));
      if (i.referenceType) {
        if (i.referenceType === "GOODS_RECEIPT" || i.referenceType === "PURCHASE") {
          conds.push(inArray(inventoryMovements.referenceType, ["GOODS_RECEIPT", "PURCHASE"]));
        } else {
          conds.push(eq(inventoryMovements.referenceType, i.referenceType));
        }
      }
      const createdByName = i.createdByName?.trim();
      if (createdByName) {
        const pat = `%${escLike(createdByName)}%`;
        conds.push(sql`${users.name} LIKE ${pat} ESCAPE '!'`);
      }
      const search = i.q?.trim();
      if (search) {
        const variantMatch = buildVariantCatalogSearchWhere(search);
        const docPat = `%${escLike(search)}%`;
        const docMatch = sql`${inventoryMovements.documentNumber} LIKE ${docPat} ESCAPE '!'`;
        conds.push(variantMatch ? or(variantMatch, docMatch)! : docMatch);
      }
      if (i.fromDate) {
        const from = new Date(i.fromDate);
        if (!isNaN(from.getTime())) conds.push(gte(inventoryMovements.createdAt, from));
      }
      if (i.toDate) {
        // شامل لليوم: < بداية اليوم التالي بـUTC. البناء بـDate.UTC حتميّ ومستقلّ عن منطقة عملية
        // Node (تدقيق ١٧/٧، مخاطرة جهازية #٧) — كان setDate/setHours المحليّان يَنزاحان على أي جهاز بغير TZ=UTC.
        const to = new Date(i.toDate);
        if (!isNaN(to.getTime())) {
          const next = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate() + 1));
          conds.push(lt(inventoryMovements.createdAt, next));
        }
      }

      // alias من mysql-core للفرع المرتبط (TRANSFER) — يحفظ استدلال النوع لـ Drizzle.
      const relatedBranches = alias(branches, "rb");

      // /simplify ٣٠/٦: paginateKeyset + countIfOffset يَستبدلان ~٣٠ سطر مَنطق مُكرَّر.
      // variantId/branchId NOT NULL على inventoryMovements (FK) ⇒ INNER JOIN آمن وأدقّ نوعاً.
      const { rows, hasMore, nextCursor, usingCursor } = await paginateKeyset({
        cursor: i.cursor,
        limit: i.limit,
        offset: i.offset,
        defaultLimit: 200,
        idCol: inventoryMovements.id,
        baseConds: conds,
        runQuery: (where, lim, off) =>
          runMovementsRichPageQuery({
            db,
            where,
            lim,
            off,
            directPage: !search && !i.createdByName?.trim() && !i.productId,
            relatedBranches,
          }),
      });

      // COUNT الكامل (مَسحٌ ثانٍ) يَتدهور خطّياً عند الملايين ⇒ نَتجاوزه عند keyset.
      const total = await countIfOffset(
        usingCursor,
        async () => {
          const baseWhere = conds.length ? and(...conds) : sql`1=1`;
          if (!search && !i.createdByName?.trim() && !i.productId) {
            const directCount = await db
              .select({ c: sql<number>`count(*)` })
              .from(inventoryMovements)
              .where(baseWhere);
            return Number(directCount[0]?.c ?? 0);
          }
          const countRows = await db
            .select({ c: sql<number>`count(*)` })
            .from(inventoryMovements)
            .innerJoin(productVariants, eq(productVariants.id, inventoryMovements.variantId))
            .innerJoin(products, eq(products.id, productVariants.productId))
            .leftJoin(branches, eq(branches.id, inventoryMovements.branchId))
            // leftJoin مطلوب فقط لأن createdByName قد يُصفّي على users.name (أعلاه) — بلا أثر إن غاب.
            .leftJoin(users, eq(users.id, inventoryMovements.createdBy))
            .where(baseWhere);
          return Number(countRows[0]?.c ?? 0);
        },
        { rowsLength: rows.length, limit: i.limit ?? 200, offset: i.offset },
      );

      // Keep exact line parity for operationPermissionCatalog procedure anchors below.
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //
      //

      const stocktakeSources = await loadMovementStocktakeSources(db, rows);

      // سياق الصنف المحدّد + الرصيد التراكمي الدقيق بعد كل حركة عند استعراض متغيّر واحد دون فلاتر جزئية.
      let focusedItem: {
        productId: number;
        variantId: number | null;
        productName: string;
        variantName: string | null;
        color: string | null;
        size: string | null;
        variantKind: string | null;
        sku: string;
        isBundle: boolean;
        isService: boolean;
        productType: string | null;
        currentStock: number;
        soldInvoicesCount: number;
        bundleComponents: Array<{
          variantId: number;
          productName: string;
          variantName: string | null;
          color: string | null;
          size: string | null;
          sku: string;
          quantity: number;
        }>;
      } | null = null;

      if (i.variantId || i.productId) {
        const metaRows = await db
          .select({
            productId: products.id,
            variantId: productVariants.id,
            productName: products.name,
            variantName: productVariants.variantName,
            color: productVariants.color,
            size: productVariants.size,
            variantKind: productVariants.variantKind,
            sku: productVariants.sku,
            isBundle: products.isBundle,
            isService: products.isService,
            productType: products.productType,
          })
          .from(products)
          .leftJoin(productVariants, eq(productVariants.productId, products.id))
          .where(
            i.variantId
              ? eq(productVariants.id, i.variantId)
              : eq(products.id, i.productId!),
          )
          .limit(2);

        const meta = metaRows[0];
        if (meta) {
          const singleVariantId =
            i.variantId ?? (metaRows.length === 1 && meta.variantId != null ? Number(meta.variantId) : null);
          const stockConds: any[] = [];
          if (singleVariantId != null) {
            stockConds.push(eq(branchStock.variantId, singleVariantId));
          } else {
            stockConds.push(
              sql`${branchStock.variantId} IN (SELECT id FROM ${productVariants} WHERE productId = ${Number(meta.productId)})`,
            );
          }
          if (branchFilter != null) stockConds.push(eq(branchStock.branchId, branchFilter));
          const stockRow = (
            await db
              .select({ qty: sql<number>`COALESCE(SUM(${branchStock.quantity}), 0)` })
              .from(branchStock)
              .where(and(...stockConds))
          )[0];

          const soldConds: any[] = [
            notInArray(invoices.status, ["CANCELLED", "SUPERSEDED"]),
          ];
          if (branchFilter != null) soldConds.push(eq(invoices.branchId, branchFilter));
          if (singleVariantId != null) {
            soldConds.push(eq(invoiceItems.variantId, singleVariantId));
          } else {
            soldConds.push(
              sql`${invoiceItems.variantId} IN (SELECT id FROM ${productVariants} WHERE productId = ${Number(meta.productId)})`,
            );
          }
          const soldRow = (
            await db
              .select({ c: sql<number>`COUNT(DISTINCT ${invoices.id})` })
              .from(invoiceItems)
              .innerJoin(invoices, eq(invoices.id, invoiceItems.invoiceId))
              .where(and(...soldConds))
          )[0];

          const compVariants = alias(productVariants, "comp_pv");
          const compProducts = alias(products, "comp_p");
          const compRows =
            meta.isBundle && singleVariantId != null
              ? await db
                  .select({
                    variantId: compVariants.id,
                    productName: compProducts.name,
                    variantName: compVariants.variantName,
                    color: compVariants.color,
                    size: compVariants.size,
                    sku: compVariants.sku,
                    quantity: bundleComponents.componentBaseQuantity,
                  })
                  .from(bundleComponents)
                  .innerJoin(compVariants, eq(compVariants.id, bundleComponents.componentVariantId))
                  .innerJoin(compProducts, eq(compProducts.id, compVariants.productId))
                  .where(eq(bundleComponents.bundleVariantId, singleVariantId))
                  .orderBy(asc(bundleComponents.sortOrder), asc(bundleComponents.id))
              : [];

          focusedItem = {
            productId: Number(meta.productId),
            variantId: singleVariantId,
            productName: meta.productName,
            variantName: singleVariantId != null ? meta.variantName : null,
            color: singleVariantId != null ? meta.color : null,
            size: singleVariantId != null ? meta.size : null,
            variantKind: singleVariantId != null ? meta.variantKind : null,
            sku: meta.sku ?? "",
            isBundle: Boolean(meta.isBundle),
            isService: Boolean(meta.isService),
            productType: meta.productType ?? null,
            currentStock: Number(stockRow?.qty ?? 0),
            soldInvoicesCount: Number(soldRow?.c ?? 0),
            bundleComponents: compRows.map((c) => ({
              variantId: Number(c.variantId),
              productName: c.productName,
              variantName: c.variantName,
              color: c.color,
              size: c.size,
              sku: c.sku,
              quantity: Number(c.quantity),
            })),
          };
        }
      }

      const effectiveSingleVariantId =
        i.variantId ?? (focusedItem?.variantId != null ? focusedItem.variantId : null);
      const canShowRunningBalance =
        effectiveSingleVariantId != null &&
        !i.movementType &&
        !i.referenceType &&
        !createdByName &&
        !search &&
        rows.length > 0;

      const balanceAfterById = new Map<number, number>();
      const branchBalanceAfterById = new Map<number, number>();
      if (canShowRunningBalance && effectiveSingleVariantId != null) {
        const topId = Number(rows[0]!.id);
        const balConds: any[] = [
          eq(inventoryMovements.variantId, effectiveSingleVariantId),
          sql`${inventoryMovements.id} <= ${topId}`,
        ];
        if (branchFilter != null) balConds.push(eq(inventoryMovements.branchId, branchFilter));
        const branchBalRows = await db
          .select({
            branchId: inventoryMovements.branchId,
            bal: sql<number>`COALESCE(SUM(${inventoryMovements.signedDelta}), 0)`,
          })
          .from(inventoryMovements)
          .where(and(...balConds))
          .groupBy(inventoryMovements.branchId);
        const branchRunning = new Map<number, number>();
        let runningAfter = 0;
        for (const b of branchBalRows) {
          const bQty = Number(b.bal ?? 0);
          branchRunning.set(Number(b.branchId), bQty);
          runningAfter = addQuantities(runningAfter, bQty);
        }
        for (const r of rows) {
          const idNum = Number(r.id);
          const bId = Number(r.branchId);
          const delta = signedMoveQty(r.movementType, r.quantity, r.notes, r.signedDelta);
          const bAfter = branchRunning.get(bId) ?? 0;
          balanceAfterById.set(idNum, runningAfter);
          branchBalanceAfterById.set(idNum, bAfter);
          runningAfter = subtractQuantities(runningAfter, delta);
          branchRunning.set(bId, subtractQuantities(bAfter, delta));
        }
      }

      const showCost = canSeeCostForUser(ctx.user);
      return {
        rows: rows.map((r) => {
          const signedQty = signedMoveQty(r.movementType, r.quantity, r.notes, r.signedDelta);
          const balanceAfter = balanceAfterById.get(Number(r.id)) ?? null;
          const branchBalanceAfter = branchBalanceAfterById.get(Number(r.id)) ?? null;
          return {
            ...r,
            notes: showCost ? r.notes : stripMovementCostSnapshot(r.notes),
            stocktakeSource: stocktakeSources.get(Number(r.id)) ?? null,
            variantId: Number(r.variantId),
            branchId: Number(r.branchId),
            relatedBranchId: r.relatedBranchId == null ? null : Number(r.relatedBranchId),
            referenceId: r.referenceId == null ? null : Number(r.referenceId),
            purchaseOrderId: r.purchaseOrderId == null ? null : Number(r.purchaseOrderId),
            createdBy: r.createdBy == null ? null : Number(r.createdBy),
            signedQty,
            balanceAfter,
            branchBalanceAfter,
            balanceBefore:
              balanceAfter != null ? subtractQuantities(balanceAfter, signedQty) : null,
          };
        }),
        total,
        hasMore,
        nextCursor,
        focusedItem,
      };
    }),

  /**
   * تنبيهات إعادة الطلب: كل (متغيّر × فرع) رصيده ≤ حدّ الطلب (reorderPoint > 0) — الأشدّ نقصاً أولاً.
   * عزل الفرع: الكاشير/المخزن مُجبَران بفرعهما (scopedBranchId)؛ المدير بفرعه (طلب فرع آخر = FORBIDDEN،
   * نمط onHand)؛ الأدمن يختار فرعاً أو يمرّر بلا فرع = كل الفروع.
   */
  /**
   * «المُسنَد المطلوب توريده» — أصناف «يُباع بالطلب» (0318) التي بيعت ولم تُورَّد.
   *
   * نطاقُ الفرع نسخةٌ حرفية من `reorderAlerts` المجاور (نفس القائمة، نفس المخاطر) كي لا ينحرف
   * عزلُ الفرع بين شاشتَي نقصٍ متجاورتين. والتكلفة تُحجَب لمن لا يملك رؤيتها — الشاشة تبقى
   * مفيدةً لأمين المخزن (يرى **ماذا** يلزم) بلا كشف الهامش.
   */
  backorderShortfall: inventoryReadProcedure
    .input(
      z
        .object({
          branchId: z.number().int().positive().nullish(),
          limit: z.number().int().positive().max(500).default(200),
          offset: z.number().int().min(0).default(0),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const elevated = canCrossBranches(ctx.user);
      const branchId =
        ctx.scopedBranchId ??
        input?.branchId ??
        (elevated ? null : ctx.user.branchId != null ? Number(ctx.user.branchId) : null);
      if (branchId == null && !elevated) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
      }
      return listBackorderShortfall({
        branchId,
        includeCost: canSeeCostForUser(ctx.user),
        limit: input?.limit ?? 200,
        offset: input?.offset ?? 0,
      });
    }),

  lowStock: inventoryReadProcedure
    .input(z.object({ branchId: z.number().int().positive().nullish() }).optional())
    .query(async ({ input, ctx }) => {
      const elevated = canCrossBranches(ctx.user);
      const branchId =
        ctx.scopedBranchId ??
        input?.branchId ??
        (elevated ? null : ctx.user.branchId != null ? Number(ctx.user.branchId) : null);
      if (branchId == null && !elevated) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر عرض نواقص المخزون",
            why: "لا يوجد فرع مسند لهذا المستخدم",
            doThis: "اطلب من مسؤول النظام اسناد فرع لحسابك ثم اعد المحاولة",
          }),
        });
      }
      return listBranchLowStockSummary({ branchId });
    }),

  reorderAlerts: inventoryReadProcedure
    .input(
      z
        .object({
          branchId: z.number().int().positive().nullish(),
          limit: z.number().int().positive().max(500).default(200),
          offset: z.number().int().min(0).default(0),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      // «قراءة الكل» (قرار المالك ٢٣/٧): المدير يقرأ تنبيهات أيّ فرع (إشراف) — يمرّ input.branchId؛ الافتراضيّ فرعه أدناه.
      // admin/owner بلا فرع صريح ⇒ كل الفروع (null). غيرهما يسقط على فرعه (لا `?? 1` — نمط G3).
      const elevated = canCrossBranches(ctx.user);
      const branchId =
        ctx.scopedBranchId ??
        input?.branchId ??
        (elevated ? null : ctx.user.branchId != null ? Number(ctx.user.branchId) : null);
      if (branchId == null && !elevated) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
      }
      const limit = input?.limit ?? 200;
      const offset = input?.offset ?? 0;
      // العدد الكامل (بنفس نطاق الفرع) — يكشف الاقتطاع الصامت عند تجاوز limit بدل لافتة كاذبة
      // «كل شيء ظاهر» فيما يبقى النقص مخفياً (كان limit الافتراضي 200 يقتطع بصمت).
      const [rows, total] = await Promise.all([
        listReorderAlerts({ branchId, limit, offset }),
        countReorderAlerts({ branchId }),
      ]);
      return { rows, total, hasMore: offset + rows.length < total };
    }),

  /** تحديث عتبتَي الحد الأدنى/إعادة الطلب لمتغيّر — المدير/المخزن (التحقّق داخل الخدمة). */
  setReorderThresholds: inventoryWarehouseProcedure
    .input(
      z.object({
        variantId: z.number().int().positive(),
        minStock: z.number().int().min(0),
        reorderPoint: z.number().int().min(0),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const res = await setReorderThresholds(input);
      await logAudit(ctx, {
        action: "inventory.setReorderThresholds",
        entityType: "variant",
        entityId: input.variantId,
        newValue: { minStock: input.minStock, reorderPoint: input.reorderPoint },
      });
      return res;
    }),

  /**
   * override العتبات لفرعٍ بعينه (P1-#4، ٢٥/٨) — يحلّ محلّ الافتراض العامّ لهذا (المتغيّر × الفرع).
   * قرار المالك: كلّ فرعٍ يُغطّى بعتبته الخاصة عند الحاجة؛ الفرعُ سريع الدوران والبطيء لا يشتركان
   * تنبيهاً موحَّداً. النقلة تدريجية: الأعمدةُ العامّة على المتغيّر تبقى default، والـoverride اختياريّ.
   */
  setBranchThresholds: inventoryWarehouseProcedure
    .input(
      z.object({
        variantId: z.number().int().positive(),
        branchId: z.number().int().positive(),
        // NULL في حقلٍ يعني ورث الافتراض العام لهذا الحقل بعينه (كلاهما NULL ⇒ إزالة الصفّ).
        minStock: z.number().int().min(0).nullable(),
        reorderPoint: z.number().int().min(0).nullable(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      // عزل الفرع: المدير لغير admin يُقصر التعديل على فرعه المُسنَد (نفس نمط adjust).
      const elevated = ctx.user.role === "admin" || Boolean((ctx.user as { isOwner?: boolean }).isOwner);
      if (!elevated) {
        if (ctx.user.branchId == null || Number(ctx.user.branchId) !== Number(input.branchId)) {
          throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن تعديل عتبات فرعٍ آخر" });
        }
      }
      const res = await setBranchThresholds(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
      });
      await logAudit(ctx, {
        action: res.cleared ? "inventory.clearBranchThresholds" : "inventory.setBranchThresholds",
        entityType: "variant",
        entityId: input.variantId,
        newValue: { branchId: input.branchId, minStock: input.minStock, reorderPoint: input.reorderPoint, cleared: res.cleared },
      });
      return res;
    }),

  /** مسحُ override للفرع — يعيده إلى وراثة الافتراض العام. API صريح للشاشة. */
  clearBranchThresholds: inventoryWarehouseProcedure
    .input(z.object({ variantId: z.number().int().positive(), branchId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin" || Boolean((ctx.user as { isOwner?: boolean }).isOwner);
      if (!elevated) {
        if (ctx.user.branchId == null || Number(ctx.user.branchId) !== Number(input.branchId)) {
          throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن حذف عتبات فرعٍ آخر" });
        }
      }
      const res = await clearBranchThresholds(input);
      await logAudit(ctx, {
        action: "inventory.clearBranchThresholds",
        entityType: "variant",
        entityId: input.variantId,
        newValue: { branchId: input.branchId },
      });
      return res;
    }),

  /** قائمةُ overrides الفرعيّة — للشاشة الإدارية. عزل الفرع لغير admin/isOwner. */
  listBranchThresholds: inventoryReadProcedure
    .input(z.object({ branchId: z.number().int().positive().nullish(), variantId: z.number().int().positive().nullish() }).optional())
    .query(async ({ input, ctx }) => {
      const branchId =
        ctx.scopedBranchId ??
        input?.branchId ??
        (ctx.user.role === "admin" ? null : ctx.user.branchId != null ? Number(ctx.user.branchId) : null);
      if (branchId == null && ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
      }
      return listBranchThresholds({ branchId, variantId: input?.variantId ?? null });
    }),

  /**
   * مسودة أمر شراء (DRAFT) من تنبيهات إعادة الطلب — المدير/المخزن. يعيد استعمال
   * purchaseService.createPurchaseOrder كما هي (الترقيم/التحقّق/الذرّية هناك).
   * عزل الفرع: warehouse يُجبَر على فرعه؛ admin/manager يحترمان branchId المُرسَل (نمط adjust).
   */
  createReorderDraft: inventoryWarehouseProcedure
    .input(
      z.object({
        supplierId: z.number().int().positive(),
        branchId: z.number().int().positive(),
        lines: z
          .array(
            z.object({
              variantId: z.number().int().positive(),
              quantity: z.number().int().positive(),
            })
          )
          .min(1, "اختر صنفاً واحداً على الأقل")
          .max(200, "حدّ الأصناف في المسودة الواحدة 200"),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const elevated = canCrossBranches(ctx.user);
      let branchId = input.branchId;
      if (!elevated) {
        if (ctx.user.branchId == null) {
          throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
        }
        branchId = Number(ctx.user.branchId);
      }
      const res = await createReorderDraft(
        { supplierId: input.supplierId, branchId, lines: input.lines },
        { userId: ctx.user.id, branchId },
      );
      await logAudit(ctx, {
        action: "inventory.createReorderDraft",
        entityType: "purchaseOrder",
        entityId: res.purchaseOrderId,
        newValue: { supplierId: input.supplierId, branchId, lines: input.lines },
      });
      return res;
    }),

  /**
   * خطة موسم المدارس: كل متغيّرٍ موسميّ (seasonTarget > 0) بمخزونه الكلّيّ عبر كل الفروع مقابل الهدف —
   * الأبعد عن الهدف أولاً، مع الفجوة (كمية الشراء المقترحة). أداة تجهيزٍ على مستوى العمل كلّه (لا عزل
   * فرعٍ — تُشترى الكمية دفعةً ثم تُوزَّع)، بلا تكلفة. المدير/المخزن (inventoryWarehouseProcedure).
   */
  seasonPlan: inventoryWarehouseProcedure
    .input(
      z
        .object({
          onlyBelowTarget: z.boolean().optional(),
          limit: z.number().int().positive().max(1000).default(300),
          offset: z.number().int().min(0).default(0),
        })
        .optional(),
    )
    .query(({ input }) =>
      listSeasonPlan({ onlyBelowTarget: input?.onlyBelowTarget, limit: input?.limit, offset: input?.offset }),
    ),

  /** بحث المتغيّرات لإضافتها لخطة الموسم (يُعيد الهدف الحاليّ فيميّز المُضاف سلفاً) — المدير/المخزن. */
  seasonVariantSearch: inventoryWarehouseProcedure
    .input(z.object({ q: z.string().min(1).max(120), limit: z.number().int().positive().max(50).default(20) }))
    .query(({ input }) => searchSeasonCandidates(input.q, input.limit)),

  /** ضبط هدف موسم المدارس لمتغيّر (0 = يُزيله من الخطة) — المدير/المخزن (التحقّق داخل الخدمة). */
  setSeasonTarget: inventoryWarehouseProcedure
    .input(z.object({ variantId: z.number().int().positive(), seasonTarget: z.number().int().min(0) }))
    .mutation(async ({ input, ctx }) => {
      const res = await setSeasonTarget(input);
      await logAudit(ctx, {
        action: "inventory.setSeasonTarget",
        entityType: "variant",
        entityId: input.variantId,
        newValue: { seasonTarget: input.seasonTarget },
      });
      return res;
    }),

  /**
   * ملخّص تخطيط المخزون لمؤشّر رأس شاشة المخزون (استباقيّ): عدد صفوف إعادة الطلب (بنطاق فرع المستخدم —
   * admin=الكل، غير الأدمن بفرعه، وبلا فرع ⇒ 0 لا تسريب) + عدد الأصناف الموسمية تحت الهدف (مستوى العمل).
   */
  planningSummary: inventoryWarehouseProcedure.query(async ({ ctx }) => {
    let reorderCount = 0;
    if (ctx.user.role === "admin") {
      reorderCount = await countReorderAlerts({ branchId: null });
    } else if (ctx.user.branchId != null) {
      reorderCount = await countReorderAlerts({ branchId: Number(ctx.user.branchId) });
    }
    const seasonBelowTargetCount = await countSeasonBelowTarget();
    return { reorderCount, seasonBelowTargetCount };
  }),

});

async function runMovementsRichPageQuery({
  db,
  where,
  lim,
  off,
  directPage,
  relatedBranches,
}: {
  db: NonNullable<ReturnType<typeof getDb>>;
  where: any;
  lim: number;
  off: number;
  directPage: boolean;
  relatedBranches: any;
}) {
  let effectiveWhere = where ?? sql`1=1`;
  let effectiveLimit: number | undefined = lim;
  let effectiveOffset: number | undefined = off;
  if (directPage) {
    const pageIds = await db
      .select({ id: inventoryMovements.id })
      .from(inventoryMovements)
      .where(effectiveWhere)
      .orderBy(desc(inventoryMovements.id))
      .limit(lim)
      .offset(off);
    if (pageIds.length === 0) return [];
    effectiveWhere = inArray(
      inventoryMovements.id,
      pageIds.map((r) => r.id),
    );
    effectiveLimit = undefined;
    effectiveOffset = undefined;
  }
  const baseSelect = db
    .select({
      id: inventoryMovements.id,
      createdAt: inventoryMovements.createdAt,
      movementType: inventoryMovements.movementType,
      quantity: inventoryMovements.quantity,
      variantId: inventoryMovements.variantId,
      productName: products.name,
      variantName: productVariants.variantName,
      color: productVariants.color,
      colorHex: productVariants.colorHex,
      size: productVariants.size,
      variantKind: productVariants.variantKind,
      sku: productVariants.sku,
      branchId: inventoryMovements.branchId,
      branchName: sql<string>`COALESCE(${branches.name}, '')`,
      relatedBranchId: inventoryMovements.relatedBranchId,
      relatedBranchName: relatedBranches.name,
      referenceType: inventoryMovements.referenceType,
      referenceId: inventoryMovements.referenceId,
      purchaseOrderId: goodsReceipts.purchaseOrderId,
      documentNumber: inventoryMovements.documentNumber,
      notes: inventoryMovements.notes,
      signedDelta: inventoryMovements.signedDelta,
      createdBy: inventoryMovements.createdBy,
      createdByName: users.name,
    })
    .from(inventoryMovements)
    .innerJoin(productVariants, eq(productVariants.id, inventoryMovements.variantId))
    .innerJoin(products, eq(products.id, productVariants.productId))
    .leftJoin(branches, eq(branches.id, inventoryMovements.branchId))
    .leftJoin(relatedBranches, eq(relatedBranches.id, inventoryMovements.relatedBranchId))
    .leftJoin(
      goodsReceipts,
      and(
        eq(inventoryMovements.referenceType, "GOODS_RECEIPT"),
        eq(goodsReceipts.id, inventoryMovements.referenceId),
      ),
    )
    .leftJoin(users, eq(users.id, inventoryMovements.createdBy))
    .where(effectiveWhere)
    .orderBy(desc(inventoryMovements.id));
  if (effectiveLimit != null) {
    return baseSelect.limit(effectiveLimit).offset(effectiveOffset ?? 0);
  }
  return baseSelect;
}
