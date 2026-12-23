/**
 * Modular Discord Adapter
 * Main Discord adapter using modular components
 */

import {
  Client,
  GatewayIntentBits,
  Message,
  TextChannel,
  ChannelType,
  Interaction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
} from 'discord.js';
import { ButtonHandler } from './modules/interaction/ButtonHandler';
import { ModalHandler, ModalSubmissionData } from './modules/interaction/ModalHandler';
import { SelectHandler } from './modules/interaction/SelectHandler';
import { ThreadSafety } from './modules/thread/ThreadSafety';
import { RoleGate } from './modules/role/RoleGate';
import { SafeBackendClient } from '../commands/services/BackendClient';
import { createLifecycleLogger, LifecycleLogger } from './lifecycleLogger';
import {
  legacyCommandMigrationMessage,
  LegacyCommandPolicyConfig,
  resolveLegacyCommand,
} from './legacyCommandPolicy';
import {
  ModerationPolicyEngine,
  InMemoryAuditSink,
  JsonLinesAuditSink,
  createDefaultModerationPolicy,
  isModerationEnabled,
  discordMessageToModerationEvent,
  type ModerationAuditSink,
  type ModerationResult,
} from '../moderation/index';
import { mapDiscordCommandOptions } from './commandOptionsMapper';
import {
  CommandOptionValidationError,
  describeValidationErrorForOperators,
  DiscordCommandDto,
  userFacingValidationMessage,
} from './dto/commandOptions.dto';
import {
  CommandAuditSink,
  InMemoryCommandAuditSink,
  recordCommandDecision,
} from './commandAudit';
import { redactForLog } from '../observability/redaction';

/**
 * Channels that can receive a plain-text follow-up (warning notice or
 * mod-log escalation). Threads and regular text channels both expose
 * `.send()`; other channel types (voice, forum, category, …) do not.
 */
type SendableChannel = TextChannel;

/**
 * Gateway readiness lifecycle for operators gating bot-dependent workflows:
 *  - starting:  constructed, login not yet confirmed by Discord.
 *  - ready:     gateway login succeeded (the 'ready' event fired).
 *  - degraded:  a previously-ready gateway lost its shard connection.
 *  - stopped:   stop() was called; the client was destroyed.
 */
export type DiscordReadinessState = 'starting' | 'ready' | 'degraded' | 'stopped';

function isSendableChannel(channel: unknown): channel is SendableChannel {
  const type = (channel as { type?: ChannelType } | null)?.type;
  return (
    type === ChannelType.GuildText ||
    type === ChannelType.GuildPublicThread ||
    type === ChannelType.GuildPrivateThread ||
    type === ChannelType.GuildAnnouncement
  );
}

export interface DiscordAdapterConfig {
  token: string;
  backendUrl: string;
  adminRoleIds: string[];
  intents?: GatewayIntentBits[];
  /**
   * Channel that receives moderation audit notices for "escalate" decisions.
   * Falls back to MODERATION_LOG_CHANNEL_ID, then DISCORD_AUDIT_LOG_CHANNEL_ID
   * (shared with the legacy adapter's audit log) when omitted.
   */
  moderationLogChannelId?: string;
  /** Optional append-only JSONL file for durable moderation audit records. */
  moderationAuditFilePath?: string;
  /** Optional custom audit sink; takes precedence over moderationAuditFilePath. */
  moderationAuditSink?: ModerationAuditSink;
  /** Optional custom sink for role-gate command-decision auditing; defaults to an in-memory sink. */
  commandAuditSink?: CommandAuditSink;
  /** Policy governing legacy `!` prefix message commands. Disabled by default. */
  legacyCommandPolicy?: LegacyCommandPolicyConfig;
  /** Optional override for structured lifecycle logging; mainly for tests. */
  lifecycleLogger?: LifecycleLogger;
}

export class DiscordAdapter {
  private client: Client;
  private buttonHandler: ButtonHandler;
  private modalHandler: ModalHandler;
  private selectHandler: SelectHandler;
  private threadSafety: ThreadSafety;
  private roleGate: RoleGate;
  private backendClient: SafeBackendClient;
  private moderationEngine: ModerationPolicyEngine;
  private moderationAuditSink: ModerationAuditSink;
  private commandAuditSink: CommandAuditSink;
  private moderationEnabled: boolean;
  private moderationLogChannelId?: string;
  private legacyCommandPolicy: LegacyCommandPolicyConfig;
  private lifecycleLogger: LifecycleLogger;
  private reconnectAttempts = 0;
  private config: DiscordAdapterConfig;
  private readinessState: DiscordReadinessState = 'starting';
  private stopped = false;

