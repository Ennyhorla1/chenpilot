import { describe, expect, it } from '@jest/globals';
import {
  legacyCommandMigrationMessage,
  resolveLegacyCommand,
} from './legacyCommandPolicy';

describe('resolveLegacyCommand (#1301)', () => {
  it('ignores messages that are not legacy commands', () => {
    expect(resolveLegacyCommand('hello world', { enabled: false })).toEqual({
      kind: 'not-a-legacy-command',
    });
  });

  it('ignores a bare prefix with no command name', () => {
    expect(resolveLegacyCommand('!', { enabled: true })).toEqual({
      kind: 'not-a-legacy-command',
    });
    expect(resolveLegacyCommand('!   ', { enabled: true })).toEqual({
      kind: 'not-a-legacy-command',
    });
  });

  it('reports disabled when the policy is off, regardless of mapping', () => {
    const result = resolveLegacyCommand('!help', {
      enabled: false,
      supportedCommands: { help: { slashCommandName: 'help' } },
    });

    expect(result).toEqual({ kind: 'disabled', commandName: 'help' });
  });

  it('reports unsupported for a command with no mapping while enabled', () => {
    const result = resolveLegacyCommand('!unknown-command', { enabled: true });
    expect(result).toEqual({ kind: 'unsupported', commandName: 'unknown-command' });
  });

  it('maps a supported no-argument legacy command onto the shared command DTO', () => {
    const result = resolveLegacyCommand('!ping', {
      enabled: true,
      supportedCommands: { ping: { slashCommandName: 'ping' } },
    });

    expect(result.kind).toBe('supported');
    if (result.kind === 'supported') {
      expect(result.dto.commandName).toBe('ping');
      expect(result.dto.options).toEqual({});
    }
  });

  it('maps a supported legacy command with arguments onto a single string option', () => {
    const result = resolveLegacyCommand('!help topic name', {
      enabled: true,
      supportedCommands: { help: { slashCommandName: 'help', optionName: 'topic' } },
    });

    expect(result.kind).toBe('supported');
    if (result.kind === 'supported') {
      expect(result.dto.options).toEqual({ topic: 'topic name' });
      expect(result.dto.details.topic.value).toBe('topic name');
    }
  });

  it('is case-insensitive for the legacy command name', () => {
    const result = resolveLegacyCommand('!PING', {
      enabled: true,
      supportedCommands: { ping: { slashCommandName: 'ping' } },
    });

    expect(result.kind).toBe('supported');
  });

  it('builds a clear, actionable migration message', () => {
    const message = legacyCommandMigrationMessage('ping');
    expect(message).toContain('!ping');
    expect(message).toMatch(/slash command/i);
  });
});
