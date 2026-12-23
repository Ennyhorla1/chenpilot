import * as fs from "fs";
import * as path from "path";
import { ToolDefinition } from "./ToolMetadata";
import { ToolRegistry, toolRegistry } from "./ToolRegistry";
import {
  getDeterministicRegistryFingerprint,
  validateToolMetadataSchema,
} from "./ToolSanitizer";
import logger from "../../config/logger";

export type ToolAutoDiscoveryErrorCode =
  | "OUTSIDE_TRUSTED_ROOT"
  | "UNREGISTERED_MODULE"
  | "MALFORMED_EXPORT"
  | "DUPLICATE_TOOL_NAME"
  | "INVALID_CONFIGURATION";

export class ToolAutoDiscoveryError extends Error {
  public readonly code: ToolAutoDiscoveryErrorCode;

  constructor(code: ToolAutoDiscoveryErrorCode, message: string) {
    super(message);
    this.name = "ToolAutoDiscoveryError";
    this.code = code;
  }
}

export interface RegisteredToolModule {
  /** Module path relative to a trusted root (or absolute path inside a trusted root). */
  modulePath: string;
  /** Named export to load from the module. */
  exportName: string;
  /** Whether the export is a class constructor that must be instantiated with `new`. */
  isConstructor?: boolean;
}

export interface ToolAutoDiscoveryConfig {
  /** Configured trusted root directories from which tool modules may be loaded. */
  trustedRoots?: string[];
  /** Explicit allowlist of registered tool modules permitted for discovery. */
  registeredModules?: RegisteredToolModule[];
  /** Registry instance to register discovered tools into (defaults to global toolRegistry). */
  registry?: ToolRegistry;
  /** Optional custom module loader (defaults to dynamic import). */
  moduleLoader?: (resolvedPath: string) => Promise<Record<string, unknown>>;
}

export const DEFAULT_TRUSTED_ROOT = path.resolve(__dirname, "../tools");

export const DEFAULT_REGISTERED_MODULES: readonly RegisteredToolModule[] = [
  { modulePath: "contact", exportName: "contactTool" },
  { modulePath: "liquidityPoolStats", exportName: "liquidityPoolStatsTool" },
  { modulePath: "meta", exportName: "metaTool" },
  { modulePath: "price", exportName: "PriceTool", isConstructor: true },
  { modulePath: "qatool", exportName: "qaTool" },
  { modulePath: "riskAnalysis", exportName: "riskAnalysisTool" },
  { modulePath: "soroban", exportName: "sorobanTool" },
  {
    modulePath: "sorobanContractState",
    exportName: "sorobanContractStateTool",
  },
  { modulePath: "strategyRegistry", exportName: "strategyRegistryTool" },
  { modulePath: "swap", exportName: "swapTool" },
  { modulePath: "wallet", exportName: "walletTool" },
];

interface ResolvedModuleEntry {
  spec: RegisteredToolModule;
  resolvedPath: string;
  canonicalKey: string;
}

function compareLexicographically(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function stripKnownExtension(filePath: string): string {
  return filePath.replace(/\.(ts|js|mjs|cjs)$/i, "");
}

function findExistingModuleFile(candidatePath: string): string | null {
  const candidates = [
    candidatePath,
    `${candidatePath}.ts`,
    `${candidatePath}.js`,
    `${candidatePath}.mjs`,
    `${candidatePath}.cjs`,
  ];

  for (const file of candidates) {
    try {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        return file;
      }
    } catch {
      // Ignore filesystem stat errors and continue checking candidates
    }
  }

  return null;
}

export class ToolAutoDiscovery {
  private static instance: ToolAutoDiscovery;
  private initialized = false;
  private trustedRoots: string[];
  private registeredModules: RegisteredToolModule[];
  private registry: ToolRegistry;
  private moduleLoader: (
    resolvedPath: string
  ) => Promise<Record<string, unknown>>;
  private lastFingerprint: string | null = null;

  private constructor(config?: ToolAutoDiscoveryConfig) {
    const roots = config?.trustedRoots ?? [DEFAULT_TRUSTED_ROOT];
    this.trustedRoots = roots.map((root) => path.resolve(root));
    this.registeredModules = [
      ...(config?.registeredModules ?? DEFAULT_REGISTERED_MODULES),
    ];
    this.registry = config?.registry ?? toolRegistry;
    this.moduleLoader =
      config?.moduleLoader ??
      ((resolvedPath: string) =>
        import(resolvedPath) as Promise<Record<string, unknown>>);
  }

  static getInstance(): ToolAutoDiscovery {
    if (!ToolAutoDiscovery.instance) {
      ToolAutoDiscovery.instance = new ToolAutoDiscovery();
    }
    return ToolAutoDiscovery.instance;
  }

