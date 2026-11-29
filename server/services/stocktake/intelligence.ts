// الذكاء التشغيلي: اقتراحات الجرد الدوري ABC ومؤشر دقة المخزون IRA (من الجلسات المعتمدة).
import { and, asc, eq, gte, inArray, sql } from "drizzle-orm";
import {
  branches,
  branchStock,
  inventoryMovements,
  products,
  productVariants,
  stocktakeCounts,
  stocktakeDecisions,
  stocktakeSessions,
} from "../../../drizzle/schema";
import { isScanEntry, type CountEntryMethod } from "../../../shared/stocktakeCountMethod";
import { utcTodayStart } from "../businessDay";
import { money, toDbMoney } from "../money";
import { requireDb } from "../tx";

/** دوريّات الجرد الدوري ABC (README §٧). */
const ABC_FREQ_DAYS = { A: 30, B: 90, C: 180 } as const;
const ABC_FREQ_LABEL = { A: "شهرياً", B: "فصلياً", C: "نصف سنوياً" } as const;

export interface CycleSuggestionRow {
  variantId: number;
  productName: string;
  variantName: string | null;
  color?: string | null;
  colorHex?: string | null;
  size?: string | null;
  variantKind?: string | null;
  sku: string;
  abc: "A" | "B" | "C";
  freqDays: number;
  freqLabel: string;
  lastCountedAt: Date | null;
  /** أيام التأخر عن الدورية؛ null = لم يُجرد قط (الأكثر استحقاقاً). */
  daysOver: number | null;
  /** قيمة الاستهلاك السنوية (OUT×التكلفة) — تُحجب عن دور warehouse في الراوتر. */
  annualValue: string;
}

/**
 * اقتراحات الجرد الدوري ABC: قيمة استهلاك OUT آخر ٣٦٥ يوماً × costPrice، ترتيب تنازلي،
 * أول ٢٠٪ من الأصناف A (شهرياً) وثاني ٣٠٪ B (فصلياً) والباقي C (نصف سنوياً).
 * المستحق: lastCountedAt أقدم من الدورية أو NULL.
 */