  constructor(config: DiscordAdapterConfig) {
    this.config = config;

    // Initialize Discord client
    this.client = new Client({
      intents: config.intents || [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions,
      ],
    });

    // Initialize modular components
    this.buttonHandler = new ButtonHandler();
    this.modalHandler = new ModalHandler();
    this.selectHandler = new SelectHandler();
    this.threadSafety = new ThreadSafety();
    this.roleGate = new RoleGate({
      fetchRoles: async (userId, guildId) => {
        const guild = await this.client.guilds.fetch(guildId);
        const member = await guild.members.fetch({ user: userId, force: true });
        return member.roles.cache.map((role) => role.id);
      },
    });
    this.backendClient = new SafeBackendClient(config.backendUrl);

    // Configure role gate
    this.roleGate.setAdminRoleIds(config.adminRoleIds);

    // Initialize the shared moderation policy engine. Audit sink failures
    // never propagate — see ModerationPolicyEngine.audit().
    this.moderationEnabled = isModerationEnabled();
    this.moderationLogChannelId =
      config.moderationLogChannelId ||
      process.env.MODERATION_LOG_CHANNEL_ID ||
      process.env.DISCORD_AUDIT_LOG_CHANNEL_ID;
    this.moderationAuditSink =
      config.moderationAuditSink ??
      (config.moderationAuditFilePath
        ? new JsonLinesAuditSink(config.moderationAuditFilePath)
        : new InMemoryAuditSink());
    const { rules, escalation } = createDefaultModerationPolicy();
    this.moderationEngine = new ModerationPolicyEngine({
      rules,
      escalation,
      auditSinks: [this.moderationAuditSink],
    });

    this.commandAuditSink = config.commandAuditSink ?? new InMemoryCommandAuditSink();
    this.legacyCommandPolicy = config.legacyCommandPolicy ?? { enabled: false };
    this.lifecycleLogger = config.lifecycleLogger ?? createLifecycleLogger();

    // Setup event handlers
    this.setupEventHandlers();
  }

  /**
   * Start the Discord adapter
   */
  async start(): Promise<void> {
    await this.client.login(this.config.token);
  }

  /**
   * Stop the Discord adapter and release every resource it owns, exactly
   * once (#1310). A second or later call is a no-op: `stop()` must be
   * safe to call multiple times (e.g. from overlapping shutdown signal
   * handlers) without double-destroying the client or double-clearing a
   * cache that something else may already be using again after a
   * restart.
   *
   * Resources released here:
   *  - `client`: discord.js `Client.destroy()` logs out and tears down
   *    the gateway connection. Event listeners registered once in the
   *    constructor's `setupEventHandlers()` are never re-registered by
   *    `start()`, so they are not duplicated across a stop/start cycle.
   *  - `threadSafety`: per-thread processed-message history, cleared.
   *  - `roleGate`: cached role-membership lookups, cleared.
   *  - `buttonHandler`: per-user rate-limit counters, cleared. Its
   *    registered button callbacks are intentionally *not* cleared here
   *    -- they are static route registrations, not per-session state.
   *
   * Deliberately NOT released:
   *  - `moderationAuditSink`: the audit trail is meant to survive a
   *    restart for post-incident review, not be wiped on shutdown.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    this.lifecycleLogger.logShutdown(this.botId(), { reason: 'stop() called' });
    await this.client.destroy();
    this.threadSafety.clearAllHistory();
    this.roleGate.clearCache();
    this.buttonHandler.clearRateLimits();
    this.readinessState = 'stopped';
  }

  /**
   * Current gateway readiness state. Never reports 'ready' before the
   * gateway's 'ready' event fires, regardless of how long login takes.
   */
  getReadinessState(): DiscordReadinessState {
    return this.readinessState;
  }

  /**
   * A stable, non-secret identifier for correlating this bot's own
   * lifecycle events -- its Discord application/client id once logged in,
   * falling back to "unknown" before login completes.
   */
  private botId(): string {
    return this.client.user?.id ?? 'unknown';
  }

