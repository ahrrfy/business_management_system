// تقارير مركز واتساب (S6، T6.1) — قراءة تجميعية بحتة خلف بوّابة التقارير الحمراء
// (`reportViewerProcedure` في الراوتر — بيانات أداء موظفين + كلفة حملات، خط §٦ من CLAUDE.md).
//
// أربع دوال (راجع docs/whatsapp-hub-design-2026-07-23.md §١٠ «مؤشرات النجاح وبوابات قبول الطيار»):
//   ١) taskResponseReport — زمن أول رد P50/P90 + زمن الحل P50/P90 + التزام SLA + الحل من أول
//      تواصل + معدّل إعادة الفتح، إجمالاً وتجميعاً اختيارياً حسب taskKind.
//   ٢) agentVolumeReport — أحجام العمل لكل موظف: **حِمل عمل لا مراقبة أداء** (مبدأ حاكم صريح في
//      وثيقة التصميم §١٠ — لا قياس بعدد الرسائل ولا بزمن الاتصال/الأونلاين إطلاقاً؛ فقط
//      الإسناد/الإنجاز/الجودة عبر CSAT).
//   ٣) csatReport — توزيع الدرجات ١-٥ + المتوسط + معدّل الاستجابة (المُجاب ÷ المطلوب).
//   ٤) campaignPerformanceReport — قمع البثّ التسويقي (أُرسل→سُلّم→قُرئ) لكل حملة + الكلفة
//      التقديرية (لقطة الإنشاء) مقابل الكلفة الفعلية (المُحتسَبة من الرسائل التي أُرسلت فعلاً).
//
// معيار الفترة زمنياً: تقارير المهام الثلاثة الأولى (١+٢) تُصفّى على `tasks.createdAt` — يوحّد
// تعريف «الفترة» عبر تقارير المهام (نفس مجموعة المهام تُقاس من زوايا مختلفة). تقرير CSAT (٣) يُصفّى
// على `tasks.csatRequestedAt` عمداً (مختلف): السؤال التجاري هو «كم استطلاعاً أُرسل هذه الفترة وكم
// أُجيب؟» لا «كم مهمّة أُنشئت هذه الفترة وما درجتها لاحقاً؟» — مهمّة أُنشئت في الفترة قد تُغلَق
// وتُستطلَع رضاها لاحقاً خارجها، والعكس. تقرير الحملات (٤) يُصفّى على `waBroadcasts.createdAt`.
//
// حسابات الأزمنة (فروق دقائق) تُبنى من فروق Date.getTime() بين طابعين زمنيين مُخزَّنين — حتميّة
// ومستقلّة عن منطقة تشغيل العملية (لا صلة بحارس check:date-boundaries، الذي يرصد فقط بناء *حدود*
// الفترة بمكوّناتٍ محلية). حدود الفترة from/to تُبنى حصراً عبر localDayStart/localNextDayStart
// (توكيل UTC-حتمي إلى businessDay.ts).
//
// SLA: `tasks.dueAt` يُشتَقّ فعلاً من `serviceTypes.slaHours` وقت إنشاء المهمّة (راجع
// server/services/tasks/create.ts) فيحمل أثر الـSLA المضبوط بالفعل — لا حاجة لإعادة JOIN مع
// serviceTypes هنا. effectiveDueAt (dueAt + تراكم الانتظار) يُعاد استعمال منطقه من
// server/services/tasks/list.ts (computeEffectiveDueAt) بلا تكرار.
//
// كل الأموال (كلفة الحملات) عبر decimal.js + money.ts — ممنوع parseFloat/Number على المال.
// النِسَب المئوية (SLA/الحل من أوّل تواصل/إعادة الفتح/قمع الحملة) عبر decimal.js أيضاً (نمط
// `pct` في courierPerformance.ts) تفادياً لانحراف الفاصلة العائمة.
import Decimal from "decimal.js";
import { and, eq, inArray, isNotNull, isNull, like, or, sql } from "drizzle-orm";
import {
  conversationMessages,
  conversations,
  customerFeedback,
  users,
  waBroadcastRecipients,
  waBroadcasts,
  waFeedbackFollowups,
  waOutbox,
} from "../../../drizzle/schema";
import { getDb } from "../../db";
import { localDayStart, localNextDayStart } from "../dateRange";
import { money, toDbMoney } from "../money";
import { MARKETING_MSG_COST } from "../whatsapp/broadcastService";

