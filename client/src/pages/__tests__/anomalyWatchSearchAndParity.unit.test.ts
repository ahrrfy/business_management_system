import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAnomalyWatchSearch } from "@/pages/AnomalyWatch";
import { getDocumentCounterNode } from "../../../../server/services/numbering";

describe("AnomalyWatch URL filter hydration & Dual-Primary D6 sequence parity", () => {
  const fallback = {
    from: "2026-12-20",
    to: "2026-12-26",
    preset: "week" as const,
  };

  it("hydrates valid ?from=&to=&branch= query parameters from ReportsOverview links", () => {
    const parsed = parseAnomalyWatchSearch(
      "?from=2026-12-01&to=2026-12-26&branch=3",
      fallback,
    );
    expect(parsed.period).toEqual({
      from: "2026-12-01",
      to: "2026-12-26",
      preset: "custom",
    });
    expect(parsed.branchId).toBe(3);
  });

  it("supports bare search string without leading ? and branchId alias", () => {
    const parsed = parseAnomalyWatchSearch(
      "from=2026-12-01&to=2026-12-26&branchId=2",
      fallback,
    );
    expect(parsed.period).toEqual({
      from: "2026-12-01",
      to: "2026-12-26",
      preset: "custom",
    });
    expect(parsed.branchId).toBe(2);
  });

  it("falls back safely to default week period on invalid dates or inverted ranges", () => {
    expect(
      parseAnomalyWatchSearch("?from=2026-02-30&to=2026-12-26", fallback).period,
    ).toEqual(fallback);
    expect(
      parseAnomalyWatchSearch("?from=2026-12-28&to=2026-12-26", fallback).period,
    ).toEqual(fallback);
    expect(parseAnomalyWatchSearch("", fallback)).toEqual({
      period: fallback,
      branchId: "",
    });
  });

  it("aligns D6 unified sequence gap detection with Dual-Primary (+2) parity stepping", () => {
    const prev = process.env.ALROYA_NODE_ID;
    try {
      process.env.ALROYA_NODE_ID = "local";
      expect(getDocumentCounterNode()).toEqual({ nodeId: "local", targetRemainder: 0 });
      process.env.ALROYA_NODE_ID = "cloud";
      expect(getDocumentCounterNode()).toEqual({ nodeId: "cloud", targetRemainder: 1 });
      delete process.env.ALROYA_NODE_ID;
      expect(getDocumentCounterNode()).toEqual({ nodeId: null, targetRemainder: null });
    } finally {
      if (prev === undefined) delete process.env.ALROYA_NODE_ID;
      else process.env.ALROYA_NODE_ID = prev;
    }

    const anomalySrc = fs.readFileSync(
      path.resolve(process.cwd(), "server/services/reports/anomalyWatch.ts"),
      "utf8",
    );
    expect(anomalySrc).toContain("LAG(s.baseSeq) OVER (ORDER BY s.baseSeq)");
    expect(anomalySrc).toContain("'unified_transaction:local'");
    expect(anomalySrc).toContain("'unified_transaction:cloud'");
    expect(anomalySrc).toContain("FLOOR((t.stepDiff - 1) / 2)");
  });
});
