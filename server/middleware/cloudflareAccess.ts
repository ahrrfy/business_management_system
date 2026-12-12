import type { NextFunction, Request, RequestHandler, Response } from "express";
import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTVerifyGetKey,
  type JWTPayload,
} from "jose";
import { webRuntimeRole } from "../lib/clusterRole";
import { isPublicStorefrontHost } from "./publicStorefrontHost";
import { isTrpcSurface, sendTrpcError } from "./trpcError";

const TEAM_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/i;
const AUD_TOKEN_RE = /^[a-f0-9]{32,128}$/i;
const MAX_ASSERTION_LENGTH = 16_384;
const LOOPBACK_ADDRESSES = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
]);

export interface CloudflareAccessIdentity {
  kind: "user" | "service_token";
  email: string | null;
  sub: string | null;
  commonName: string | null;
}

declare global {
  namespace Express {
    interface Request {
      cfAccessIdentity?: CloudflareAccessIdentity;
    }
  }
}

export interface CloudflareAccessConfig {
  enforce: boolean;
  teamDomain: string | null;
  issuer: string | null;
  audiences: string[];
  valid: boolean;
}

const remoteJwksCache = new Map<string, JWTVerifyGetKey>();

export function normalizeCloudflareAccessTeamDomain(
  raw: string | undefined,
): string | null {
  if (!raw?.trim()) return null;
  let candidate = raw.trim().toLowerCase();
  if (candidate.startsWith("https://")) {
    candidate = candidate.slice("https://".length);
  } else if (candidate.startsWith("http://")) {
    return null;
  }
  candidate = candidate.replace(/\/+$/, "");
  if (!candidate || candidate.includes("/") || candidate.includes(":")) {
    return null;
  }
  if (!candidate.includes(".")) {
    candidate = `${candidate}.cloudflareaccess.com`;
  }
  return TEAM_DOMAIN_RE.test(candidate) ? candidate : null;
}

export function parseCloudflareAccessAudiences(
  raw: string | undefined,
): string[] {
  if (!raw?.trim()) return [];
  const items = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (items.length === 0 || items.some((item) => !AUD_TOKEN_RE.test(item))) {
    return [];
  }
  return Array.from(new Set(items));
}

