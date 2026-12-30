/**
 * CRUD for digitalProviders — admin management of digital card/subscription providers.
 * Each provider maps to exactly one supplier in the system.
 */
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  digitalOfferings,
  digitalProviders,
  digitalSaleIntentItems,
  digitalSaleIntents,
  digitalWalletReconciliations,
  digitalWallets,
  digitalWalletTransactions,
  suppliers,
} from "../../../drizzle/schema";
import { appErrorMessage } from "../../../shared/errors";
import type { DB, Tx } from "../../db";
import { extractAffectedRows, extractInsertId } from "../../lib/insertId";
import { money, toDbMoney } from "../money";
import type { Actor } from "../tx";
import { logAuditTx } from "../auditService";
import { rethrowIfTransactionFatal } from "../../lib/txFatalError";
import {
  digitalProviderLogoUrl,
  normalizeAndValidateImageDataUrl,
} from "./imageHelpers";

/* ────────── Enum validation ────────── */
const PROVIDER_TYPES = ["TELECOM", "GLOBAL_CARDS", "EDUCATIONAL", "OTHER"] as const;
const SETTLEMENT_MODES = ["PREPAID", "POSTPAID"] as const;
const RECOGNITION_MODES = ["PRINCIPAL_GROSS"] as const;
const REFERENCE_POLICIES = ["REQUIRED", "OPTIONAL", "NONE"] as const;
const SETTLEMENT_CYCLES = ["DAILY", "WEEKLY", "BIWEEKLY", "MONTHLY", "ON_DEMAND"] as const;

function assertEnum<T extends string>(val: string, allowed: readonly T[], label: string): T {
  if (!allowed.includes(val as T)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `${label} غير صالح: ${val}` });
  }
  return val as T;
}

/* ────────── Types ────────── */
export interface CreateProviderInput {
  supplierId: number;
  providerType: string;
  settlementMode: string;
  recognitionMode: string;
  referencePolicy: string;
  settlementCycle: string;
  lowBalanceThreshold?: string | null;
  logoUrl?: string | null;
  notes?: string | null;
}

export interface UpdateProviderInput {
  id: number;
  providerType?: string;
  settlementMode?: string;
  recognitionMode?: string;
  referencePolicy?: string;
  settlementCycle?: string;
  lowBalanceThreshold?: string | null;
  isActive?: boolean;
  logoUrl?: string | null;
  notes?: string | null;
}

export interface ApplyLogoToOfferingsInput {
  providerId: number;
  logoUrl?: string | null;
}

/* ────────── Audit helper (best-effort inside tx) ────────── */
async function auditLog(
  tx: Tx,
  actor: Actor,
  action: string,
  entityId: number,
  details: unknown,
): Promise<void> {
  try {
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId },
      {
        action,
        entityType: "digitalProvider",
        entityId: String(entityId),
        newValue: details,
      },
    );
  } catch (err) {
    rethrowIfTransactionFatal(err);
    // best-effort: audit failure must not break the business operation
  }
}