  /**
   * Create an isolated ToolAutoDiscovery instance with explicit configuration.
   */
  static create(config?: ToolAutoDiscoveryConfig): ToolAutoDiscovery {
    return new ToolAutoDiscovery(config);
  }

  getTrustedRoots(): string[] {
    return [...this.trustedRoots];
  }

  getRegisteredModules(): RegisteredToolModule[] {
    return this.registeredModules.map((m) => ({ ...m }));
  }

  getLastFingerprint(): string | null {
    return this.lastFingerprint;
  }

  /**
   * Initialize the tool registry by discovering and validating only
   * explicitly registered modules within configured trusted roots.
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    try {
      const discoveredTools = await this.discoverRegisteredModules();

      const seenNames = new Set<string>();
      for (const tool of discoveredTools) {
        const toolName = tool.metadata.name;
        if (seenNames.has(toolName) || this.registry.getTool(toolName)) {
          throw new ToolAutoDiscoveryError(
            "DUPLICATE_TOOL_NAME",
            `Duplicate tool name '${toolName}' encountered during discovery`
          );
        }
        seenNames.add(toolName);
        this.registry.register(tool);
      }

      const { fingerprint } = getDeterministicRegistryFingerprint(discoveredTools);
      this.lastFingerprint = fingerprint;

      const validation = this.registry.validateRegistry();
      if (!validation.valid) {
        logger.error("Tool registry validation failed", {
          errors: validation.errors,
        });
      }

      this.initialized = true;
      logger.info("Tool registry initialized", {
        toolCount: this.registry.getAllTools().length,
        fingerprint,
      });
    } catch (error) {
      logger.error("Failed to initialize tool registry", { error });
      throw error;
    }
  }

  /**
   * Load a single tool module by path, enforcing both trusted-root boundaries
   * and the explicit registered-module allowlist.
   */
  async loadRegisteredModule(modulePath: string): Promise<ToolDefinition> {
    const resolvedTarget = this.resolveWithinTrustedRoots(modulePath);
    const normalizedTarget = stripKnownExtension(resolvedTarget);

    const registeredEntries = this.resolveRegisteredEntries();
    const match = registeredEntries.find(
      (entry) =>
        entry.canonicalKey === normalizedTarget ||
        entry.resolvedPath === resolvedTarget
    );

    if (!match) {
      throw new ToolAutoDiscoveryError(
        "UNREGISTERED_MODULE",
        `Module '${modulePath}' is not in the explicitly registered module allowlist`
      );
    }

    return this.loadAndValidateModule(match);
  }

  getRegisteredTools(): ToolDefinition[] {
    return this.registry.getAllTools();
  }