  /**
   * Setup Discord event handlers
   */
  private setupEventHandlers(): void {
    this.client.on('ready', () => {
      this.readinessState = 'ready';
      this.reconnectAttempts = 0;
      this.lifecycleLogger.logReady(this.botId(), {
        guildCount: this.client.guilds.cache.size,
      });
    });

    // A shard losing its gateway connection degrades readiness without
    // tearing the adapter down; shard recovery restores it to ready.
    this.client.on('shardDisconnect', (closeEvent) => {
      if (this.readinessState !== 'stopped') this.readinessState = 'degraded';
      this.lifecycleLogger.logDisconnect(this.botId(), {
        code: closeEvent?.code,
        reason: closeEvent?.reason,
      });
    });
    this.client.on('shardReconnecting', () => {
      if (this.readinessState !== 'stopped') this.readinessState = 'degraded';
      this.reconnectAttempts += 1;
      this.lifecycleLogger.logReconnect(this.botId(), {
        attempt: this.reconnectAttempts,
      });
    });
    this.client.on('shardResume', () => {
      if (this.readinessState !== 'stopped') this.readinessState = 'ready';
    });
    this.client.on('shardReady', () => {
      if (this.readinessState !== 'stopped') this.readinessState = 'ready';
    });

    this.client.on('interactionCreate', async (interaction) => {
      await this.handleInteraction(interaction);
    });

    this.client.on('messageCreate', async (message) => {
      await this.handleMessage(message);
    });

    this.client.on('guildMemberUpdate', (_oldMember, member) => {
      this.roleGate.invalidateCache(member.id, member.guild.id);
    });
    this.client.on('guildMemberAdd', (member) => {
      this.roleGate.invalidateCache(member.id, member.guild.id);
    });
    this.client.on('guildMemberRemove', (member) => {
      this.roleGate.invalidateCache(member.id, member.guild.id);
    });
    this.client.on('roleCreate', (role) => {
      this.roleGate.invalidateGuildCache(role.guild.id);
    });
    this.client.on('roleUpdate', (_oldRole, role) => {
      this.roleGate.invalidateGuildCache(role.guild.id);
    });
    this.client.on('roleDelete', (role) => {
      this.roleGate.invalidateGuildCache(role.guild.id);
    });
    this.client.on('guildUpdate', (_oldGuild, guild) => {
      this.roleGate.invalidateGuildCache(guild.id);
    });
  }

  /**
   * Handle Discord interactions
   */
  private async handleInteraction(interaction: Interaction): Promise<void> {
    try {
      if (interaction.isButton()) {
        await this.handleButtonInteraction(interaction);
      } else if (interaction.isModalSubmit()) {
        await this.handleModalInteraction(interaction);
      } else if (interaction.isStringSelectMenu()) {
        await this.handleSelectInteraction(interaction);
      } else if (interaction.isChatInputCommand()) {
        await this.handleCommandInteraction(interaction);
      }
    } catch (error) {
      // Keep diagnostics structured and exclude raw interaction data or error messages.
      const interactionType = typeof interaction?.isButton === 'function' && interaction.isButton()
        ? 'button'
        : typeof interaction?.isModalSubmit === 'function' && interaction.isModalSubmit()
          ? 'modal'
          : typeof interaction?.isStringSelectMenu === 'function' && interaction.isStringSelectMenu()
            ? 'select'
            : typeof interaction?.isChatInputCommand === 'function' && interaction.isChatInputCommand()
              ? 'command'
              : 'unknown';
      console.error('[DiscordAdapter] Interaction failed', {
        errorClass: error instanceof Error ? error.name : 'UnknownError',
        interactionType,
        commandName: typeof interaction?.commandName === 'string' ? interaction.commandName : undefined,
        correlationId: typeof interaction?.id === 'string' ? interaction.id : 'unknown',
      });
    }
  }

  /**
   * Handle button interaction
   */
  private async handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
    const discordInteraction = {
      type: 'button' as const,
      id: interaction.id,
      userId: interaction.user.id,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      data: {
        customId: interaction.customId,
      },
      metadata: {
        timestamp: Date.now(),
        threadId: interaction.channel?.isThread() ? interaction.channelId : undefined,
        parentChannelId: interaction.channel?.parentId,
      },
    };

    const result = await this.buttonHandler.handleButton(discordInteraction);

