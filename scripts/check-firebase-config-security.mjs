import { spawnSync } from "node:child_process";

const repoRootResult = spawnSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
});

if (repoRootResult.status !== 0) {
  console.error("[firebase config security] تعذر تحديد جذر مستودع Git.");
  process.exit(1);
}

const repoRoot = repoRootResult.stdout.trim();
const trackedResult = spawnSync("git", ["ls-files", "-z"], {
  cwd: repoRoot,
  encoding: "utf8",
});

if (trackedResult.status !== 0) {
  console.error("[firebase config security] تعذر فحص الملفات المتتبعة.");
  process.exit(1);
}

const forbiddenConfigNames = new Set([
  "google-services.json",
  "GoogleService-Info.plist",
]);
const forbiddenFilePatterns = [
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /\.sql\.(?:gz|gpg)$/i,
  /(?:^|\/).*service[_-]?account.*\.json$/i,
  /(?:^|\/).*firebase-adminsdk.*\.json$/i,
];
const trackedConfigFiles = trackedResult.stdout
  .split("\0")
  .filter(Boolean)
  .filter((file) => {
    const base = file.split("/").at(-1) ?? "";
    return (
      forbiddenConfigNames.has(base) ||
      forbiddenFilePatterns.some((pattern) => pattern.test(file))
    );
  });

const secretPatterns = [
  "AIza[0-9A-Za-z_-]{35}",
  "-----BEGIN (RSA|EC|DSA|OPENSSH|PGP|PRIVATE) KEY-----",
  "AKIA[0-9A-Z]{16}",
  "gh[po]_[0-9A-Za-z]{36}",
  "github_pat_[0-9A-Za-z_]{22,}",
  "sk_live_[0-9A-Za-z]{16,}",
  "\"type\"[[:space:]]*:[[:space:]]*\"service_account\"",
];
const keyPattern = secretPatterns.join("|");
const keyScanResult = spawnSync(
  "git",
  ["grep", "--cached", "-I", "-l", "-E", keyPattern, "--", ".", ":(exclude)scripts/check-firebase-config-security.mjs"],
  { cwd: repoRoot, encoding: "utf8" },
);
const trackedKeyFiles = keyScanResult.status === 0
  ? keyScanResult.stdout.split(/\r?\n/).filter(Boolean)
  : [];

if (keyScanResult.status !== 0 && keyScanResult.status !== 1) {
  console.error("[firebase config security] تعذر مسح أنماط مفاتيح Google والأسرار الحساسة.");
  process.exit(1);
}

if (trackedConfigFiles.length || trackedKeyFiles.length) {
  console.error("[firebase config security] رُفضت ملفات إعداد Firebase أو المفاتيح/الأسرار المتتبعة:");
  for (const file of new Set([...trackedConfigFiles, ...trackedKeyFiles])) {
    console.error(`- ${file}`);
  }
  process.exit(1);
}

console.log("[firebase config security] OK");
