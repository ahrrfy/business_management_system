/**
 * FsImageStore — سائق نظام-ملفات لـImageStore، **للتطوير/الجلسة حصراً** (لا قرص VPS مشترك).
 * كتابة ذرّية (ملفّ مؤقّت ثم rename) + متعادِلة (كائن موجود ⇒ لا كتابة فوقية) + حصانة path-traversal.
 */
import { randomUUID } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { ImageStoreClientAbortError } from "./resilience";
import type { ImageStore, ImageStoreReadOptions, ObjectHead, PutResult } from "./types";

export class FsImageStore implements ImageStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  private full(key: string): string {
    const resolved = path.resolve(this.root, key);
    // المفاتيح معنونة-بالمحتوى فلا تحمل «..» عادةً — نحصّن مع ذلك ضدّ الخروج من الجذر.
    if (resolved !== this.root && !resolved.startsWith(this.root + path.sep)) {
      throw new Error(`FsImageStore: مفتاح خارج الجذر مرفوض: ${key}`);
    }
    return resolved;
  }

  async put(key: string, body: Buffer, _contentType: string): Promise<PutResult> {
    const full = this.full(key);
    const existing = await this.head(key);
    if (existing.exists) return { key, bytes: existing.bytes ?? body.length, existed: true };
    await fs.mkdir(path.dirname(full), { recursive: true });
    const tmp = `${full}.tmp-${randomUUID()}`;
    try {
      await fs.writeFile(tmp, body);
      try {
        await fs.rename(tmp, full); // ذرّيّ داخل نفس نظام الملفات
      } catch (error) {
        // Windows can reject rename when another put has just published this key.
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "EEXIST") {
          const published = await fs.readFile(full).catch(() => null);
          if (published?.equals(body)) return { key, bytes: body.length, existed: true };
        }
        throw error;
      }
      return { key, bytes: body.length, existed: false };
    } finally {
      await fs.rm(tmp, { force: true }).catch(error => {
        // Cleanup must not replace the publication result or its original error.
        process.emitWarning(`FsImageStore: temporary file cleanup failed: ${tmp}: ${String(error)}`, {
          code: "IMAGE_STORE_TEMP_CLEANUP_FAILED",
        });
      });
    }
  }

  async head(key: string): Promise<ObjectHead> {
    try {
      const st = await fs.stat(this.full(key));
      return { exists: true, bytes: st.size };
    } catch {
      return { exists: false };
    }
  }

  async getStream(key: string, options: ImageStoreReadOptions = {}): Promise<Readable | null> {
    if (options.signal?.aborted) throw new ImageStoreClientAbortError();
    if (!(await this.head(key)).exists) return null;
    if (options.signal?.aborted) throw new ImageStoreClientAbortError();
    return createReadStream(this.full(key));
  }

  async getBuffer(key: string, expectedBytes: number, options: ImageStoreReadOptions = {}): Promise<Buffer | null> {
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > 25 * 1024 * 1024) {
      throw new Error("FsImageStore: حد القراءة غير صالح.");
    }
    if (options.signal?.aborted) throw new ImageStoreClientAbortError();
    try {
      const full = this.full(key);
      const stat = await fs.stat(full);
      if (stat.size !== expectedBytes) throw new Error("FsImageStore: حجم الكائن لا يطابق metadata المعتمدة.");
      const body = await fs.readFile(full);
      if (options.signal?.aborted) throw new ImageStoreClientAbortError();
      if (body.length !== expectedBytes) throw new Error("FsImageStore: حجم الكائن لا يطابق metadata المعتمدة.");
      return body;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await fs.unlink(this.full(key));
    } catch {
      /* غياب الكائن ليس خطأً (حذف متعادِل) */
    }
  }

  async deleteIfUnlocked(key: string): Promise<"DELETED" | "LOCKED_OR_DENIED"> {
    await this.delete(key);
    return "DELETED";
  }
}
