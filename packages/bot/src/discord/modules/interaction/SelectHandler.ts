/**
 * Select Menu Handler
 * Dispatches string-select menu values through the interaction pipeline (#1299)
 */

import {
  DiscordInteraction,
  InteractionResult,
} from './types';

/**
 * Typed DTO for a string-select interaction, built from Discord's raw
 * component payload rather than trusted as-is: `values` is always an array
 * (never undefined), and `customId` is required.
 */
export interface SelectInteractionDto {
  customId: string;
  /** Selected option values. Empty when the user submitted no selection. */
  values: string[];
}

type SelectCallback = (
  interaction: DiscordInteraction,
  selection: SelectInteractionDto
) => Promise<InteractionResult<any>>;

export class SelectHandler {
  private handlers: Map<string, SelectCallback>;

  constructor() {
    this.handlers = new Map();
  }

  /**
   * Register a handler for a select-menu custom_id.
   */
  registerSelect(customId: string, callback: SelectCallback): void {
    this.handlers.set(customId, callback);
  }

  /**
   * Unregister a select-menu handler.
   */
  unregisterSelect(customId: string): void {
    this.handlers.delete(customId);
  }

  /**
   * Build a validated {@link SelectInteractionDto} from Discord's raw
   * select-menu payload, without trusting its shape.
   */
  private toDto(raw: { customId?: unknown; values?: unknown }): SelectInteractionDto | null {
    if (typeof raw?.customId !== 'string' || raw.customId.length === 0) {
      return null;
    }

    const rawValues = Array.isArray(raw.values) ? raw.values : [];
    const values = rawValues.filter((v): v is string => typeof v === 'string');

    return { customId: raw.customId, values };
  }

  /**
   * Handle a select-menu interaction: validate and normalize the raw
   * payload, resolve its registered handler, then dispatch. Never throws.
   */
  async handleSelect(
    interaction: DiscordInteraction,
    raw: { customId?: unknown; values?: unknown }
  ): Promise<InteractionResult<any>> {
    const dto = this.toDto(raw);

    if (!dto) {
      return {
        success: false,
        error: {
          code: 'INVALID_INTERACTION',
          message: 'Select interaction missing a valid customId',
          recoverable: false,
        },
      };
    }

    const handler = this.handlers.get(dto.customId);
    if (!handler) {
      return {
        success: false,
        error: {
          code: 'INVALID_INTERACTION',
          message: `No handler registered for select menu: ${dto.customId}`,
          recoverable: false,
          userMessage: 'This menu is no longer available. Please try again.',
        },
      };
    }

    if (dto.values.length === 0) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Select interaction for ${dto.customId} had no selected values`,
          recoverable: false,
          userMessage: 'Please select an option before submitting.',
        },
      };
    }

    try {
      return await handler(interaction, dto);
    } catch (error) {
      return {
        success: false,
        error: {
          code: 'BACKEND_ERROR',
          message: error instanceof Error ? error.message : String(error),
          recoverable: true,
        },
      };
    }
  }

  /**
   * Clear all registered select-menu handlers.
   */
  clearHandlers(): void {
    this.handlers.clear();
  }
}
