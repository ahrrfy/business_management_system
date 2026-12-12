import express from "express";
import http, { createServer, type Server } from "node:http";
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
} from "jose";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createCloudflareAccessMiddleware,
  normalizeCloudflareAccessTeamDomain,
  parseCloudflareAccessAudiences,
} from "../cloudflareAccess";

const TEAM_DOMAIN = "alarabiya.cloudflareaccess.com";
const ISSUER = `https://${TEAM_DOMAIN}`;
const VALID_AUD = "a".repeat(64);
const WRONG_AUD = "b".repeat(64);

let privateKey: CryptoKey;
let wrongPrivateKey: CryptoKey;
let localJwks: ReturnType<typeof createLocalJWKSet>;

const servers: Server[] = [];

beforeAll(async () => {
  const kp1 = await generateKeyPair("RS256");
  const kp2 = await generateKeyPair("RS256");
  privateKey = kp1.privateKey;
  wrongPrivateKey = kp2.privateKey;
  const pubJwk = await exportJWK(kp1.publicKey);
  pubJwk.kid = "cf-access-key-1";
  pubJwk.alg = "RS256";
  pubJwk.use = "sig";
  localJwks = createLocalJWKSet({ keys: [pubJwk] });
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function signAccessToken(
  claims: Record<string, unknown>,
  options: {
    key?: CryptoKey;
    iss?: string;
    aud?: string;
    expSecondsFromNow?: number;
  } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "cf-access-key-1" })
    .setIssuer(options.iss ?? ISSUER)
    .setAudience(options.aud ?? VALID_AUD)
    .setIssuedAt(now - 5)
    .setNotBefore(now - 5)
    .setExpirationTime(now + (options.expSecondsFromNow ?? 300))
    .sign(options.key ?? privateKey);
}

async function startTestApp(env: NodeJS.ProcessEnv): Promise<string> {
  const app = express();
  app.use(
    createCloudflareAccessMiddleware({
      env: () => env,
      jwksResolver: () => localJwks,
    }),
  );
  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.post("/api/webhooks/whatsapp", (_req, res) => res.json({ webhook: true }));
  app.get("/api/trpc/auth.me", (req, res) =>
    res.json({ identity: req.cfAccessIdentity ?? null }),
  );
  app.get("/pos", (req, res) =>
    res.json({ page: "pos", identity: req.cfAccessIdentity ?? null }),
  );
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("missing address");
  return `http://127.0.0.1:${addr.port}`;
}