export async function getCycleSuggestions(opts: { branchId?: number | null } = {}): Promise<CycleSuggestionRow[]> {
  const db = requireDb();
  const branchId = opts.branchId ?? null;
  const since = new Date(Date.now() - 365 * 86_400_000);

  // (١) كل المتغيّرات الفعّالة بأسمائها وتكلفتها.
  const variants = await db
    .select({
      variantId: productVariants.id,
      productName: products.name,
      variantName: productVariants.variantName,
      color: productVariants.color,
      colorHex: productVariants.colorHex,
      size: productVariants.size,
      variantKind: productVariants.variantKind,
      sku: productVariants.sku,
      costPrice: productVariants.costPrice,
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(
      and(
        eq(productVariants.isActive, true),
        eq(products.isActive, true),
        eq(products.isService, false),
        eq(products.isBundle, false),
      ),
    );

  // (٢) استهلاك OUT آخر سنة (مجمّع — لا N+1).
  const outConds = [eq(inventoryMovements.movementType, "OUT"), gte(inventoryMovements.createdAt, since)];
  if (branchId != null) outConds.push(eq(inventoryMovements.branchId, branchId));
  const outRows = await db
    .select({ variantId: inventoryMovements.variantId, q: sql<string>`COALESCE(SUM(${inventoryMovements.quantity}), 0)` })
    .from(inventoryMovements)
    .where(and(...outConds))
    .groupBy(inventoryMovements.variantId);
  const outMap = new Map(outRows.map((r) => [Number(r.variantId), String(r.q ?? "0")]));

  // (٣) آخر جرد معتمد لكل متغيّر (فرع محدد، أو الأحدث عبر الفروع).
  const lcConds = branchId != null ? [eq(branchStock.branchId, branchId)] : [];
  const lcRows = await db
    .select({ variantId: branchStock.variantId, last: sql<Date | null>`MAX(${branchStock.lastCountedAt})` })
    .from(branchStock)
    .where(lcConds.length ? and(...lcConds) : undefined)
    .groupBy(branchStock.variantId);
  const lastMap = new Map(lcRows.map((r) => [Number(r.variantId), r.last]));

  // ترتيب تنازلي بقيمة الاستهلاك ثم تصنيف بالعدد: أول ٢٠٪ A، ثاني ٣٠٪ B، الباقي C.
  const valued = variants.map((v) => ({
    variantId: Number(v.variantId),
    productName: String(v.productName ?? ""),
    variantName: v.variantName,
    color: v.color,
    colorHex: v.colorHex,
    size: v.size,
    variantKind: v.variantKind,
    sku: v.sku,
    annualValue: money(outMap.get(Number(v.variantId)) ?? 0).times(money(String(v.costPrice ?? "0"))),
  }));
  valued.sort((a, b) => b.annualValue.comparedTo(a.annualValue));
  const n = valued.length;
  const aCut = Math.ceil(n * 0.2);
  const bCut = Math.ceil(n * 0.5);

  const now = Date.now();
  const out: CycleSuggestionRow[] = [];
  valued.forEach((v, idx) => {
    const abc: "A" | "B" | "C" = idx < aCut ? "A" : idx < bCut ? "B" : "C";
    const freqDays = ABC_FREQ_DAYS[abc];
    const lastRaw = lastMap.get(v.variantId) ?? null;
    const last = lastRaw ? new Date(lastRaw) : null;
    const days = last ? Math.floor((now - last.getTime()) / 86_400_000) : null;
    const due = days == null ? true : days > freqDays;
    if (!due) return;
    out.push({
      variantId: v.variantId,
      productName: v.productName,
      variantName: v.variantName,
      color: v.color,
      colorHex: v.colorHex,
      size: v.size,
      variantKind: v.variantKind,
      sku: v.sku,
      abc,
      freqDays,
      freqLabel: ABC_FREQ_LABEL[abc],
      lastCountedAt: last,
      daysOver: days == null ? null : days - freqDays,
      annualValue: toDbMoney(v.annualValue),
    });
  });
  // الأكثر تأخراً أولاً؛ «لم يُجرد قط» في الصدارة.
  out.sort((a, b) => (b.daysOver ?? Number.MAX_SAFE_INTEGER) - (a.daysOver ?? Number.MAX_SAFE_INTEGER));
  return out;
}

export interface CounterQualityRow {
  name: string;
  total: number;
  scan: number;
  manual: number;
  searchPick: number;
  /** legacy/موبايل: عدّات بلا وسم طريقة إدخال (entryMethod = NULL). */
  untagged: number;
  /** نسبة المسح من العدّات الموسومة بطريقة (لا تُحتسب untagged في المقام). */
  scanPct: number | null;
}

export interface CounterQualityResult {
  /** نافذة القياس بالأيام (آخر N يوماً على العدّات، جلسات NORMAL). */
  windowDays: number;
  workers: CounterQualityRow[];
}

/**
 * جودة العدّاد — انضباط المسح لكل عامل (م٥، وثيقة «الجرد بالباركود»). يقيس **سلوك** الإدخال لا الدقة:
 * كم من عدّات العامل كانت مسحاً حقيقياً (SCAN_HID/CAMERA) مقابل إدخالٍ يدويّ مُخوَّل (MANUAL_AUTHORIZED)
 * أو اختيارٍ من القائمة (SEARCH_PICK). العدّات بلا وسم (موبايل/إرث) تُعزل في `untagged` ولا تُلوّث النسبة.
 * النافذة: آخر ٩٠ يوماً على `countedAt`، جلسات NORMAL فقط (الافتتاحية ليست عدّاً ميدانياً)، مع عزل الفرع.
 */
export async function getCounterQualityStats(
  restrictBranchId?: number | null,
): Promise<CounterQualityResult> {
  const db = requireDb();
  const windowDays = 90;
  const since = new Date(Date.now() - windowDays * 86_400_000);

  const conds = [
    gte(stocktakeCounts.countedAt, since),
    eq(stocktakeSessions.sessionType, "NORMAL"),
  ];
  if (restrictBranchId != null) conds.push(eq(stocktakeSessions.branchId, restrictBranchId));

  const rows = await db
    .select({
      userId: stocktakeCounts.countedByUserId,
      name: stocktakeCounts.countedByName,
      entryMethod: stocktakeCounts.entryMethod,
      n: sql<string>`COUNT(*)`,
    })
    .from(stocktakeCounts)
    .innerJoin(stocktakeSessions, eq(stocktakeCounts.sessionId, stocktakeSessions.id))
    .where(and(...conds))
    .groupBy(stocktakeCounts.countedByUserId, stocktakeCounts.countedByName, stocktakeCounts.entryMethod);

  // المفتاح هويّة العامل الثابتة (countedByUserId) لا الاسم المتغيّر (Codex P2): موظّفان باسمٍ واحد
  // لا يُدمجان، وإعادةُ تسمية موظّفٍ لا تُشتّت تاريخه. العدّات بلا مستخدم (تكليف PIN) تُجمَّع بالاسم.
  const byWorker = new Map<string, CounterQualityRow>();
  for (const r of rows) {
    const name = r.name ?? "—";
    const key = r.userId != null ? `u:${Number(r.userId)}` : `n:${name}`;
    let w = byWorker.get(key);
    if (!w) {
      w = { name, total: 0, scan: 0, manual: 0, searchPick: 0, untagged: 0, scanPct: null };
      byWorker.set(key, w);
    } else if (r.userId != null) {
      w.name = name; // آخر اسمٍ معروفٍ لهذا المستخدم (بعد إعادة تسمية محتملة)
    }
    const n = Number(r.n ?? 0);
    w.total += n;
    const em = r.entryMethod as CountEntryMethod | null;
    if (em == null) w.untagged += n;
    else if (isScanEntry(em)) w.scan += n;
    else if (em === "MANUAL_AUTHORIZED") w.manual += n;
    else w.searchPick += n; // SEARCH_PICK
  }

  const workers = Array.from(byWorker.values()).map((w) => {
    const tagged = w.scan + w.manual + w.searchPick;
    return {
      ...w,
      scanPct: tagged > 0 ? money(w.scan).div(tagged).times(100).toDecimalPlaces(1).toNumber() : null,
    };
  });
  // الأدنى انضباطاً أولاً (يستحقّ انتباه المدير)؛ من لا نسبة له في الذيل.
  workers.sort((a, b) => {
    if (a.scanPct == null) return 1;
    if (b.scanPct == null) return -1;
    return a.scanPct - b.scanPct;
  });

  return { windowDays, workers };
}

export interface IraStatsResult {
  branches: { branchId: number; name: string; months: { ym: string; ira: number | null }[] }[];
  workers: { name: string; accuracy: number; counts: number }[];
}

/**
 * مؤشر دقة المخزون IRA — من الجلسات المعتمدة فعلياً:
 * شهرياً (آخر ٦ أشهر) لكل فرع: matched/counted من stocktakeDecisions.diffQty=0،
 * ودقة كل عامل بإسناد كل صنف معدود لصاحب العدّ الفعّال (RECOUNT الأحدث وإلا FIRST/فصل التعارض).
 */
export async function getIraStats(restrictBranchId?: number | null): Promise<IraStatsResult> {
  const db = requireDb();
  // أول الشهر قبل ٥ أشهر بـUTC (النافذة = ٦ أشهر شاملةً الحاليّ). البناء بـDate.UTC حتميّ ومستقلّ
  // عن منطقة عملية Node (تدقيق ١٧/٧، #٧) — كان setDate/setHours/setMonth المحليّة تَنزاح على غير TZ=UTC.
  const now = utcTodayStart();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));

  const sessions = await db
    .select({
      id: stocktakeSessions.id,
      branchId: stocktakeSessions.branchId,
      branchName: branches.name,
      approvedAt: stocktakeSessions.approvedAt,
    })
    .from(stocktakeSessions)
    .leftJoin(branches, eq(stocktakeSessions.branchId, branches.id))
    // الجلسات الافتتاحية مستبعدة من IRA: رصيدها الدفتري صفر بحكم التعريف فكل diffQty≠0 حكماً —
    // ضمّها يسحق مؤشر الدقة الشهري ودقة العمّال زوراً (مراجعة عدائية ١٨/٧). ABC/lastCountedAt لا يتأثران.
    .where(
      and(
        eq(stocktakeSessions.status, "APPROVED"),
        eq(stocktakeSessions.sessionType, "NORMAL"),
        gte(stocktakeSessions.approvedAt, monthStart),
        // عزل مدير الفرع (قرار المالك ١٢/٨): يُمرَّر فرع المدير فيُحصَر IRA به؛ المالك/الأدمن null = كلّ الفروع.
        restrictBranchId != null ? eq(stocktakeSessions.branchId, restrictBranchId) : undefined,
      ),
    );

  const ymOf = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  const months: string[] = [];
  {
    const cur = new Date(monthStart);
    for (let i = 0; i < 6; i++) {
      months.push(ymOf(cur));
      cur.setUTCMonth(cur.getUTCMonth() + 1);
    }
  }

  const sessionIds = sessions.map((r) => Number(r.id));
  const sessionMeta = new Map(
    sessions.map((r) => [
      Number(r.id),
      { branchId: Number(r.branchId), branchName: r.branchName ?? "—", ym: r.approvedAt ? ymOf(new Date(r.approvedAt)) : null },
    ])
  );

  type Agg = { matched: number; counted: number };
  const branchMonthly = new Map<number, { name: string; byYm: Map<string, Agg> }>();
  const workerAgg = new Map<string, Agg>();

  if (sessionIds.length) {
    const decisions = await db
      .select({ sessionId: stocktakeDecisions.sessionId, variantId: stocktakeDecisions.variantId, diffQty: stocktakeDecisions.diffQty })
      .from(stocktakeDecisions)
      .where(inArray(stocktakeDecisions.sessionId, sessionIds));

    const counts = await db
      .select({
        sessionId: stocktakeCounts.sessionId,
        variantId: stocktakeCounts.variantId,
        assignmentId: stocktakeCounts.assignmentId,
        kind: stocktakeCounts.kind,
        countedByUserId: stocktakeCounts.countedByUserId,
        countedByName: stocktakeCounts.countedByName,
        countedAt: stocktakeCounts.countedAt,
        id: stocktakeCounts.id,
        isConflict: stocktakeCounts.isConflict,
        resolvedPick: stocktakeCounts.resolvedPick,
      })
      .from(stocktakeCounts)
      .where(inArray(stocktakeCounts.sessionId, sessionIds))
      .orderBy(asc(stocktakeCounts.countedAt), asc(stocktakeCounts.id));

    // صاحب العدّ الفعّال لكل (جلسة×صنف) — نفس قاعدة rawCount في المراجعة.
    type WorkerOwner = { key: string; name: string };
    const toWorkerOwner = (c: (typeof counts)[number]): WorkerOwner => ({
      key:
        c.countedByUserId != null
          ? `user:${Number(c.countedByUserId)}`
          : `assign:${Number(c.assignmentId)}:${c.countedByName}`,
      name: c.countedByName,
    });
    const effOwner = new Map<string, WorkerOwner>();
    {
      const grouped = new Map<string, typeof counts>();
      for (const c of counts) {
        const k = `${Number(c.sessionId)}:${Number(c.variantId)}`;
        const list = grouped.get(k) ?? [];
        list.push(c);
        grouped.set(k, list);
      }
      for (const [k, list] of Array.from(grouped.entries())) {
        const firsts = list.filter((c) => c.kind === "FIRST");
        const recounts = list.filter((c) => c.kind === "RECOUNT");
        const verifies = list.filter((c) => c.kind === "VERIFY");
        const first = firsts[firsts.length - 1];
        const recount = recounts[recounts.length - 1];
        const verify = verifies[verifies.length - 1];
        let owner: WorkerOwner | undefined;
        if (recount) owner = toWorkerOwner(recount);
        else if (first) {
          owner =
            verify && verify.isConflict && verify.resolvedPick === "VERIFY"
              ? toWorkerOwner(verify)
              : toWorkerOwner(first);
        }
        if (owner) effOwner.set(k, owner);
      }
    }

    const workerNames = new Map<string, string>();
    for (const d of decisions) {
      const meta = sessionMeta.get(Number(d.sessionId));
      if (!meta || !meta.ym) continue;
      const matched = d.diffQty === 0 ? 1 : 0;

      let bm = branchMonthly.get(meta.branchId);
      if (!bm) {
        bm = { name: meta.branchName, byYm: new Map() };
        branchMonthly.set(meta.branchId, bm);
      }
      const agg = bm.byYm.get(meta.ym) ?? { matched: 0, counted: 0 };
      agg.matched += matched;
      agg.counted += 1;
      bm.byYm.set(meta.ym, agg);

      const owner = effOwner.get(`${Number(d.sessionId)}:${Number(d.variantId)}`);
      if (owner) {
        const w = workerAgg.get(owner.key) ?? { matched: 0, counted: 0 };
        w.matched += matched;
        w.counted += 1;
        workerAgg.set(owner.key, w);
        workerNames.set(owner.key, owner.name);
      }
    }
    for (const [key, w] of Array.from(workerAgg.entries())) {
      const displayName = workerNames.get(key);
      if (displayName && displayName !== key) {
        workerAgg.delete(key);
        workerAgg.set(`${key}\u0000${displayName}`, w);
      }
    }
  }

  // كل الفروع الفعّالة ضمن النطاق المسموح تظهر (حتى بلا بيانات — ira=null) ليكتمل اتجاه البطاقة.
  const allBranches = await db
    .select({ id: branches.id, name: branches.name })
    .from(branches)
    .where(
      and(
        eq(branches.isActive, true),
        restrictBranchId != null ? eq(branches.id, restrictBranchId) : undefined,
      ),
    )
    .orderBy(asc(branches.id));

  return {
    branches: allBranches.map((b) => {
      const bm = branchMonthly.get(Number(b.id));
      return {
        branchId: Number(b.id),
        name: b.name,
        months: months.map((ym) => {
          const agg = bm?.byYm.get(ym);
          const ira =
            agg && agg.counted > 0
              ? money(agg.matched).div(agg.counted).times(100).toDecimalPlaces(1).toNumber()
              : null;
          return { ym, ira };
        }),
      };
    }),
    workers: Array.from(workerAgg.entries())
      .map(([compositeKey, w]) => {
        const sep = compositeKey.indexOf("\u0000");
        const name = sep >= 0 ? compositeKey.slice(sep + 1) : compositeKey;
        return {
          name,
          accuracy: w.counted > 0 ? money(w.matched).div(w.counted).times(100).toDecimalPlaces(1).toNumber() : 0,
          counts: w.counted,
        };
      })
      .sort((a, b) => b.accuracy - a.accuracy),
  };
}
