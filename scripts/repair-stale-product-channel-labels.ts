/**
 * إصلاح عناوين القنوات المجمَّدة على اسمٍ قديم (٥/١٢/٢٦).
 *
 * الجذر: نماذج تعديل المنتج كانت تُعيد إرسال posLabel/invoiceLabel/storeTitle/shortTitle المخفيّة
 * كما حُمّلت، فيعاملها `resolveChannelLabelsOnUpdate` كقيمٍ صريحة ولا يزامنها مع الاسم الجديد ⇒
 * الكاشير يعرض الاسم القديم (titleForChannel "pos") بينما البحث يطابق الاسم الجديد (searchNorm)،
 * والفواتير تطبع الاسم القديم (invoiceLabel). الكود أُصلح؛ هذا السكربت يعالج الصفوف المتأثرة سلفاً.
 *
 * المعيار (محافظ — لا يمسّ العناوين المخصّصة): أيّ منتج (نشط أو معطَّل — كي لا يعود العنوان القديم
 * عند إعادة التفعيل)، وعنوانٌ غير فارغ ≠ الاسم الحالي، و**يساوي
 * اسماً سابقاً للمنتج نفسه** مسجّلاً في auditLogs (product.create/product.update، old/new `$.name`).
 * القيمة الجديدة = الاسم الحالي مقتطعاً لحدّ العمود (نفس قاعدة المزامنة على الخادم).
 *
 * الاستعمال:
 *   DATABASE_URL=… pnpm exec tsx scripts/repair-stale-product-channel-labels.ts            (معاينة — جلسة READ ONLY)
 *   DATABASE_URL=… pnpm exec tsx scripts/repair-stale-product-channel-labels.ts --json     (معاينة بصيغة JSON)
 *   DATABASE_URL=… pnpm exec tsx scripts/repair-stale-product-channel-labels.ts --apply [--backup-dir=DIR]
 *
 * --apply: يكتب نسخة JSON احتياطية بالقيم القديمة أولاً، ثم معاملة واحدة: قفل الصفوف المعنيّة فقط
 * بالمفتاح الأساسيّ (FOR UPDATE … WHERE id IN)،
 * إعادة التحقّق، UPDATE مشروط بالقيمة القديمة (compare-and-set)، وصفّ auditLogs لكل منتج. أيّ صفٍّ
 * تغيّر أثناء التشغيل ⇒ ROLLBACK كامل. يُشغَّل مرّة واحدة على قاعدة الكتابة الرئيسية فقط.
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import mysql from "mysql2/promise";

const APPLY = process.argv.includes("--apply");
const JSON_OUT = process.argv.includes("--json");
const BACKUP_DIR =
  process.argv.find((a) => a.startsWith("--backup-dir="))?.slice("--backup-dir=".length) ||
  path.resolve(process.cwd(), "backups", "channel-label-repair");

const LABELS = [
  { column: "posLabel", limit: 120 },
  { column: "invoiceLabel", limit: 255 },
  { column: "storeTitle", limit: 255 },
  { column: "shortTitle", limit: 160 },
] as const;
type LabelColumn = (typeof LABELS)[number]["column"];

type ProductRow = { id: number; name: string } & Record<LabelColumn, string | null>;
type Change = { column: LabelColumn; from: string; to: string };
type Plan = { productId: number; name: string; priorNames: string[]; changes: Change[] };

const norm = (v: string | null | undefined) => (v ?? "").trim();

function staleChanges(p: ProductRow, priorNames: Set<string>): Change[] {
  const name = norm(p.name);
  const out: Change[] = [];
  for (const { column, limit } of LABELS) {
    const raw = p[column];
    const label = norm(raw);
    if (!label) continue;
    const target = name.slice(0, limit);
    if (label === name || label === target) continue;
    const matchesPrior = [...priorNames].some((n) => n !== name && (label === n || label === n.slice(0, limit)));
    if (matchesPrior) out.push({ column, from: raw as string, to: target });
  }
  return out;
}

// BINARY: the column collation (utf8mb4_unicode_ci) ignores case/accents — «glossy»→«Glossy» must still count.
const LABEL_DIVERGES_SQL = `(
          (posLabel IS NOT NULL AND TRIM(posLabel) <> '' AND BINARY TRIM(posLabel) <> BINARY TRIM(name)) OR
          (invoiceLabel IS NOT NULL AND TRIM(invoiceLabel) <> '' AND BINARY TRIM(invoiceLabel) <> BINARY TRIM(name)) OR
          (storeTitle IS NOT NULL AND TRIM(storeTitle) <> '' AND BINARY TRIM(storeTitle) <> BINARY TRIM(name)) OR
          (shortTitle IS NOT NULL AND TRIM(shortTitle) <> '' AND BINARY TRIM(shortTitle) <> BINARY TRIM(name))
        )`;

/**
 * Candidate rows: every product, active or not (a reactivated product must not bring back a
 * stale label). With `lockIds` the read is `FOR UPDATE` on the primary key only, so no other
 * product rows are locked.
 */
async function loadCandidates(conn: mysql.Connection, lockIds?: number[]): Promise<ProductRow[]> {
  if (lockIds && !lockIds.length) return [];
  const [rows] = lockIds
    ? await conn.query(
        `SELECT id, name, posLabel, invoiceLabel, storeTitle, shortTitle
           FROM products
          WHERE id IN (?)
          ORDER BY id
          FOR UPDATE`,
        [lockIds],
      )
    : await conn.query(
        `SELECT id, name, posLabel, invoiceLabel, storeTitle, shortTitle
           FROM products
          WHERE ${LABEL_DIVERGES_SQL}
          ORDER BY id`,
      );
  return (rows as Array<Record<string, unknown>>).map((r) => ({
    id: Number(r.id),
    name: String(r.name ?? ""),
    posLabel: (r.posLabel as string | null) ?? null,
    invoiceLabel: (r.invoiceLabel as string | null) ?? null,
    storeTitle: (r.storeTitle as string | null) ?? null,
    shortTitle: (r.shortTitle as string | null) ?? null,
  }));
}