describe("cloudflareAccessMiddleware", () => {
  it("normalizes valid Cloudflare Access team domains and rejects unsafe SSRF inputs", () => {
    expect(normalizeCloudflareAccessTeamDomain("alarabiya")).toBe(
      "alarabiya.cloudflareaccess.com",
    );
    expect(
      normalizeCloudflareAccessTeamDomain(
        "https://alarabiya.cloudflareaccess.com/",
      ),
    ).toBe("alarabiya.cloudflareaccess.com");
    expect(
      normalizeCloudflareAccessTeamDomain("http://alarabiya.cloudflareaccess.com"),
    ).toBeNull();
    expect(
      normalizeCloudflareAccessTeamDomain("evil.example.com"),
    ).toBeNull();
    expect(
      normalizeCloudflareAccessTeamDomain(
        "alarabiya.cloudflareaccess.com/evil",
      ),
    ).toBeNull();
    expect(parseCloudflareAccessAudiences(`${VALID_AUD}, ${WRONG_AUD}`)).toEqual(
      [VALID_AUD, WRONG_AUD],
    );
    expect(parseCloudflareAccessAudiences("not-hex-aud")).toEqual([]);
  });

  it("passes offline LAN requests untouched when CLOUDFLARE_ACCESS_ENFORCE=0", async () => {
    const base = await startTestApp({ CLOUDFLARE_ACCESS_ENFORCE: "0" });
    const res = await fetch(`${base}/pos`, {
      headers: {
        host: "erp.alarabiya.online",
        "x-forwarded-for": "192.168.100.25",
      },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ page: "pos", identity: null });
  });

  it("fails closed with 503 when CLOUDFLARE_ACCESS_ENFORCE=1 without valid AUD/team domain", async () => {
    const base = await startTestApp({
      CLOUDFLARE_ACCESS_ENFORCE: "1",
      CLOUDFLARE_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
    });
    const res = await fetch(`${base}/pos`, {
      headers: {
        host: "erp.alarabiya.online",
        "cf-connecting-ip": "198.51.100.10",
      },
    });
    expect(res.status).toBe(503);
  });

  it("accepts verified RS256 employee assertions (email+sub) and Service Token assertions (common_name)", async () => {
    const base = await startTestApp({
      CLOUDFLARE_ACCESS_ENFORCE: "1",
      CLOUDFLARE_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      CLOUDFLARE_ACCESS_AUD: VALID_AUD,
    });

    const userJwt = await signAccessToken({
      email: "Cashier@Alarabiya.Online",
      sub: "user-uuid-1",
    });
    const userRes = await fetch(`${base}/api/trpc/auth.me`, {
      headers: {
        host: "erp.alarabiya.online",
        "cf-connecting-ip": "198.51.100.20",
        "cf-access-jwt-assertion": userJwt,
      },
    });
    expect(userRes.status).toBe(200);
    expect(await userRes.json()).toEqual({
      identity: {
        kind: "user",
        email: "cashier@alarabiya.online",
        sub: "user-uuid-1",
        commonName: null,
      },
    });

    const serviceTokenJwt = await signAccessToken({
      common_name: "svc-token-id.access",
    });
    const svcRes = await fetch(`${base}/pos`, {
      headers: {
        host: "erp.alarabiya.online",
        "cf-connecting-ip": "198.51.100.21",
        "cf-access-jwt-assertion": serviceTokenJwt,
      },
    });
    expect(svcRes.status).toBe(200);
    expect(await svcRes.json()).toEqual({
      page: "pos",
      identity: {
        kind: "service_token",
        email: null,
        sub: null,
        commonName: "svc-token-id.access",
      },
    });
  });

  it("rejects missing, wrong-key, wrong-aud, wrong-iss, expired, and identity-less tokens with 403", async () => {
    const base = await startTestApp({
      CLOUDFLARE_ACCESS_ENFORCE: "1",
      CLOUDFLARE_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      CLOUDFLARE_ACCESS_AUD: VALID_AUD,
    });

    const missing = await fetch(`${base}/api/trpc/auth.me`, {
      headers: {
        host: "erp.alarabiya.online",
        "x-forwarded-for": "198.51.100.30",
      },
    });
    expect(missing.status).toBe(403);

    const wrongKey = await signAccessToken(
      { email: "a@alarabiya.online", sub: "u1" },
      { key: wrongPrivateKey },
    );
    const wrongAud = await signAccessToken(
      { email: "a@alarabiya.online", sub: "u1" },
      { aud: WRONG_AUD },
    );
    const wrongIss = await signAccessToken(
      { email: "a@alarabiya.online", sub: "u1" },
      { iss: "https://other.cloudflareaccess.com" },
    );
    const expired = await signAccessToken(
      { email: "a@alarabiya.online", sub: "u1" },
      { expSecondsFromNow: -120 },
    );
    const emptyClaims = await signAccessToken({});

    for (const badToken of [wrongKey, wrongAud, wrongIss, expired, emptyClaims]) {
      const res = await fetch(`${base}/pos`, {
        headers: {
          host: "erp.alarabiya.online",
          "cf-connecting-ip": "198.51.100.30",
          "cf-access-jwt-assertion": badToken,
        },
      });
      expect(res.status).toBe(403);
    }
  });

  it("exempts /healthz, /api/webhooks/*, public storefront host alarabiya.online, and direct unproxied 127.0.0.1 probes", async () => {
    const base = await startTestApp({
      CLOUDFLARE_ACCESS_ENFORCE: "1",
      CLOUDFLARE_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      CLOUDFLARE_ACCESS_AUD: VALID_AUD,
    });

    const health = await fetch(`${base}/healthz`, {
      headers: {
        host: "erp.alarabiya.online",
        "cf-connecting-ip": "198.51.100.40",
      },
    });
    expect(health.status).toBe(200);

    const webhook = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: "POST",
      headers: {
        host: "erp.alarabiya.online",
        "cf-connecting-ip": "198.51.100.41",
      },
    });
    expect(webhook.status).toBe(200);

    const rawHttpGet = (
      urlStr: string,
      headers: Record<string, string>,
    ): Promise<number> =>
      new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const req = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname + u.search,
            method: "GET",
            headers,
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });

    const publicStorefrontStatus = await rawHttpGet(`${base}/pos`, {
      Host: "alarabiya.online",
      "X-Forwarded-Host": "alarabiya.online",
      "CF-Connecting-IP": "198.51.100.42",
    });
    expect(publicStorefrontStatus).toBe(200);

    const mismatchedForwardedHostStatus = await rawHttpGet(`${base}/pos`, {
      Host: "erp.alarabiya.online",
      "X-Forwarded-Host": "alarabiya.online",
      "CF-Connecting-IP": "198.51.100.43",
    });
    expect(mismatchedForwardedHostStatus).toBe(403);

    const directLoopback = await fetch(`${base}/pos`);
    expect(directLoopback.status).toBe(200);
  });
});
