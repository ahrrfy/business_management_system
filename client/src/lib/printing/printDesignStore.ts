import {
  defaultPrintDesignConfig,
  enforcePrintDesignLocks,
  resolvePrintDesignConfig,
  type PrintDesignConfig,
} from "@shared/printDesignConfig";

const STORAGE_KEY = "alarabiya_print_design_config_v1";
const SYNC_CHANNEL_NAME = "alarabiya_print_design_sync";

let activeDesign: PrintDesignConfig = loadFromStorage();
const listeners = new Set<(config: PrintDesignConfig) => void>();

function loadFromStorage(): PrintDesignConfig {
  if (typeof window === "undefined") return defaultPrintDesignConfig();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultPrintDesignConfig();
    return resolvePrintDesignConfig(JSON.parse(raw));
  } catch {
    return defaultPrintDesignConfig();
  }
}

let channel: BroadcastChannel | null = null;
if (typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
  try {
    channel = new BroadcastChannel(SYNC_CHANNEL_NAME);
    channel.onmessage = (event) => {
      if (event.data && typeof event.data === "object" && "config" in event.data) {
        const incoming = resolvePrintDesignConfig(event.data.config);
        if (activeDesign.version > 1 && incoming.version < activeDesign.version) {
          return;
        }
        activeDesign = incoming;
        try {
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(activeDesign));
        } catch {
          // ignore quota error
        }
        listeners.forEach((fn) => fn(activeDesign));
      }
    };
  } catch {
    // ignore BroadcastChannel unsupported environments
  }
}

/** قراءة متزامنة فورية لتصميم الطباعة النشط (تعمل أوفلاين وبدون تأخير أثناء الطباعة). */
export function getActivePrintDesign(): PrintDesignConfig {
  return activeDesign;
}

/** تشغيل دالة رسم معاينة مؤقتة بتصميم المسودة في الذاكرة دون حفظ في localStorage أو بثّ أو إبقاء التغيير. */
export function withTemporaryPrintDesign<T>(
  draft: PrintDesignConfig,
  render: () => T,
): T {
  const prev = activeDesign;
  activeDesign = enforcePrintDesignLocks(resolvePrintDesignConfig(draft));
  try {
    return render();
  } finally {
    activeDesign = prev;
  }
}

/** تحديث التصميم النشط محلياً وبثّه لكل نوافذ الكاشير والنظام فوراً. */
export function setActivePrintDesign(
  config: PrintDesignConfig,
  options?: { broadcast?: boolean; silent?: boolean },
): PrintDesignConfig {
  const locked = enforcePrintDesignLocks(resolvePrintDesignConfig(config));
  activeDesign = locked;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(locked));
    } catch {
      // ignore
    }
  }
  if (options?.broadcast !== false && channel) {
    try {
      channel.postMessage({ config: locked });
    } catch {
      // ignore
    }
  }
  if (!options?.silent) {
    listeners.forEach((fn) => fn(locked));
  }
  return locked;
}

export function subscribePrintDesign(listener: (config: PrintDesignConfig) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
