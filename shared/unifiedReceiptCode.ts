import {
  normalizeBarcodeScannerInput,
  normalizeKnownSystemBarcode,
  unwrapBarcodeScanEnvelope,
} from "./barcodeScanner";
import {
  DOC_PREFIXES,
  docBarcode,
  HISTORICAL_DOC_BASE_RE,
  HISTORICAL_DOC_NUMBER_RE,
  stripDocPrefix,
} from "./documentNumber";

const UNIFIED_PREFIX_ALT = Array.from(
  new Set([...DOC_PREFIXES, "RCP", "RV", "PV"]),
)
  .sort((a, b) => b.length - a.length)
  .join("|");
const PIPE_ENVELOPE_RE = new RegExp(`^(${UNIFIED_PREFIX_ALT})\\|([^|]+)`, "i");
const KNOWN_DASH_PREFIX_RE = new RegExp(`^(?:${UNIFIED_PREFIX_ALT})-`, "i");

function unwrapUnifiedCandidate(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  const candidate = unwrapBarcodeScanEnvelope(trimmed);
  const normalizedCandidate = normalizeKnownSystemBarcode(candidate);
  const pipeMatch = PIPE_ENVELOPE_RE.exec(normalizedCandidate);
  if (pipeMatch) {
    const prefix =
      pipeMatch[1]!.toUpperCase() === "CNS" ? "CN" : pipeMatch[1]!.toUpperCase();
    const num = stripDocPrefix(pipeMatch[2]!.trim()).replace(/^CNS-/i, "CN-");
    return docBarcode(prefix, num);
  }
  const systemCode = normalizeKnownSystemBarcode(candidate);
  if (KNOWN_DASH_PREFIX_RE.test(systemCode)) return systemCode;
  return normalizeBarcodeScannerInput(candidate) || systemCode;
}

export function extractUnifiedReceiptBaseCode(rawCode: string): string | null {
  const candidate = unwrapUnifiedCandidate(rawCode);
  if (!candidate) return null;

  let baseCode: string;
  const stripped = stripDocPrefix(candidate).replace(/^CNS-/i, "CN-");
  if (HISTORICAL_DOC_NUMBER_RE.test(stripped)) {
    const histMatch = HISTORICAL_DOC_BASE_RE.exec(stripped);
    baseCode = histMatch ? histMatch[1]! : stripped;
  } else {
    const withoutPrefix = stripped.replace(KNOWN_DASH_PREFIX_RE, "");
    const siblingMatch = /^(.{3,}?)-\d+$/.exec(withoutPrefix);
    baseCode = siblingMatch ? siblingMatch[1]! : withoutPrefix;
  }

  baseCode = baseCode.trim();
  if (baseCode.length < 3 || baseCode.includes("%") || baseCode.includes("_")) {
    return null;
  }
  return baseCode;
}

export function hasUnifiedReceiptSiblingSuffix(rawOrderNumber: string): boolean {
  const trimmed = String(rawOrderNumber ?? "").trim();
  if (!trimmed) return false;
  const stripped = stripDocPrefix(trimmed);
  if (HISTORICAL_DOC_NUMBER_RE.test(stripped)) {
    return HISTORICAL_DOC_BASE_RE.test(stripped);
  }
  const withoutPrefix = stripped.replace(KNOWN_DASH_PREFIX_RE, "");
  return /^.{3,}?-\d+$/.test(withoutPrefix);
}