/* ────────── Create ────────── */
export async function createProvider(
  tx: Tx,
  input: CreateProviderInput,
  actor: Actor,
): Promise<{ providerId: number }> {
  // Validate enums
  const providerType = assertEnum(input.providerType, PROVIDER_TYPES, "نوع المزوّد");
  const settlementMode = assertEnum(input.settlementMode, SETTLEMENT_MODES, "نمط التسوية");
  const recognitionMode = assertEnum(input.recognitionMode, RECOGNITION_MODES, "نمط الاعتراف");
  const referencePolicy = assertEnum(input.referencePolicy, REFERENCE_POLICIES, "سياسة المرجع");
  const settlementCycle = assertEnum(input.settlementCycle, SETTLEMENT_CYCLES, "دورية التسوية");

  // lowBalanceThreshold must be >= 0
  const threshold = money(input.lowBalanceThreshold ?? "0");
  if (threshold.lt(0)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "حدّ الرصيد المنخفض يجب أن يكون >= 0" });
  }

  // Verify supplier exists and is active
  const [supplier] = await tx
    .select({ id: suppliers.id, isActive: suppliers.isActive, name: suppliers.name })
    .from(suppliers)
    .where(eq(suppliers.id, input.supplierId))
    .limit(1);
  if (!supplier) {
    throw new TRPCError({ code: "NOT_FOUND", message: "المورّد غير موجود" });
  }
  if (!supplier.isActive) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "المورّد معطَّل — فعّله أولاً" });
  }

  // حارس منع تكرار تسجيل نفس المورّد كمزوّد بطاقات (بدل خطأ ER_DUP_ENTRY الخام)
  const [existingBySupplier] = await tx
    .select({ id: digitalProviders.id })
    .from(digitalProviders)
    .where(eq(digitalProviders.supplierId, input.supplierId))
    .for("update")
    .limit(1);
  if (existingBySupplier) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر إضافة مزوّد مكرّر",
        why: `المورّد «${supplier.name}» مسجّل بالفعل كمزوّد بطاقات رقمية (#${existingBySupplier.id})`,
        doThis: "استخدم سجل المزوّد القائم أو عدّل إعداداته بدلاً من إنشاء سجل مكرر",
      }),
    });
  }

  const logoUrl = normalizeAndValidateImageDataUrl(input.logoUrl) ?? null;

  const result = await tx.insert(digitalProviders).values({
    supplierId: input.supplierId,
    providerType,
    settlementMode,
    recognitionMode,
    referencePolicy,
    settlementCycle,
    lowBalanceThreshold: toDbMoney(threshold),
    logoUrl,
    notes: input.notes?.trim() || null,
    createdBy: actor.userId,
  });
  const providerId = extractInsertId(result);

  await auditLog(tx, actor, "digitalCards.provider.create", providerId, {
    supplierId: input.supplierId,
    providerType,
    settlementMode,
    hasLogo: logoUrl !== null,
  });

  return { providerId };
}

