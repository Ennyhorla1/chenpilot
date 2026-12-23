import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { StateMachineEngine } from '../../packages/bot/src/discord/stateMachine/engine';
import { InMemoryInstanceStore, JsonFileInstanceStore } from '../../packages/bot/src/discord/stateMachine/instanceStore';
import {
  State,
  StateMachine,
  StateType,
  StateContext,
} from '../../packages/bot/src/discord/stateMachine/core';
import * as os from 'os';
import * as path from 'path';
import * as fsSync from 'fs';
import { promises as fs } from 'fs';

interface ConfirmState extends State {
  amount?: number;
  confirmed?: boolean;
}

function createConfirmationMachine(): StateMachine<ConfirmState, { confirm?: boolean }, { confirmed: boolean }> {
  return {
    id: 'high-risk-confirmation',
    name: 'High Risk Confirmation Workflow',
    initialState: 'awaiting_confirmation',
    states: {
      awaiting_confirmation: {
        id: 'awaiting_confirmation',
        name: 'Awaiting Confirmation',
        type: StateType.AWAITING_CONFIRMATION,
        transitions: [{ from: 'awaiting_confirmation', to: 'completed' }],
        handler: async (state, input: { confirm?: boolean }) => {
          if (input?.confirm) {
            return { nextState: null, output: { confirmed: true } };
          }
          return { nextState: undefined, state };
        },
      },
    },
  };
}

function makeContext(userId: string): StateContext {
  return {
    userId,
    channelId: 'channel-1',
    interactionId: 'interaction-1',
    metadata: {},
    timestamp: Date.now(),
  };
}

