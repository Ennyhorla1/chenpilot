import { randomUUID } from "crypto";
import { Repository } from "typeorm";
import { User } from "../Auth/user.entity";
import { Contact } from "../Contacts/contact.entity";
import { RefreshToken } from "../Auth/refreshToken.entity";
import { TransactionLifecycle } from "../transactions/TransactionLifecycle.entity";
import AppDataSource from "../config/Datasource";
import { memoryStore } from "../Agents/memory/memory";
import logger from "../config/logger";
import { auditLogService } from "../AuditLog/auditLog.service";
import { AuditAction, AuditSeverity } from "../AuditLog/auditLog.entity";
import { formatCsv } from "../Reporting/csvEscaper";
import { sha256Hex } from "../utils/canonicalJson";

export interface ExportScope {
  userId?: string;
  categories?: string[];
}

export interface ExportOptions {
  /**
   * Fixed "now" for exportDate, account age, and memory expiry filtering.
   * Pinning this makes repeated requests produce identical snapshots.
   */
  now?: Date;
}

export interface ExportJob {
  id: string;
  userId: string;
  status: "pending" | "processing" | "completed" | "failed";
  createdAt: string;
  completedAt?: string;
  data?: UserProfileExport;
  error?: string;
}

export class ExportOwnershipError extends Error {
  constructor(
    message: string,
    public readonly details: {
      exportId?: string;
      requestedUserId?: string;
      authenticatedUserId: string;
    }
  ) {
    super(message);
    this.name = "ExportOwnershipError";
  }
}

export interface ExportedTransactionHistory {
  id: string;
  correlationId: string | null;
  transactionHash?: string;
  userId: string;
  operationType: TransactionLifecycle["operationType"];
  state: TransactionLifecycle["state"];
  createdAt: string;
  updatedAt: string;
  finalityStatus: TransactionLifecycle["finalityStatus"];
  ledgerSequence: string | null;
  confirmationDepth: number;
  lastTransitionReason: string | null;
  payload?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
}

export interface UserProfileExport {
  exportMetadata: {
    exportDate: string;
    exportVersion: string;
    userId: string;
    /**
     * SHA-256 over the canonical serialization of the export. Identical for
     * repeated requests against unchanged data, so clients can verify that
     * two snapshots match.
     */
    snapshotHash?: string;
  };
  profile: {
    id: string;
    name: string;
    email?: string;
    address: string;
    tokenType: string;
    role: string;
    isDeployed: boolean;
    isFunded: boolean;
    isEmailVerified: boolean;
    createdAt: string;
    updatedAt: string;
  };
  contacts: Array<{
    id: string;
    name: string;
    address: string;
    tokenType: string;
    createdAt: string;
    updatedAt: string;
  }>;
  conversationHistory: {
    totalEntries: number;
    entries: string[];
  };
  transactionHistory: ExportedTransactionHistory[];
  sessions: Array<{
    id: string;
    createdAt: string;
    expiresAt: string;
    isRevoked: boolean;
    revokedReason?: string;
  }>;
  statistics: {
    totalContacts: number;
    totalSessions: number;
    totalConversationEntries: number;
    totalTransactionHistory: number;
    accountAge: string;
  };
}

export class DataExportService {
  private exportJobs = new Map<string, ExportJob>();

  private get userRepository(): Repository<User> {
    return AppDataSource.getRepository(User);
  }

  private get contactRepository(): Repository<Contact> {
    return AppDataSource.getRepository(Contact);
  }

  private get refreshTokenRepository(): Repository<RefreshToken> {
    return AppDataSource.getRepository(RefreshToken);
  }

  private get transactionLifecycleRepository(): Repository<TransactionLifecycle> {
    return AppDataSource.getRepository(TransactionLifecycle);
  }

