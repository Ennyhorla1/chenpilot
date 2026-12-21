/**
 * Network Compatibility
 * Network-specific compatibility rules
 */

import { Asset, Network, CompatibilityResult, CompatibilityContext } from '../core/types';
import type { AbortSignalLike } from '../../types';
import { throwIfAborted } from '../../abort';
import { parseAssetCompatibilityMetadata } from './metadataSchema';

export interface NetworkRule {
  network: Network;
  allowedOperations: string[];
  blockedIssuers: string[];
  requiredFeatures: string[];
}

export class NetworkCompatibility {
  private rules: Map<Network, NetworkRule>;

  constructor() {
    this.rules = new Map();
    this.initializeRules();
  }

  /**
   * Initialize network rules
   */
  private initializeRules(): void {
    // Public network rules
    this.rules.set('public', {
      network: 'public',
      allowedOperations: ['payment', 'create_account', 'manage_sell_offer', 'manage_buy_offer', 'set_trustline', 'change_trust'],
      blockedIssuers: [],
      requiredFeatures: ['auth_required'],
    });

    // Testnet rules
    this.rules.set('testnet', {
      network: 'testnet',
      allowedOperations: ['payment', 'create_account', 'manage_sell_offer', 'manage_buy_offer', 'set_trustline', 'change_trust'],
      blockedIssuers: [],
      requiredFeatures: [],
    });

    // Futurenet rules
    this.rules.set('futurenet', {
      network: 'futurenet',
      allowedOperations: ['payment', 'create_account', 'manage_sell_offer', 'manage_buy_offer', 'set_trustline', 'change_trust'],
      blockedIssuers: [],
      requiredFeatures: [],
    });

    // Standalone rules
    this.rules.set('standalone', {
      network: 'standalone',
      allowedOperations: ['payment', 'create_account', 'manage_sell_offer', 'manage_buy_offer', 'set_trustline', 'change_trust'],
      blockedIssuers: [],
      requiredFeatures: [],
    });
  }

  /**
   * Check network compatibility.
   *
   * @param asset - The asset being checked.
   * @param context - The network / operation context.
   * @param signal - Optional cancellation signal.  When already aborted, this
   *   method rejects immediately with an AbortError before evaluating rules.
   *   Future I/O-bound rule implementations will inherit the same signal.
   */
  async checkCompatibility(asset: Asset, context: CompatibilityContext, signal?: AbortSignalLike): Promise<CompatibilityResult> {
    throwIfAborted(signal);

    const rule = this.rules.get(context.network);
    
    if (!rule) {
      return {
        compatible: false,
        reasons: [`Network ${context.network} not supported`],
        warnings: [],
        lastChecked: Date.now(),
      };
    }

    const reasons: string[] = [];
    const warnings: string[] = [];
    if (context.metadata !== undefined) {
      const metadata = parseAssetCompatibilityMetadata(context.metadata);
      if (!metadata.networks.includes(context.network)) reasons.push(`Metadata does not support network ${context.network}`);
    }

    // Check if asset network matches context network
    if (asset.network !== context.network) {
      reasons.push(`Asset network ${asset.network} does not match context network ${context.network}`);
    }

    // Check if operation is allowed
    if (context.operation && !rule.allowedOperations.includes(context.operation)) {
      reasons.push(`Operation ${context.operation} not allowed on network ${context.network}`);
    }

    // Check if issuer is blocked
    if (asset.issuer && rule.blockedIssuers.includes(asset.issuer)) {
      reasons.push(`Issuer ${asset.issuer} is blocked on network ${context.network}`);
    }

    const featureSupport: NonNullable<CompatibilityResult['featureSupport']> = {};
    const metadata = context.networkMetadata;
    const features = metadata && typeof metadata === 'object' && metadata.network === context.network
      && metadata.features && typeof metadata.features === 'object' && !Array.isArray(metadata.features)
      ? metadata.features : undefined;
    for (const feature of rule.requiredFeatures) {
      const value = features && Object.prototype.hasOwnProperty.call(features, feature)
        ? features[feature] : undefined;
      if (value === true) featureSupport[feature] = 'supported';
      else if (value === false) {
        featureSupport[feature] = 'unsupported';
        reasons.push(`Required feature ${feature} is unsupported on network ${context.network}`);
      } else {
        featureSupport[feature] = 'unknown';
        warnings.push(`Support for required feature ${feature} is unknown on network ${context.network}`);
      }
    }

    const compatible = reasons.length === 0;

    return {
      featureSupport,
      compatible,
      reasons,
      warnings,
      lastChecked: Date.now(),
    };
  }

  /**
   * Add network rule
   */
  addRule(rule: NetworkRule): void {
    this.rules.set(rule.network, rule);
  }

  /**
   * Update network rule
   */
  updateRule(network: Network, updates: Partial<NetworkRule>): void {
    const existing = this.rules.get(network);
    if (existing) {
      this.rules.set(network, { ...existing, ...updates });
    }
  }

  /**
   * Remove network rule
   */
  removeRule(network: Network): void {
    this.rules.delete(network);
  }

  /**
   * Get network rule
   */
  getRule(network: Network): NetworkRule | undefined {
    return this.rules.get(network);
  }

  /**
   * Get all network rules
   */
  getAllRules(): NetworkRule[] {
    return Array.from(this.rules.values());
  }
}
