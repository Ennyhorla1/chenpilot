/**
 * Legacy message command compatibility policy (#1301)
 *
 * Replaces the previously unhandled `!` prefix commands with an explicit
 * policy: a legacy command is either mapped onto the shared
 * {@link DiscordCommandDto} used by slash commands, or the user gets a
 * clear migration response pointing them at the slash-command equivalent.
 * Disabled entirely by default, matching the deprecated-but-ignored
 * behavior legacy commands already had.
 */

import { ADAPTER_DTO_VERSION, DiscordCommandDto } from './dto/commandOptions.dto';

export const LEGACY_COMMAND_PREFIX = '!';

/**
 * Maps one legacy command name to its slash-command equivalent. When
 * `optionName` is set, everything after the command name in the message is
 * captured as a single string option under that name (e.g. `!help topic` ->
 * `{ topic: "topic" }`); omit it for commands that take no arguments.
 */
export interface LegacyCommandMapping {
  slashCommandName: string;
  optionName?: string;
}

export interface LegacyCommandPolicyConfig {
  enabled: boolean;
  /** Legacy command name (without the prefix) -> its slash-command mapping. */
  supportedCommands?: Record<string, LegacyCommandMapping>;
}

export type LegacyCommandResolution =
  | { kind: 'not-a-legacy-command' }
  | { kind: 'disabled'; commandName: string }
  | { kind: 'unsupported'; commandName: string }
  | { kind: 'supported'; commandName: string; dto: DiscordCommandDto };

/**
 * Parses a raw message and decides what, if anything, should happen with
 * it under the legacy command policy. Never throws.
 */
export function resolveLegacyCommand(
  content: string,
  policy: LegacyCommandPolicyConfig
): LegacyCommandResolution {
  if (!content.startsWith(LEGACY_COMMAND_PREFIX)) {
    return { kind: 'not-a-legacy-command' };
  }

  const withoutPrefix = content.slice(LEGACY_COMMAND_PREFIX.length);
  const firstSpace = withoutPrefix.search(/\s/);
  const commandName = (firstSpace === -1 ? withoutPrefix : withoutPrefix.slice(0, firstSpace)).toLowerCase();
  const rest = firstSpace === -1 ? '' : withoutPrefix.slice(firstSpace + 1).trim();

  if (!commandName) {
    return { kind: 'not-a-legacy-command' };
  }

  if (!policy.enabled) {
    return { kind: 'disabled', commandName };
  }

  const mapping = policy.supportedCommands?.[commandName];
  if (!mapping) {
    return { kind: 'unsupported', commandName };
  }

  const options: Record<string, unknown> = {};
  const details: DiscordCommandDto['details'] = {};

  if (mapping.optionName) {
    options[mapping.optionName] = rest;
    details[mapping.optionName] = {
      name: mapping.optionName,
      type: 'string',
      value: rest,
    };
  }

  const dto: DiscordCommandDto = {
    version: ADAPTER_DTO_VERSION,
    commandName: mapping.slashCommandName,
    options,
    details,
  };

  return { kind: 'supported', commandName, dto };
}

/** Clear, user-facing migration response for a disabled or unsupported legacy command. */
export function legacyCommandMigrationMessage(commandName: string): string {
  return (
    `⚠️ The \`!${commandName}\` command is no longer supported. ` +
    `Please use the equivalent \`/\` slash command instead.`
  );
}