describe('StateMachineEngine instance persistence (#1242)', () => {
  describe('InMemoryInstanceStore (default)', () => {
    it('does not survive a fresh engine instance (baseline, no persistence across restarts)', async () => {
      const engineA = new StateMachineEngine();
      engineA.register(createConfirmationMachine());
      const instance = await engineA.start('high-risk-confirmation', makeContext('user-1'), { amount: 500 });

      // Simulate a restart: a brand new engine with its own fresh in-memory store.
      const engineB = new StateMachineEngine();
      engineB.register(createConfirmationMachine());
      await engineB.rehydrate();

      expect(engineB.getInstance(instance.id)).toBeUndefined();
    });
  });

  describe('shared store across engine instances', () => {
    it('recovers a pending AWAITING_CONFIRMATION instance after simulated restart', async () => {
      const sharedStore = new InMemoryInstanceStore();

      const engineBeforeRestart = new StateMachineEngine(sharedStore);
      engineBeforeRestart.register(createConfirmationMachine());
      const instance = await engineBeforeRestart.start(
        'high-risk-confirmation',
        makeContext('user-1'),
        { amount: 500 }
      );
      expect(instance.currentState).toBe('awaiting_confirmation');

      // New engine instance, same durable store — simulates a process restart.
      const engineAfterRestart = new StateMachineEngine(sharedStore);
      engineAfterRestart.register(createConfirmationMachine());
      await engineAfterRestart.rehydrate();

      const recovered = engineAfterRestart.getInstance<ConfirmState>(instance.id);
      expect(recovered).toBeDefined();
      expect(recovered?.currentState).toBe('awaiting_confirmation');
      expect(recovered?.state.amount).toBe(500);
      expect(recovered?.context.userId).toBe('user-1');
    });

    it('recovered instance can still be completed via execute()', async () => {
      const sharedStore = new InMemoryInstanceStore();

      const engineBeforeRestart = new StateMachineEngine(sharedStore);
      engineBeforeRestart.register(createConfirmationMachine());
      const instance = await engineBeforeRestart.start(
        'high-risk-confirmation',
        makeContext('user-1'),
        { amount: 250 }
      );

      const engineAfterRestart = new StateMachineEngine(sharedStore);
      engineAfterRestart.register(createConfirmationMachine());
      await engineAfterRestart.rehydrate();

      const result = await engineAfterRestart.execute(instance.id, { confirm: true });
      expect(result.success).toBe(true);
      expect(result.completed).toBe(true);
      expect(result.output).toEqual({ confirmed: true });

      // Completion removes the instance from the store too.
      expect(await sharedStore.load(instance.id)).toBeUndefined();
    });

    it('boundary: skips persisted instances whose machine is not registered on this engine', async () => {
      const sharedStore = new InMemoryInstanceStore();

      const engineBeforeRestart = new StateMachineEngine(sharedStore);
      engineBeforeRestart.register(createConfirmationMachine());
      const instance = await engineBeforeRestart.start('high-risk-confirmation', makeContext('user-1'));

      // This engine never registers 'high-risk-confirmation'.
      const engineAfterRestart = new StateMachineEngine(sharedStore);
      await engineAfterRestart.rehydrate();

      expect(engineAfterRestart.getInstance(instance.id)).toBeUndefined();
      // Must remain in the store, not be discarded, in case the machine
      // is registered by a later deploy.
      expect(await sharedStore.load(instance.id)).toBeDefined();
    });

    it('failure case: a cancelled instance is removed from the store and cannot be recovered', async () => {
      const sharedStore = new InMemoryInstanceStore();

      const engine = new StateMachineEngine(sharedStore);
      engine.register(createConfirmationMachine());
      const instance = await engine.start('high-risk-confirmation', makeContext('user-1'));

      await engine.cancel(instance.id);

      expect(await sharedStore.load(instance.id)).toBeUndefined();

      const engineAfterRestart = new StateMachineEngine(sharedStore);
      engineAfterRestart.register(createConfirmationMachine());
      await engineAfterRestart.rehydrate();
      expect(engineAfterRestart.getInstance(instance.id)).toBeUndefined();
    });
  });

  describe('JsonFileInstanceStore', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'state-machine-store-'));
    });

    afterEach(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    it('persists an instance to disk as JSON and reads it back', async () => {
      const store = new JsonFileInstanceStore(dir);
      const engine = new StateMachineEngine(store);
      engine.register(createConfirmationMachine());
      const instance = await engine.start('high-risk-confirmation', makeContext('user-1'), { amount: 42 });

      const files = fsSync.readdirSync(dir).filter((f) => f.endsWith('.json'));
      expect(files.length).toBe(1);

      const loaded = await store.load(instance.id);
      expect(loaded?.state.amount).toBe(42);
    });

    it('survives a real process-restart simulation: new engine + new store pointed at the same directory', async () => {
      const storeBefore = new JsonFileInstanceStore(dir);
      const engineBefore = new StateMachineEngine(storeBefore);
      engineBefore.register(createConfirmationMachine());
      const instance = await engineBefore.start('high-risk-confirmation', makeContext('user-9'), { amount: 99 });

      const storeAfter = new JsonFileInstanceStore(dir);
      const engineAfter = new StateMachineEngine(storeAfter);
      engineAfter.register(createConfirmationMachine());
      await engineAfter.rehydrate();

      const recovered = engineAfter.getInstance<ConfirmState>(instance.id);
      expect(recovered?.state.amount).toBe(99);
      expect(recovered?.currentState).toBe('awaiting_confirmation');
    });

    it('boundary: a corrupt instance file is skipped without blocking recovery of the others', async () => {
      const store = new JsonFileInstanceStore(dir);
      const engine = new StateMachineEngine(store);
      engine.register(createConfirmationMachine());
      const good = await engine.start('high-risk-confirmation', makeContext('user-good'), { amount: 1 });

      await fs.writeFile(path.join(dir, 'corrupt-instance.json'), '{ not valid json', 'utf8');

      const engineAfter = new StateMachineEngine(store);
      engineAfter.register(createConfirmationMachine());
      await expect(engineAfter.rehydrate()).resolves.not.toThrow();
      expect(engineAfter.getInstance<ConfirmState>(good.id)?.state.amount).toBe(1);
    });

    it('failure case: load() returns undefined for a missing instance rather than throwing', async () => {
      const store = new JsonFileInstanceStore(dir);
      await expect(store.load('does-not-exist')).resolves.toBeUndefined();
    });

    it('delete() on a missing instance is a no-op, not an error', async () => {
      const store = new JsonFileInstanceStore(dir);
      await expect(store.delete('does-not-exist')).resolves.toBeUndefined();
    });
  });
});