/* ────────── Update ────────── */
export async function updateProvider(
  tx: Tx,
  input: UpdateProviderInput,
  actor: Actor,
): Promise<void> {
  const [existing] = await tx
    .select()
    .from(digitalProviders)
    .where(eq(digitalProviders.id, input.id))
    .limit(1);
  if (!existing) {
    throw new TRPCError({ code: "NOT_FOUND", message: "المزوّد غير موجود" });
  }

  // Build update set — supplierId is immutable
  const set: Record<string, unknown> = {};
  if (input.providerType !== undefined) {
    set.providerType = assertEnum(input.providerType, PROVIDER_TYPES, "نوع المزوّد");
  }
  if (input.settlementMode !== undefined) {
    const settlementMode = assertEnum(input.settlementMode, SETTLEMENT_MODES, "نمط التسوية");
    if (settlementMode !== existing.settlementMode) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "لا يمكن تغيير طريقة تسوية المزوّد بعد إنشائه؛ أنشئ مزوّداً جديداً حفاظاً على سلامة الأرصدة والقيود",
      });
    }
  }
  if (input.recognitionMode !== undefined) {
    set.recognitionMode = assertEnum(input.recognitionMode, RECOGNITION_MODES, "نمط الاعتراف");
  }
  if (input.referencePolicy !== undefined) {
    set.referencePolicy = assertEnum(input.referencePolicy, REFERENCE_POLICIES, "سياسة المرجع");
  }
  if (input.settlementCycle !== undefined) {
    set.settlementCycle = assertEnum(input.settlementCycle, SETTLEMENT_CYCLES, "دورية التسوية");
  }
  if (input.lowBalanceThreshold !== undefined) {
    const threshold = money(input.lowBalanceThreshold ?? "0");
    if (threshold.lt(0)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "حدّ الرصيد المنخفض يجب أن يكون >= 0" });
    }
    set.lowBalanceThreshold = toDbMoney(threshold);
  }
  if (input.isActive !== undefined) {
    if (existing.isActive && !input.isActive) {
      const [walletBlocker] = await tx
        .select({
          id: digitalWallets.id,
          name: digitalWallets.name,
          currentBalance: digitalWallets.currentBalance,
          reservedBalance: digitalWallets.reservedBalance,
        })
        .from(digitalWallets)
        .where(
          and(
            eq(digitalWallets.providerId, input.id),
            sql`(${digitalWallets.currentBalance} <> 0 OR ${digitalWallets.reservedBalance} <> 0)`,
          ),
        )
        .limit(1);
      if (walletBlocker) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر تعطيل المزوّد",
            why: `محفظة «${walletBlocker.name}» التابعة للمزوّد ما يزال فيها رصيد أو مبالغ محجوزة`,
            doThis: "صفّر رصيد المحافظ وأنهِ المبالغ المحجوزة قبل تعطيل المزوّد",
          }),
        });
      }

      const [pendingWalletTx] = await tx
        .select({ id: digitalWalletTransactions.id })
        .from(digitalWalletTransactions)
        .innerJoin(digitalWallets, eq(digitalWalletTransactions.walletId, digitalWallets.id))
        .where(
          and(
            eq(digitalWallets.providerId, input.id),
            eq(digitalWalletTransactions.status, "PENDING_APPROVAL"),
          ),
        )
        .limit(1);
      if (pendingWalletTx) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر تعطيل المزوّد",
            why: `توجد حركة محفظة تنتظر الاعتماد (#${pendingWalletTx.id}) على إحدى محافظ المزوّد`,
            doThis: "احسم الحركات المعلّقة أولاً ثم أعد محاولة تعطيل المزوّد",
          }),
        });
      }

      const [openVariance] = await tx
        .select({ id: digitalWalletReconciliations.id })
        .from(digitalWalletReconciliations)
        .innerJoin(digitalWallets, eq(digitalWalletReconciliations.walletId, digitalWallets.id))
        .where(
          and(
            eq(digitalWallets.providerId, input.id),
            eq(digitalWalletReconciliations.status, "VARIANCE_OPEN"),
          ),
        )
        .limit(1);
      if (openVariance) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر تعطيل المزوّد",
            why: `يوجد فرق مطابقة مفتوح (#${openVariance.id}) على إحدى محافظ المزوّد`,
            doThis: "عالج فرق المطابقة المفتوح من تبويب «عمليات تحتاج معالجة» قبل تعطيل المزوّد",
          }),
        });
      }

      const [unsettledIntent] = await tx
        .select({ id: digitalSaleIntents.id })
        .from(digitalSaleIntentItems)
        .innerJoin(digitalSaleIntents, eq(digitalSaleIntentItems.intentId, digitalSaleIntents.id))
        .where(
          and(
            eq(digitalSaleIntentItems.providerId, input.id),
            inArray(digitalSaleIntents.status, [
              "PREPARED",
              "EXECUTING",
              "EXECUTED",
              "NEEDS_REVIEW",
              "WRITEOFF_PENDING",
            ]),
          ),
        )
        .limit(1);
      if (unsettledIntent) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر تعطيل المزوّد",
            why: `توجد عملية إصدار بطاقة غير محسومة (#${unsettledIntent.id}) مرتبطة بهذا المزوّد`,
            doThis: "أكمل أو عالج العمليات المعلّقة المرتبطة بالمزوّد قبل تعطيله",
          }),
        });
      }
    }
    set.isActive = input.isActive;
  }
  const normalizedLogo = normalizeAndValidateImageDataUrl(input.logoUrl);
  if (normalizedLogo !== undefined) {
    set.logoUrl = normalizedLogo;
  }
  if (input.notes !== undefined) {
    set.notes = input.notes?.trim() || null;
  }

  if (Object.keys(set).length === 0) return;

  await tx.update(digitalProviders).set(set).where(eq(digitalProviders.id, input.id));

  const auditChanges = { ...set };
  if ("logoUrl" in auditChanges) {
    auditChanges.logoUrl = auditChanges.logoUrl ? "[REDACTED_IMAGE]" : null;
  }
  await auditLog(tx, actor, "digitalCards.provider.update", input.id, {
    changes: auditChanges,
  });
}