    if (result.success) {
      await interaction.reply({
        content: result.response?.content || 'Success',
        ephemeral: result.response?.ephemeral,
      });
    } else {
      await interaction.reply({
        content: result.error?.userMessage || result.error?.message || 'An error occurred',
        ephemeral: true,
      });
    }
  }

  /**
   * Handle modal interaction
   */
  private async handleModalInteraction(interaction: ModalSubmitInteraction): Promise<void> {
    const values: Record<string, string> = {};
    for (const [customId, field] of interaction.fields.fields) {
      values[customId] = field.value;
    }

    const submission: ModalSubmissionData = {
      customId: interaction.customId,
      values,
    };

    const discordInteraction = {
      type: 'modal' as const,
      id: interaction.id,
      userId: interaction.user.id,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      data: submission,
      metadata: {
        timestamp: Date.now(),
        threadId: interaction.channel?.isThread() ? interaction.channelId : undefined,
        parentChannelId: interaction.channel?.parentId,
      },
    };

    const result = await this.modalHandler.handleModal(discordInteraction, submission);

    if (result.success) {
      await interaction.reply({
        content: result.response?.content || 'Success',
        ephemeral: result.response?.ephemeral ?? true,
      });
    } else {
      await interaction.reply({
        content: result.error?.userMessage || result.error?.message || 'An error occurred',
        ephemeral: true,
      });
    }
  }

  /**
   * Handle select interaction
   */
  private async handleSelectInteraction(interaction: StringSelectMenuInteraction): Promise<void> {
    const discordInteraction = {
      type: 'select' as const,
      id: interaction.id,
      userId: interaction.user.id,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      data: {
        customId: interaction.customId,
        values: interaction.values,
      },
      metadata: {
        timestamp: Date.now(),
        threadId: interaction.channel?.isThread() ? interaction.channelId : undefined,
        parentChannelId: interaction.channel?.parentId,
      },
    };

    const result = await this.selectHandler.handleSelect(discordInteraction, {
      customId: interaction.customId,
      values: interaction.values,
    });

    if (result.success) {
      await interaction.reply({
        content: result.response?.content || 'Success',
        ephemeral: result.response?.ephemeral ?? true,
      });
    } else {
      await interaction.reply({
        content: result.error?.userMessage || result.error?.message || 'An error occurred',
        ephemeral: true,
      });
    }
  }

  /**
   * Access the modal handler for registration of workflow handlers.
   */
  getModalHandler(): ModalHandler {
    return this.modalHandler;
  }

  /**
   * Access the select-menu handler for registration of workflow handlers.
   */
  getSelectHandler(): SelectHandler {
    return this.selectHandler;
  }

  /**
   * Handle command interaction
   */
  private async handleCommandInteraction(interaction: ChatInputCommandInteraction): Promise<void> {
    const commandName = interaction.commandName;

    // Reject unsupported direct-message calls before role evaluation. A
    // missing guildId must never be silently coerced into an empty guild ID
    // for a command declared guild-only.
    if (!interaction.guildId && this.roleGate.isGuildOnly(commandName)) {
      await interaction.reply({
        content: 'This command can only be used in a server.',
        ephemeral: true,
      });
      return;
    }

    // Check role gate
    const canExecute = await this.roleGate.checkGate(
      commandName,
      interaction.user.id,
      interaction.guildId ?? '',
    );

    if (!canExecute) {
      // Audit the denial before replying (#1312). A sink failure must
      // never change the denial outcome -- recordCommandDecision never
      // throws -- and the backend is never called for a denied command.
      await recordCommandDecision(this.commandAuditSink, {
        commandName,
        guildId: interaction.guildId ?? '',
        decision: 'denied',
        userId: interaction.user.id,
        correlationId: interaction.id,
      });
      await interaction.reply({
        content: 'You do not have permission to use this command',
        ephemeral: true,
      });
      return;
    }

    await recordCommandDecision(this.commandAuditSink, {
      commandName,
      guildId: interaction.guildId ?? '',
      decision: 'allowed',
      userId: interaction.user.id,
      correlationId: interaction.id,
    });

    // Validate and map raw options into versioned DTO
    let commandDto: DiscordCommandDto;
    try {
      commandDto = mapDiscordCommandOptions(commandName, interaction.options?.data);
    } catch (error) {
      if (error instanceof CommandOptionValidationError) {
        // Sanitized, stable message to the user (#1308); the raw exception
        // text, declared type, and received value stay out of the reply
        // and are only logged in a sanitized shape for operators.
        console.error(
          '[DiscordAdapter] Command option validation failed',
          describeValidationErrorForOperators(error)
        );
        await interaction.reply({
          content: userFacingValidationMessage(error),
          ephemeral: true,
        });
        return;
      }
      throw error;
    }

    // Defer eligible interactions before backend work to avoid Discord 3s initial response timeout
    let isDeferred = Boolean(interaction.deferred);
    if (!isDeferred && !interaction.replied && typeof interaction.deferReply === 'function') {
      try {
        await interaction.deferReply();
        isDeferred = true;
      } catch (error) {
        console.error('[DiscordAdapter] Failed to defer command interaction:', redactForLog(error));
      }
    }

    try {
      const result = await this.backendClient.executeCommand(
        commandName,
        commandDto,
        interaction.user.id
      );

      const content = JSON.stringify(result);
      if (this.roleGate.hasSensitiveResult(commandName)) {
        await this.deliverSensitiveResult(interaction, content, isDeferred);
      } else {
        await this.sendInteractionResponse(interaction, content, false, isDeferred);
      }
    } catch {
      await this.sendInteractionResponse(
        interaction,
        'Failed to execute command',
        true,
        isDeferred
      );
    }
  }

  /**
   * Deliver a sensitive command result through a private-delivery fallback
   * chain, for when the current channel is unsuitable for posting it
   * directly (e.g. the interaction's ephemeral reply can no longer be
   * acknowledged because its webhook token has expired):
   *
   *  1. ephemeral_reply  — the normal path; an ephemeral interaction reply
   *                        is private to the invoking user in any channel.
   *  2. direct_message   — if the ephemeral reply itself fails, DM the
   *                        user directly with the full result.
   *  3. redacted_notice  — if the DM also fails (e.g. the user has DMs
   *                        closed), post a notice in the original channel
   *                        that never includes the sensitive content.
   */
  private async deliverSensitiveResult(
    interaction: ChatInputCommandInteraction,
    content: string,
    isDeferred: boolean
  ): Promise<'ephemeral_reply' | 'direct_message' | 'redacted_notice'> {
    try {
      await this.sendInteractionResponse(interaction, content, true, isDeferred);
      return 'ephemeral_reply';
    } catch (error) {
      console.error('[DiscordAdapter] Ephemeral delivery of sensitive result failed:', error);
    }

    try {
      await interaction.user.send(content);
      return 'direct_message';
    } catch (error) {
      console.error('[DiscordAdapter] Direct-message delivery of sensitive result failed:', error);
    }

    if (isSendableChannel(interaction.channel)) {
      await interaction.channel.send(
        `<@${interaction.user.id}> Your result couldn't be delivered privately. Please enable direct messages from server members, then try the command again.`
      );
    }
    return 'redacted_notice';
  }

  /**
   * Send interaction response using follow-up (editReply / followUp) if deferred/replied,
   * or initial reply if not yet acknowledged. Ensures each interaction is acknowledged exactly once.
   */
  private async sendInteractionResponse(
    interaction: ChatInputCommandInteraction,
    content: string,
    ephemeral = false,
    deferredState = false
  ): Promise<void> {
    const isDeferred = deferredState || Boolean(interaction.deferred);

    if (isDeferred) {
      if (typeof interaction.editReply === 'function') {
        await interaction.editReply({ content });
      } else if (typeof interaction.followUp === 'function') {
        await interaction.followUp({ content, ephemeral });
      }
    } else if (interaction.replied) {
      if (typeof interaction.followUp === 'function') {
        await interaction.followUp({ content, ephemeral });
      } else if (typeof interaction.editReply === 'function') {
        await interaction.editReply({ content });
      }
    } else if (typeof interaction.reply === 'function') {
      await interaction.reply({
        content,
        ephemeral,
      });
    }
  }

  /**
   * Handle message
   */
  private async handleMessage(message: Message): Promise<void> {
    // Ignore bot messages
    if (message.author.bot) return;

    await this.runModeration(message);

    await this.handleLegacyCommand(message);
  }

  /**
   * Apply the explicit legacy `!` prefix command compatibility policy
   * (#1301). Runs after moderation, so a moderated message never reaches
   * this -- moderation and role checks are never bypassed for legacy
   * commands any more than for slash commands.
   */
  private async handleLegacyCommand(message: Message): Promise<void> {
    const resolution = resolveLegacyCommand(message.content, this.legacyCommandPolicy);

    if (resolution.kind === 'not-a-legacy-command') return;

    if (resolution.kind === 'disabled' || resolution.kind === 'unsupported') {
      if (isSendableChannel(message.channel)) {
        await message.channel.send(legacyCommandMigrationMessage(resolution.commandName));
      }
      return;
    }

    // resolution.kind === 'supported': same role gate as the slash-command path.
    const canExecute = await this.roleGate.checkGate(
      resolution.dto.commandName,
      message.author.id,
      message.guildId ?? '',
    );

    if (!canExecute) {
      if (isSendableChannel(message.channel)) {
        await message.channel.send('You do not have permission to use this command');
      }
      return;
    }

    try {
      const result = await this.backendClient.executeCommand(
        resolution.dto.commandName,
        resolution.dto,
        message.author.id
      );
      if (isSendableChannel(message.channel)) {
        await message.channel.send(JSON.stringify(result));
      }
    } catch {
      if (isSendableChannel(message.channel)) {
        await message.channel.send('Failed to execute command');
      }
    }
  }

  /**
   * Run the shared moderation policy engine against an incoming message and
   * enforce its decision. Never throws — a moderation failure must not take
   * down message handling for the rest of the bot.
   */
  private async runModeration(message: Message): Promise<void> {
    if (!this.moderationEnabled) return;

    try {
      const event = discordMessageToModerationEvent({
        id: message.id,
        content: message.content,
        channelId: message.channelId,
        guildId: message.guildId,
        createdTimestamp: message.createdTimestamp,
        author: { id: message.author.id, bot: message.author.bot },
      });

      const result = await this.moderationEngine.moderate(event);
      if (result.decision === 'allow') return;

      await this.enforceModerationDecision(message, result);
    } catch (error) {
      // Moderation must never break normal message handling.
      console.error('[DiscordAdapter] Moderation error:', redactForLog(error));
    }
  }

  /**
   * Apply the engine's decision to the originating Discord message:
   *  - warn:     reply in-channel with the notice, message stays.
   *  - delete:   delete the message, then post the notice in-channel.
   *  - escalate: delete the message and forward a report to the mod-log
   *              channel in addition to the in-channel notice.
   */
  private async enforceModerationDecision(
    message: Message,
    result: ModerationResult
  ): Promise<void> {
    const notice = result.userMessage ?? 'This message violates our moderation policy.';

    if (result.decision === 'delete' || result.decision === 'escalate') {
      try {
        await message.delete();
      } catch (error) {
        // Message may already be gone, or the bot may lack permissions —
        // still proceed to notify/escalate so moderators see the flag.
        console.error('[DiscordAdapter] Failed to delete moderated message:', redactForLog(error));
      }
    }

    if (isSendableChannel(message.channel)) {
      await message.channel.send(notice);
    }

    if (result.decision === 'escalate') {
      await this.postToModerationLog(message, result);
    }
  }

  /**
   * Forward an escalated moderation decision to the configured mod-log
   * channel. Silently no-ops when no channel is configured or the channel
   * can't be resolved — audit failures must not affect enforcement.
   */
  private async postToModerationLog(
    message: Message,
    result: ModerationResult
  ): Promise<void> {
    if (!this.moderationLogChannelId) return;

    try {
      const channel = await this.client.channels.fetch(this.moderationLogChannelId);
      if (!isSendableChannel(channel)) return;

      const report =
        `🚨 **Moderation Escalation**\n` +
        `**User:** <@${message.author.id}> (\`${message.author.id}\`)\n` +
        `**Channel:** <#${message.channelId}>\n` +
        `**Rule:** \`${result.ruleId ?? 'unknown'}\`\n` +
        `**Reason:** ${result.reason ?? 'Policy violation'}\n` +
        `**Strikes:** ${result.strikes}\n` +
        `**Content:** ${message.content.slice(0, 500)}`;

      await channel.send(report);
    } catch (error) {
      console.error('[DiscordAdapter] Failed to post moderation escalation log:', redactForLog(error));
    }
  }

  /**
   * Read-only access to the moderation audit trail — used by tests and
   * admin tooling that needs to inspect recent decisions.
   */
  getModerationAuditSink(): ModerationAuditSink {
    return this.moderationAuditSink;
  }

  /**
   * Read-only access to the command decision audit trail — used by tests
   * and security review tooling.
   */
  getCommandAuditSink(): CommandAuditSink {
    return this.commandAuditSink;
  }

  /**
   * Get button handler for registration
   */
  getButtonHandler(): ButtonHandler {
    return this.buttonHandler;
  }

  /**
   * Get thread safety module
   */
  getThreadSafety(): ThreadSafety {
    return this.threadSafety;
  }

  /**
   * Get role gate module
   */
  getRoleGate(): RoleGate {
    return this.roleGate;
  }

  /**
   * Get backend client
   */
  getBackendClient(): SafeBackendClient {
    return this.backendClient;
  }

  /**
   * Get Discord client
   */
  getClient(): Client {
    return this.client;
  }
}
