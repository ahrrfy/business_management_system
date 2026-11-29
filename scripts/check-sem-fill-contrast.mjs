#!/usr/bin/env node
// حارِس CI — يمنع النمط `bg-[var(--sem-*)] + text-white` الذي يفشل تباين WCAG في الوضع الليليّ.
//
// **الجذر** (أمسكه Codex ٤ مرّات: PR #800 · #801 · #812 · #813):
// توكنات `--sem-{pos,neg,warn,info,danger}` تُقلَب في الوضع الليليّ إلى ألوانٍ فاتحة
// (`oklch(0.725/0.740/0.800 …)`) كي يقرأها نصٌّ داكن. النصّ الأبيض عليها يعطي 1.9-2.8:1 —
// دون WCAG AA (4.5:1 للنصّ العاديّ، 3:1 للكبير).
//
// **الحلّ:** `text-background` يعكس الوضع دائماً ⇒ تباين WCAG صحيح. النمط الرسميّ:
//   `bg-[var(--sem-*)] text-background hover:bg-[var(--sem-*-hover)]`
// أو استعمل `<Button variant="success/warning/info/destructive">` (PR #802).
//
// **الاكتشاف order-agnostic** (Codex #815 P2): نمسك التعبئة و`text-white` في نفس className
// بغضّ النظر عن الترتيب أو المحرفات بينهما — يشمل `cn("text-white", "bg-[var(--sem-*)]")`
// و`cn("bg-…", "text-white")` وكل تركيبات المُنشئ التي كان الregex الخطّي يفوتها.
//
// **النطاق:** `client/src/**` كاملاً. لا استثناءات (Codex #815: الاستثناءات تُخفي انتهاكاتٍ
// حقيقيّة — Storefront.tsx كان يحمل ٢ منها على sem-pos غير المُعاد تعريفه لواجهة المتجر).

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLIENT_ROOT = path.join(REPO_ROOT, "client", "src");

// نمطُ التعبئة (يظهر كصنفٍ Tailwind arbitrary): `bg-[var(--sem-{pos|neg|warn|info|danger})]`
const SEM_BG_RE = /bg-\[var\(--sem-(?:pos|neg|warn|info|danger)\)\]/;
// نمطُ النصّ الأبيض (لا `text-background` ولا `dark:text-white`): بحثٌ على حدودٍ صريحة
// كي لا يلتقط `text-white/50` (يقصر التبايناً إضافياً) ونعتبره منتهكاً أيضاً — لكن أيضاً كي
// لا نلتقط سلاسل داخل تعليقاتٍ محتوية على "text-white" في نصّ رمزيّ.
const TEXT_WHITE_RE = /\btext-white\b/;

// **قلبُ الاكتشاف** — نمرّ على كلّ تعبيرِ سلسلةٍ نصيّة، وننظر إن كان يحمل الاثنَين معاً.
// نلتقط:
//   1) قيمُ className المباشرة: className="…" | className={"…"} | className={`…`}
//   2) نصوصُ cn(...) و clsx(...): cn("…", "…") ⇒ نمسحُ داخل الأقواس ما بين كل زوج ".
// المسحُ نصّيٌّ محضٌ (لا AST) — يكفي هنا لأنّ Tailwind classes تُكتب دائماً كنصّ حرفيّ.

/** يستخرج كلّ سلاسل النصوص الحرفيّة من مصدر tsx واحد (استعمال Tailwind = classes كنصّ). */
function extractStringLiterals(source) {
  const out = [];
  const re = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    out.push({ text: m[2], index: m.index });
  }
  return out;
}

/** يقسّم وسائط نداء دالّة مثل cn(...) على الفواصل العليا فقط (مع احترام الأقواس والسلاسل النصيّة). */
function splitTopLevelArgs(inner) {
  const args = [];
  let depth = 0;
  let quote = null;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      args.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (start < inner.length) args.push(inner.slice(start));
  return args;
}

/** يستخرج نداءات cn(...) / clsx(...) مع حدود الأقواس المتوازنة. */
function extractClassBuilderCalls(source) {
  const calls = [];
  const re = /\b(?:cn|clsx)\s*\(/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    let i = m.index + m[0].length;
    let depth = 1;
    let quote = null;
    let escaped = false;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (quote) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
      } else if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        depth--;
      }
      i++;
    }
    if (depth === 0) {
      calls.push({ index: m.index, body: source.slice(m.index + m[0].length, i - 1) });
    }
  }
  return calls;
}