export function isCloudflareAccessEnforced(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.CLOUDFLARE_ACCESS_ENFORCE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

export function resolveCloudflareAccessConfig(
  env: NodeJS.ProcessEnv = process.env,
): CloudflareAccessConfig {
  const enforce = isCloudflareAccessEnforced(env);
  const teamDomain = normalizeCloudflareAccessTeamDomain(
    env.CLOUDFLARE_ACCESS_TEAM_DOMAIN,
  );
  const audiences = parseCloudflareAccessAudiences(env.CLOUDFLARE_ACCESS_AUD);
  const issuer = teamDomain ? `https://${teamDomain}` : null;
  const valid = !enforce || (Boolean(teamDomain) && audiences.length > 0);
  return {
    enforce,
    teamDomain,
    issuer,
    audiences,
    valid,
  };
}

function readHeader(
  req: Pick<Request, "headers"> & Partial<Pick<Request, "get">>,
  name: string,
): string | undefined {
  if (typeof req.get === "function") {
    const val = req.get(name);
    if (typeof val === "string") return val;
  }
  const raw = req.headers?.[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === "string" ? raw : undefined;
}

export function isDirectLoopbackProbe(
  req: Pick<Request, "headers" | "socket"> & Partial<Pick<Request, "get">>,
): boolean {
  const remoteAddr = req.socket?.remoteAddress ?? "";
  if (!LOOPBACK_ADDRESSES.has(remoteAddr)) return false;
  for (const proxyHeader of [
    "cf-connecting-ip",
    "cf-ray",
    "x-forwarded-for",
    "x-real-ip",
    "x-forwarded-host",
  ]) {
    if (readHeader(req, proxyHeader)?.trim()) return false;
  }
  return true;
}

export function isStrictPublicStorefrontHostRequest(req: Request): boolean {
  const rawHost = readHeader(req, "host");
  const forwardedHost = readHeader(req, "x-forwarded-host");
  if (!isPublicStorefrontHost(rawHost) || !isPublicStorefrontHost(req.hostname)) {
    return false;
  }
  if (forwardedHost?.trim() && !isPublicStorefrontHost(forwardedHost)) {
    return false;
  }
  return true;
}

export function isCloudflareAccessExemptRequest(req: Request): boolean {
  if (req.path === "/healthz") return true;
  if (req.path === "/api/webhooks" || req.path.startsWith("/api/webhooks/")) {
    return true;
  }
  if (webRuntimeRole() === "public" || isStrictPublicStorefrontHostRequest(req)) {
    return true;
  }
  return isDirectLoopbackProbe(req);
}

function extractIdentityFromPayload(
  payload: JWTPayload,
): CloudflareAccessIdentity | null {
  const email =
    typeof payload.email === "string" && payload.email.trim().length > 0
      ? payload.email.trim().toLowerCase()
      : null;
  const sub =
    typeof payload.sub === "string" && payload.sub.trim().length > 0
      ? payload.sub.trim()
      : null;
  if (email && sub) {
    return { kind: "user", email, sub, commonName: null };
  }
  const commonName =
    typeof payload.common_name === "string" &&
    payload.common_name.trim().length > 0
      ? payload.common_name.trim()
      : null;
  if (commonName) {
    return { kind: "service_token", email: null, sub, commonName };
  }
  return null;
}

function getOrCreateRemoteJwks(teamDomain: string): JWTVerifyGetKey {
  let cached = remoteJwksCache.get(teamDomain);
  if (!cached) {
    cached = createRemoteJWKSet(
      new URL(`https://${teamDomain}/cdn-cgi/access/certs`),
      {
        timeoutDuration: 4_000,
        cooldownDuration: 30_000,
        cacheMaxAge: 10 * 60 * 1_000,
      },
    );
    remoteJwksCache.set(teamDomain, cached);
  }
  return cached;
}

function denyAccess(
  req: Request,
  res: Response,
  httpStatus: 403 | 503,
  message: string,
): void {
  if (isTrpcSurface(req)) {
    sendTrpcError(res, {
      httpStatus,
      code: httpStatus === 503 ? "INTERNAL_SERVER_ERROR" : "FORBIDDEN",
      message,
    });
    return;
  }
  res.status(httpStatus).json({ error: message });
}

export interface CreateCloudflareAccessMiddlewareOptions {
  env?: () => NodeJS.ProcessEnv;
  jwksResolver?: (teamDomain: string) => JWTVerifyGetKey;
}

export function createCloudflareAccessMiddleware(
  options: CreateCloudflareAccessMiddlewareOptions = {},
): RequestHandler {
  const readEnv = options.env ?? (() => process.env);
  const resolveJwks = options.jwksResolver ?? getOrCreateRemoteJwks;

  return (req: Request, res: Response, next: NextFunction) => {
    const config = resolveCloudflareAccessConfig(readEnv());
    if (!config.enforce) return next();
    if (isCloudflareAccessExemptRequest(req)) return next();

    if (!config.valid || !config.teamDomain || !config.issuer) {
      denyAccess(
        req,
        res,
        503,
        "بوابة Cloudflare Zero Trust غير مهيأة بشكل كامل على الخادم.",
      );
      return;
    }

    const assertion = readHeader(req, "cf-access-jwt-assertion")?.trim() ?? "";
    if (!assertion || assertion.length > MAX_ASSERTION_LENGTH) {
      denyAccess(
        req,
        res,
        403,
        "الدخول محصور ببوابة Cloudflare Zero Trust المعتمدة للموظفين.",
      );
      return;
    }

    const jwks = resolveJwks(config.teamDomain);
    void jwtVerify(assertion, jwks, {
      issuer: config.issuer,
      audience: config.audiences,
      algorithms: ["RS256"],
      clockTolerance: 30,
    })
      .then(({ payload }) => {
        const identity = extractIdentityFromPayload(payload);
        if (!identity) {
          denyAccess(
            req,
            res,
            403,
            "رمز بوابة Cloudflare Access يفتقر إلى هوية موظف أو رمز خدمة صالح.",
          );
          return;
        }
        req.cfAccessIdentity = identity;
        next();
      })
      .catch(() => {
        denyAccess(
          req,
          res,
          403,
          "فشل التحقق التشفيري من جلسة Cloudflare Zero Trust.",
        );
      });
  };
}
