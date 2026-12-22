import { describe, expect, it, jest } from '@jest/globals';
import { SelectHandler } from './SelectHandler';
import type { DiscordInteraction } from './types';

function makeInteraction(): DiscordInteraction {
  return {
    type: 'select',
    id: 'interaction-1',
    userId: 'user-1',
    channelId: 'channel-1',
    data: undefined,
    metadata: { timestamp: Date.now() },
  };
}

describe('SelectHandler (#1299)', () => {
  it('rejects a payload with no customId', async () => {
    const handler = new SelectHandler();
    const result = await handler.handleSelect(makeInteraction(), { values: ['a'] });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('INVALID_INTERACTION');
  });

  it('does not trust a non-string customId in the raw payload', async () => {
    const handler = new SelectHandler();
    const result = await handler.handleSelect(makeInteraction(), {
      customId: 123 as unknown as string,
      values: ['a'],
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('INVALID_INTERACTION');
  });

  it('returns an error for an unregistered customId (stale component)', async () => {
    const handler = new SelectHandler();
    const result = await handler.handleSelect(makeInteraction(), {
      customId: 'unregistered-menu',
      values: ['a'],
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('INVALID_INTERACTION');
    expect(result.error?.userMessage).toBeDefined();
  });

  it('rejects an empty selection', async () => {
    const handler = new SelectHandler();
    handler.registerSelect('asset-menu', async () => ({ success: true }));

    const result = await handler.handleSelect(makeInteraction(), {
      customId: 'asset-menu',
      values: [],
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('VALIDATION_ERROR');
  });

  it('filters out non-string values from an untrusted raw payload', async () => {
    const handler = new SelectHandler();
    const callback = jest.fn(async (_interaction, selection) => ({
      success: true,
      data: selection,
    }));
    handler.registerSelect('asset-menu', callback as never);

    const result = await handler.handleSelect(makeInteraction(), {
      customId: 'asset-menu',
      values: ['XLM', 42, null, 'USD'],
    });

    expect(result.success).toBe(true);
    expect(callback).toHaveBeenCalledWith(
      expect.anything(),
      { customId: 'asset-menu', values: ['XLM', 'USD'] }
    );
  });

  it('dispatches a valid selection to the registered handler', async () => {
    const handler = new SelectHandler();
    handler.registerSelect('asset-menu', async (_interaction, selection) => ({
      success: true,
      data: selection.values,
    }));

    const result = await handler.handleSelect(makeInteraction(), {
      customId: 'asset-menu',
      values: ['XLM'],
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual(['XLM']);
  });

  it('returns a recoverable error when the handler fails', async () => {
    const handler = new SelectHandler();
    handler.registerSelect('asset-menu', async () => {
      throw new Error('backend down');
    });

    const result = await handler.handleSelect(makeInteraction(), {
      customId: 'asset-menu',
      values: ['XLM'],
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('BACKEND_ERROR');
    expect(result.error?.recoverable).toBe(true);
  });

  it('unregisterSelect removes a previously registered handler', async () => {
    const handler = new SelectHandler();
    handler.registerSelect('asset-menu', async () => ({ success: true }));
    handler.unregisterSelect('asset-menu');

    const result = await handler.handleSelect(makeInteraction(), {
      customId: 'asset-menu',
      values: ['XLM'],
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('INVALID_INTERACTION');
  });
});
