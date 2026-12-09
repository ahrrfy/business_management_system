import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetDb = vi.fn();
vi.mock("../db", () => ({
  getDb: () => mockGetDb(),
}));

import { syncGrantedBrowserPushSubscription } from "@/components/notifications/PushNotificationPrompt";
import { getPushStatusForUser } from "../services/pushService";
import { pushRouter } from "../routers/pushRouter";

const SAMPLE_SUB = {
  endpoint: "https://fcm.googleapis.com/fcm/send/shared-workstation-endpoint",
  p256dh: "BNKeys256Public",
  auth: "authSecret16Chars",
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/156.0.0.0",
};

function createFakeDb(activeIds: number[], endpointOwnerUserId: number | null) {
  let selectCall = 0;
  return {
    select: () => ({
      from: () => ({
        where: () => {
          selectCall += 1;
          if (selectCall === 1) {
            return Promise.resolve(activeIds.map((id) => ({ id })));
          }
          return {
            limit: () =>
              Promise.resolve(
                endpointOwnerUserId == null
                  ? []
                  : [{ userId: endpointOwnerUserId }],
              ),
          };
        },
      }),
    }),
  };
}

describe("getPushStatusForUser + pushRouter.myStatus — فحص ملكية endpoint بلا كتابة", () => {
  beforeEach(() => {
    mockGetDb.mockReset();
  });

  it("يبقى متوافقاً مع الاستدعاء بلا معاملات (undefined) ويعيد activeCount و endpointOwnedByAnotherUser=false", async () => {
    mockGetDb.mockReturnValue(createFakeDb([12, 29], null));
    const status = await getPushStatusForUser(25);
    expect(status).toEqual({
      activeCount: 2,
      endpointOwnedByAnotherUser: false,
    });
  });

  it("يكشف أن endpoint المتصفح المشترك مسجّل لموظف آخر دون تسريب هويته ودون أي كتابة", async () => {
    mockGetDb.mockReturnValue(createFakeDb([], 20));
    const status = await getPushStatusForUser(8, SAMPLE_SUB.endpoint);
    expect(status).toEqual({
      activeCount: 0,
      endpointOwnedByAnotherUser: true,
    });
  });

  it("يعيد endpointOwnedByAnotherUser=false حين يكون endpoint مسجّلاً لنفس الموظف (حتى إن كان مُبطَلاً سابقاً)", async () => {
    mockGetDb.mockReturnValue(createFakeDb([], 8));
    const status = await getPushStatusForUser(8, SAMPLE_SUB.endpoint);
    expect(status).toEqual({
      activeCount: 0,
      endpointOwnedByAnotherUser: false,
    });
  });

  it("يقبل pushRouter.myStatus الاستدعاء الفارغ والاستدعاء مع endpoint صالح", async () => {
    mockGetDb.mockReturnValue(createFakeDb([], 20));
    const caller = pushRouter.createCaller({
      req: { headers: {} } as never,
      res: {} as never,
      sessionId: 1,
      nativeClientId: null,
      user: {
        id: 8,
        name: "مروة خليل",
        role: "admin",
        isOwner: true,
        branchId: 1,
        mustChangePassword: false,
        totpEnabledAt: new Date(),
      } as never,
    });

    const withEndpoint = await caller.myStatus({ endpoint: SAMPLE_SUB.endpoint });
    expect(withEndpoint).toEqual({
      activeCount: 0,
      endpointOwnedByAnotherUser: true,
    });

    mockGetDb.mockReturnValue(createFakeDb([4], null));
    const withoutArgs = await caller.myStatus();
    expect(withoutArgs).toEqual({
      activeCount: 1,
      endpointOwnedByAnotherUser: false,
    });
  });
});

describe("syncGrantedBrowserPushSubscription — حارس المتصفحات المشتركة في الفروع", () => {
  it("يتخطّى push.subscribe بصمت تامّ حين يكون endpoint المتصفح مسجّلاً لحساب موظف آخر", async () => {
    const checkEndpointStatus = vi.fn().mockResolvedValue({
      activeCount: 0,
      endpointOwnedByAnotherUser: true,
    });
    const resubscribeBrowser = vi.fn();
    const registerOnServer = vi.fn();
    const onSynced = vi.fn();

    const outcome = await syncGrantedBrowserPushSubscription("fake-vapid-key", {
      getExistingEndpoint: async () => SAMPLE_SUB.endpoint,
      checkEndpointStatus,
      resubscribeBrowser,
      registerOnServer,
      onSynced,
    });

    expect(outcome).toBe("skipped_foreign_endpoint");
    expect(checkEndpointStatus).toHaveBeenCalledTimes(1);
    expect(checkEndpointStatus).toHaveBeenCalledWith(SAMPLE_SUB.endpoint);
    expect(resubscribeBrowser).not.toHaveBeenCalled();
    expect(registerOnServer).not.toHaveBeenCalled();
    expect(onSynced).not.toHaveBeenCalled();
  });

  it("يفحص endpoint الناتج عن resubscribeBrowser أيضاً إن لم يكن التسجيل جاهزاً في الفحص الأول", async () => {
    const checkEndpointStatus = vi.fn().mockResolvedValue({
      activeCount: 0,
      endpointOwnedByAnotherUser: true,
    });
    const registerOnServer = vi.fn();

    const outcome = await syncGrantedBrowserPushSubscription("fake-vapid-key", {
      getExistingEndpoint: async () => null,
      checkEndpointStatus,
      resubscribeBrowser: async () => SAMPLE_SUB,
      registerOnServer,
    });

    expect(outcome).toBe("skipped_foreign_endpoint");
    expect(checkEndpointStatus).toHaveBeenCalledWith(SAMPLE_SUB.endpoint);
    expect(registerOnServer).not.toHaveBeenCalled();
  });

  it("يُعيد تفعيل اشتراك جهاز الموظف نفسه حين لا يخصّ حساباً آخر", async () => {
    const checkEndpointStatus = vi.fn().mockResolvedValue({
      activeCount: 0,
      endpointOwnedByAnotherUser: false,
    });
    const registerOnServer = vi.fn().mockResolvedValue({ id: 42 });
    const onSynced = vi.fn();

    const outcome = await syncGrantedBrowserPushSubscription("fake-vapid-key", {
      getExistingEndpoint: async () => SAMPLE_SUB.endpoint,
      checkEndpointStatus,
      resubscribeBrowser: async () => SAMPLE_SUB,
      registerOnServer,
      onSynced,
    });

    expect(outcome).toBe("synced");
    expect(checkEndpointStatus).toHaveBeenCalledTimes(1);
    expect(registerOnServer).toHaveBeenCalledWith(SAMPLE_SUB);
    expect(onSynced).toHaveBeenCalledTimes(1);
  });

  it("يمتصّ أخطاء الشبكة الخلفية بصمت دون رمي استثناء أو إزعاج الموظف أثناء التنقّل", async () => {
    const outcome = await syncGrantedBrowserPushSubscription("fake-vapid-key", {
      getExistingEndpoint: async () => SAMPLE_SUB.endpoint,
      checkEndpointStatus: async () => {
        throw new Error("network timeout");
      },
      resubscribeBrowser: async () => SAMPLE_SUB,
      registerOnServer: async () => ({ id: 1 }),
    });

    expect(outcome).toBe("failed_silently");
  });
});
