import { PASSWORD_POLICY_MSG, isStrongPassword } from "@shared/const";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull, like, ne, or } from "drizzle-orm";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { appErrorMessage } from "@shared/errors";
import {
  passwordResetTokens,
  userRecoveryCodes,
  userSessions,
  users,
} from "../../drizzle/schema";
import { hashPassword } from "../auth/password";
import { logAuditTx } from "./auditService";
import { withTx, type Actor } from "./tx";
import { assertCanAdministerUser } from "./userAdminPolicy";

export const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000;
export const IN_PERSON_RESUME_TTL_MS = 10 * 60 * 1000;
export const PASSWORD_RESET_MAX_ATTEMPTS = 5;
export const PASSWORD_RESET_GENERIC_ERROR =
  "تعذّرت إعادة تعيين كلمة المرور. تحقّق من الرمز أو اطلب رمزاً جديداً من المدير.";

const TOKEN_PREFIX = "PR1";
const IN_PERSON_LOOKUP_PREFIX = "R6-";
const LOOKUP_BYTES = 12; // 96 bits; base64url => 16 chars.
const IN_PERSON_LOOKUP_RANDOM_LEN = 16 - IN_PERSON_LOOKUP_PREFIX.length; // CHAR(16) exact fit => 13 base64url chars (78 bits)
const SECRET_BYTES = 32; // 256-bit secret; base64url => 43 chars.
const TOKEN_RE = /^PR1-([A-Za-z0-9_-]{16})-([A-Za-z0-9_-]{43})$/;
const IN_PERSON_CODE_RE = /^(\d{6})$/;

function tokenFailure(): TRPCError {
  return new TRPCError({
    code: "UNAUTHORIZED",
    message: PASSWORD_RESET_GENERIC_ERROR,
  });
}

/** SHA-256 فقط؛ الرمز الخام لا يغادر ذاكرة الطلب ولا يُسجَّل. */
export function hashPasswordResetToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** تجزئة رمز الاستئناف السداسي مربوطاً بمعرّف الصف العشوائي لمنع جداول القوس وتصادم الفهرس الفريد. */
export function hashInPersonResumeCode(lookupId: string, code: string): string {
  return hashPasswordResetToken(`${lookupId}:${code}`);
}

function createInPersonResumeLookupId(): string {
  return `${IN_PERSON_LOOKUP_PREFIX}${randomBytes(LOOKUP_BYTES)
    .toString("base64url")
    .slice(0, IN_PERSON_LOOKUP_RANDOM_LEN)}`;
}

export function createPasswordResetToken(): {
  token: string;
  lookupId: string;
  tokenHash: string;
} {
  const lookupId = randomBytes(LOOKUP_BYTES).toString("base64url");
  const secret = randomBytes(SECRET_BYTES).toString("base64url");
  const token = `${TOKEN_PREFIX}-${lookupId}-${secret}`;
  return { token, lookupId, tokenHash: hashPasswordResetToken(token) };
}

export function parsePasswordResetToken(
  raw: string,
): { token: string; lookupId: string | null } | null {
  const token = raw.trim();
  const match = TOKEN_RE.exec(token);
  if (match) return { token, lookupId: match[1] };
  const codeMatch = IN_PERSON_CODE_RE.exec(token);
  if (codeMatch) {
    return {
      token: codeMatch[1],
      lookupId: null,
    };
  }
  return null;
}

function hashesEqual(actualHex: string, expectedHex: string): boolean {
  const actual = Buffer.from(actualHex, "hex");
  const expected = Buffer.from(expectedHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * يصدر الأدمن رمزاً جديداً ويُلغي كل الرموز السابقة للمستخدم في المعاملة نفسها. القيمة
 * الخام موجودة فقط في ناتج هذا الاستدعاء كي تعرضها الواجهة مرّة واحدة.
 */
export async function issuePasswordResetToken(userId: number, actor: Actor) {
  return withTx(async (tx) => {
    const target = (
      await tx
        .select({ id: users.id, isActive: users.isActive, role: users.role, isOwner: users.isOwner })
        .from(users)
        .where(eq(users.id, userId))
        .for("update")
        .limit(1)
    )[0];
    if (!target)
      throw new TRPCError({ code: "NOT_FOUND", message: "المستخدم غير موجود" });
    assertCanAdministerUser(actor, target);
    if (!target.isActive) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "فعّل حساب المستخدم قبل إصدار رمز استعادة.",
      });
    }

    const now = new Date();
    await tx
      .update(passwordResetTokens)
      .set({ invalidatedAt: now })
      .where(
        and(
          eq(passwordResetTokens.userId, userId),
          isNull(passwordResetTokens.consumedAt),
          isNull(passwordResetTokens.invalidatedAt),
        ),
      );

    const generated = createPasswordResetToken();
    const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TTL_MS);
    await tx.insert(passwordResetTokens).values({
      userId,
      lookupId: generated.lookupId,
      tokenHash: generated.tokenHash,
      expiresAt,
      createdByUserId: actor.userId,
    });
    return { token: generated.token, expiresAt };
  });
}