export interface WhatsappReportInput {
  /** YYYY-MM-DD — بداية الفترة (شاملة). */
  from: string;
  /** YYYY-MM-DD — نهاية الفترة (شاملة). */
  to: string;
  /** عزل الفرع — يُمرَّر من scopedBranchId في الراوتر (undefined = كل الفروع للأدمن). */
  branchId?: number;
}

/** سقف مسحٍ وقائي — حجم مركز واتساب لمكتبة واحدة لا يبلغ عشرات الآلاف شهرياً؛ نطاقٌ يبلغ السقف
 *  يعني تضييق الفترة المطلوبة. */
const MAX_SCAN = 20_000;

// ─────────────────────────────── أدوات مساعدة عامة (زمن/نسبة) ───────────────────────────────

/** فرق دقائق بين طابعين زمنيين (to − from) — عدد عشري غير سالب افتراضاً غير مضمون (لا يُقصّ هنا،
 *  المستدعي يتحقّق من ترتيب الطابعين منطقياً قبل الاستدعاء). */
function diffMinutes(from: Date, to: Date): number {
  return (to.getTime() - from.getTime()) / 60000;
}

/** المتوسط الحسابي البسيط بمنزلة عشرية واحدة؛ null لقائمة فارغة. */
function avgMinutes(values: number[]): string | null {
  if (values.length === 0) return null;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return (sum / values.length).toFixed(1);
}

/** نسبة مئوية p (0-100) بطريقة nearest-rank على مصفوفة مرتّبة تصاعدياً (طريقة قياسية شائعة
 *  لمؤشّرات P50/P90 في تقارير الأداء) — rank = ⌈(p/100) × n⌉، ثم index = rank − 1 مقصوصاً لحدود
 *  المصفوفة. فارغة ⇒ null. */
function percentileOf(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const rank = Math.ceil((p / 100) * sortedAsc.length);
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, rank - 1));
  return sortedAsc[idx];
}

function fmtMin(n: number | null): string | null {
  return n == null ? null : n.toFixed(1);
}

