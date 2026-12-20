import { describe, it, expect, beforeEach, afterEach } from "jest";
import { CapabilityDiscovery } from "../capabilityDiscovery";
import { SignerSessionManager, SignerSessionTransport, inferTransport } from "../signerSession";
import { MultiSigBuilder } from "../multiSig";
import { prepareOfflineSigning, validateSigningRequest } from "../offlineSigning";

describe("Signer Capability Negotiation and Flow Discovery (#SDK)", () => {
  const masterAccount = "GMASTER123456789";

  it("discovers hardware signer transport classification", () => {
    expect(inferTransport("ledger-nano-s")).toBe(SignerSessionTransport.HARDWARE);
    expect(inferTransport("trezor")).toBe(SignerSessionTransport.HARDWARE);
  });

  it("validates multisig threshold capabilities", () => {
    const builder = new MultiSigBuilder(masterAccount)
      .addSigner("GSIGNER1ABCDEFGH", 10)
      .addSigner("GSIGNER2IJKLMNOP", 20);
    const config = builder.getConfig();
    expect(config.signers.length).toBe(2);
    expect(config.masterAccount).toBe(masterAccount);
  });

  it("prepares and negotiates offline signing capability requirements", () => {
    const req = {
      transactionXdr: "AAAAAgAAAABase64Xdr",
      networkPassphrase: "Test SDF Network ; September 2015",
      sourceAccount: masterAccount,
      expectedSigners: ["GSIGNER1ABCDEFGH"],
      summary: ["Transfer asset"],
    };
    const validation = validateSigningRequest(req);
    expect(validation.valid).toBe(true);

    const prepared = prepareOfflineSigning(req);
    expect(prepared.digest).toMatch(/^[0-9a-f]{64}$/);
  });
});
