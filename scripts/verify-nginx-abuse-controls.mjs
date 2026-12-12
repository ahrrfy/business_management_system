import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

/** Extracts top-level `location` headers and bodies in appearance order (comments stripped). */
export function parseLocationBlocks(text) {
  const out = [];
  const stripped = text.replace(/^\s*#.*$/gm, "");
  const headerRe = /location\s+(?:(=|~\*|~|\^~)\s+)?(?:"([^"]+)"|'([^']+)'|([^\s{]+))\s*\{/g;
  let m;
  while ((m = headerRe.exec(stripped)) !== null) {
    const modifier = m[1] ?? "";
    const pattern = m[2] ?? m[3] ?? m[4] ?? "";
    let i = m.index + m[0].length;
    let depth = 1;
    let quote = null;
    let escaped = false;
    while (i < stripped.length && depth > 0) {
      const ch = stripped[i];
      if (quote) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
      }
      i++;
    }
    out.push({
      modifier,
      pattern,
      body: stripped.slice(m.index + m[0].length, i - 1),
    });
  }
  return out;
}

function requireMatch(errors, text, pattern, message) {
  if (!pattern.test(text)) errors.push(message);
}

/** Returns the immediate nginx block for each proxy_pass, ignoring comments and quoted braces. */
export function proxiedBlocks(text) {
  const blocks = [];
  const stack = [];
  let quote = null;
  let escaped = false;
  let comment = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (comment) {
      if (char === "\n") comment = false;
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "#") {
      comment = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "{") {
      stack.push({ start: i, hasProxy: false });
      continue;
    }
    if (char === "}") {
      const block = stack.pop();
      if (block?.hasProxy) blocks.push(text.slice(block.start, i + 1));
      continue;
    }
    if (
      text.startsWith("proxy_pass", i) &&
      !/[\w-]/.test(text[i - 1] ?? "") &&
      !/[\w-]/.test(text[i + "proxy_pass".length] ?? "")
    ) {
      if (stack.length === 0) blocks.push("__PROXY_PASS_OUTSIDE_BLOCK__");
      else stack.at(-1).hasProxy = true;
      i += "proxy_pass".length - 1;
    }
  }
  return blocks;
}

