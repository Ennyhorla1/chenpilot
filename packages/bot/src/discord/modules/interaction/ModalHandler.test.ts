import { describe, expect, it, jest } from '@jest/globals';
import { ModalHandler } from './ModalHandler';
import type { DiscordInteraction } from './types';

function makeInteraction(): DiscordInteraction {
  return {
    type: 'modal',
    id: 'interaction-1',
    userId: 'user-1',
    channelId: 'channel-1',
    data: undefined,
    metadata: { timestamp: Date.now() },
  };
}

describe('ModalHandler (#1298)', () => {
  it('returns an error for a submission missing customId', async () => {
    const handler = new ModalHandler();
    const result = await handler.handleModal(makeInteraction(), {
      customId: '',
      values: {},
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('INVALID_INTERACTION');
  });

  it('returns an ephemeral error for an unknown modal customId', async () => {
    const handler = new ModalHandler();
    const result = await handler.handleModal(makeInteraction(), {
      customId: 'unregistered-modal',
      values: {},
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('INVALID_INTERACTION');
    expect(result.error?.userMessage).toBeDefined();
  });

  it('returns an error for an expired modal registration', async () => {
    let now = 0;
    const handler = new ModalHandler();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    handler.registerModal(
      'feedback-modal',
      { fields: [{ customId: 'comment', required: true }], ttlMs: 1000 },
      async () => ({ success: true })
    );

    now = 2000;
    const result = await handler.handleModal(makeInteraction(), {
      customId: 'feedback-modal',
      values: { comment: 'hi' },
    });

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('expired');
    jest.restoreAllMocks();
  });

  it('rejects a submission missing a required field', async () => {
    const handler = new ModalHandler();
    handler.registerModal(
      'feedback-modal',
      { fields: [{ customId: 'comment', required: true }] },
      async () => ({ success: true })
    );

    const result = await handler.handleModal(makeInteraction(), {
      customId: 'feedback-modal',
      values: {},
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('VALIDATION_ERROR');
    expect(result.error?.message).toContain('comment');
  });

  it('rejects a field over its maximum length', async () => {
    const handler = new ModalHandler();
    handler.registerModal(
      'feedback-modal',
      { fields: [{ customId: 'comment', maxLength: 5 }] },
      async () => ({ success: true })
    );

    const result = await handler.handleModal(makeInteraction(), {
      customId: 'feedback-modal',
      values: { comment: 'way too long' },
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('VALIDATION_ERROR');
  });

  it('rejects an unexpected field not declared in the spec', async () => {
    const handler = new ModalHandler();
    handler.registerModal(
      'feedback-modal',
      { fields: [{ customId: 'comment' }] },
      async () => ({ success: true })
    );

    const result = await handler.handleModal(makeInteraction(), {
      customId: 'feedback-modal',
      values: { comment: 'ok', extra: 'not declared' },
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('VALIDATION_ERROR');
    expect(result.error?.message).toContain('extra');
  });

  it('dispatches a valid submission to the registered workflow handler', async () => {
    const handler = new ModalHandler();
    const callback = jest.fn(async (_interaction, fields) => ({
      success: true,
      data: fields,
    }));
    handler.registerModal(
      'feedback-modal',
      { fields: [{ customId: 'comment', required: true }] },
      callback as never
    );

    const result = await handler.handleModal(makeInteraction(), {
      customId: 'feedback-modal',
      values: { comment: 'great bot' },
    });

    expect(result.success).toBe(true);
    expect(callback).toHaveBeenCalledWith(
      expect.anything(),
      { comment: 'great bot' }
    );
  });

  it('returns a recoverable error when the workflow handler throws', async () => {
    const handler = new ModalHandler();
    handler.registerModal(
      'feedback-modal',
      { fields: [] },
      async () => {
        throw new Error('backend down');
      }
    );

    const result = await handler.handleModal(makeInteraction(), {
      customId: 'feedback-modal',
      values: {},
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('BACKEND_ERROR');
    expect(result.error?.recoverable).toBe(true);
  });

  it('unregisterModal removes a previously registered handler', async () => {
    const handler = new ModalHandler();
    handler.registerModal('feedback-modal', { fields: [] }, async () => ({ success: true }));
    handler.unregisterModal('feedback-modal');

    const result = await handler.handleModal(makeInteraction(), {
      customId: 'feedback-modal',
      values: {},
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('INVALID_INTERACTION');
  });
});
