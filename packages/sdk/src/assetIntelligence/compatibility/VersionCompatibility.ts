/**
 * Version Compatibility
 * Version compatibility checks for SDK and protocol
 */

import { CompatibilityResult } from '../core/types';
import { parseAssetCompatibilityMetadata } from './metadataSchema';

export interface VersionRule {
  minVersion: string;
  maxVersion?: string;
  requiredFeatures: string[];
  deprecatedFeatures: string[];
}

export class VersionCompatibility {
  private rules: Map<string, VersionRule>;

  async checkMetadata(component: string, input: unknown): Promise<CompatibilityResult> {
    const metadata = parseAssetCompatibilityMetadata(input);
    const declaration = Object.prototype.hasOwnProperty.call(metadata.versions, component)
      ? metadata.versions[component] : undefined;
    if (!declaration) return {
      compatible: false, reasons: [`No version declaration for ${component}`], warnings: [], lastChecked: Date.now(),
    };
    return this.checkCompatibility(component, declaration.version, declaration.features);
  }

  constructor() {
    this.rules = new Map();
    this.initializeRules();
  }

  /**
   * Initialize version rules
   */
  private initializeRules(): void {
    // SDK version rules
    this.rules.set('sdk', {
      minVersion: '2.0.0',
      maxVersion: '3.0.0',
      requiredFeatures: ['soroban_support', 'asset_intelligence'],
      deprecatedFeatures: ['legacy_metadata', 'old_asset_cache'],
    });

    // Protocol version rules
    this.rules.set('protocol', {
      minVersion: '1.0.0',
      requiredFeatures: ['rbac', 'flash_loan_guard'],
      deprecatedFeatures: ['legacy_auth'],
    });
  }

  /**
   * Check version compatibility.
   *
   * `declaredFeatures`, when provided, is the feature list the caller's
   * actual version declares as available. It is matched against the
   * component's rule to find:
   *  - a required feature the version does not declare (a `reasons` entry,
   *    making the result incompatible);
   *  - a declared feature the rule marks deprecated (a `warnings` entry);
   *  - a declared feature the rule does not recognize at all, as either
   *    required or deprecated -- reported explicitly as unknown rather than
   *    silently ignored (a `warnings` entry).
   * When omitted, no feature-level check is performed and that omission is
   * itself reported as a warning, so a caller can't mistake "not checked"
   * for "checked and fine".
   */
  async checkCompatibility(
    component: string,
    version: string,
    declaredFeatures?: string[]
  ): Promise<CompatibilityResult> {
    const rule = this.rules.get(component);

    if (!rule) {
      return {
        compatible: true,
        reasons: [],
        warnings: [`No version rules defined for component ${component}`],
        lastChecked: Date.now(),
      };
    }

    const reasons: string[] = [];
    const warnings: string[] = [];

    // Check minimum version
    if (!this.meetsMinVersion(version, rule.minVersion)) {
      reasons.push(`Version ${version} is below minimum required version ${rule.minVersion}`);
    }

    // Check maximum version
    if (rule.maxVersion && !this.meetsMaxVersion(version, rule.maxVersion)) {
      reasons.push(`Version ${version} exceeds maximum supported version ${rule.maxVersion}`);
    }

    this.checkFeatureAvailability(component, version, rule, declaredFeatures, reasons, warnings);

    const compatible = reasons.length === 0;

    return {
      compatible,
      reasons,
      warnings,
      lastChecked: Date.now(),
    };
  }

  /**
   * Maps a version's declared features against the rule's required and
   * deprecated feature lists, mutating `reasons`/`warnings` in place.
   */
  private checkFeatureAvailability(
    component: string,
    version: string,
    rule: VersionRule,
    declaredFeatures: string[] | undefined,
    reasons: string[],
    warnings: string[]
  ): void {
    if (!declaredFeatures) {
      warnings.push(
        `No feature declarations provided for component ${component} version ${version}; feature-level compatibility was not checked`
      );
      return;
    }

    for (const required of rule.requiredFeatures) {
      if (!declaredFeatures.includes(required)) {
        reasons.push(
          `Required feature '${required}' is not declared as available in ${component} version ${version}`
        );
      }
    }

    const knownFeatures = new Set([...rule.requiredFeatures, ...rule.deprecatedFeatures]);

    for (const feature of declaredFeatures) {
      if (rule.deprecatedFeatures.includes(feature)) {
        warnings.push(`Feature '${feature}' is deprecated for component ${component}`);
      } else if (!knownFeatures.has(feature)) {
        warnings.push(
          `Unknown feature '${feature}' declared for component ${component} version ${version}`
        );
      }
    }
  }

  /**
   * Check if version meets minimum requirement
   */
  private meetsMinVersion(version: string, minVersion: string): boolean {
    return this.compareVersions(version, minVersion) >= 0;
  }

  /**
   * Check if version meets maximum requirement
   */
  private meetsMaxVersion(version: string, maxVersion: string): boolean {
    return this.compareVersions(version, maxVersion) <= 0;
  }

  /**
   * Compare two version strings
   * Returns: -1 if v1 < v2, 0 if v1 == v2, 1 if v1 > v2
   *
   * Handles a semver-style prerelease suffix ("2.1.0-beta.1"): the numeric
   * core is compared first, and when it's equal a prerelease version is
   * treated as lower than its corresponding release (matching semver
   * precedence), so "2.1.0-beta.1" < "2.1.0" < "2.1.0+build" is unaffected
   * by build metadata (ignored, same as the core-only comparison before).
   */
  private compareVersions(v1: string, v2: string): number {
    const parsed1 = this.parseVersion(v1);
    const parsed2 = this.parseVersion(v2);

    const maxLength = Math.max(parsed1.core.length, parsed2.core.length);

    for (let i = 0; i < maxLength; i++) {
      const p1 = parsed1.core[i] ?? 0;
      const p2 = parsed2.core[i] ?? 0;

      if (p1 < p2) return -1;
      if (p1 > p2) return 1;
    }

    if (parsed1.prerelease === null && parsed2.prerelease !== null) return 1;
    if (parsed1.prerelease !== null && parsed2.prerelease === null) return -1;
    if (parsed1.prerelease !== null && parsed2.prerelease !== null) {
      if (parsed1.prerelease < parsed2.prerelease) return -1;
      if (parsed1.prerelease > parsed2.prerelease) return 1;
    }

    return 0;
  }

  /**
   * Splits a version string into its numeric core components and an
   * optional prerelease tag (the text after the first '-').
   */
  private parseVersion(version: string): { core: number[]; prerelease: string | null } {
    const hyphenIndex = version.indexOf('-');
    const corePart = hyphenIndex === -1 ? version : version.slice(0, hyphenIndex);
    const prerelease = hyphenIndex === -1 ? null : version.slice(hyphenIndex + 1);

    const core = corePart.split('.').map((part) => {
      const n = Number(part);
      return Number.isFinite(n) ? n : 0;
    });

    return { core, prerelease };
  }

  /**
   * Add version rule
   */
  addRule(component: string, rule: VersionRule): void {
    this.rules.set(component, rule);
  }

  /**
   * Update version rule
   */
  updateRule(component: string, updates: Partial<VersionRule>): void {
    const existing = this.rules.get(component);
    if (existing) {
      this.rules.set(component, { ...existing, ...updates });
    }
  }

  /**
   * Remove version rule
   */
  removeRule(component: string): void {
    this.rules.delete(component);
  }

  /**
   * Get version rule
   */
  getRule(component: string): VersionRule | undefined {
    return this.rules.get(component);
  }
}