  async exportUserData(
    userId: string,
    requestedScope?: ExportScope,
    options?: ExportOptions
  ): Promise<UserProfileExport> {
    const now = options?.now ?? new Date();
    if (requestedScope?.userId && requestedScope.userId !== userId) {
      logger.warn("Cross-user export scope access attempt denied", {
        authenticatedUserId: userId,
        requestedUserId: requestedScope.userId,
      });

      await auditLogService.log({
        userId,
        action: AuditAction.PERMISSION_DENIED,
        severity: AuditSeverity.WARNING,
        resource: "profile_export",
        metadata: {
          requestedUserId: requestedScope.userId,
          authenticatedUserId: userId,
          reason: "cross_user_export_scope_denied",
        },
      });

      throw new ExportOwnershipError(
        "Requested export scope must match the authenticated principal",
        {
          requestedUserId: requestedScope.userId,
          authenticatedUserId: userId,
        }
      );
    }

    logger.info("Starting user data export", { userId });

    try {
      const user = await this.userRepository.findOne({ where: { id: userId } });
      if (!user) {
        throw new Error("User not found");
      }

      const contacts = await this.getContactsByUserId(userId);
      const conversationHistory = this.getConversationHistory(userId, now);
      const transactionHistory = await this.getTransactionHistory(userId);
      const sessions = await this.getUserSessions(userId);

      const accountAge = this.calculateAccountAge(user.createdAt, now);

      const exportData: UserProfileExport = {
        exportMetadata: {
          exportDate: now.toISOString(),
          exportVersion: "1.0.0",
          userId: user.id,
        },
        profile: {
          id: user.id,
          name: user.name,
          email: user.email,
          address: user.address,
          tokenType: user.tokenType,
          role: user.role,
          isDeployed: user.isDeployed,
          isFunded: user.isFunded,
          isEmailVerified: user.isEmailVerified,
          createdAt: user.createdAt.toISOString(),
          updatedAt: user.updatedAt.toISOString(),
        },
        contacts: contacts.map((contact) => ({
          id: contact.id,
          name: contact.name,
          address: contact.address,
          tokenType: contact.tokenType,
          createdAt: contact.createdAt.toISOString(),
          updatedAt: contact.updatedAt.toISOString(),
        })),
        conversationHistory: {
          totalEntries: conversationHistory.length,
          entries: conversationHistory,
        },
        transactionHistory: transactionHistory.map((record) =>
          this.mapTransactionHistory(record)
        ),
        sessions: sessions.map((session) => ({
          id: session.id,
          createdAt: session.createdAt.toISOString(),
          expiresAt: session.expiresAt.toISOString(),
          isRevoked: session.isRevoked,
          revokedReason: session.revokedReason,
        })),
        statistics: {
          totalContacts: contacts.length,
          totalSessions: sessions.length,
          totalConversationEntries: conversationHistory.length,
          totalTransactionHistory: transactionHistory.length,
          accountAge,
        },
      };

      logger.info("User data export completed successfully", {
        userId,
        contactsCount: contacts.length,
        conversationEntriesCount: conversationHistory.length,
        sessionsCount: sessions.length,
      });

      await auditLogService.log({
        userId,
        action: AuditAction.DATA_EXPORT,
        severity: AuditSeverity.INFO,
        resource: "profile_export",
        metadata: {
          exportVersion: exportData.exportMetadata.exportVersion,
          dataCategories: {
            profile: true,
            contacts: contacts.length > 0,
            conversationHistory: conversationHistory.length > 0,
            transactionHistory: transactionHistory.length > 0,
            sessions: sessions.length > 0,
          },
          counts: {
            contacts: contacts.length,
            conversationEntries: conversationHistory.length,
            transactionHistory: transactionHistory.length,
            sessions: sessions.length,
          },
        },
      });

      exportData.exportMetadata.snapshotHash = sha256Hex(exportData);

      return exportData;
    } catch (error) {
      logger.error("Failed to export user data", { userId, error });
      throw error;
    }
  }

  private async getContactsByUserId(userId: string): Promise<Contact[]> {
    return this.contactRepository.find({
      where: { userId },
      order: { createdAt: "DESC", id: "DESC" },
    });
  }

  private getConversationHistory(userId: string, now: Date): string[] {
    return memoryStore.get(userId, now.getTime());
  }

  private async getUserSessions(userId: string): Promise<RefreshToken[]> {
    return this.refreshTokenRepository.find({
      where: { userId },
      order: { createdAt: "DESC", id: "DESC" },
    });
  }

  private async getTransactionHistory(
    userId: string
  ): Promise<TransactionLifecycle[]> {
    return this.transactionLifecycleRepository.find({
      where: { userId },
      order: { createdAt: "DESC", id: "DESC" },
    });
  }

