import logger from "../../config/logger";

export interface BackfillOptions {
  startLedger: number;
  endLedger: number;
  batchSize?: number;
  rateLimitMs?: number;
  onProgress?: (progress: { currentLedger: number; endLedger: number; percentComplete: number }) => void;
}

export interface BackfillResult {
  success: boolean;
  processedLedgers: number;
  failedLedgers: number[];
  error?: string;
}

export class LedgerBackfillService {
  constructor(private fetchLedgerEventsFn: (ledgerSeq: number) => Promise<unknown[]>) {}

  async backfill(options: BackfillOptions): Promise<BackfillResult> {
    const { startLedger, endLedger, batchSize = 100, rateLimitMs = 50, onProgress } = options;

    if (startLedger > endLedger) {
      throw new Error("startLedger cannot be greater than endLedger");
    }

    let processedLedgers = 0;
    const failedLedgers: number[] = [];
    const totalLedgers = endLedger - startLedger + 1;

    for (let current = startLedger; current <= endLedger; current++) {
      try {
        await this.fetchLedgerEventsFn(current);
        processedLedgers++;

        if (onProgress) {
          const percentComplete = Number(((processedLedgers / totalLedgers) * 100).toFixed(2));
          onProgress({
            currentLedger: current,
            endLedger,
            percentComplete,
          });
        }

        if (rateLimitMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, rateLimitMs));
        }
      } catch (err) {
        logger.error(`Failed to backfill ledger ${current}:`, err);
        failedLedgers.push(current);
      }

      if ((current - startLedger + 1) % batchSize === 0) {
        logger.info(`Backfill progress: processed up to ledger ${current} of ${endLedger}`);
      }
    }

    return {
      success: failedLedgers.length === 0,
      processedLedgers,
      failedLedgers,
    };
  }
}