/**
 * يستهلك الرمز مرة واحدة تحت SELECT … FOR UPDATE. قفل الصف يجعل طلبين متزامنين لا
 * يستطيعان النجاح معاً؛ النجاح يغيّر الكلمة ويُلغي الرموز الأخرى وكل الجلسات ذرياً.
 */
export async function consumePasswordResetToken(
  rawToken: string,
  newPassword: string,
  auditCtx?: Parameters<typeof logAuditTx>[1],
  options?: { identifier?: string },
) {
  if (!isStrongPassword(newPassword)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: PASSWORD_POLICY_MSG });
  }

  const parsed = parsePasswordResetToken(rawToken);
  if (!parsed) {
    // عمل ثابت صغير للمُدخل المشوّه، بلا بحث بمُعرّف مستخدم وبلا تسريب سبب الفشل.
    hashPasswordResetToken(rawToken.trim());
    throw tokenFailure();
  }
  const isSixDigitResume = parsed.lookupId === null;
  const normalizedIdentifier = options?.identifier?.trim().toLowerCase() ?? "";
  if (isSixDigitResume && !normalizedIdentifier) {
    hashPasswordResetToken(parsed.token);
    throw tokenFailure();
  }

  const result = await withTx(async (tx) => {
    const completeReset = async (targetId: number, consumedRowId: number, now: Date) => {
      // لا نحسب scrypt قبل إثبات أن الرمز صحيح وحيّ كي لا يصبح المسار أداة استنزاف CPU عامة.
      const passwordHash = await hashPassword(newPassword);
      await tx
        .update(users)
        .set({
          passwordHash,
          sessionsValidFrom: now,
          mustChangePassword: false,
          tempPasswordExpiresAt: null,
          failedLoginAttempts: 0,
          lockedUntil: null,
          lastFailedLoginAt: null,
        })
        .where(eq(users.id, targetId));

      await tx
        .update(userSessions)
        .set({ revokedAt: now })
        .where(
          and(eq(userSessions.userId, targetId), isNull(userSessions.revokedAt)),
        );
      await tx
        .update(passwordResetTokens)
        .set({ invalidatedAt: now })
        .where(
          and(
            eq(passwordResetTokens.userId, targetId),
            ne(passwordResetTokens.id, consumedRowId),
            isNull(passwordResetTokens.consumedAt),
            isNull(passwordResetTokens.invalidatedAt),
          ),
        );
      await tx
        .update(passwordResetTokens)
        .set({ consumedAt: now })
        .where(eq(passwordResetTokens.id, consumedRowId));

      if (auditCtx) {
        await logAuditTx(tx, auditCtx, {
          action: "auth.passwordReset.completed",
          entityType: "user",
          entityId: targetId,
          newValue: { sessionsRevoked: true },
        });
      }

      return { ok: true as const, userId: targetId, resetAt: now };
    };

    if (isSixDigitResume) {
      // رمز 6 أرقام حضوري: نحصر البحث بالمستخدم المحدد (نفس ترتيب القفل user -> token لمنع deadlock).
      const target = (
        await tx
          .select({
            id: users.id,
            isActive: users.isActive,
          })
          .from(users)
          .where(
            or(
              eq(users.email, normalizedIdentifier),
              eq(users.username, normalizedIdentifier),
            ),
          )
          .for("update")
          .limit(1)
      )[0];
      if (!target?.isActive) {
        hashPasswordResetToken(parsed.token);
        return { ok: false as const };
      }

      const now = new Date();
      const activeRows = await tx
        .select()
        .from(passwordResetTokens)
        .where(
          and(
            eq(passwordResetTokens.userId, target.id),
            like(passwordResetTokens.lookupId, `${IN_PERSON_LOOKUP_PREFIX}%`),
            isNull(passwordResetTokens.consumedAt),
            isNull(passwordResetTokens.invalidatedAt),
          ),
        )
        .for("update");
      if (activeRows.length === 0) {
        hashPasswordResetToken(parsed.token);
        return { ok: false as const };
      }

      let matchedRow: (typeof activeRows)[number] | null = null;
      const liveRows: (typeof activeRows)[number][] = [];
      for (const candidateRow of activeRows) {
        if (
          candidateRow.failedAttempts >= PASSWORD_RESET_MAX_ATTEMPTS ||
          new Date(candidateRow.expiresAt).getTime() <= now.getTime()
        ) {
          await tx
            .update(passwordResetTokens)
            .set({ invalidatedAt: now })
            .where(eq(passwordResetTokens.id, candidateRow.id));
          continue;
        }
        liveRows.push(candidateRow);
        const matchesSalted = hashesEqual(
          hashInPersonResumeCode(candidateRow.lookupId, parsed.token),
          candidateRow.tokenHash,
        );
        // توافق سلس خلال نافذة 10 دقائق أثناء النشر المتدرّج لأي صفّ قديم بصيغة R6-<6digits>.
        const matchesLegacyInFlight =
          candidateRow.lookupId === `${IN_PERSON_LOOKUP_PREFIX}${parsed.token}` &&
          hashesEqual(hashPasswordResetToken(parsed.token), candidateRow.tokenHash);
        if ((matchesSalted || matchesLegacyInFlight) && !matchedRow) {
          matchedRow = candidateRow;
        }
      }

      if (!matchedRow) {
        for (const candidateRow of liveRows) {
          const failedAttempts = candidateRow.failedAttempts + 1;
          await tx
            .update(passwordResetTokens)
            .set({
              failedAttempts,
              ...(failedAttempts >= PASSWORD_RESET_MAX_ATTEMPTS
                ? { invalidatedAt: now }
                : {}),
            })
            .where(eq(passwordResetTokens.id, candidateRow.id));
        }
        return { ok: false as const };
      }

      return completeReset(target.id, matchedRow.id, now);
    }

    // Establish the user id without a lock, then use the same user -> token lock order
    // as issuance. Token-first here deadlocks against issuePasswordResetToken.
    const lookupId = parsed.lookupId!;
    const candidate = (
      await tx
        .select({ userId: passwordResetTokens.userId })
        .from(passwordResetTokens)
        .where(eq(passwordResetTokens.lookupId, lookupId))
        .limit(1)
    )[0];
    if (!candidate) {
      return { ok: false as const };
    }

    const target = (
      await tx
        .select({
          id: users.id,
          isActive: users.isActive,
          email: users.email,
          username: users.username,
        })
        .from(users)
        .where(eq(users.id, candidate.userId))
        .for("update")
        .limit(1)
    )[0];
    if (!target?.isActive) return { ok: false as const };

    const row = (
      await tx
        .select()
        .from(passwordResetTokens)
        .where(eq(passwordResetTokens.lookupId, lookupId))
        .for("update")
        .limit(1)
    )[0];
    if (!row || row.userId !== target.id) return { ok: false as const };

    if (
      normalizedIdentifier &&
      String(target.email ?? "").toLowerCase() !== normalizedIdentifier &&
      String(target.username ?? "").toLowerCase() !== normalizedIdentifier
    ) {
      const failedAttempts = row.failedAttempts + 1;
      await tx
        .update(passwordResetTokens)
        .set({
          failedAttempts,
          ...(failedAttempts >= PASSWORD_RESET_MAX_ATTEMPTS
            ? { invalidatedAt: new Date() }
            : {}),
        })
        .where(eq(passwordResetTokens.id, row.id));
      return { ok: false as const };
    }

    const suppliedHash = hashPasswordResetToken(parsed.token);
    if (!hashesEqual(suppliedHash, row.tokenHash)) {
      const failedAttempts = row.failedAttempts + 1;
      await tx
        .update(passwordResetTokens)
        .set({
          failedAttempts,
          ...(failedAttempts >= PASSWORD_RESET_MAX_ATTEMPTS
            ? { invalidatedAt: new Date() }
            : {}),
        })
        .where(eq(passwordResetTokens.id, row.id));
      return { ok: false as const };
    }

    const now = new Date();
    if (
      row.consumedAt ||
      row.invalidatedAt ||
      row.failedAttempts >= PASSWORD_RESET_MAX_ATTEMPTS ||
      new Date(row.expiresAt).getTime() <= now.getTime()
    ) {
      if (!row.consumedAt && !row.invalidatedAt) {
        await tx
          .update(passwordResetTokens)
          .set({ invalidatedAt: now })
          .where(eq(passwordResetTokens.id, row.id));
      }
      return { ok: false as const };
    }

    return completeReset(target.id, row.id, now);
  });
  if (!result.ok) throw tokenFailure();
  return { userId: result.userId, resetAt: result.resetAt };
}