  private mapTransactionHistory(
    record: TransactionLifecycle
  ): ExportedTransactionHistory {
    const payload = this.preserveCanonicalAmounts(record.payload);
    const metadata = this.preserveCanonicalAmounts(record.metadata);

    return {
      id: record.id,
      correlationId: record.correlationId ?? null,
      transactionHash: this.extractTransactionHash(record, payload, metadata),
      userId: record.userId,
      operationType: record.operationType,
      state: record.state,
      createdAt: this.toExportTimestamp(record.createdAt),
      updatedAt: this.toExportTimestamp(record.updatedAt),
      finalityStatus: record.finalityStatus,
      ledgerSequence:
        record.ledgerSequence == null ? null : String(record.ledgerSequence),
      confirmationDepth: record.confirmationDepth ?? 0,
      lastTransitionReason: record.lastTransitionReason ?? null,
      payload,
      metadata,
    };
  }

  private preserveCanonicalAmounts<T>(value: T): T {
    if (Array.isArray(value)) {
      return value.map((item) => this.preserveCanonicalAmounts(item)) as T;
    }

    if (!value || typeof value !== "object") {
      return value;
    }

    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => {
        if (!this.isCanonicalAmountField(key)) {
          return [key, this.preserveCanonicalAmounts(entry)];
        }

        const canonical = this.canonicalizeAmountValue(entry);
        return [
          key,
          canonical === entry
            ? this.preserveCanonicalAmounts(entry)
            : canonical,
        ];
      })
    ) as T;
  }

  private isCanonicalAmountField(key: string): boolean {
    const normalized = key.toLowerCase();
    return normalized.includes("amount") || normalized === "estimatedoutput";
  }

  private canonicalizeAmountValue(value: unknown): unknown {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value.toFixed(7);
    }
    return value;
  }

  private extractTransactionHash(
    record: TransactionLifecycle,
    payload: Record<string, unknown> | null | undefined,
    metadata: Record<string, unknown> | null | undefined
  ): string | undefined {
    const candidates = [metadata?.txHash, payload?.txHash];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate;
      }
    }

    const correlationId = record.correlationId?.trim();
    if (correlationId && /^[0-9a-f]{64}$/i.test(correlationId)) {
      return correlationId;
    }

    return undefined;
  }

  private toExportTimestamp(value: Date | string): string {
    return value instanceof Date
      ? value.toISOString()
      : new Date(value).toISOString();
  }

  private calculateAccountAge(createdAt: Date, now: Date): string {
    const diffMs = now.getTime() - createdAt.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays === 0) {
      return "Less than 1 day";
    } else if (diffDays === 1) {
      return "1 day";
    } else if (diffDays < 30) {
      return `${diffDays} days`;
    } else if (diffDays < 365) {
      const months = Math.floor(diffDays / 30);
      return months === 1 ? "1 month" : `${months} months`;
    } else {
      const years = Math.floor(diffDays / 365);
      const remainingMonths = Math.floor((diffDays % 365) / 30);
      if (remainingMonths === 0) {
        return years === 1 ? "1 year" : `${years} years`;
      }
      return `${years} year${years > 1 ? "s" : ""} and ${remainingMonths} month${remainingMonths > 1 ? "s" : ""}`;
    }
  }

  async exportUserDataAsJSON(
    userId: string,
    options?: ExportOptions
  ): Promise<string> {
    const exportData = await this.exportUserData(userId, undefined, options);
    return JSON.stringify(exportData, null, 2);
  }

  async exportUserDataAsBuffer(
    userId: string,
    options?: ExportOptions
  ): Promise<Buffer> {
    const jsonString = await this.exportUserDataAsJSON(userId, options);
    return Buffer.from(jsonString, "utf-8");
  }

  async exportUserDataAsCsv(userId: string): Promise<string> {
    const exportData = await this.exportUserData(userId);
    const headers = ["Category", "Field", "Value", "Timestamp", "Notes"];
    const rows: unknown[][] = [
      ["Profile", "ID", exportData.profile.id, exportData.profile.createdAt, ""],
      ["Profile", "Name", exportData.profile.name, exportData.profile.updatedAt, ""],
      ["Profile", "Address", exportData.profile.address, "", ""],
      ["Profile", "Email", exportData.profile.email || "", "", ""],
      ["Profile", "Role", exportData.profile.role, "", ""],
      ["Profile", "TokenType", exportData.profile.tokenType, "", ""],
    ];
    for (const contact of exportData.contacts) {
      rows.push(["Contact", contact.name, contact.address, contact.createdAt, contact.nickname || ""]);
    }
    return formatCsv(headers, rows);
  }

  async exportUserDataAsCsvBuffer(userId: string): Promise<Buffer> {
    const csvString = await this.exportUserDataAsCsv(userId);
    return Buffer.from(csvString, "utf-8");
  }

  async requestAsyncExport(
    userId: string,
    requestedScope?: ExportScope,
    options?: ExportOptions
  ): Promise<ExportJob> {
    if (requestedScope?.userId && requestedScope.userId !== userId) {
      logger.warn("Cross-user async export scope attempt denied", {
        authenticatedUserId: userId,
        requestedUserId: requestedScope.userId,
      });

      await auditLogService.log({
        userId,
        action: AuditAction.PERMISSION_DENIED,
        severity: AuditSeverity.WARNING,
        resource: "profile_export/async_request",
        metadata: {
          requestedUserId: requestedScope.userId,
          authenticatedUserId: userId,
          reason: "cross_user_export_scope_denied",
        },
      });

      throw new ExportOwnershipError(
        "Requested export scope must match the authenticated principal",
        {
          requestedUserId: requestedScope.userId,
          authenticatedUserId: userId,
        }
      );
    }

    const exportId = randomUUID();
    const exportData = await this.exportUserData(userId, undefined, options);

    const job: ExportJob = {
      id: exportId,
      userId,
      status: "completed",
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      data: exportData,
    };

    this.exportJobs.set(exportId, job);
    return job;
  }

  async getExportJob(
    exportId: string,
    principalUserId?: string
  ): Promise<ExportJob | null> {
    const job = this.exportJobs.get(exportId) || null;
    if (!job) {
      return null;
    }

    if (principalUserId && job.userId !== principalUserId) {
      logger.warn("Cross-user export ID retrieval attempt denied", {
        exportId,
        exportOwnerId: job.userId,
        authenticatedUserId: principalUserId,
      });

      await auditLogService.log({
        userId: principalUserId,
        action: AuditAction.PERMISSION_DENIED,
        severity: AuditSeverity.WARNING,
        resource: `export_job/${exportId}`,
        metadata: {
          exportId,
          exportOwnerId: job.userId,
          authenticatedUserId: principalUserId,
          reason: "cross_user_export_id_access_denied",
        },
      });

      throw new ExportOwnershipError(
        "Access denied: You do not own this export",
        {
          exportId,
          requestedUserId: job.userId,
          authenticatedUserId: principalUserId,
        }
      );
    }

    return job;
  }

  async getExportData(
    exportId: string,
    principalUserId: string
  ): Promise<UserProfileExport> {
    const job = await this.getExportJob(exportId, principalUserId);
    if (!job) {
      throw new Error("Export not found");
    }
    if (!job.data) {
      throw new Error("Export data is not ready");
    }
    return job.data;
  }

  async getExportBuffer(
    exportId: string,
    principalUserId: string
  ): Promise<Buffer> {
    const data = await this.getExportData(exportId, principalUserId);
    return Buffer.from(JSON.stringify(data, null, 2), "utf-8");
  }

  clearUserExports(userId: string): void {
    for (const [id, job] of this.exportJobs.entries()) {
      if (job.userId === userId) {
        this.exportJobs.delete(id);
      }
    }
  }

  /**
   * Remove export jobs whose completion (or, for a job that never finished,
   * creation) is older than `maxAgeMs` (#1275). Generated exports are not
   * meant to live forever in the in-memory job store — see
   * `docs/EXPORT_RETENTION.md` for the retention window this is expected to
   * be called with and who is responsible for calling it on a schedule.
   *
   * A `pending`/`processing` job is only purged by its `createdAt` age, since
   * it has no `completedAt` yet; this intentionally also reaps jobs stuck
   * mid-flight well past any reasonable processing time, rather than letting
   * a crashed job linger in the store forever.
   *
   * Returns the ids of every job removed, for logging/auditing by the caller.
   */
  purgeExpiredExports(maxAgeMs: number, now: Date = new Date()): string[] {
    const purged: string[] = [];
    const nowMs = now.getTime();

    for (const [id, job] of this.exportJobs.entries()) {
      const referenceTimestamp = job.completedAt ?? job.createdAt;
      const referenceMs = Date.parse(referenceTimestamp);
      if (Number.isNaN(referenceMs)) {
        // A job with an unparseable timestamp cannot have its age judged;
        // leave it rather than guessing, same philosophy as the auth-tree
        // guards elsewhere in this codebase that skip what they cannot read.
        continue;
      }
      if (nowMs - referenceMs > maxAgeMs) {
        this.exportJobs.delete(id);
        purged.push(id);
      }
    }

    return purged;
  }
}
