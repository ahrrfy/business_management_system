import "dotenv/config";
import { defineConfig } from "drizzle-kit";
import mysqlCore from "mysql2";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is required to run drizzle commands");
}

function resolveDrizzleUrl(rawUrl: string): string {
  const supportsOption =
    typeof (mysqlCore as { ConnectionConfig?: { parseSecurityFlag?: unknown } })
      .ConnectionConfig?.parseSecurityFlag === "function";
  if (!supportsOption) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.has("allowPublicKeyRetrieval")) return rawUrl;
    const sslParam = (
      parsed.searchParams.get("ssl") ??
      parsed.searchParams.get("sslmode") ??
      ""
    )
      .trim()
      .toLowerCase();
    if (sslParam && !["0", "false", "disable", "off"].includes(sslParam)) {
      return rawUrl;
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)
    ) {
      parsed.searchParams.set("allowPublicKeyRetrieval", "true");
      return parsed.toString();
    }
  } catch {
    return rawUrl;
  }
  return rawUrl;
}

export default defineConfig({
  schema: "./drizzle/schema.ts",
  out: "./drizzle/migrations",
  dialect: "mysql",
  dbCredentials: {
    url: resolveDrizzleUrl(connectionString),
  },
});
