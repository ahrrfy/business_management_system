import { describe, expect, it } from "vitest";
import { normalizeChannelSlot } from "../../integrationService";
import {
  GRAPH_ERROR_AR,
  GRAPH_VERSION,
  buildHappyCustomerThankYouMessage,
  computeSurveyScheduleTime,
  normalizeInboundWhatsAppId,
  normalizeIraqiWhatsAppPhone,
  parseFeedbackRatingReply,
} from "../index";

describe("WhatsApp Cloud API Phase 1 — v22.0, Iraqi phone normalization, quiet hours & feedback parsing", () => {
  it("pins Graph API to v22.0 and maps Meta billing error #131042 cleanly in Arabic", () => {
    expect(GRAPH_VERSION).toBe("v22.0");
    expect(GRAPH_ERROR_AR[131042]).toContain("فوترة واتساب");
  });

  it("normalizes all Iraqi mobile formats (ASCII, Arabic-Indic, Persian, 00964, 96407) and rejects invalid numbers", () => {
    expect(normalizeIraqiWhatsAppPhone("07838666999")).toBe("+9647838666999");
    expect(normalizeIraqiWhatsAppPhone("783 866 6999")).toBe("+9647838666999");
    expect(normalizeIraqiWhatsAppPhone("00964 783-866-6999")).toBe("+9647838666999");
    expect(normalizeIraqiWhatsAppPhone("+9647838666999")).toBe("+9647838666999");
    expect(normalizeIraqiWhatsAppPhone("96407838666999")).toBe("+9647838666999");
    expect(normalizeIraqiWhatsAppPhone("٠٧٨٣٨٦٦٦٩٩٩")).toBe("+9647838666999");
    expect(normalizeIraqiWhatsAppPhone("۰۷۷۱۲۳۴۵۶۷۸")).toBe("+9647712345678");
    expect(normalizeIraqiWhatsAppPhone("+15556353824")).toBe("+15556353824");

    expect(normalizeIraqiWhatsAppPhone("")).toBeNull();
    expect(normalizeIraqiWhatsAppPhone("0783")).toBeNull();
    expect(normalizeIraqiWhatsAppPhone("0123456789")).toBeNull();
    expect(normalizeIraqiWhatsAppPhone("abc")).toBeNull();

    // Inbound WhatsApp webhook IDs arrive without leading '+' (including non-Iraqi numbers)
    expect(normalizeInboundWhatsAppId("9647838666999")).toBe("+9647838666999");
    expect(normalizeInboundWhatsAppId("971501234567")).toBe("+971501234567");
    expect(normalizeInboundWhatsAppId("15556353824")).toBe("+15556353824");
  });

  it("enforces Baghdad (UTC+3) quiet hours (22:00-09:00 -> 09:30) for post-delivery surveys", () => {
    // Delivered 14:00 Baghdad (11:00 UTC) -> +24h = 14:00 Baghdad next day (outside quiet hours)
    const daytime = new Date("2027-02-10T11:00:00.000Z");
    expect(computeSurveyScheduleTime(daytime, 24, true).toISOString()).toBe(
      "2027-02-11T11:00:00.000Z",
    );

    // Delivered 23:30 Baghdad (20:30 UTC) -> +24h = 23:30 Baghdad next day -> shifted to 09:30 Baghdad (06:30 UTC) the morning after
    const lateNight = new Date("2027-02-10T20:30:00.000Z");
    expect(computeSurveyScheduleTime(lateNight, 24, true).toISOString()).toBe(
      "2027-02-12T06:30:00.000Z",
    );

    // Delivered 04:00 Baghdad (01:00 UTC) -> +24h = 04:00 Baghdad next day -> shifted to 09:30 Baghdad (06:30 UTC) same morning
    const earlyMorning = new Date("2027-02-10T01:00:00.000Z");
    expect(computeSurveyScheduleTime(earlyMorning, 24, true).toISOString()).toBe(
      "2027-02-11T06:30:00.000Z",
    );

    // Quiet hours disabled -> exact +24h
    expect(computeSurveyScheduleTime(lateNight, 24, false).toISOString()).toBe(
      "2027-02-11T20:30:00.000Z",
    );
  });

  it("parses Arabic quick-reply buttons, button IDs, and Arabic/ASCII digits cleanly", () => {
    expect(parseFeedbackRatingReply("ممتاز")).toEqual({ rating: 5, label: "ممتاز" });
    expect(parseFeedbackRatingReply("راضٍ جداً")).toEqual({ rating: 5, label: "ممتاز" });
    expect(parseFeedbackRatingReply("جيد")).toEqual({ rating: 3, label: "جيد" });
    expect(parseFeedbackRatingReply("يحتاج تحسين")).toEqual({ rating: 1, label: "يحتاج تحسين" });
    expect(parseFeedbackRatingReply("غير راضٍ")).toEqual({ rating: 1, label: "يحتاج تحسين" });
    expect(parseFeedbackRatingReply("أي نص", "fb_5")).toEqual({ rating: 5, label: "ممتاز" });
    expect(parseFeedbackRatingReply("أي نص", "fb_1")).toEqual({ rating: 1, label: "يحتاج تحسين" });
    expect(parseFeedbackRatingReply("٥")).toEqual({ rating: 5, label: "ممتاز" });
    expect(parseFeedbackRatingReply("2")).toEqual({ rating: 2, label: "مقبول" });
    expect(parseFeedbackRatingReply("السلام عليكم وين وصل طلبي؟")).toBeNull();
  });

  it("scopes channelSlot strictly to WHATSAPP and forces DEFAULT for INSTAGRAM/STORE", () => {
    expect(normalizeChannelSlot("WHATSAPP", "STORE_OPS")).toBe("STORE_OPS");
    expect(normalizeChannelSlot("WHATSAPP", "FEEDBACK_FINANCE")).toBe("FEEDBACK_FINANCE");
    expect(normalizeChannelSlot("WHATSAPP", undefined)).toBe("DEFAULT");
    expect(normalizeChannelSlot("INSTAGRAM", "STORE_OPS")).toBe("DEFAULT");
    expect(normalizeChannelSlot("STORE", "FEEDBACK_FINANCE")).toBe("DEFAULT");
  });

  it("builds zero-cost happy-customer reply with 1-click Google Review URL and UTM storefront link without duplication", () => {
    const withBoth = buildHappyCustomerThankYouMessage({
      customerName: "علي",
      googleReviewUrl: "https://g.page/r/TestLibrary/review",
      includeStoreLink: true,
    });
    expect(withBoth.hasGoogleReviewInvite).toBe(true);
    expect(withBoth.text).toContain("https://g.page/r/TestLibrary/review");
    expect(withBoth.text).toContain("utm_source=whatsapp&utm_medium=feedback");

    const customWithGoogle = buildHappyCustomerThankYouMessage({
      customerName: "علي",
      customReply: "شكراً لك! قيّمنا هنا: https://g.page/r/TestLibrary/review",
      googleReviewUrl: "https://g.page/r/TestLibrary/review",
      includeStoreLink: false,
    });
    expect(customWithGoogle.hasGoogleReviewInvite).toBe(true);
    expect(customWithGoogle.text.split("g.page/r/TestLibrary/review").length - 1).toBe(1);
    expect(customWithGoogle.text).not.toContain("alarabiya.online/store");

    const noGoogle = buildHappyCustomerThankYouMessage({
      customerName: "علي",
      googleReviewUrl: null,
      includeStoreLink: false,
    });
    expect(noGoogle.hasGoogleReviewInvite).toBe(false);
  });
});
