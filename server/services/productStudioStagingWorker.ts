import cron, { type ScheduledTask } from "node-cron";
import { logger } from "../logger";
import { isImageStoreOperational } from "../lib/imageStore";
import { isBackgroundOperationActive, runBackgroundJob } from "../lib/backgroundJobRunner";
import {
  cleanupStudioStaging,
  sweepLegacyStudioOriginalsSystem,
  type SweepLegacyStudioOriginalsOptions,
} from "./productStudioService";

/**
 * حجم المسح لكل دورة. رُفع من ٢٥ وصارت الدورة ساعيةً لا كل ٦ ساعات، لأنّ الكنس أُخرج
 * من مسار طلب الإرسال (كان يُستدعى بعد كل إرسال ناجح) فلم يعد له رافدٌ آخر — و٢٥ كل
 * ٦ ساعات = ١٠٠ كائنٍ يومياً، لا تُفرّغ متراكماً حقيقياً أبداً.
 */
function boundedEnvInt(name: string, fallback: number, minimum: number, maximum: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= minimum && value <= maximum ? value : fallback;
}

const SWEEP_BATCH = boundedEnvInt("PRODUCT_STUDIO_STAGING_SWEEP_BATCH", 100, 1, 500);

/** دورة صغيرة محدودة لكل شركة؛ الدورات اللاحقة تواصل التفريغ بلا ضغط مفاجئ على R2 أو MySQL. */
export async function sweepProductStudioStagingOnce(
  options: SweepLegacyStudioOriginalsOptions = {},
): Promise<number> {
  if (!isImageStoreOperational()) {
    logger.warn("productStudio.staging.disabled: R2 image store is not configured");
    return 0;
  }
  if (!isBackgroundOperationActive("product_studio_staging")) {
    const runs = await runBackgroundJob("product_studio_staging", () =>
      sweepProductStudioStagingOnce(options),
    );
    return runs.reduce((sum, removed) => sum + removed, 0);
  }
  let purgedOriginals = 0;
  try {
    const purgeSummary = await sweepLegacyStudioOriginalsSystem(SWEEP_BATCH, options);
    purgedOriginals = purgeSummary.deletedFromR2;
    if (
      purgeSummary.deletedFromR2 > 0 ||
      purgeSummary.detachedImageRefs > 0 ||
      purgeSummary.detachedJobRefs > 0
    ) {
      logger.info(purgeSummary, "productStudio.staging.legacy_originals_swept");
    }
  } catch (error) {
    logger.warn({ err: error }, "productStudio.staging.legacy_originals_sweep_failed");
  }
  const stagedRemoved = await cleanupStudioStaging(SWEEP_BATCH, options);
  return stagedRemoved + purgedOriginals;
}

let task: ScheduledTask | null = null;
let running = false;

export function startProductStudioStagingWorker(): void {
  if (process.env.NODE_ENV === "test") return;
  task?.stop();
  const executeSweep = async (errEvent: string) => {
    if (running) return;
    running = true;
    try {
      const removed = await sweepProductStudioStagingOnce();
      if (removed > 0) logger.info({ removed }, "productStudio.staging.swept");
    } catch (error) {
      logger.warn({ err: error }, errEvent);
    } finally {
      running = false;
    }
  };
  void executeSweep("productStudio.staging.startup_sweep_failed");
  task = cron.schedule("17 * * * *", () => {
    void executeSweep("productStudio.staging.sweep_failed");
  }, { timezone: "UTC" });
}

export function stopProductStudioStagingWorker(): void {
  task?.stop();
  task = null;
}