async function loadPriorNames(conn: mysql.Connection, ids: number[]): Promise<Map<number, Set<string>>> {
  const out = new Map<number, Set<string>>();
  if (!ids.length) return out;
  const [rows] = await conn.query(
    `SELECT entityId,
            JSON_UNQUOTE(JSON_EXTRACT(oldValue, '$.name')) AS oldName,
            JSON_UNQUOTE(JSON_EXTRACT(newValue, '$.name')) AS newName
       FROM auditLogs
      WHERE entityType = 'product'
        AND action IN ('product.create', 'product.update')
        AND entityId IN (?)`,
    [ids.map(String)],
  );
  for (const r of rows as Array<Record<string, unknown>>) {
    const id = Number(r.entityId);
    const set = out.get(id) ?? new Set<string>();
    for (const n of [r.oldName, r.newName]) {
      const v = typeof n === "string" ? n.trim() : "";
      if (v && v !== "null") set.add(v);
    }
    out.set(id, set);
  }
  return out;
}

async function buildPlan(conn: mysql.Connection, lockIds?: number[]): Promise<Plan[]> {
  const candidates = await loadCandidates(conn, lockIds);
  const prior = await loadPriorNames(conn, candidates.map((c) => c.id));
  const plans: Plan[] = [];
  for (const p of candidates) {
    const names = prior.get(p.id) ?? new Set<string>();
    const changes = staleChanges(p, names);
    if (changes.length) {
      plans.push({ productId: p.id, name: p.name, priorNames: [...names].filter((n) => n !== norm(p.name)), changes });
    }
  }
  return plans;
}

function printPlan(plans: Plan[]): void {
  if (JSON_OUT) {
    console.log(JSON.stringify(plans, null, 2));
    return;
  }
  for (const p of plans) {
    console.log(`• #${p.productId}  name: «${p.name}»`);
    for (const c of p.changes) console.log(`    ${c.column}: «${c.from}» → «${c.to}»`);
  }
  const labelCount = plans.reduce((n, p) => n + p.changes.length, 0);
  console.log(`\n${plans.length} منتجاً · ${labelCount} عنواناً ${APPLY ? "ستُصلَح" : "بحاجة إلى إصلاح (معاينة — لا كتابة)"}.`);
}

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    console.error("DATABASE_URL غير مضبوط.");
    return 1;
  }
  const conn = await mysql.createConnection({ uri: url, charset: "utf8mb4" });
  try {
    if (!APPLY) {
      await conn.query("SET SESSION TRANSACTION READ ONLY");
      await conn.query("START TRANSACTION READ ONLY");
      const plans = await buildPlan(conn);
      await conn.query("ROLLBACK");
      printPlan(plans);
      return 0;
    }

    // نسخة احتياطية قبل أيّ كتابة (من قراءة غير مقفلة؛ المعاملة أدناه تتحقّق مجدّداً).
    const preview = await buildPlan(conn);
    if (!preview.length) {
      console.log("لا صفوف بحاجة إلى إصلاح.");
      return 0;
    }
    mkdirSync(BACKUP_DIR, { recursive: true });
    const backupFile = path.join(BACKUP_DIR, `channel-labels-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    writeFileSync(backupFile, JSON.stringify({ createdAt: new Date().toISOString(), plans: preview }, null, 2));
    console.log(`نسخة احتياطية: ${backupFile}`);

    await conn.beginTransaction();
    try {
      const plans = await buildPlan(conn, preview.map((p) => p.productId));
      const sig = (ps: Plan[]) => JSON.stringify(ps.map((p) => [p.productId, p.changes]));
      if (sig(plans) !== sig(preview)) throw new Error("تغيّرت الصفوف بين النسخة الاحتياطية والقفل — أعد التشغيل.");
      for (const p of plans) {
        for (const c of p.changes) {
          const [res] = await conn.query(
            `UPDATE products SET \`${c.column}\` = ? WHERE id = ? AND \`${c.column}\` = ?`,
            [c.to, p.productId, c.from],
          );
          if (Number((res as mysql.ResultSetHeader).affectedRows) !== 1) {
            throw new Error(`#${p.productId}.${c.column}: لم يُكتب (تغيّر الصفّ) — ROLLBACK.`);
          }
        }
        const oldValue = Object.fromEntries(p.changes.map((c) => [c.column, c.from]));
        const newValue = Object.fromEntries(p.changes.map((c) => [c.column, c.to]));
        await conn.query(
          `INSERT INTO auditLogs (userId, branchId, action, entityType, entityId, oldValue, newValue, operation)
           VALUES (NULL, NULL, 'product.channelLabels.repair', 'product', ?, ?, ?, ?)`,
          [
            String(p.productId),
            JSON.stringify({ name: p.name, ...oldValue }),
            JSON.stringify({ name: p.name, ...newValue }),
            JSON.stringify({ source: "scripts/repair-stale-product-channel-labels.ts", backupFile }),
          ],
        );
      }
      await conn.commit();
      printPlan(plans);
      console.log("✓ COMMIT");
      return 0;
    } catch (err) {
      await conn.rollback();
      throw err;
    }
  } finally {
    await conn.end().catch(() => undefined);
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