export function verifyNginxConfiguration(input) {
  const {
    zones,
    internalSite,
    publicSite,
    realIp,
    proxyCommon,
    proxySecretExample,
    configFiles,
  } = input;
  const errors = [];

  for (const zone of [
    "alroya_general",
    "alroya_api",
    "alroya_auth",
    "alroya_password_recovery",
    "alroya_restore",
    "alroya_webhooks",
  ]) {
    requireMatch(
      errors,
      zones,
      new RegExp(`limit_req_zone\\s+\\$binary_remote_addr\\s+zone=${zone}:`),
      `missing IP-keyed shared zone: ${zone}`,
    );
  }

  const sites = [
    ["internal", internalSite, /server_name\s+erp\.alarabiya\.online;/],
    ["public", publicSite, /server_name\s+alarabiya\.online\s+www\.alarabiya\.online;/],
  ];
  const appLocations = input.appLocations;
  for (const [name, site, serverName] of sites) {
    requireMatch(errors, site, serverName, `${name} vhost has the wrong server_name`);
    requireMatch(errors, site, /include\s+snippets\/alroya-cloudflare-realip\.conf;/, `${name} vhost is missing Cloudflare real-IP`);
    requireMatch(errors, site, /include\s+snippets\/alroya-proxy-secret\.conf;/, `${name} vhost is missing the shared live secret`);
    requireMatch(
      errors,
      site,
      /ssl_client_certificate\s+\/etc\/nginx\/certs\/alarabiya-zone-origin-pull-ca\.pem;/,
      `${name} vhost must enforce Zone-Level Custom AOP CA`,
    );
    requireMatch(
      errors,
      site,
      /ssl_verify_client\s+on;/,
      `${name} vhost must enforce ssl_verify_client on`,
    );
    requireMatch(
      errors,
      site,
      /if\s*\(\s*\$ssl_server_name\s*!=\s*\$host\s*\)\s*\{\s*return\s+421;\s*\}/s,
      `${name} vhost is missing multi-tenant SNI/Host mismatch guard (421)`,
    );
    requireMatch(
      errors,
      site,
      /if\s*\(\s*\$ssl_client_verify\s*!=\s*SUCCESS\s*\)\s*\{\s*return\s+403;\s*\}/s,
      `${name} vhost is missing mTLS client verification guard (403)`,
    );
    if (/CHANGE_ME_INTERNAL_PROXY_SECRET/.test(site)) {
      errors.push(`${name} vhost embeds the placeholder secret instead of the protected snippet`);
    }
  }

  requireMatch(errors, internalSite, /server_name\s+srv1548487\.hstgr\.cloud;/, "internal vhost file must seal legacy srv1548487.hstgr.cloud");
  requireMatch(errors, internalSite, /server_name\s+hr\.alarabiya\.online;/, "internal vhost file must seal legacy hr.alarabiya.online");
  requireMatch(errors, internalSite, /ssl_reject_handshake\s+on;/, "hr.alarabiya.online :443 block must reject TLS handshakes directly");
  const legacyTailStart = internalSite.indexOf("server_name srv1548487.hstgr.cloud;");
  if (legacyTailStart >= 0 && /\bproxy_pass\b/.test(internalSite.slice(legacyTailStart).replace(/^\s*#.*$/gm, ""))) {
    errors.push("sealed legacy blocks (srv1548487.hstgr.cloud / hr.alarabiya.online) must not contain proxy_pass");
  }

  requireMatch(errors, internalSite, /include\s+snippets\/alroya-app-locations\.conf;/, "internal vhost is missing full application locations");
  requireMatch(errors, appLocations, /include\s+snippets\/alroya-spa-location\.conf;/, "full application locations are missing the shared SPA location");
  requireMatch(errors, publicSite, /include\s+snippets\/alroya-spa-location\.conf;/, "public vhost is missing the shared SPA location");
  if (/include\s+snippets\/alroya-app-locations\.conf;/.test(publicSite)) {
    errors.push("public vhost must not include full application locations because they contain generic /api/");
  }

  requireMatch(errors, proxySecretExample, /set\s+\$alroya_proxy_secret\s+"CHANGE_ME_INTERNAL_PROXY_SECRET";/, "missing documented live-secret file shape");
  requireMatch(errors, internalSite, /-m\s+600\s+\/dev\/null\s+\/etc\/nginx\/snippets\/alroya-proxy-secret\.conf/, "install notes must protect the shared live-secret file");
  requireMatch(errors, internalSite, /\/usr\/local\/libexec\/erp\/nginx\/install-nginx-contract\.mjs\s+install/, "nginx repair must use the installed root-owned helper");
  for (const [name, site] of sites) {
    if (/sudo[^\n]*scripts\/install-nginx-contract\.mjs/u.test(site)) {
      errors.push(`${name} vhost suggests executing deploy-writable JavaScript as root`);
    }
  }
  requireMatch(errors, realIp, /real_ip_header\s+CF-Connecting-IP;/, "real-IP must come from Cloudflare's canonical header");
  requireMatch(errors, realIp, /set_real_ip_from\s+173\.245\.48\.0\/20;/, "missing trusted Cloudflare source ranges");

  for (const [pattern, message] of [
    [/proxy_set_header\s+Host\s+\$host;/, "shared proxy contract must preserve Host"],
    [/proxy_set_header\s+X-Forwarded-Host\s+\$host;/, "shared proxy contract must overwrite X-Forwarded-Host"],
    [/proxy_set_header\s+X-Forwarded-Proto\s+\$scheme;/, "shared proxy contract must preserve HTTPS scheme"],
    [/proxy_set_header\s+X-Internal-Proxy-Secret\s+\$alroya_proxy_secret;/, "shared proxy contract must attach the internal hop secret"],
    [/proxy_set_header\s+X-Alroya-Worker-Probe\s+"";/, "shared proxy contract must strip the internal worker probe header"],
    [/proxy_set_header\s+X-Forwarded-For\s+\$remote_addr;/, "shared proxy contract must canonicalize X-Forwarded-For"],
    [/proxy_set_header\s+X-Real-IP\s+\$remote_addr;/, "shared proxy contract must canonicalize X-Real-IP"],
  ]) {
    requireMatch(errors, proxyCommon, pattern, message);
  }
  if (/proxy_add_x_forwarded_for/.test(proxyCommon)) {
    errors.push("proxy_add_x_forwarded_for reintroduces an attacker-controlled XFF prefix");
  }
  if (/proxy_(?:read|send)_timeout/.test(proxyCommon)) {
    errors.push("shared proxy contract must not duplicate per-location timeout directives");
  }

  const proxied = [];
  for (const [file, text] of Object.entries(configFiles)) {
    for (const block of proxiedBlocks(text)) proxied.push({ file, block });
  }
  if (proxied.length === 0) errors.push("nginx templates contain no proxied application locations");
  for (const { file, block } of proxied) {
    if (block === "__PROXY_PASS_OUTSIDE_BLOCK__") {
      errors.push(`${file}: proxy_pass is outside an nginx block`);
    } else if (!/include\s+snippets\/alroya-proxy-common\.conf;/.test(block)) {
      errors.push(`${file}: every proxy_pass block must locally include alroya-proxy-common.conf`);
    }
  }

  requireMatch(errors, appLocations, /location\s+~\s+"\^\/api\/trpc\/.*auth\\\.login.*auth\\\.twoFactorVerify.*platformAdmin\\\.login/, "missing shared auth route limiter");
  requireMatch(errors, appLocations, /limit_req\s+zone=alroya_auth\s+burst=30\s+nodelay;/, "auth limiter must use alroya_auth");
  requireMatch(errors, appLocations, /auth\\\.resetPasswordWithToken/, "missing exact password-recovery route limiter");
  requireMatch(errors, appLocations, /limit_req\s+zone=alroya_password_recovery\s+burst=3\s+nodelay;/, "password recovery limiter must use its own zone");
  requireMatch(errors, appLocations, /location\s+~\s+\^\/api\/backups\/restore-upload\/\?\$/, "restore location must include optional trailing slash");
  requireMatch(errors, appLocations, /limit_req\s+zone=alroya_restore\s+burst=2\s+nodelay;/, "restore limiter must use alroya_restore");
  requireMatch(errors, appLocations, /location\s+~\s+"\^\/api\/webhooks/, "missing webhook route location");
  requireMatch(errors, appLocations, /limit_req\s+zone=alroya_webhooks\s+burst=60\s+nodelay;/, "webhooks must use shared zone");
  requireMatch(errors, internalSite, /^\s*server_tokens\s+off;/m, "internal vhost must disable nginx server_tokens");
  requireMatch(errors, publicSite, /^\s*server_tokens\s+off;/m, "public vhost must disable nginx server_tokens");
  const publicStripped = publicSite.replace(/^\s*#.*$/gm, "");
  if (/auth\\\./.test(publicStripped) || /\bauth\./.test(publicStripped)) {
    errors.push("public vhost must not expose any auth.* procedures on alarabiya.online");
  }
  requireMatch(errors, publicSite, /barcode\\\.verify/, "public vhost must allow barcode.verify for /verify");

  const appLocs = parseLocationBlocks(appLocations);
  const findZoneLocIndex = (locs, zone) =>
    locs.findIndex((l) => new RegExp(`limit_req\\s+zone=${zone}\\b`).test(l.body));
  const authIdx = findZoneLocIndex(appLocs, "alroya_auth");
  const recIdx = findZoneLocIndex(appLocs, "alroya_password_recovery");
  const restIdx = findZoneLocIndex(appLocs, "alroya_restore");
  const webIdx = findZoneLocIndex(appLocs, "alroya_webhooks");
  const fallbackApiIdx = appLocs.findIndex((l) => l.modifier === "" && l.pattern === "/api/");

  if (authIdx < 0 || appLocs[authIdx].modifier !== "~") {
    errors.push("appLocations: alroya_auth location must be a case-sensitive regex (~) block");
  }
  if (recIdx < 0 || appLocs[recIdx].modifier !== "~") {
    errors.push("appLocations: alroya_password_recovery location must be a case-sensitive regex (~) block");
  }
  if (restIdx < 0 || appLocs[restIdx].modifier !== "~") {
    errors.push("appLocations: alroya_restore location must be a case-sensitive regex (~) block");
  }
  if (appLocs.some((l, idx) => l.modifier === "^~" && l.pattern === "/api/" && idx < Math.max(authIdx, recIdx, restIdx, webIdx))) {
    errors.push("appLocations: ^~ /api/ prefix would shadow sensitive regex rate-limit blocks");
  }
  if (fallbackApiIdx >= 0 && (authIdx > fallbackApiIdx || recIdx > fallbackApiIdx || restIdx > fallbackApiIdx || webIdx > fallbackApiIdx)) {
    errors.push("appLocations: sensitive rate-limit location blocks must precede generic location /api/");
  }

  const pubLocs = parseLocationBlocks(publicSite);
  const pubRecIdx = findZoneLocIndex(pubLocs, "alroya_password_recovery");
  const pubAuthIdx = findZoneLocIndex(pubLocs, "alroya_auth");
  const pubApiIdx = findZoneLocIndex(pubLocs, "alroya_api");
  if (pubRecIdx >= 0 || pubAuthIdx >= 0) {
    errors.push("public vhost must not include password_recovery or auth tRPC locations");
  }
  if (pubApiIdx < 0 || pubLocs[pubApiIdx].modifier !== "~") {
    errors.push("public vhost: missing case-sensitive regex (~) alroya_api trpc location");
  } else {
    try {
      const pubApiRe = new RegExp(pubLocs[pubApiIdx].pattern);
      for (const allowedUri of [
        "/api/trpc/storefront.catalog",
        "/api/trpc/recruitment.submit",
        "/api/trpc/kiosk.publicBranches",
        "/api/trpc/barcode.verify",
        "/api/trpc/recruitment.openVacancies,kiosk.publicBranches",
      ]) {
        if (!pubApiRe.test(allowedUri)) {
          errors.push(`public vhost trpc matcher does not cover ${allowedUri}`);
        }
      }
      for (const blockedUri of [
        "/api/trpc/auth.login",
        "/api/trpc/auth.me",
        "/api/trpc/auth.resetPasswordWithToken",
        "/api/trpc/storefront.catalog,auth.login",
        "/api/trpc/barcode.generate",
      ]) {
        if (pubApiRe.test(blockedUri)) {
          errors.push(`public vhost trpc matcher unexpectedly accepts ${blockedUri}`);
        }
      }
    } catch (err) {
      errors.push(`invalid regex extracted from nginx-public.conf: ${err.message}`);
    }
  }

  let authLocation = null;
  let passwordRecoveryLocation = null;
  let restoreLocation = null;
  try {
    if (authIdx >= 0) authLocation = new RegExp(appLocs[authIdx].pattern);
    if (recIdx >= 0) passwordRecoveryLocation = new RegExp(appLocs[recIdx].pattern);
    if (restIdx >= 0) restoreLocation = new RegExp(appLocs[restIdx].pattern);
  } catch (err) {
    errors.push(`invalid regex extracted from nginx-app-locations.conf: ${err.message}`);
  }

  if (authLocation && passwordRecoveryLocation && restoreLocation) {
    for (const uri of ["/API/TRPC/auth.login", "/Api/Trpc/auth.resetPasswordWithToken", "/API/BACKUPS/RESTORE-UPLOAD"]) {
      if (authLocation.test(uri) || passwordRecoveryLocation.test(uri) || restoreLocation.test(uri)) {
        errors.push(`sensitive nginx matcher unexpectedly accepts mixed-case ${uri}`);
      }
    }
    for (const uri of [
      "/api/trpc/auth.login",
      "/api/trpc/auth.twoFactorVerify?batch=1",
      "/api/trpc/storefront.list,auth.login",
      "/api/trpc/platformAdmin.login,storefront.list",
    ]) {
      if (!authLocation.test(uri.split("?", 1)[0])) errors.push(`auth location does not cover ${uri}`);
    }
    for (const uri of ["/api/trpc/auth.me", "/api/trpc/storefront.list", "/api/trpc/notauth.login"]) {
      if (authLocation.test(uri.split("?", 1)[0])) errors.push(`auth location over-matches ${uri}`);
    }
    for (const uri of [
      "/api/trpc/auth.resetPasswordWithToken",
      "/api/trpc/storefront.list,auth.resetPasswordWithToken?batch=1",
    ]) {
      if (!passwordRecoveryLocation.test(uri.split("?", 1)[0])) errors.push(`password recovery location does not cover ${uri}`);
    }
    for (const uri of ["/api/trpc/auth.login", "/api/trpc/auth.resetPassword", "/api/trpc/notauth.resetPasswordWithToken"]) {
      if (passwordRecoveryLocation.test(uri)) errors.push(`password recovery location over-matches ${uri}`);
    }
    if (!restoreLocation.test("/api/backups/restore-upload") || !restoreLocation.test("/api/backups/restore-upload/")) {
      errors.push("restore location does not cover /api/backups/restore-upload(/)");
    }
  }

  return errors;
}

function loadRepositoryConfiguration() {
  const deployDir = path.join(root, "deploy");
  const configFiles = Object.fromEntries(
    fs.readdirSync(deployDir)
      .filter((name) => /^nginx-.*\.conf$/.test(name))
      .map((name) => [name, fs.readFileSync(path.join(deployDir, name), "utf8")]),
  );
  return {
    zones: read("deploy/nginx-ratelimit.conf"),
    internalSite: read("deploy/nginx-erp.conf"),
    publicSite: read("deploy/nginx-public.conf"),
    realIp: read("deploy/nginx-cloudflare-realip.conf"),
    proxyCommon: read("deploy/nginx-proxy-common.conf"),
    proxySecretExample: read("deploy/nginx-proxy-secret.conf.example"),
    appLocations: read("deploy/nginx-app-locations.conf"),
    configFiles,
  };
}

export function verifyNginxReleaseManifest(projectRoot = root) {
  const resolvedRoot = path.resolve(projectRoot);
  const deployDirectory = path.join(resolvedRoot, "deploy");
  const expected = [
    ...fs.readdirSync(deployDirectory)
      .filter((name) => /^nginx-.*\.conf$/u.test(name))
      .map((name) => `deploy/${name}`),
    "deploy/nginx-proxy-secret.conf.example",
  ].sort();
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(deployDirectory, "nginx-release-manifest.json"), "utf8"));
  } catch {
    return ["nginx release manifest is missing or invalid JSON"];
  }
  if (
    manifest?.version !== 3 ||
    !manifest.files ||
    Array.isArray(manifest.files) ||
    JSON.stringify(Object.keys(manifest.files).sort()) !== JSON.stringify(expected)
  ) {
    return ["nginx release manifest keys do not match managed inputs"];
  }
  const errors = [];
  for (const relative of expected) {
    const bytes = manifest.files[relative];
    const recorded =
      Array.isArray(bytes) &&
      bytes.length === 32 &&
      bytes.every(
        (byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255,
      )
        ? Buffer.from(bytes).toString("hex")
        : null;
    const actual = createHash("sha256").update(fs.readFileSync(path.join(resolvedRoot, relative))).digest("hex");
    if (recorded !== actual) {
      errors.push(`nginx release manifest hash drift: ${relative}`);
    }
  }
  return errors;
}

function main() {
  const errors = [
    ...verifyNginxConfiguration(loadRepositoryConfiguration()),
    ...verifyNginxReleaseManifest(),
  ];
  if (errors.length) {
    for (const error of errors) console.error(`nginx abuse-control check: ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log("nginx abuse-control check: OK");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
