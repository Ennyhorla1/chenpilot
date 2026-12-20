import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { DiscordAdapter } from '../../packages/bot/src/discord/DiscordAdapter';
import { ChannelType } from 'discord.js';

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface MockInteractionOptions {
  commandName?: string;
  userId?: string;
  guildId?: string | null;
  hasEphemeralReply?: boolean;
  hasUserSend?: boolean;
  hasChannelSend?: boolean;
  channelType?: ChannelType;
}

function createMockCommandInteraction(opts: MockInteractionOptions = {}) {
  const {
    commandName = 'balance',
    userId = 'user-123',
    guildId = 'guild-1',
    hasEphemeralReply = true,
    hasUserSend = true,
    hasChannelSend = true,
    channelType = ChannelType.GuildText,
  } = opts;

  let isDeferred = false;
  let isReplied = false;

  const deferReplyFn = jest.fn(async () => {
    isDeferred = true;
    return undefined;
  });

  const editReplyFn = hasEphemeralReply
    ? jest.fn(async () => undefined)
    : jest.fn(async () => {
        throw new Error('Unknown interaction (webhook token expired)');
      });

  const followUpFn = jest.fn(async () => undefined);

  const userSendFn = hasUserSend
    ? jest.fn(async () => undefined)
    : jest.fn(async () => {
        throw new Error('Cannot send messages to this user');
      });

  const channelSendFn = hasChannelSend
    ? jest.fn(async () => undefined)
    : jest.fn(async () => {
        throw new Error('Missing permissions');
      });

  const interaction = {
    isButton: () => false,
    isModalSubmit: () => false,
    isStringSelectMenu: () => false,
    isChatInputCommand: () => true,
    commandName,
    user: { id: userId, send: userSendFn },
    guildId,
    channel: { type: channelType, send: channelSendFn },
    options: { data: [] },
    get deferred() {
      return isDeferred;
    },
    get replied() {
      return isReplied;
    },
    reply: jest.fn(async () => {
      isReplied = true;
      return undefined;
    }),
    deferReply: deferReplyFn,
    editReply: editReplyFn,
    followUp: followUpFn,
  };

  return { interaction, editReplyFn, followUpFn, userSendFn, channelSendFn };
}

describe('DiscordAdapter private delivery fallback for sensitive results (#1245)', () => {
  let adapter: DiscordAdapter;

  beforeEach(() => {
    adapter = new DiscordAdapter({
      token: 'test-token',
      backendUrl: 'http://localhost:8080',
      adminRoleIds: ['admin-role-1'],
    });
    adapter.getRoleGate().registerGate({
      command: 'balance',
      requiredRoles: [],
      sensitiveResult: true,
    });
  });

  it('delivers via ephemeral reply when the interaction can still be acknowledged (normal path)', async () => {
    const backendClient = adapter.getBackendClient();
    jest.spyOn(backendClient, 'executeCommand').mockResolvedValue({ balance: '100.50' } as never);

    const { interaction, editReplyFn, userSendFn, channelSendFn } = createMockCommandInteraction({
      commandName: 'balance',
    });

    adapter.getClient().emit('interactionCreate', interaction as never);
    await flushMicrotasks();

    expect(editReplyFn).toHaveBeenCalledWith({ content: JSON.stringify({ balance: '100.50' }) });
    expect(userSendFn).not.toHaveBeenCalled();
    expect(channelSendFn).not.toHaveBeenCalled();
  });

  it('falls back to a direct message when the ephemeral reply fails (expired webhook token)', async () => {
    const backendClient = adapter.getBackendClient();
    jest.spyOn(backendClient, 'executeCommand').mockResolvedValue({ balance: '250.00' } as never);

    const { interaction, userSendFn, channelSendFn } = createMockCommandInteraction({
      commandName: 'balance',
      hasEphemeralReply: false,
    });

    adapter.getClient().emit('interactionCreate', interaction as never);
    await flushMicrotasks();

    expect(userSendFn).toHaveBeenCalledWith(JSON.stringify({ balance: '250.00' }));
    expect(channelSendFn).not.toHaveBeenCalled();
  });

  it('falls back to a redacted in-channel notice when both ephemeral reply and DM fail', async () => {
    const backendClient = adapter.getBackendClient();
    jest.spyOn(backendClient, 'executeCommand').mockResolvedValue({ balance: '999.00' } as never);

    const { interaction, userSendFn, channelSendFn } = createMockCommandInteraction({
      commandName: 'balance',
      hasEphemeralReply: false,
      hasUserSend: false,
    });

    adapter.getClient().emit('interactionCreate', interaction as never);
    await flushMicrotasks();

    expect(userSendFn).toHaveBeenCalled();
    expect(channelSendFn).toHaveBeenCalledTimes(1);
    const notice = (channelSendFn.mock.calls[0][0] as unknown) as string;
    // The redacted notice must never leak the sensitive content.
    expect(notice).not.toContain('999.00');
    expect(notice).toContain('<@user-123>');
  });

  it('boundary: does not attempt channel.send when the channel type cannot receive a plain message', async () => {
    const backendClient = adapter.getBackendClient();
    jest.spyOn(backendClient, 'executeCommand').mockResolvedValue({ balance: '1.00' } as never);

    const { interaction, channelSendFn } = createMockCommandInteraction({
      commandName: 'balance',
      hasEphemeralReply: false,
      hasUserSend: false,
      channelType: ChannelType.GuildVoice,
    });

    await expect(
      (async () => {
        adapter.getClient().emit('interactionCreate', interaction as never);
        await flushMicrotasks();
      })()
    ).resolves.not.toThrow();

    expect(channelSendFn).not.toHaveBeenCalled();
  });

  it('non-sensitive commands are unaffected and still use the plain interaction reply path', async () => {
    const backendClient = adapter.getBackendClient();
    jest.spyOn(backendClient, 'executeCommand').mockResolvedValue({ pong: true } as never);

    const { interaction, editReplyFn, userSendFn } = createMockCommandInteraction({
      commandName: 'ping',
    });

    adapter.getClient().emit('interactionCreate', interaction as never);
    await flushMicrotasks();

    expect(editReplyFn).toHaveBeenCalledWith({ content: JSON.stringify({ pong: true }) });
    expect(userSendFn).not.toHaveBeenCalled();
  });
});
