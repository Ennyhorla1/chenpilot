/**
 * State Machine Instance Stores
 * Pluggable persistence for StateMachineEngine instances (see #1242).
 */

import { promises as fs } from 'fs';
import * as path from 'path';
import { StateMachineInstance, StateMachineInstanceStore } from './core.js';

/**
 * Default store: keeps instances in memory only. Matches the engine's
 * original pre-persistence behavior exactly — nothing survives a restart.
 */
export class InMemoryInstanceStore implements StateMachineInstanceStore {
  private instances = new Map<string, StateMachineInstance>();

  async save(instance: StateMachineInstance): Promise<void> {
    this.instances.set(instance.id, structuredClone(instance));
  }

  async load(instanceId: string): Promise<StateMachineInstance | undefined> {
    const instance = this.instances.get(instanceId);
    return instance ? structuredClone(instance) : undefined;
  }

  async loadAll(): Promise<StateMachineInstance[]> {
    return Array.from(this.instances.values()).map((instance) => structuredClone(instance));
  }

  async delete(instanceId: string): Promise<void> {
    this.instances.delete(instanceId);
  }
}

/**
 * Durable store that persists each instance as one JSON file on disk.
 * Survives a bot process restart: `loadAll()` reads back every pending
 * instance so the engine can rehydrate (see `StateMachineEngine.rehydrate`).
 */
export class JsonFileInstanceStore implements StateMachineInstanceStore {
  constructor(private readonly directory: string) {}

  private pathFor(instanceId: string): string {
    // Instance IDs are generated internally (machineId:userId:timestamp:random)
    // and never taken directly from untrusted Discord input, but encode them
    // defensively anyway before using them as a filename component.
    return path.join(this.directory, `${encodeURIComponent(instanceId)}.json`);
  }

  private async ensureDirectory(): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true });
  }

  async save(instance: StateMachineInstance): Promise<void> {
    await this.ensureDirectory();
    const tmpPath = `${this.pathFor(instance.id)}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(instance), 'utf8');
    await fs.rename(tmpPath, this.pathFor(instance.id));
  }

  async load(instanceId: string): Promise<StateMachineInstance | undefined> {
    try {
      const raw = await fs.readFile(this.pathFor(instanceId), 'utf8');
      return JSON.parse(raw) as StateMachineInstance;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async loadAll(): Promise<StateMachineInstance[]> {
    await this.ensureDirectory();
    const files = await fs.readdir(this.directory);
    const instances: StateMachineInstance[] = [];

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(this.directory, file), 'utf8');
        instances.push(JSON.parse(raw) as StateMachineInstance);
      } catch {
        // A partially-written or corrupt file must not block recovery of
        // every other pending confirmation.
        continue;
      }
    }

    return instances;
  }

  async delete(instanceId: string): Promise<void> {
    try {
      await fs.unlink(this.pathFor(instanceId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
