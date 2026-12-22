import { describe, expect, it, jest } from '@jest/globals';
import { createLifecycleLogger, LifecycleLogFields } from './lifecycleLogger';

describe('createLifecycleLogger (#1300)', () => {
  it('logs a ready event with the bot id and extra details', () => {
    const sink = jest.fn<(fields: LifecycleLogFields) => void>();
    const logger = createLifecycleLogger(sink);

    logger.logReady('bot-123', { guildCount: 5 });

    expect(sink).toHaveBeenCalledTimes(1);
    const fields = sink.mock.calls[0][0];
    expect(fields.event).toBe('ready');
    expect(fields.botId).toBe('bot-123');
    expect(fields.guildCount).toBe(5);
    expect(typeof fields.timestamp).toBe('string');
  });

  it('logs disconnect, reconnect, and shutdown events distinctly', () => {
    const sink = jest.fn<(fields: LifecycleLogFields) => void>();
    const logger = createLifecycleLogger(sink);

    logger.logDisconnect('bot-123', { code: 1006, reason: 'abnormal closure' });
    logger.logReconnect('bot-123', { attempt: 2 });
    logger.logShutdown('bot-123', { reason: 'SIGTERM' });

    const events = sink.mock.calls.map((call) => call[0].event);
    expect(events).toEqual(['disconnect', 'reconnect', 'shutdown']);
    expect(sink.mock.calls[0][0].code).toBe(1006);
    expect(sink.mock.calls[1][0].attempt).toBe(2);
    expect(sink.mock.calls[2][0].reason).toBe('SIGTERM');
  });

  it('never includes a token, content, password, or secret field even if supplied', () => {
    const sink = jest.fn<(fields: LifecycleLogFields) => void>();
    const logger = createLifecycleLogger(sink);

    logger.logShutdown('bot-123', {
      reason: 'restart',
      token: 'super-secret-token',
      content: 'a user message',
      password: 'hunter2',
      secret: 'shh',
    } as never);

    const fields = sink.mock.calls[0][0];
    expect(fields.token).toBeUndefined();
    expect(fields.content).toBeUndefined();
    expect(fields.password).toBeUndefined();
    expect(fields.secret).toBeUndefined();
    expect(fields.reason).toBe('restart');
  });

  it('defaults to logging one JSON line via console.log', () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const logger = createLifecycleLogger();

    logger.logReady('bot-123');

    expect(consoleSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(consoleSpy.mock.calls[0][0] as string);
    expect(logged.event).toBe('ready');
    expect(logged.botId).toBe('bot-123');

    consoleSpy.mockRestore();
  });
});
