import { LedgerBackfillService } from "../ledgerBackfillService";

describe("LedgerBackfillService", () => {
  it("should successfully backfill a range of ledgers with rate limiting and progress reporting", async () => {
    const mockFetcher = jest.fn().mockResolvedValue([{ id: "event-1" }]);
    const progressReports: any[] = [];

    const service = new LedgerBackfillService(mockFetcher);

    const result = await service.backfill({
      startLedger: 100,
      endLedger: 105,
      batchSize: 2,
      rateLimitMs: 10,
      onProgress: (p) => progressReports.push(p),
    });

    expect(result.success).toBe(true);
    expect(result.processedLedgers).toBe(6);
    expect(result.failedLedgers).toHaveLength(0);
    expect(mockFetcher).toHaveBeenCalledTimes(6);
    expect(progressReports).toHaveLength(6);
    expect(progressReports[5].percentComplete).toBe(100);
  });

  it("should handle and collect failed ledgers without stopping the entire backfill", async () => {
    const mockFetcher = jest.fn().implementation((seq) => {
      if (seq === 102) {
        return Promise.reject(new Error("Network error"));
      }
      return Promise.resolve([]);
    });

    const service = new LedgerBackfillService(mockFetcher);

    const result = await service.backfill({
      startLedger: 100,
      endLedger: 104,
      rateLimitMs: 0,
    });

    expect(result.success).toBe(false);
    expect(result.processedLedgers).toBe(4);
    expect(result.failedLedgers).toEqual([102]);
  });

  it("should throw an error if startLedger exceeds endLedger", async () => {
    const service = new LedgerBackfillService(async () => []);

    await expect(
      service.backfill({
        startLedger: 200,
        endLedger: 100,
      })
    ).rejects.toThrow("startLedger cannot be greater than endLedger");
  });
});