/** يفحص مصدراً واحداً ويعيد الانتهاكات شاملة السلاسل المفردة وتركيبات cn/clsx متعدّدة الوسائط. */
export function scanSemContrastViolations(source, relFile = "snippet.tsx") {
  const found = [];
  if (!SEM_BG_RE.test(source)) return found;
  const seenLines = new Set();

  for (const { text, index } of extractStringLiterals(source)) {
    if (SEM_BG_RE.test(text) && TEXT_WHITE_RE.test(text)) {
      const line = source.substring(0, index).split("\n").length;
      seenLines.add(line);
      found.push({
        file: relFile,
        line,
        snippet: text.length > 120 ? `${text.slice(0, 120)}…` : text,
      });
    }
  }

  for (const call of extractClassBuilderCalls(source)) {
    const line = source.substring(0, call.index).split("\n").length;
    if (seenLines.has(line)) continue;
    const args = splitTopLevelArgs(call.body);
    let unconditionalSem = false;
    let unconditionalWhite = false;
    let branchOutcomes = [{ sem: false, white: false }];

    for (const rawArg of args) {
      const trimmed = rawArg.trim();
      if (!trimmed) continue;
      // وسيطٌ حرفيّ غير مشروط ("..." أو '...')
      if (/^(["'`])(?:\\.|(?!\1)[^\\])*\1$/.test(trimmed)) {
        const inner = trimmed.slice(1, -1);
        if (SEM_BG_RE.test(inner)) unconditionalSem = true;
        if (TEXT_WHITE_RE.test(inner)) unconditionalWhite = true;
        continue;
      }
      // وسيطٌ مشروط (a ? "x" : "y" أو cond && "x"): كل سلسلة حرفيّة داخله تمثّل فرعاً محتملاً مستقلاً
      const lits = extractStringLiterals(trimmed).map((l) => l.text);
      if (lits.length === 0) continue;
      const branches = lits.map((t) => ({
        sem: SEM_BG_RE.test(t),
        white: TEXT_WHITE_RE.test(t),
      }));
      // في `cond && "x"` يوجد أيضاً فرع العدم (false)
      if (!trimmed.includes("?")) branches.push({ sem: false, white: false });
      const next = [];
      for (const prev of branchOutcomes) {
        for (const b of branches) {
          next.push({ sem: prev.sem || b.sem, white: prev.white || b.white });
        }
      }
      branchOutcomes = next.slice(0, 64);
    }

    const violates = branchOutcomes.some(
      (b) => (unconditionalSem || b.sem) && (unconditionalWhite || b.white),
    );
    if (violates) {
      seenLines.add(line);
      const compact = call.body.replace(/\s+/g, " ").trim();
      found.push({
        file: relFile,
        line,
        snippet: compact.length > 120 ? `cn(${compact.slice(0, 120)}…)` : `cn(${compact})`,
      });
    }
  }
  return found;
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (full.endsWith(".tsx") || full.endsWith(".ts")) out.push(full);
  }
  return out;
}

if (process.argv.includes("--selftest")) {
  const bad1 = scanSemContrastViolations('const x = cn("text-white", "bg-[var(--sem-warn)]");');
  const bad2 = scanSemContrastViolations('const x = cn("text-white", flag && "bg-[var(--sem-neg)]");');
  const goodTernary = scanSemContrastViolations(
    'const x = cn("px-2", syncing ? "bg-sky-600 text-white" : "bg-[var(--sem-warn)] text-background");',
  );
  if (bad1.length !== 1 || bad2.length !== 1 || goodTernary.length !== 0) {
    console.error("⛔ فشل الاختبار الذاتي لـ check-sem-fill-contrast:", { bad1, bad2, goodTernary });
    process.exit(1);
  }
  console.log("✓ نجح الاختبار الذاتي لـ check-sem-fill-contrast (مفرد + cn متعدد الوسائط + فروع ثلاثية).");
  process.exit(0);
}

const violations = [];
for (const file of walk(CLIENT_ROOT)) {
  const source = readFileSync(file, "utf8");
  violations.push(...scanSemContrastViolations(source, path.relative(REPO_ROOT, file)));
}

if (violations.length === 0) {
  console.log("✓ فحص التباين على تعبئات sem: صفر مواقع تحمل `bg-[var(--sem-*)] + text-white`.");
  process.exit(0);
}

console.error(`⛔ حارس check:sem-fill-contrast — ${violations.length} موقع(اً) يحمل النمط الممنوع:\n`);
for (const v of violations) {
  console.error(`  ${v.file}:${v.line}`);
  console.error(`    ${v.snippet}`);
  console.error("");
}
console.error("السبب:");
console.error("  `--sem-*` في الوضع الليليّ = ألوان فاتحة (oklch 0.725+). text-white عليها = 1.9-2.8:1 (دون WCAG).");
console.error("");
console.error("الحلّ:");
console.error("  استبدل `text-white` بـ`text-background` — يعكس الوضع دائماً فيبقى التباين صحيحاً.");
console.error("  أو استعمل `<Button variant=\"success|warning|info|destructive\">` (PR #802).");
console.error("");
console.error("مثال:");
console.error("  BEFORE: className=\"bg-[var(--sem-neg)] text-white hover:opacity-90\"");
console.error("  AFTER:  className=\"bg-[var(--sem-neg)] text-background hover:bg-[var(--sem-neg-hover)]\"");
process.exit(1);
