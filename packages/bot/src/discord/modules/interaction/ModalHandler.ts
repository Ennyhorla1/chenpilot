/**
 * Modal Handler
 * Routes Discord modal submissions to registered workflow handlers (#1298)
 */

import {
  DiscordInteraction,
  InteractionResult,
} from './types';

export interface ModalFieldSpec {
  /** Discord text input custom_id within the modal. */
  customId: string;
  required?: boolean;
  /** Maximum accepted length; Discord's own modal limit is 4000. */
  maxLength?: number;
}

export interface ModalSpec {
  /** Expected field custom_ids for this modal, used to validate the submission shape. */
  fields: ModalFieldSpec[];
  /** Milliseconds after which a modal registration is treated as expired. Omit for no expiry. */
  ttlMs?: number;
}

type ModalCallback = (
  interaction: DiscordInteraction,
  fields: Record<string, string>
) => Promise<InteractionResult<any>>;

interface RegisteredModal {
  spec: ModalSpec;
  callback: ModalCallback;
  registeredAt: number;
}

/**
 * Discord's own modal submission payload shape, as read off
 * `ModalSubmitInteraction.fields`.
 */
export interface ModalSubmissionData {
  customId: string;
  /** Flat map of text-input custom_id -> submitted value, as Discord reports it. */
  values: Record<string, string>;
}

export class ModalHandler {
  private handlers: Map<string, RegisteredModal>;

  constructor() {
    this.handlers = new Map();
  }

  /**
   * Register a workflow handler for a modal custom_id.
   */
  registerModal(customId: string, spec: ModalSpec, callback: ModalCallback): void {
    this.handlers.set(customId, {
      spec,
      callback,
      registeredAt: Date.now(),
    });
  }

  /**
   * Unregister a modal workflow handler.
   */
  unregisterModal(customId: string): void {
    this.handlers.delete(customId);
  }

  /**
   * Handle a modal submission: resolve its registered workflow handler,
   * validate every submitted field against the handler's spec, then
   * dispatch. Never throws -- callers get a result object either way.
   */
  async handleModal(
    interaction: DiscordInteraction,
    submission: ModalSubmissionData
  ): Promise<InteractionResult<any>> {
    if (!submission?.customId) {
      return {
        success: false,
        error: {
          code: 'INVALID_INTERACTION',
          message: 'Modal submission missing customId',
          recoverable: false,
        },
      };
    }

    const registered = this.handlers.get(submission.customId);
    if (!registered) {
      return {
        success: false,
        error: {
          code: 'INVALID_INTERACTION',
          message: `No handler registered for modal: ${submission.customId}`,
          recoverable: false,
          userMessage: 'This form is no longer available. Please try again.',
        },
      };
    }

    if (
      registered.spec.ttlMs !== undefined &&
      Date.now() - registered.registeredAt > registered.spec.ttlMs
    ) {
      return {
        success: false,
        error: {
          code: 'INVALID_INTERACTION',
          message: `Modal registration expired: ${submission.customId}`,
          recoverable: false,
          userMessage: 'This form has expired. Please reopen it and try again.',
        },
      };
    }

    const validationError = this.validateFields(registered.spec, submission.values);
    if (validationError) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: validationError,
          recoverable: false,
          userMessage: 'Some of the submitted values were invalid. Please try again.',
        },
      };
    }

    try {
      return await registered.callback(interaction, submission.values);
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
   * Validates that every required field is present and within length, and
   * that no unexpected field was submitted. Returns a message describing
   * the first failure found, or null when valid.
   */
  private validateFields(
    spec: ModalSpec,
    values: Record<string, string> | undefined | null
  ): string | null {
    const submitted = values ?? {};
    const knownIds = new Set(spec.fields.map((f) => f.customId));

    for (const field of spec.fields) {
      const value = submitted[field.customId];

      if (field.required && (value === undefined || value === null || value === '')) {
        return `Missing required field: ${field.customId}`;
      }

      if (value !== undefined && field.maxLength !== undefined && value.length > field.maxLength) {
        return `Field "${field.customId}" exceeds maximum length of ${field.maxLength}`;
      }
    }

    for (const submittedId of Object.keys(submitted)) {
      if (!knownIds.has(submittedId)) {
        return `Unexpected field in submission: ${submittedId}`;
      }
    }

    return null;
  }

  /**
   * Clear all registered modal handlers.
   */
  clearHandlers(): void {
    this.handlers.clear();
  }
}
