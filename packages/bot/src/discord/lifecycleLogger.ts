/**
 * Structured Discord client lifecycle logging (#1300)
 *
 * Emits structured ready/disconnect/reconnect/shutdown events with a
 * correlation-safe bot identifier so startup and reconnect state can be
 * distinguished operationally. Fields deliberately exclude the bot token,
 * message content, and any user secrets -- only identifiers and counters.
 */

export type LifecycleEventType = 'ready' | 'disconnect' | 'reconnect' | 'shutdown';

export interface LifecycleLogFields {
  event: LifecycleEventType;
  /** A stable, non-secret identifier for correlating this bot's own events (its application/client id). */
  botId: string;
  timestamp: string;
  [key: string]: unknown;
}

export interface LifecycleLogger {
  logReady(botId: string, details?: { guildCount?: number }): void;
  logDisconnect(botId: string, details?: { code?: number; reason?: string }): void;
  logReconnect(botId: string, details?: { attempt?: number }): void;
  logShutdown(botId: string, details?: { reason?: string }): void;
}

/** Fields that must never appear in a lifecycle log, however they're supplied. */
const FORBIDDEN_DETAIL_KEYS = new Set(['token', 'content', 'password', 'secret']);

function sanitizeDetails(details: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!details) return {};
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (FORBIDDEN_DETAIL_KEYS.has(key.toLowerCase())) continue;
    clean[key] = value;
  }
  return clean;
}

function emit(
  event: LifecycleEventType,
  botId: string,
  details: Record<string, unknown> | undefined,
  sink: (fields: LifecycleLogFields) => void
): void {
  sink({
    event,
    botId,
    timestamp: new Date().toISOString(),
    ...sanitizeDetails(details),
  });
}

/**
 * Default logger: writes one structured JSON line per event via console.log.
 * Pass a custom `sink` (e.g. to forward to a log pipeline) to override.
 */
export function createLifecycleLogger(
  sink: (fields: LifecycleLogFields) => void = (fields) => console.log(JSON.stringify(fields))
): LifecycleLogger {
  return {
    logReady(botId, details) {
      emit('ready', botId, details, sink);
    },
    logDisconnect(botId, details) {
      emit('disconnect', botId, details, sink);
    },
    logReconnect(botId, details) {
      emit('reconnect', botId, details, sink);
    },
    logShutdown(botId, details) {
      emit('shutdown', botId, details, sink);
    },
  };
}
