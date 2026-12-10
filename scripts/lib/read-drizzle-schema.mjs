import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * يعيد قائمة المسارات النسبية لملف برميل `drizzle/schema.ts` وجميع وحدات المجال `drizzle/schema/*.ts` مرتبةً أبجدياً.
 */
export function listDrizzleSchemaFiles(repoRoot) {
  const files = [];
  const barrelPath = path.join(repoRoot, "drizzle", "schema.ts");
  if (existsSync(barrelPath)) {
    files.push("drizzle/schema.ts");
  }
  const schemaDir = path.join(repoRoot, "drizzle", "schema");
  if (existsSync(schemaDir)) {
    const entries = readdirSync(schemaDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".ts") &&
          !entry.name.endsWith(".test.ts") &&
          !entry.name.endsWith(".d.ts"),
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    for (const name of entries) {
      files.push(`drizzle/schema/${name}`);
    }
  }
  return files;
}

/**
 * يقرأ `drizzle/schema.ts` + جميع ملفات `drizzle/schema/*.ts` مرتبةً أبجدياً ويجمع نصها في سلسلة واحدة.
 */
export function readDrizzleSchemaSource(repoRoot) {
  return listDrizzleSchemaFiles(repoRoot)
    .map((relPath) => readFileSync(path.join(repoRoot, relPath), "utf8"))
    .join("\n");
}
