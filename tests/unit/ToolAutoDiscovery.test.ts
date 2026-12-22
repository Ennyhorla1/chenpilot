import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  DEFAULT_REGISTERED_MODULES,
  DEFAULT_TRUSTED_ROOT,
  RegisteredToolModule,
  ToolAutoDiscovery,
  ToolAutoDiscoveryError,
} from "../../src/Agents/registry/ToolAutoDiscovery";
import { ToolDefinition, ToolMetadata } from "../../src/Agents/registry/ToolMetadata";
import { ToolRegistry } from "../../src/Agents/registry/ToolRegistry";

function makeValidTool(
  name: string,
  overrides: Partial<ToolMetadata> = {}
): ToolDefinition {
  return {
    metadata: {
      name,
      description: `Test tool ${name}`,
      parameters: {
        input: {
          type: "string",
          description: "Input value",
          required: true,
        },
      },
      examples: [`Run ${name}`],
      category: "test",
      version: "1.0.0",
      riskLevel: "low",
      capabilities: ["read"],
      ...overrides,
    },
    execute: async () => ({
      action: name,
      status: "success",
      data: { ok: true },
    }),
  };
}

describe("ToolAutoDiscovery (#1339)", () => {
  let tempDir: string;
  let trustedRoot: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-discovery-test-"));
    trustedRoot = path.join(tempDir, "trusted-tools");
    fs.mkdirSync(trustedRoot, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("Success & Configuration", () => {
    it("exposes explicit default trusted root and registered modules", () => {
      expect(path.basename(DEFAULT_TRUSTED_ROOT)).toBe("tools");
      expect(DEFAULT_REGISTERED_MODULES.length).toBeGreaterThan(0);
      for (const mod of DEFAULT_REGISTERED_MODULES) {
        expect(mod.modulePath).toBeTruthy();
        expect(mod.exportName).toBeTruthy();
      }
    });

    it("discovers and registers instance and constructor exports from trusted roots", async () => {
      const registry = new ToolRegistry();
      const alphaTool = makeValidTool("alpha_tool");

      class BetaTool {
        metadata = makeValidTool("beta_tool").metadata;
        async execute() {
          return { action: "beta_tool", status: "success" as const };
        }
      }

      const modulesByPath: Record<string, Record<string, unknown>> = {
        [path.resolve(trustedRoot, "alpha")]: { alphaTool },
        [path.resolve(trustedRoot, "beta")]: { BetaTool },
      };

      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [
          { modulePath: "alpha", exportName: "alphaTool" },
          { modulePath: "beta", exportName: "BetaTool", isConstructor: true },
        ],
        registry,
        moduleLoader: async (resolvedPath) => modulesByPath[resolvedPath],
      });

      await discovery.initialize();

      expect(discovery.isInitialized()).toBe(true);
      expect(discovery.getRegisteredTools().map((t) => t.metadata.name)).toEqual([
        "alpha_tool",
        "beta_tool",
      ]);
      expect(discovery.getTool("alpha_tool")).toBeDefined();
      expect(discovery.getTool("beta_tool")).toBeDefined();
      expect(discovery.getLastFingerprint()).toMatch(/^[a-f0-9]{64}$/);

      // Idempotent second initialize() call
      await discovery.initialize();
      expect(discovery.getRegisteredTools()).toHaveLength(2);
    });

    it("loads a single explicitly registered module by relative or absolute trusted path", async () => {
      const registry = new ToolRegistry();
      const alphaTool = makeValidTool("alpha_tool");
      const resolvedAlpha = path.resolve(trustedRoot, "alpha");

      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [{ modulePath: "alpha", exportName: "alphaTool" }],
        registry,
        moduleLoader: async (resolvedPath) =>
          resolvedPath === resolvedAlpha ? { alphaTool } : {},
      });

      const loadedFromRel = await discovery.loadRegisteredModule("alpha");
      const loadedFromAbs = await discovery.loadRegisteredModule(resolvedAlpha);

      expect(loadedFromRel.metadata.name).toBe("alpha_tool");
      expect(loadedFromAbs.metadata.name).toBe("alpha_tool");
    });

    it("returns defensive copies from getTrustedRoots and getRegisteredModules", () => {
      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [{ modulePath: "alpha", exportName: "alphaTool" }],
      });

      const roots = discovery.getTrustedRoots();
      roots.push(path.join(tempDir, "evil"));
      const mods = discovery.getRegisteredModules();
      mods[0].exportName = "tampered";

      expect(discovery.getTrustedRoots()).toEqual([path.resolve(trustedRoot)]);
      expect(discovery.getRegisteredModules()).toEqual([
        { modulePath: "alpha", exportName: "alphaTool" },
      ]);
    });
  });

  describe("Deterministic Discovery", () => {
    it("discovers tools in deterministic order and produces identical fingerprints regardless of input order", async () => {
      const toolA = makeValidTool("alpha_tool");
      const toolM = makeValidTool("middle_tool");
      const toolZ = makeValidTool("zeta_tool");

      const modulesByPath: Record<string, Record<string, unknown>> = {
        [path.resolve(trustedRoot, "a_mod")]: { toolA },
        [path.resolve(trustedRoot, "m_mod")]: { toolM },
        [path.resolve(trustedRoot, "z_mod")]: { toolZ },
      };

      const orderOne: RegisteredToolModule[] = [
        { modulePath: "z_mod", exportName: "toolZ" },
        { modulePath: "a_mod", exportName: "toolA" },
        { modulePath: "m_mod", exportName: "toolM" },
      ];
      const orderTwo: RegisteredToolModule[] = [
        { modulePath: "m_mod", exportName: "toolM" },
        { modulePath: "z_mod", exportName: "toolZ" },
        { modulePath: "a_mod", exportName: "toolA" },
      ];

      const loadOrder1: string[] = [];
      const discovery1 = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: orderOne,
        registry: new ToolRegistry(),
        moduleLoader: async (resolvedPath) => {
          loadOrder1.push(path.basename(resolvedPath));
          return modulesByPath[resolvedPath];
        },
      });

      const loadOrder2: string[] = [];
      const discovery2 = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: orderTwo,
        registry: new ToolRegistry(),
        moduleLoader: async (resolvedPath) => {
          loadOrder2.push(path.basename(resolvedPath));
          return modulesByPath[resolvedPath];
        },
      });

      await discovery1.initialize();
      await discovery2.initialize();

      expect(loadOrder1).toEqual(["a_mod", "m_mod", "z_mod"]);
      expect(loadOrder2).toEqual(["a_mod", "m_mod", "z_mod"]);
      expect(discovery1.getLastFingerprint()).toBe(
        discovery2.getLastFingerprint()
      );
      expect(discovery1.getRegisteredTools().map((t) => t.metadata.name)).toEqual(
        discovery2.getRegisteredTools().map((t) => t.metadata.name)
      );
    });
  });

  describe("Trusted Root Boundary Enforcement", () => {
    it("rejects relative path traversal outside trusted roots", async () => {
      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [
          { modulePath: "../outsideTool", exportName: "outsideTool" },
        ],
        registry: new ToolRegistry(),
        moduleLoader: async () => ({}),
      });

      await expect(discovery.initialize()).rejects.toMatchObject({
        name: "ToolAutoDiscoveryError",
        code: "OUTSIDE_TRUSTED_ROOT",
      });

      await expect(
        discovery.loadRegisteredModule("../outsideTool")
      ).rejects.toMatchObject({
        code: "OUTSIDE_TRUSTED_ROOT",
      });
    });

    it("rejects absolute paths outside trusted roots and sibling prefix paths", async () => {
      const outsidePath = path.join(tempDir, "outside", "evilTool");
      const siblingPrefixPath = path.join(
        tempDir,
        "trusted-tools-evil",
        "evilTool"
      );

      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [],
        registry: new ToolRegistry(),
        moduleLoader: async () => ({}),
      });

      await expect(
        discovery.loadRegisteredModule(outsidePath)
      ).rejects.toMatchObject({
        code: "OUTSIDE_TRUSTED_ROOT",
      });

      await expect(
        discovery.loadRegisteredModule(siblingPrefixPath)
      ).rejects.toMatchObject({
        code: "OUTSIDE_TRUSTED_ROOT",
      });
    });

    it("rejects empty, root-only, and null-byte module paths", async () => {
      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [],
        registry: new ToolRegistry(),
      });

      for (const badPath of ["", "   ", ".", "alpha\0.ts"]) {
        await expect(
          discovery.loadRegisteredModule(badPath)
        ).rejects.toMatchObject({
          code: "OUTSIDE_TRUSTED_ROOT",
        });
      }
    });

    it("rejects discovery when trustedRoots is empty", async () => {
      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [],
        registeredModules: [{ modulePath: "alpha", exportName: "alphaTool" }],
        registry: new ToolRegistry(),
      });

      await expect(discovery.initialize()).rejects.toMatchObject({
        code: "INVALID_CONFIGURATION",
      });

      await expect(
        discovery.loadRegisteredModule("alpha")
      ).rejects.toMatchObject({
        code: "OUTSIDE_TRUSTED_ROOT",
      });
    });

    it("rejects symlinks inside trusted root that resolve outside trusted root", async () => {
      const outsideFile = path.join(tempDir, "outside.js");
      fs.writeFileSync(outsideFile, "module.exports = {};");
      const symlinkPath = path.join(trustedRoot, "escape.js");

      let symlinkCreated = false;
      try {
        fs.symlinkSync(outsideFile, symlinkPath);
        symlinkCreated = true;
      } catch {
        // On Windows without Developer Mode / admin, symlink creation may throw EPERM
      }

      if (!symlinkCreated) {
        return;
      }

      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [{ modulePath: "escape", exportName: "escapeTool" }],
        registry: new ToolRegistry(),
        moduleLoader: async () => ({ escapeTool: makeValidTool("escape_tool") }),
      });

      await expect(discovery.initialize()).rejects.toMatchObject({
        code: "OUTSIDE_TRUSTED_ROOT",
      });
    });
  });

  describe("Unregistered Module Rejection", () => {
    it("rejects attempts to load an unregistered module even inside a trusted root", async () => {
      const alphaTool = makeValidTool("alpha_tool");
      const rogueTool = makeValidTool("rogue_tool");

      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [{ modulePath: "alpha", exportName: "alphaTool" }],
        registry: new ToolRegistry(),
        moduleLoader: async (resolvedPath) => {
          if (resolvedPath.endsWith("rogue")) return { rogueTool };
          return { alphaTool };
        },
      });

      await expect(
        discovery.loadRegisteredModule("rogue")
      ).rejects.toMatchObject({
        name: "ToolAutoDiscoveryError",
        code: "UNREGISTERED_MODULE",
      });

      await expect(
        discovery.loadRegisteredModule(path.join(trustedRoot, "rogue"))
      ).rejects.toMatchObject({
        code: "UNREGISTERED_MODULE",
      });
    });
  });

  describe("Duplicate Tool Names", () => {
    it("rejects duplicate tool names across registered modules", async () => {
      const toolOne = makeValidTool("shared_name", { version: "1.0.0" });
      const toolTwo = makeValidTool("shared_name", { version: "2.0.0" });

      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [
          { modulePath: "modA", exportName: "toolOne" },
          { modulePath: "modB", exportName: "toolTwo" },
        ],
        registry: new ToolRegistry(),
        moduleLoader: async (resolvedPath) =>
          resolvedPath.endsWith("modA") ? { toolOne } : { toolTwo },
      });

      await expect(discovery.initialize()).rejects.toThrow(
        /Duplicate tool name 'shared_name'/
      );
      await expect(discovery.initialize()).rejects.toBeInstanceOf(
        ToolAutoDiscoveryError
      );
    });

    it("rejects a discovered tool whose name is already in the target registry", async () => {
      const registry = new ToolRegistry();
      const existing = makeValidTool("existing_tool");
      registry.register(existing);

      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [{ modulePath: "modA", exportName: "existing" }],
        registry,
        moduleLoader: async () => ({ existing }),
      });

      await expect(discovery.initialize()).rejects.toMatchObject({
        code: "DUPLICATE_TOOL_NAME",
      });
    });
  });

  describe("Malformed Exports", () => {
    it("rejects modules returning null or non-object exports", async () => {
      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [{ modulePath: "bad", exportName: "badTool" }],
        registry: new ToolRegistry(),
        moduleLoader: async () => null as unknown as Record<string, unknown>,
      });

      await expect(discovery.initialize()).rejects.toMatchObject({
        code: "MALFORMED_EXPORT",
      });
    });

    it("rejects missing named exports", async () => {
      const discovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [{ modulePath: "missing", exportName: "missingTool" }],
        registry: new ToolRegistry(),
        moduleLoader: async () => ({ otherTool: makeValidTool("other_tool") }),
      });

      await expect(discovery.initialize()).rejects.toMatchObject({
        code: "MALFORMED_EXPORT",
      });
    });

    it("rejects constructor exports that are not functions or throw on instantiation", async () => {
      const nonFuncDiscovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [
          { modulePath: "badCtor", exportName: "BadCtor", isConstructor: true },
        ],
        registry: new ToolRegistry(),
        moduleLoader: async () => ({ BadCtor: { notAFunction: true } }),
      });

      await expect(nonFuncDiscovery.initialize()).rejects.toMatchObject({
        code: "MALFORMED_EXPORT",
      });

      class ThrowingTool {
        constructor() {
          throw new Error("boom");
        }
      }

      const throwingDiscovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [
          {
            modulePath: "throwCtor",
            exportName: "ThrowingTool",
            isConstructor: true,
          },
        ],
        registry: new ToolRegistry(),
        moduleLoader: async () => ({ ThrowingTool }),
      });

      await expect(throwingDiscovery.initialize()).rejects.toMatchObject({
        code: "MALFORMED_EXPORT",
      });
    });

    it("rejects exported tools missing execute() or with invalid metadata schema", async () => {
      const missingExecuteDiscovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [{ modulePath: "noExec", exportName: "noExecTool" }],
        registry: new ToolRegistry(),
        moduleLoader: async () => ({
          noExecTool: { metadata: makeValidTool("no_exec").metadata },
        }),
      });

      await expect(missingExecuteDiscovery.initialize()).rejects.toMatchObject({
        code: "MALFORMED_EXPORT",
      });

      const invalidMetaDiscovery = ToolAutoDiscovery.create({
        trustedRoots: [trustedRoot],
        registeredModules: [{ modulePath: "badMeta", exportName: "badMetaTool" }],
        registry: new ToolRegistry(),
        moduleLoader: async () => ({
          badMetaTool: makeValidTool("invalid name!@#", {
            version: "not-semver",
          }),
        }),
      });

      await expect(invalidMetaDiscovery.initialize()).rejects.toMatchObject({
        code: "MALFORMED_EXPORT",
      });
    });
  });
});
