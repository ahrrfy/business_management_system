import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSendNotification = vi.fn();
const mockSetVapidDetails = vi.fn();

vi.mock("web-push", () => ({
  default: {
    setVapidDetails: (...args: unknown[]) => mockSetVapidDetails(...args),
    sendNotification: (...args: unknown[]) => mockSendNotification(...args),
  },
  setVapidDetails: (...args: unknown[]) => mockSetVapidDetails(...args),
  sendNotification: (...args: unknown[]) => mockSendNotification(...args),
}));

const mockRequireDb = vi.fn();
vi.mock("../tx", () => ({
  requireDb: () => mockRequireDb(),
}));

import {
  assertSafeWebPushEndpoint,
  sendPushToUser,
  subscribeUserToPush,
} from "../pushService";

describe("assertSafeWebPushEndpoint — حماية S-02 من SSRF في WebPush", () => {
  it("يقبل جميع نطاقات مزوّدي WebPush القياسيين عبر HTTPS", () => {
    const allowed = [
      "https://fcm.googleapis.com/fcm/send/token-123",
      "https://mt1.fcm.googleapis.com/wpush/v2/token-456",
      "https://android.googleapis.com/gcm/send/token-789",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://eu1.push.services.mozilla.com/wpush/v1/def",
      "https://web.push.apple.com/Q123456",
      "https://wns2-par02p.notify.windows.com/?token=xyz",
      "https://apn.push.samsungosp.com/v1/push/sub-1",
    ];
    for (const url of allowed) {
      expect(assertSafeWebPushEndpoint(url)).toBe(url);
    }
    expect(
      assertSafeWebPushEndpoint("https://fcm.googleapis.com:443/fcm/send/port-443"),
    ).toBe("https://fcm.googleapis.com/fcm/send/port-443");
  });

  it("يرفض بروتوكولات غير HTTPS ومنافذ غير قياسية وبيانات اعتماد مضمّنة", () => {
    const badTransport = [
      "http://fcm.googleapis.com/fcm/send/token",
      "ftp://fcm.googleapis.com/fcm/send/token",
      "ws://fcm.googleapis.com/fcm/send/token",
      "https://fcm.googleapis.com:8443/fcm/send/token",
      "https://fcm.googleapis.com:3306/fcm/send/token",
      "https://user:pass@fcm.googleapis.com/fcm/send/token",
      "https://admin@fcm.googleapis.com/fcm/send/token",
      "not-a-valid-url",
      "",
    ];
    for (const url of badTransport) {
      expect(() => assertSafeWebPushEndpoint(url)).toThrow(TRPCError);
      try {
        assertSafeWebPushEndpoint(url);
      } catch (err) {
        expect(err).toBeInstanceOf(TRPCError);
        expect((err as TRPCError).code).toBe("BAD_REQUEST");
      }
    }
  });

  it("يرفض عناوين الشبكة الداخلية وبيانات السحابة وIPv4/IPv6 والنطاقات المزيفة", () => {
    const ssrfTargets = [
      "https://localhost/push",
      "https://sub.localhost/push",
      "https://printer.local/push",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://127.0.0.1/push",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.5/push",
      "https://192.168.1.1/push",
      "https://[::1]/push",
      "https://[fd00::1]/push",
      "https://2130706433/push",
      "https://evil-fcm.googleapis.com/fcm/send/token",
      "https://fcm.googleapis.com.attacker.test/fcm/send/token",
      "https://fcm.googleapis.com./fcm/send/token",
      "https://push.apple.com/no-subdomain",
      "https://notify.windows.com/no-subdomain",
      "https://push.samsungosp.com/no-subdomain",
      "https://attacker.example.com/webhook",
    ];
    for (const url of ssrfTargets) {
      expect(() => assertSafeWebPushEndpoint(url)).toThrow(TRPCError);
    }
  });
});

describe("subscribeUserToPush & sendPushToUser — فرض حماية SSRF عند التسجيل والإرسال", () => {
  beforeEach(() => {
    process.env.VAPID_PUBLIC_KEY = "test-fake-vapid-public";
    process.env.VAPID_PRIVATE_KEY = "test-fake-vapid-private";
    mockSendNotification.mockReset();
    mockRequireDb.mockReset();
  });

  it("يرفض subscribeUserToPush نقطة استلام SSRF قبل لمس قاعدة البيانات", async () => {
    await expect(
      subscribeUserToPush(
        {
          endpoint: "https://127.0.0.1/internal-admin",
          p256dh: "BNKeys256Public",
          auth: "authSecret16Chars",
        },
        7,
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mockRequireDb).not.toHaveBeenCalled();
  });

  it("يتخطّى sendPushToUser أي اشتراك مخزّن قديم غير آمن ويُبطله دون استدعاء webpush.sendNotification ودون إسقاط الدفعة", async () => {
    const activeSubs = [
      {
        id: 101,
        endpoint: "https://169.254.169.254/latest/meta-data/iam",
        p256dh: "k1",
        auth: "a1",
      },
      {
        id: 102,
        endpoint: "https://fcm.googleapis.com/fcm/send/safe-device",
        p256dh: "k2",
        auth: "a2",
      },
    ];
    const updateWhereCalls: unknown[] = [];
    const insertedLogs: Array<Record<string, unknown>> = [];

    mockRequireDb.mockReturnValue({
      select: () => ({
        from: () => ({
          where: async () => activeSubs,
        }),
      }),
      update: () => ({
        set: () => ({
          where: async (cond: unknown) => {
            updateWhereCalls.push(cond);
            return [{ affectedRows: 1 }];
          },
        }),
      }),
      insert: () => ({
        values: async (val: Record<string, unknown>) => {
          insertedLogs.push(val);
          return [{ insertId: insertedLogs.length }];
        },
      }),
    });
    mockSendNotification.mockResolvedValue({ statusCode: 201 });

    const summary = await sendPushToUser(7, {
      kind: "SYSTEM",
      title: "تنبيه",
      body: "فحص أمني",
      url: "/dashboard",
    });

    expect(summary).toEqual({
      sent: 1,
      goneRevoked: 1,
      failed: 0,
      deliveredSubscriptionIds: [102],
    });
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0]?.[0]).toMatchObject({
      endpoint: "https://fcm.googleapis.com/fcm/send/safe-device",
    });
    expect(updateWhereCalls).toHaveLength(1);
    expect(insertedLogs).toHaveLength(2);
    expect(insertedLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "FAILED_GONE",
          errorMessage: "UNSAFE_ENDPOINT_BLOCKED",
        }),
        expect.objectContaining({
          status: "SENT",
          statusCode: 201,
        }),
      ]),
    );
  });
});