/* ────────── Bulk apply logo to provider offerings ────────── */
export async function applyLogoToOfferings(
  tx: Tx,
  input: ApplyLogoToOfferingsInput,
  actor: Actor,
): Promise<{ updatedCount: number }> {
  const [provider] = await tx
    .select({ id: digitalProviders.id, logoUrl: digitalProviders.logoUrl })
    .from(digitalProviders)
    .where(eq(digitalProviders.id, input.providerId))
    .limit(1);
  if (!provider) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر تعميم شعار المزوّد على الكروت",
        why: "المزوّد المحدّد غير موجود",
        doThis: "حدّث قائمة المزوّدين واختر مزوّداً قائماً",
      }),
    });
  }

  const normalizedInputLogo = normalizeAndValidateImageDataUrl(input.logoUrl);
  const effectiveLogoUrl =
    normalizedInputLogo !== undefined
      ? normalizedInputLogo
      : provider.logoUrl?.trim() || null;

  if (!effectiveLogoUrl) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تعميم شعار المزوّد على الكروت",
        why: "المزوّد لا يملك شعاراً محفوظاً حالياً",
        doThis: "ارفع شعار المزوّد أوّلاً ثم أعد تعميمه على الكروت",
      }),
    });
  }

  if (normalizedInputLogo !== undefined) {
    await tx
      .update(digitalProviders)
      .set({ logoUrl: normalizedInputLogo })
      .where(eq(digitalProviders.id, input.providerId));
  }

  const result = await tx
    .update(digitalOfferings)
    .set({ imageUrl: null })
    .where(
      and(
        eq(digitalOfferings.providerId, input.providerId),
        isNotNull(digitalOfferings.imageUrl),
      ),
    );
  const updatedCount = extractAffectedRows(result);

  await auditLog(tx, actor, "digitalCards.provider.applyLogoToOfferings", input.providerId, {
    providerId: input.providerId,
    updatedCount,
    logoUpdated: normalizedInputLogo !== undefined,
  });

  return { updatedCount };
}

/* ────────── List ────────── */
export async function listProviders(db: DB) {
  const rows = await db
    .select({
      id: digitalProviders.id,
      supplierId: digitalProviders.supplierId,
      supplierName: suppliers.name,
      supplierPhone: suppliers.phone,
      currentBalance: suppliers.currentBalance,
      providerType: digitalProviders.providerType,
      settlementMode: digitalProviders.settlementMode,
      recognitionMode: digitalProviders.recognitionMode,
      referencePolicy: digitalProviders.referencePolicy,
      settlementCycle: digitalProviders.settlementCycle,
      lowBalanceThreshold: digitalProviders.lowBalanceThreshold,
      isActive: digitalProviders.isActive,
      logoUrl: digitalProviders.logoUrl,
      notes: digitalProviders.notes,
      createdAt: digitalProviders.createdAt,
      updatedAt: digitalProviders.updatedAt,
    })
    .from(digitalProviders)
    .innerJoin(suppliers, eq(digitalProviders.supplierId, suppliers.id))
    .orderBy(digitalProviders.id);

  return rows.map(({ logoUrl: rawLogoUrl, ...row }) => {
    const logoUrl = digitalProviderLogoUrl(row.id, rawLogoUrl);
    return {
      ...row,
      logoUrl,
      hasLogo: logoUrl !== null,
    };
  });
}

/* ────────── Get single ────────── */
export async function getProvider(db: DB, id: number) {
  const [row] = await db
    .select({
      id: digitalProviders.id,
      supplierId: digitalProviders.supplierId,
      supplierName: suppliers.name,
      supplierPhone: suppliers.phone,
      currentBalance: suppliers.currentBalance,
      providerType: digitalProviders.providerType,
      settlementMode: digitalProviders.settlementMode,
      recognitionMode: digitalProviders.recognitionMode,
      referencePolicy: digitalProviders.referencePolicy,
      settlementCycle: digitalProviders.settlementCycle,
      lowBalanceThreshold: digitalProviders.lowBalanceThreshold,
      isActive: digitalProviders.isActive,
      logoUrl: digitalProviders.logoUrl,
      notes: digitalProviders.notes,
      createdBy: digitalProviders.createdBy,
      createdAt: digitalProviders.createdAt,
      updatedAt: digitalProviders.updatedAt,
    })
    .from(digitalProviders)
    .innerJoin(suppliers, eq(digitalProviders.supplierId, suppliers.id))
    .where(eq(digitalProviders.id, id))
    .limit(1);
  if (!row) {
    throw new TRPCError({ code: "NOT_FOUND", message: "المزوّد غير موجود" });
  }
  const { logoUrl: rawLogoUrl, ...rest } = row;
  const logoUrl = digitalProviderLogoUrl(rest.id, rawLogoUrl);
  return {
    ...rest,
    logoUrl,
    hasLogo: logoUrl !== null,
  };
}