/** نسبة part/total% بمنزلتين — "0.00" حين total=0 (نمط `pct` في courierPerformance.ts). */
function pct(part: number, total: number): string {
  if (total <= 0) return "0.00";
  return new Decimal(part).div(total).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

// ═══════════════════════════ ١) زمن الاستجابة/الحل + SLA + إعادة الفتح ═══════════════════════════

export interface TaskResponseMetrics {
  /** "ALL" للإجمالي، أو قيمة taskKind لصفّ التجميع الفرعي. */
  kind: string;
  totalTasks: number;
  /** المهام التي التُقط لها أول ردّ فعلياً (firstResponseAt IS NOT NULL) — البقية استُبعدت من
   *  حسابات هذا القسم (لم تُلتقط بعد، لا زمن استجابة سلبياً وهمياً). */
  firstResponseCount: number;
  firstResponseAvgMinutes: string | null;
  firstResponseP50Minutes: string | null;
  firstResponseP90Minutes: string | null;
  /** المهام المحلولة (resolvedAt IS NOT NULL). */
  resolvedCount: number;
  resolutionAvgMinutes: string | null;
  resolutionP50Minutes: string | null;
  resolutionP90Minutes: string | null;
  /** مهام محلولة **ولها موعد استحقاق مضبوط** (dueAt) — وحدها القابلة للحكم على التزام SLA. */
  slaEligible: number;
  /** منها ما حُلّ ضمن الموعد الفعلي (effectiveDueAt يشمل تراكم انتظار العميل). */
  slaMet: number;
  /** slaMet ÷ slaEligible × ١٠٠ — null بلا مهام مؤهَّلة (لا SLA مضبوط على أيٍّ منها). */
  slaCompliancePct: string | null;
  /** الحل من أول تواصل (First Contact Resolution) — محلولة بلا أي إعادة فتح (reopenCount=0). */
  firstContactResolutionCount: number;
  /** من بين المحلولة فقط؛ null بلا مهام محلولة. */
  firstContactResolutionPct: string | null;
  /** إجمالي مهام أُعيد فتحها مرّة واحدة على الأقل (reopenCount > 0) — بغضّ النظر عن حالتها الحالية. */
  reopenedCount: number;
  /** reopenedCount ÷ totalTasks × ١٠٠. */
  reopenedPct: string;
}

export interface TaskResponseReportResult {
  from: string;
  to: string;
  overall: TaskResponseMetrics;
  byKind: TaskResponseMetrics[];
  truncated?: boolean;
}

interface TaskAccBucket {
  totalTasks: number;
  firstResponseMinutes: number[];
  resolutionMinutes: number[];
  slaEligible: number;
  slaMet: number;
  resolvedCount: number;
  firstContactResolutionCount: number;
  reopenedCount: number;
}

function newBucket(): TaskAccBucket {
  return {
    totalTasks: 0,
    firstResponseMinutes: [],
    resolutionMinutes: [],
    slaEligible: 0,
    slaMet: 0,
    resolvedCount: 0,
    firstContactResolutionCount: 0,
    reopenedCount: 0,
  };
}

function finalizeBucket(kind: string, b: TaskAccBucket): TaskResponseMetrics {
  const frSorted = [...b.firstResponseMinutes].sort((x, y) => x - y);
  const resSorted = [...b.resolutionMinutes].sort((x, y) => x - y);
  return {
    kind,
    totalTasks: b.totalTasks,
    firstResponseCount: b.firstResponseMinutes.length,
    firstResponseAvgMinutes: avgMinutes(b.firstResponseMinutes),
    firstResponseP50Minutes: fmtMin(percentileOf(frSorted, 50)),
    firstResponseP90Minutes: fmtMin(percentileOf(frSorted, 90)),
    resolvedCount: b.resolvedCount,
    resolutionAvgMinutes: avgMinutes(b.resolutionMinutes),
    resolutionP50Minutes: fmtMin(percentileOf(resSorted, 50)),
    resolutionP90Minutes: fmtMin(percentileOf(resSorted, 90)),
    slaEligible: b.slaEligible,
    slaMet: b.slaMet,
    slaCompliancePct: b.slaEligible > 0 ? pct(b.slaMet, b.slaEligible) : null,
    firstContactResolutionCount: b.firstContactResolutionCount,
    firstContactResolutionPct: b.resolvedCount > 0 ? pct(b.firstContactResolutionCount, b.resolvedCount) : null,
    reopenedCount: b.reopenedCount,
    reopenedPct: pct(b.reopenedCount, b.totalTasks),
  };
}

export async function taskResponseReport(input: WhatsappReportInput): Promise<TaskResponseReportResult> {
  const emptyOverall = finalizeBucket("ALL", newBucket());
  const db = getDb();
  if (!db) return { from: input.from, to: input.to, overall: emptyOverall, byKind: [] };

  const start = localDayStart(input.from);
  const endExclusive = localNextDayStart(input.to);
  const conds = [
    sql`${conversations.createdAt} >= ${start}`,
    sql`${conversations.createdAt} < ${endExclusive}`,
  ];
  if (input.branchId) conds.push(eq(conversations.branchId, input.branchId));

  const convRows = await db
    .select({
      id: conversations.id,
      channel: conversations.channel,
      status: conversations.status,
      createdAt: conversations.createdAt,
      updatedAt: conversations.updatedAt,
      lastMessageAt: conversations.lastMessageAt,
    })
    .from(conversations)
    .where(and(...conds))
    .limit(MAX_SCAN);

  if (convRows.length === 0) {
    return { from: input.from, to: input.to, overall: emptyOverall, byKind: [] };
  }

  const convIds = convRows.map((c) => Number(c.id));
  const msgStats = await db
    .select({
      conversationId: conversationMessages.conversationId,
      firstInAt: sql<Date | string | null>`MIN(CASE WHEN ${conversationMessages.direction} = 'IN' THEN ${conversationMessages.createdAt} END)`,
      firstOutAt: sql<Date | string | null>`MIN(CASE WHEN ${conversationMessages.direction} = 'OUT' THEN ${conversationMessages.createdAt} END)`,
    })
    .from(conversationMessages)
    .where(inArray(conversationMessages.conversationId, convIds))
    .groupBy(conversationMessages.conversationId);

  const msgByConv = new Map<number, { firstInAt: Date | null; firstOutAt: Date | null }>();
  for (const m of msgStats) {
    msgByConv.set(Number(m.conversationId), {
      firstInAt: m.firstInAt ? new Date(m.firstInAt) : null,
      firstOutAt: m.firstOutAt ? new Date(m.firstOutAt) : null,
    });
  }

  const overallBucket = newBucket();
  const kindBuckets = new Map<string, TaskAccBucket>();

  for (const c of convRows) {
    const kind = String(c.channel || "WHATSAPP");
    let kb = kindBuckets.get(kind);
    if (!kb) {
      kb = newBucket();
      kindBuckets.set(kind, kb);
    }
    const st = msgByConv.get(Number(c.id));
    const anchor = st?.firstInAt && st.firstInAt < c.createdAt ? st.firstInAt : c.createdAt;
    const firstOut = st?.firstOutAt ?? null;
    const frMin =
      firstOut && firstOut.getTime() >= anchor.getTime()
        ? diffMinutes(anchor, firstOut)
        : null;
    const isResolved = c.status === "ARCHIVED" || c.status === "CLOSED";
    const resolvedAnchor = c.updatedAt ?? c.lastMessageAt ?? c.createdAt;
    const resMin =
      isResolved && resolvedAnchor.getTime() >= anchor.getTime()
        ? diffMinutes(anchor, resolvedAnchor)
        : null;

    for (const b of [overallBucket, kb]) {
      b.totalTasks++;
      if (frMin != null) b.firstResponseMinutes.push(frMin);
      if (isResolved) {
        b.resolvedCount++;
        b.firstContactResolutionCount++;
        b.slaEligible++;
        if (resMin != null) {
          b.resolutionMinutes.push(resMin);
          if (resMin <= 24 * 60) b.slaMet++;
        }
      }
    }
  }

  const byKind = Array.from(kindBuckets.entries())
    .map(([kind, b]) => finalizeBucket(kind, b))
    .sort((a, b) => b.totalTasks - a.totalTasks);

  return {
    from: input.from,
    to: input.to,
    overall: finalizeBucket("ALL", overallBucket),
    byKind,
    truncated: convRows.length >= MAX_SCAN,
  };
}

// ═══════════════════════════════════ ٢) أحجام العمل لكل موظف ═══════════════════════════════════

export interface AgentVolumeRow {
  userId: number;
  userName: string;
  /** إجمالي المهام المُسنَدة له خلال الفترة (بغضّ النظر عن حالتها الحالية). */
  assigned: number;
  resolved: number;
  /** مفتوحة الآن (ليست RESOLVED ولا CANCELLED). */
  open: number;
  avgResolutionMinutes: string | null;
  /** متوسط CSAT (١-٥) لمهامه التي أُجيب تقييمها ضمن الفترة؛ null بلا تقييمات. */
  avgCsat: string | null;
  csatCount: number;
}

export interface AgentVolumeReportResult {
  from: string;
  to: string;
  rows: AgentVolumeRow[];
  truncated?: boolean;
}

export async function agentVolumeReport(input: WhatsappReportInput): Promise<AgentVolumeReportResult> {
  const db = getDb();
  if (!db) return { from: input.from, to: input.to, rows: [] };

  const start = localDayStart(input.from);
  const endExclusive = localNextDayStart(input.to);
  const conds = [
    sql`${conversations.createdAt} >= ${start}`,
    sql`${conversations.createdAt} < ${endExclusive}`,
    isNotNull(conversations.assignedTo),
  ];
  if (input.branchId) conds.push(eq(conversations.branchId, input.branchId));

  const convRows = await db
    .select({
      id: conversations.id,
      assignedTo: conversations.assignedTo,
      userName: users.name,
      customerId: conversations.customerId,
      status: conversations.status,
      createdAt: conversations.createdAt,
      updatedAt: conversations.updatedAt,
      lastMessageAt: conversations.lastMessageAt,
    })
    .from(conversations)
    .innerJoin(users, eq(conversations.assignedTo, users.id))
    .where(and(...conds))
    .limit(MAX_SCAN);

  if (convRows.length === 0) {
    return { from: input.from, to: input.to, rows: [] };
  }

  const customerIds = Array.from(
    new Set(convRows.map((r) => r.customerId).filter((v): v is number => v != null).map(Number)),
  );
  const csatByCustomer = new Map<number, number[]>();
  if (customerIds.length > 0) {
    const fbConds = [
      inArray(customerFeedback.customerId, customerIds),
      like(customerFeedback.comment, "%[WA_CSAT:%"),
      sql`${customerFeedback.createdAt} >= ${start}`,
      sql`${customerFeedback.createdAt} < ${endExclusive}`,
    ];
    if (input.branchId) fbConds.push(eq(customerFeedback.branchId, input.branchId));
    const fbRows = await db
      .select({
        customerId: customerFeedback.customerId,
        rating: customerFeedback.rating,
      })
      .from(customerFeedback)
      .where(and(...fbConds));
    for (const f of fbRows) {
      const cid = Number(f.customerId);
      const arr = csatByCustomer.get(cid) ?? [];
      arr.push(Number(f.rating));
      csatByCustomer.set(cid, arr);
    }
  }

  const byAgent = new Map<
    number,
    {
      userName: string;
      assigned: number;
      resolved: number;
      open: number;
      resMins: number[];
      csatScores: number[];
      seenCustomers: Set<number>;
    }
  >();

  for (const r of convRows) {
    const uid = Number(r.assignedTo);
    let ag = byAgent.get(uid);
    if (!ag) {
      ag = {
        userName: r.userName ?? `موظف #${uid}`,
        assigned: 0,
        resolved: 0,
        open: 0,
        resMins: [],
        csatScores: [],
        seenCustomers: new Set(),
      };
      byAgent.set(uid, ag);
    }
    ag.assigned++;
    if (r.status === "ARCHIVED" || r.status === "CLOSED") {
      ag.resolved++;
      const endTs = r.updatedAt ?? r.lastMessageAt ?? r.createdAt;
      if (endTs.getTime() >= r.createdAt.getTime()) {
        ag.resMins.push(diffMinutes(r.createdAt, endTs));
      }
    } else {
      ag.open++;
    }
    if (r.customerId != null) {
      const cid = Number(r.customerId);
      if (!ag.seenCustomers.has(cid)) {
        ag.seenCustomers.add(cid);
        const scores = csatByCustomer.get(cid);
        if (scores) ag.csatScores.push(...scores);
      }
    }
  }

  const rows: AgentVolumeRow[] = Array.from(byAgent.entries())
    .map(([userId, a]) => ({
      userId,
      userName: a.userName,
      assigned: a.assigned,
      resolved: a.resolved,
      open: a.open,
      avgResolutionMinutes: avgMinutes(a.resMins),
      avgCsat:
        a.csatScores.length > 0
          ? new Decimal(a.csatScores.reduce((s, x) => s + x, 0))
              .div(a.csatScores.length)
              .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
              .toFixed(2)
          : null,
      csatCount: a.csatScores.length,
    }))
    .sort((a, b) => b.assigned - a.assigned);

  return { from: input.from, to: input.to, rows, truncated: convRows.length >= MAX_SCAN };
}

// ══════════════════════════════════════ ٣) تقرير CSAT ══════════════════════════════════════

export interface CsatDistributionEntry {
  score: number;
  count: number;
}

export interface PostDeliveryModeSummary {
  deliveryMode: "COURIER" | "DIRECT_PICKUP" | "POS_DIRECT";
  count: number;
  average: string | null;
}

export interface PostDeliveryFeedbackReportSummary {
  sent: number;
  answered: number;
  responseRatePct: string;
  googleReviewInvitesSent: number;
  byDeliveryMode: PostDeliveryModeSummary[];
}

export interface CsatReportResult {
  from: string;
  to: string;
  /** عدد المهام المطلوب تقييمها (csatRequestedAt ضمن الفترة). */
  requested: number;
  /** منها ما أُجيب فعلياً (csatScore محدَّد). */
  answered: number;
  responseRatePct: string;
  /** متوسط الدرجات المُجابة (١-٥)؛ null بلا إجابات. */
  average: string | null;
  /** توزيع الدرجات ١..٥ — كل درجة تظهر دائماً ولو بعدّاد صفر. */
  distribution: CsatDistributionEntry[];
  /** مؤشرات استبيانات ما بعد التسليم (24 ساعة) + دعوات تقييم Google Maps + مقارنة قنوات الاستلام. */
  postDelivery: PostDeliveryFeedbackReportSummary;
  truncated?: boolean;
}

export async function csatReport(input: WhatsappReportInput): Promise<CsatReportResult> {
  const emptyDist: CsatDistributionEntry[] = [1, 2, 3, 4, 5].map((score) => ({ score, count: 0 }));
  const emptyPostDelivery: PostDeliveryFeedbackReportSummary = {
    sent: 0,
    answered: 0,
    responseRatePct: "0.00",
    googleReviewInvitesSent: 0,
    byDeliveryMode: [],
  };
  const db = getDb();
  if (!db) {
    return {
      from: input.from,
      to: input.to,
      requested: 0,
      answered: 0,
      responseRatePct: "0.00",
      average: null,
      distribution: emptyDist,
      postDelivery: emptyPostDelivery,
    };
  }

  const start = localDayStart(input.from);
  const endExclusive = localNextDayStart(input.to);

  // مؤشرات استبيان ما بعد التسليم (24 ساعة) ودعوات تقييم Google Maps
  const pdFollowupConds = [
    inArray(waFeedbackFollowups.status, ["SENT", "RATED", "COMPLETED"]),
    sql`${waFeedbackFollowups.createdAt} >= ${start}`,
    sql`${waFeedbackFollowups.createdAt} < ${endExclusive}`,
  ];
  if (input.branchId) pdFollowupConds.push(eq(waFeedbackFollowups.branchId, input.branchId));

  const [pdFollowupAgg] = await db
    .select({
      sent: sql<number>`COUNT(*)`,
      answered: sql<number>`SUM(CASE WHEN ${waFeedbackFollowups.status} IN ('RATED','COMPLETED') THEN 1 ELSE 0 END)`,
    })
    .from(waFeedbackFollowups)
    .where(and(...pdFollowupConds));

  const pdFeedbackConds = [
    eq(customerFeedback.sourceChannel, "WHATSAPP_SURVEY"),
    sql`${customerFeedback.createdAt} >= ${start}`,
    sql`${customerFeedback.createdAt} < ${endExclusive}`,
  ];
  if (input.branchId) pdFeedbackConds.push(eq(customerFeedback.branchId, input.branchId));

  const [googleAgg] = await db
    .select({
      invites: sql<number>`SUM(CASE WHEN ${customerFeedback.googleReviewInviteSent} = 1 THEN 1 ELSE 0 END)`,
    })
    .from(customerFeedback)
    .where(and(...pdFeedbackConds));

  const modeRows = await db
    .select({
      deliveryMode: customerFeedback.deliveryMode,
      cnt: sql<number>`COUNT(*)`,
      avgRating: sql<string | null>`AVG(${customerFeedback.rating})`,
    })
    .from(customerFeedback)
    .where(and(...pdFeedbackConds, isNotNull(customerFeedback.deliveryMode)))
    .groupBy(customerFeedback.deliveryMode);

  const pdSent = Number(pdFollowupAgg?.sent ?? 0);
  const pdAnswered = Number(pdFollowupAgg?.answered ?? 0);
  const postDelivery: PostDeliveryFeedbackReportSummary = {
    sent: pdSent,
    answered: pdAnswered,
    responseRatePct: pct(pdAnswered, pdSent),
    googleReviewInvitesSent: Number(googleAgg?.invites ?? 0),
    byDeliveryMode: modeRows
      .filter((r) => r.deliveryMode != null)
      .map((r) => ({
        deliveryMode: r.deliveryMode as "COURIER" | "DIRECT_PICKUP" | "POS_DIRECT",
        count: Number(r.cnt ?? 0),
        average:
          r.avgRating != null
            ? new Decimal(r.avgRating).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
            : null,
      })),
  };

  const outboxConds = [
    like(waOutbox.dedupeKey, "CSAT:%"),
    sql`${waOutbox.createdAt} >= ${start}`,
    sql`${waOutbox.createdAt} < ${endExclusive}`,
  ];
  if (input.branchId) outboxConds.push(eq(waOutbox.branchId, input.branchId));

  const [reqRow] = await db
    .select({ cnt: sql<number>`COUNT(*)` })
    .from(waOutbox)
    .where(and(...outboxConds));

  const requested = Number(reqRow?.cnt ?? 0);
  const fbRows =
    requested > 0
      ? await db
          .select({
            outboxId: waOutbox.id,
            rating: customerFeedback.rating,
          })
          .from(waOutbox)
          .innerJoin(
            customerFeedback,
            and(
              eq(customerFeedback.category, "GENERAL"),
              sql`${customerFeedback.comment} LIKE CONCAT('%[WA_CSAT:', ${waOutbox.id}, ']%')`,
            ),
          )
          .where(and(...outboxConds))
          .limit(MAX_SCAN)
      : [];

  const counts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const seenOutboxIds = new Set<number>();
  let sum = 0;
  let answered = 0;
  for (const r of fbRows) {
    const outboxId = Number(r.outboxId);
    if (seenOutboxIds.has(outboxId)) continue;
    seenOutboxIds.add(outboxId);
    const s = Math.max(1, Math.min(5, Math.round(Number(r.rating))));
    counts[s] = (counts[s] ?? 0) + 1;
    sum += s;
    answered++;
  }
  if (requested === 0 && answered === 0) {
    return {
      from: input.from,
      to: input.to,
      requested: 0,
      answered: 0,
      responseRatePct: "0.00",
      average: null,
      distribution: emptyDist,
      postDelivery,
    };
  }
  return {
    from: input.from,
    to: input.to,
    requested,
    answered,
    responseRatePct: pct(answered, requested),
    average:
      answered > 0
        ? new Decimal(sum).div(answered).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
        : null,
    distribution: [1, 2, 3, 4, 5].map((score) => ({ score, count: counts[score] ?? 0 })),
    postDelivery,
    truncated: fbRows.length >= MAX_SCAN,
  };
}

// ═══════════════════════════════ ٤) قمع أداء الحملات التسويقية ═══════════════════════════════

export interface CampaignPerformanceRow {
  broadcastId: number;
  name: string;
  branchId: number | null;
  broadcastStatus: string;
  /** لقطة العدد المُقدَّر وقت الإنشاء/آخر إعادة حساب. */
  audienceCount: number;
  /** عدد صفوف waBroadcastRecipients الفعلية (قد يقلّ عن audienceCount قبل اكتمال التقطير). */
  totalRecipients: number;
  /** بلغت SENT أو تجاوزتها (SENT+DELIVERED+READ) — recipientStatus عمود حالةٍ حاليّة لا تراكميّة. */
  sent: number;
  /** بلغت DELIVERED أو تجاوزتها (DELIVERED+READ). */
  delivered: number;
  read: number;
  failed: number;
  skippedOptout: number;
  /** ما زال في الطابور (PENDING/QUEUED). */
  pending: number;
  /** delivered ÷ totalRecipients. */
  deliveryRatePct: string;
  /** read ÷ totalRecipients. */
  readRatePct: string;
  /** failed ÷ totalRecipients. */
  failureRatePct: string;
  /** لقطة الكلفة التقديرية وقت الإنشاء (waBroadcasts.costEstimate). */
  costEstimate: string;
  /** الكلفة الفعلية = sent × MARKETING_MSG_COST (ما أُرسل فعلاً لا ما استُهدف). */
  actualCost: string;
  createdAt: Date;
}

export interface CampaignPerformanceSummary {
  campaigns: number;
  audienceCount: number;
  totalRecipients: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  skippedOptout: number;
  deliveryRatePct: string;
  readRatePct: string;
  failureRatePct: string;
  costEstimate: string;
  actualCost: string;
}

export interface CampaignPerformanceReportResult {
  from: string;
  to: string;
  rows: CampaignPerformanceRow[];
  summary: CampaignPerformanceSummary;
  truncated?: boolean;
}

const RECIPIENT_STATUSES = ["PENDING", "QUEUED", "SENT", "DELIVERED", "READ", "FAILED", "SKIPPED_OPTOUT"] as const;

export async function campaignPerformanceReport(input: WhatsappReportInput): Promise<CampaignPerformanceReportResult> {
  const emptySummary: CampaignPerformanceSummary = {
    campaigns: 0, audienceCount: 0, totalRecipients: 0, sent: 0, delivered: 0, read: 0, failed: 0, skippedOptout: 0,
    deliveryRatePct: "0.00", readRatePct: "0.00", failureRatePct: "0.00", costEstimate: "0.00", actualCost: "0.00",
  };
  const empty: CampaignPerformanceReportResult = { from: input.from, to: input.to, rows: [], summary: emptySummary };
  const db = getDb();
  if (!db) return empty;

  // نمط عزل فرع الحملات (broadcastsRouter/listBroadcasts): بثّ عامّ (branchId=null) مرئيٌّ ضمن أي
  // فرع — ليس مقصوراً على الأدمن هنا (تقرير قراءة، لا تحكّم)، فيظهر أثره في أرقام كل الفروع.
  const conds = [
    sql`${waBroadcasts.createdAt} >= ${localDayStart(input.from)}`,
    sql`${waBroadcasts.createdAt} < ${localNextDayStart(input.to)}`,
  ];
  if (input.branchId) conds.push(or(isNull(waBroadcasts.branchId), eq(waBroadcasts.branchId, input.branchId))!);

  const broadcastRows = await db
    .select({
      id: waBroadcasts.id,
      name: waBroadcasts.name,
      branchId: waBroadcasts.branchId,
      broadcastStatus: waBroadcasts.broadcastStatus,
      audienceCount: waBroadcasts.audienceCount,
      costEstimate: waBroadcasts.costEstimate,
      createdAt: waBroadcasts.createdAt,
    })
    .from(waBroadcasts)
    .where(and(...conds))
    .limit(MAX_SCAN);

  if (broadcastRows.length === 0) return empty;

  const broadcastIds = broadcastRows.map((b) => Number(b.id));
  const recipCounts = await db
    .select({
      broadcastId: waBroadcastRecipients.broadcastId,
      status: waBroadcastRecipients.recipientStatus,
      cnt: sql<number>`COUNT(*)`,
    })
    .from(waBroadcastRecipients)
    .where(sql`${waBroadcastRecipients.broadcastId} IN (${sql.join(broadcastIds, sql`, `)})`)
    .groupBy(waBroadcastRecipients.broadcastId, waBroadcastRecipients.recipientStatus);

  const countsByBroadcast = new Map<number, Record<string, number>>();
  for (const c of recipCounts) {
    const bId = Number(c.broadcastId);
    const rec = countsByBroadcast.get(bId) ?? Object.fromEntries(RECIPIENT_STATUSES.map((s) => [s, 0]));
    countsByBroadcast.set(bId, rec);
    rec[String(c.status)] = Number(c.cnt);
  }

  const rows: CampaignPerformanceRow[] = broadcastRows.map((b) => {
    const bId = Number(b.id);
    const counts = countsByBroadcast.get(bId) ?? Object.fromEntries(RECIPIENT_STATUSES.map((s) => [s, 0]));
    const totalRecipients = RECIPIENT_STATUSES.reduce((sum, s) => sum + (counts[s] ?? 0), 0);
    const read = counts.READ ?? 0;
    const delivered = (counts.DELIVERED ?? 0) + read;
    const sent = (counts.SENT ?? 0) + delivered;
    const failed = counts.FAILED ?? 0;
    const skippedOptout = counts.SKIPPED_OPTOUT ?? 0;
    const pending = (counts.PENDING ?? 0) + (counts.QUEUED ?? 0);

    return {
      broadcastId: bId,
      name: b.name,
      branchId: b.branchId == null ? null : Number(b.branchId),
      broadcastStatus: b.broadcastStatus,
      audienceCount: Number(b.audienceCount),
      totalRecipients,
      sent,
      delivered,
      read,
      failed,
      skippedOptout,
      pending,
      deliveryRatePct: pct(delivered, totalRecipients),
      readRatePct: pct(read, totalRecipients),
      failureRatePct: pct(failed, totalRecipients),
      costEstimate: toDbMoney(money(b.costEstimate ?? "0")),
      actualCost: toDbMoney(money(MARKETING_MSG_COST).times(sent)),
      createdAt: b.createdAt,
    };
  });

  rows.sort((a, c) => c.createdAt.getTime() - a.createdAt.getTime());

  const totals = rows.reduce(
    (acc, r) => {
      acc.audienceCount += r.audienceCount;
      acc.totalRecipients += r.totalRecipients;
      acc.sent += r.sent;
      acc.delivered += r.delivered;
      acc.read += r.read;
      acc.failed += r.failed;
      acc.skippedOptout += r.skippedOptout;
      acc.costEstimate = acc.costEstimate.plus(money(r.costEstimate));
      acc.actualCost = acc.actualCost.plus(money(r.actualCost));
      return acc;
    },
    {
      audienceCount: 0, totalRecipients: 0, sent: 0, delivered: 0, read: 0, failed: 0, skippedOptout: 0,
      costEstimate: new Decimal(0), actualCost: new Decimal(0),
    },
  );

  return {
    from: input.from,
    to: input.to,
    rows,
    summary: {
      campaigns: rows.length,
      audienceCount: totals.audienceCount,
      totalRecipients: totals.totalRecipients,
      sent: totals.sent,
      delivered: totals.delivered,
      read: totals.read,
      failed: totals.failed,
      skippedOptout: totals.skippedOptout,
      deliveryRatePct: pct(totals.delivered, totals.totalRecipients),
      readRatePct: pct(totals.read, totals.totalRecipients),
      failureRatePct: pct(totals.failed, totals.totalRecipients),
      costEstimate: toDbMoney(totals.costEstimate),
      actualCost: toDbMoney(totals.actualCost),
    },
    truncated: broadcastRows.length >= MAX_SCAN,
  };
}