  getTool(name: string): ToolDefinition | undefined {
    return this.registry.getTool(name);
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Deterministically resolve, load, and validate all explicitly registered
   * modules within configured trusted roots.
   */
  private async discoverRegisteredModules(): Promise<ToolDefinition[]> {
    const resolvedEntries = this.resolveRegisteredEntries();
    const discovered: ToolDefinition[] = [];

    for (const entry of resolvedEntries) {
      const tool = await this.loadAndValidateModule(entry);
      discovered.push(tool);
    }

    return discovered;
  }

  private resolveRegisteredEntries(): ResolvedModuleEntry[] {
    if (this.trustedRoots.length === 0 && this.registeredModules.length > 0) {
      throw new ToolAutoDiscoveryError(
        "INVALID_CONFIGURATION",
        "No trusted roots configured for tool auto-discovery"
      );
    }

    const entries: ResolvedModuleEntry[] = this.registeredModules.map((spec) => {
      if (!spec.exportName || typeof spec.exportName !== "string") {
        throw new ToolAutoDiscoveryError(
          "INVALID_CONFIGURATION",
          `Registered module '${spec.modulePath}' must specify a non-empty exportName`
        );
      }

      const resolvedPath = this.resolveWithinTrustedRoots(spec.modulePath);
      const canonicalKey = stripKnownExtension(resolvedPath);
      return {
        spec,
        resolvedPath,
        canonicalKey,
      };
    });

    entries.sort((a, b) => {
      const pathCmp = compareLexicographically(a.canonicalKey, b.canonicalKey);
      if (pathCmp !== 0) {
        return pathCmp;
      }
      return compareLexicographically(a.spec.exportName, b.spec.exportName);
    });

    return entries;
  }

  private resolveWithinTrustedRoots(modulePath: string): string {
    if (!modulePath || typeof modulePath !== "string" || !modulePath.trim()) {
      throw new ToolAutoDiscoveryError(
        "OUTSIDE_TRUSTED_ROOT",
        "Module path must be a non-empty string"
      );
    }

    if (modulePath.includes("\0")) {
      throw new ToolAutoDiscoveryError(
        "OUTSIDE_TRUSTED_ROOT",
        `Module path '${modulePath}' contains invalid null byte`
      );
    }

    if (this.trustedRoots.length === 0) {
      throw new ToolAutoDiscoveryError(
        "OUTSIDE_TRUSTED_ROOT",
        `Module path '${modulePath}' rejected: no trusted roots configured`
      );
    }

    const isAbs = path.isAbsolute(modulePath);

    for (const root of this.trustedRoots) {
      const candidate = isAbs
        ? path.resolve(modulePath)
        : path.resolve(root, modulePath);

      if (!this.isPathWithinRoot(candidate, root)) {
        continue;
      }

      // If a real file exists on disk, verify its realpath does not escape via symlink
      const existingFile = findExistingModuleFile(candidate);
      if (existingFile && fs.existsSync(root)) {
        const realRoot = fs.realpathSync(root);
        const realTarget = fs.realpathSync(existingFile);
        if (!this.isPathWithinRoot(realTarget, realRoot)) {
          throw new ToolAutoDiscoveryError(
            "OUTSIDE_TRUSTED_ROOT",
            `Module path '${modulePath}' resolves outside trusted root '${root}' via symlink`
          );
        }
      }

      return candidate;
    }

    throw new ToolAutoDiscoveryError(
      "OUTSIDE_TRUSTED_ROOT",
      `Module path '${modulePath}' is outside configured trusted roots`
    );
  }

  private isPathWithinRoot(targetPath: string, rootPath: string): boolean {
    const normalizedRoot = path.resolve(rootPath);
    const normalizedTarget = path.resolve(targetPath);
    const rel = path.relative(normalizedRoot, normalizedTarget);

    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  }

  private async loadAndValidateModule(
    entry: ResolvedModuleEntry
  ): Promise<ToolDefinition> {
    const { spec, resolvedPath } = entry;
    const mod = await this.moduleLoader(resolvedPath);

    if (!mod || typeof mod !== "object") {
      throw new ToolAutoDiscoveryError(
        "MALFORMED_EXPORT",
        `Malformed module '${spec.modulePath}': expected an object of exports`
      );
    }

    const exported = mod[spec.exportName];
    if (exported === undefined || exported === null) {
      throw new ToolAutoDiscoveryError(
        "MALFORMED_EXPORT",
        `Malformed tool export '${spec.exportName}' from '${spec.modulePath}': export is missing or null`
      );
    }

    let instance: unknown;
    if (spec.isConstructor || typeof exported === "function") {
      if (typeof exported !== "function") {
        throw new ToolAutoDiscoveryError(
          "MALFORMED_EXPORT",
          `Malformed tool export '${spec.exportName}' from '${spec.modulePath}': expected a constructor function`
        );
      }
      try {
        instance = new (exported as new () => unknown)();
      } catch (err) {
        throw new ToolAutoDiscoveryError(
          "MALFORMED_EXPORT",
          `Malformed tool export '${spec.exportName}' from '${spec.modulePath}': failed to instantiate (${
            err instanceof Error ? err.message : String(err)
          })`
        );
      }
    } else {
      instance = exported;
    }

    if (!instance || typeof instance !== "object") {
      throw new ToolAutoDiscoveryError(
        "MALFORMED_EXPORT",
        `Malformed tool export '${spec.exportName}' from '${spec.modulePath}': expected a tool object`
      );
    }

    const candidateTool = instance as Partial<ToolDefinition>;
    if (typeof candidateTool.execute !== "function") {
      throw new ToolAutoDiscoveryError(
        "MALFORMED_EXPORT",
        `Malformed tool export '${spec.exportName}' from '${spec.modulePath}': missing execute() method`
      );
    }

    if (!candidateTool.metadata || typeof candidateTool.metadata !== "object") {
      throw new ToolAutoDiscoveryError(
        "MALFORMED_EXPORT",
        `Malformed tool export '${spec.exportName}' from '${spec.modulePath}': missing metadata object`
      );
    }

    const schemaValidation = validateToolMetadataSchema(candidateTool.metadata);
    if (!schemaValidation.valid) {
      throw new ToolAutoDiscoveryError(
        "MALFORMED_EXPORT",
        `Malformed tool export '${spec.exportName}' from '${spec.modulePath}': ${schemaValidation.errors.join("; ")}`
      );
    }

    return candidateTool as ToolDefinition;
  }
}

export const toolAutoDiscovery = ToolAutoDiscovery.getInstance();
