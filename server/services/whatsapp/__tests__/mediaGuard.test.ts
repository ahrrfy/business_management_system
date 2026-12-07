import { describe, expect, it } from "vitest";
import {
  assertResolvedMediaHostSafe,
  guardMediaUrl,
  isPrivateIpAddress,
  readBoundedResponseBuffer,
} from "../mediaService";

/**
 * تدقيق ٣/٨ + EDGE-05 (SSRF + تسريب Bearer + DNS Rebinding + سقف التدفّق) — حارس رابط تنزيل وسائط واتساب.
 */
describe("guardMediaUrl", () => {
  it("يرفض ما ليس https أو يحمل منفذاً/اعتماداً غير مسموح", () => {
    expect(guardMediaUrl("http://lookaside.fbsbx.com/x").ok).toBe(false);
    expect(guardMediaUrl("ftp://lookaside.fbsbx.com/x").ok).toBe(false);
    expect(guardMediaUrl("https://lookaside.fbsbx.com:8443/x").ok).toBe(false);
    expect(guardMediaUrl("https://user:pass@lookaside.fbsbx.com/x").ok).toBe(false);
    expect(guardMediaUrl("not-a-url").ok).toBe(false);
  });

  it("يرفض المضيفات الداخلية/الخاصة وعناوين IPv4-mapped IPv6 (SSRF)", () => {
    for (const u of [
      "https://127.0.0.1/x",
      "https://10.0.0.5/x",
      "https://192.168.1.1/x",
      "https://172.16.0.1/x",
      "https://169.254.169.254/x",
      "https://localhost/x",
      "https://db.internal/x",
      "https://[::1]/x",
      "https://[::ffff:127.0.0.1]/x",
      "https://[::ffff:7f00:1]/x",
      "https://[::ffff:a9fe:a9fe]/x",
    ]) {
      expect(guardMediaUrl(u).ok, u).toBe(false);
    }
    expect(isPrivateIpAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIpAddress("::ffff:7f00:1")).toBe(true);
    expect(isPrivateIpAddress("::ffff:a9fe:a9fe")).toBe(true);
    expect(isPrivateIpAddress("157.240.22.35")).toBe(false);
  });

  it("يسمح لمضيفات Meta الموثوقة ويرسل التوكن", () => {
    for (const u of [
      "https://lookaside.fbsbx.com/file",
      "https://scontent.xx.fbcdn.net/v/x",
      "https://mmg.whatsapp.net/x",
    ]) {
      const r = guardMediaUrl(u);
      expect(r.ok, u).toBe(true);
      expect(r.ok && r.sendAuth, u).toBe(true);
    }
  });

  it("يرفض أي مضيف عشوائي خارج القائمة البيضاء (Fail-Closed EDGE-05)", () => {
    const r = guardMediaUrl("https://evil.example.com/steal");
    expect(r.ok).toBe(false);
  });

  it("يثق بمضيف apiBaseUrl المُهيّأ ومضيفٍ فرعيٍّ منه ويرفض المضيفات الأخرى", () => {
    const same = guardMediaUrl("https://api.mybsp.io/file", "https://api.mybsp.io");
    expect(same.ok && same.sendAuth).toBe(true);
    const sub = guardMediaUrl("https://cdn.api.mybsp.io/file", "https://api.mybsp.io");
    expect(sub.ok && sub.sendAuth).toBe(true);
    const other = guardMediaUrl("https://media.other.io/file", "https://api.mybsp.io");
    expect(other.ok).toBe(false);
  });

  it("يرفض DNS Rebinding عند حلّ النطاق إلى IP خاص/حلقي ويقبل IP عاماً", async () => {
    const privateRes = await assertResolvedMediaHostSafe(
      "https://lookaside.fbsbx.com/file",
      async () => [{ address: "127.0.0.1", family: 4 }],
    );
    expect(privateRes.ok).toBe(false);

    const mappedV6Res = await assertResolvedMediaHostSafe(
      "https://lookaside.fbsbx.com/file",
      async () => [{ address: "::ffff:169.254.169.254", family: 6 }],
    );
    expect(mappedV6Res.ok).toBe(false);

    const publicRes = await assertResolvedMediaHostSafe(
      "https://lookaside.fbsbx.com/file",
      async () => [{ address: "157.240.22.35", family: 4 }],
    );
    expect(publicRes.ok).toBe(true);
  });

  it("يقطع قراءة الاستجابة المتدفقة فور تجاوز الحد دون تحميلها كاملة في الذاكرة", async () => {
    let chunksPulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled > 20) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const res = new Response(stream);
    const result = await readBoundedResponseBuffer(res, 2048);
    expect(result.ok).toBe(false);
    expect(chunksPulled).toBeLessThanOrEqual(4);
  });
});
