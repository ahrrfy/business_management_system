import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { z as esmZ } from "zod";

// Verify Zod v4 ESM/CJS parity and bounded collection early-rejection DoS guards.
// No external service, model download, or database is needed.
const require = createRequire(import.meta.url);
const cjsZod = require("zod");
const cjsZ = cjsZod.z;
const zodPkg = JSON.parse(
  fs.readFileSync(require.resolve("zod/package.json"), "utf8"),
);

assert.match(
  String(zodPkg.version),
  /^4\./,
  `Expected Zod v4 runtime, got ${zodPkg.version}`,
);
assert.equal(typeof esmZ?.object, "function", "ESM Zod export must be active");
assert.equal(typeof cjsZ?.object, "function", "CJS Zod export must be active");

for (const [label, z] of [
  ["ESM", esmZ],
  ["CJS", cjsZ],
]) {
  const parsed = z
    .object({
      key: z.string().min(1),
      enabled: z.boolean().default(true),
    })
    .parse({ key: "governance.audit.view" });
  assert.deepEqual(parsed, { key: "governance.audit.view", enabled: true });

  let walked = 0;
  const item = z.string().superRefine(() => {
    walked++;
  });
  for (const [schema, input] of [
    [z.array(item).max(2), Array(20000).fill("value")],
    [z.array(item).length(2), Array(20000).fill("value")],
    [
      z.set(item).max(2),
      new Set(Array.from({ length: 20000 }, (_, i) => String(i))),
    ],
    [
      z.map(z.string(), item).max(2),
      new Map(Array.from({ length: 20000 }, (_, i) => [String(i), "value"])),
    ],
  ]) {
    const result = schema.safeParse(input);
    assert.equal(result.success, false, `${label}: oversized container must fail`);
    assert.equal(result.error.issues.length, 1);
    assert.equal(
      walked,
      0,
      `${label}: oversized containers must fail before walking elements`,
    );
  }
  assert.equal(
    (await z.array(item).max(2).safeParseAsync(Array(20000).fill("value")))
      .success,
    false,
  );
  assert.equal(walked, 0);
}

console.log(
  `Zod v${zodPkg.version} security verified: ESM/CJS parity and bounded collection early rejection.`,
);