/**
 * إصدار رمز استئناف حضوري مكوّن من 6 أرقام صالح لمدة 10 دقائق فقط للكاشير صاحب الوردية المفتوحة،
 * حتى يختار الموظف كلمته الجديدة بنفسه من شاشة الكاشير دون أن يعرفها المدير أو تتلوث مسؤولية الصندوق.
 */
export async function issueInPersonResumeCode(userId: number, actor: Actor) {
  return withTx(async (tx) => {
    const target = (
      await tx
        .select({ id: users.id, isActive: users.isActive, role: users.role, isOwner: users.isOwner })
        .from(users)
        .where(eq(users.id, userId))
        .for("update")
        .limit(1)
    )[0];
    if (!target) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "المستخدم غير موجود",
          why: "لم نعثر على الحساب المطلوب إصدار رمز استئناف حضوري له",
          doThis: "حدّث صفحة المستخدمين وتأكد من الحساب المحدد",
        }),
      });
    }
    assertCanAdministerUser(actor, target);
    if (!target.isActive) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الحساب معطّل حالياً",
          why: "لا يمكن إصدار رمز استئناف حضوري لحساب موقوف",
          doThis: "فعّل حساب المستخدم أولاً ثم أصدر رمز الاستئناف",
        }),
      });
    }

    const now = new Date();
    await tx
      .update(passwordResetTokens)
      .set({ invalidatedAt: now })
      .where(
        and(
          eq(passwordResetTokens.userId, userId),
          isNull(passwordResetTokens.consumedAt),
          isNull(passwordResetTokens.invalidatedAt),
        ),
      );

    const chosenCode = String(randomInt(100_000, 1_000_000));
    const chosenLookupId = createInPersonResumeLookupId();
    const expiresAt = new Date(now.getTime() + IN_PERSON_RESUME_TTL_MS);
    await tx.insert(passwordResetTokens).values({
      userId,
      lookupId: chosenLookupId,
      tokenHash: hashInPersonResumeCode(chosenLookupId, chosenCode),
      expiresAt,
      createdByUserId: actor.userId,
    });
    return { code: chosenCode, expiresAt };
  });
}

/**
 * مسار break-glass للـCLI فقط. يرفض العمل ما دام هناك أدمن/مالك فعّال آخر، فلا يتحول
 * إلى طريق مختصر يتجاوز واجهة الإدارة الطبيعية. لا يُطبع أو يُسجَّل السر.
 */
export async function recoverLastAdminAccess(
  identifier: string,
  newPassword: string,
  options?: { resetTwoFactor?: boolean },
) {
  if (!isStrongPassword(newPassword)) {
    throw new Error(PASSWORD_POLICY_MSG);
  }
  const normalized = identifier.trim().toLowerCase();
  if (!normalized) throw new Error("معرّف المدير مطلوب.");

  return withTx(async (tx) => {
    const privileged = await tx
      .select({
        id: users.id,
        email: users.email,
        username: users.username,
        role: users.role,
        isOwner: users.isOwner,
        isActive: users.isActive,
      })
      .from(users)
      .where(or(eq(users.role, "admin"), eq(users.isOwner, true)))
      .for("update");
    const target = privileged.find(
      (u) =>
        u.email?.trim().toLowerCase() === normalized ||
        u.username?.trim().toLowerCase() === normalized,
    );
    if (!target)
      throw new Error("المعرّف لا يخص حساب أدمن أو مالك في الشركة المحددة.");
    if (privileged.some((u) => u.id !== target.id && u.isActive)) {
      throw new Error(
        "يوجد أدمن/مالك فعّال آخر؛ استخدم واجهة الإدارة ولا تستعمل مسار الطوارئ.",
      );
    }

    const now = new Date();
    const passwordHash = await hashPassword(newPassword);
    const resetTwoFactor = options?.resetTwoFactor === true;
    await tx
      .update(users)
      .set({
        passwordHash,
        isActive: true,
        sessionsValidFrom: now,
        mustChangePassword: false,
        tempPasswordExpiresAt: null,
        failedLoginAttempts: 0,
        lockedUntil: null,
        lastFailedLoginAt: null,
        ...(resetTwoFactor
          ? {
              totpSecretEncrypted: null,
              totpEnabledAt: null,
              totpLastUsedStep: null,
            }
          : {}),
      })
      .where(eq(users.id, target.id));
    if (resetTwoFactor) {
      await tx
        .delete(userRecoveryCodes)
        .where(eq(userRecoveryCodes.userId, target.id));
    }
    await tx
      .update(userSessions)
      .set({ revokedAt: now })
      .where(
        and(eq(userSessions.userId, target.id), isNull(userSessions.revokedAt)),
      );
    await tx
      .update(passwordResetTokens)
      .set({ invalidatedAt: now })
      .where(
        and(
          eq(passwordResetTokens.userId, target.id),
          isNull(passwordResetTokens.consumedAt),
          isNull(passwordResetTokens.invalidatedAt),
        ),
      );
    await logAuditTx(
      tx,
      { user: null, req: {} as never },
      {
        action: "auth.breakGlassAdminRecovery",
        entityType: "user",
        entityId: target.id,
        newValue: {
          channel: "local_cli",
          sessionsRevoked: true,
          twoFactorReset: resetTwoFactor,
        },
      },
    );
    return { userId: target.id, twoFactorReset: resetTwoFactor };
  });
}
