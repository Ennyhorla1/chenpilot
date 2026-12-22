import { ChainId } from "../../types";
import {
  InvalidTransactionError,
  UnsupportedChainError,
  UnsupportedOperationError,
} from "../errors";
import { MockSignatureProvider } from "../mock-provider";
import { inspectTransaction } from "../transaction-inspection";
import { SignatureRequest, StellarTransaction } from "../types";
import { TypeGuards } from "../types/index";

describe("transaction inspection", () => {
  const stellarRequest: SignatureRequest = {
    transactionData: {
      chainId: ChainId.STELLAR,
      transaction: {
        sourceAccount: "GACCOUNT",
        fee: "100",
        sequenceNumber: "1",
        operations: [
          {
            type: "payment",
            destination: "GDESTINATION",
            amount: "10",
            asset: { code: "USD", issuer: "GISSUER" },
          },
          { type: "manageData", name: "note", value: "review" },
        ],
      },
    },
    accountAddress: "GACCOUNT",
  };

  it("returns independent operation details and destinations", () => {
    const result = inspectTransaction(stellarRequest, "test-provider");
    const stellarTransaction =
      stellarRequest.transactionData.transaction as StellarTransaction;

    expect(result).toEqual({
      chainId: ChainId.STELLAR,
      accountAddress: "GACCOUNT",
      operations: [
        {
          type: "payment",
          destination: "GDESTINATION",
          details: stellarTransaction.operations[0],
        },
        {
          type: "manageData",
          details: stellarTransaction.operations[1],
        },
      ],
      destinations: ["GDESTINATION"],
    });

    const operation = stellarTransaction.operations[0];
    (operation.asset as Record<string, unknown>).code = "CHANGED";
    expect(
      (result.operations[0].details.asset as Record<string, unknown>).code
    ).toBe("USD");
  });

  it("inspects Bitcoin outputs and Starknet invocations", () => {
    const bitcoin = inspectTransaction(
      {
        transactionData: {
          chainId: ChainId.BITCOIN,
          transaction: {
            inputs: [{ txid: "tx", vout: 0 }],
            outputs: [
              { value: 1000, scriptPubKey: "script-1" },
              { value: 2000, scriptPubKey: "script-2" },
            ],
          },
        },
        accountAddress: "btc-account",
      },
      "test-provider"
    );
    const starknet = inspectTransaction(
      {
        transactionData: {
          chainId: ChainId.STARKNET,
          transaction: {
            contractAddress: "0xcontract",
            entrypoint: "transfer",
            calldata: ["0xrecipient", "10"],
          },
        },
        accountAddress: "0xaccount",
      },
      "test-provider"
    );

    expect(bitcoin.destinations).toEqual(["script-1", "script-2"]);
    expect(bitcoin.operations.map(({ type }) => type)).toEqual([
      "output",
      "output",
    ]);
    expect(starknet.operations[0]).toMatchObject({
      type: "invoke",
      destination: "0xcontract",
      details: {
        contractAddress: "0xcontract",
        entrypoint: "transfer",
      },
    });
  });

  it("fails for malformed transactions and unsupported chains", () => {
    const emptyOperations = {
      ...stellarRequest,
      transactionData: {
        ...stellarRequest.transactionData,
        transaction: {
          ...stellarRequest.transactionData.transaction,
          operations: [],
        },
      },
    } as SignatureRequest;

    expect(() =>
      inspectTransaction(emptyOperations, "test-provider")
    ).toThrow(InvalidTransactionError);

    const unsupported = {
      transactionData: {
        chainId: "ethereum",
        transaction: {},
      },
      accountAddress: "0xaccount",
    } as unknown as SignatureRequest;

    expect(() =>
      inspectTransaction(unsupported, "test-provider")
    ).toThrow(UnsupportedChainError);
  });

  it("fails when transaction details contain a circular reference", () => {
    const operation: Record<string, unknown> = { type: "payment" };
    operation.self = operation;
    const request: SignatureRequest = {
      transactionData: {
        chainId: ChainId.STELLAR,
        transaction: {
          sourceAccount: "GACCOUNT",
          fee: "100",
          sequenceNumber: "1",
          operations: [operation],
        },
      },
      accountAddress: "GACCOUNT",
    };

    expect(() =>
      inspectTransaction(request, "test-provider")
    ).toThrow(InvalidTransactionError);
  });

  it("does not connect or sign when a provider inspects a transaction", async () => {
    const provider = new MockSignatureProvider();
    const connect = jest.spyOn(provider, "connect");
    const sign = jest.spyOn(provider, "signTransaction");

    const result = await provider.inspectTransaction(stellarRequest);

    expect(result.destinations).toEqual(["GDESTINATION"]);
    expect(provider.isConnected()).toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  it("honors provider capability and supported-chain boundaries", async () => {
    const unavailable = new MockSignatureProvider("unavailable", undefined, {
      customCapabilities: { supportsTransactionInspection: false },
    });
    const stellarOnly = new MockSignatureProvider("stellar-only", undefined, {
      customCapabilities: {
        supportedChains: [ChainId.STELLAR],
      },
    });

    await expect(
      unavailable.inspectTransaction(stellarRequest)
    ).rejects.toThrow(UnsupportedOperationError);
    await expect(
      stellarOnly.inspectTransaction({
        transactionData: {
          chainId: ChainId.BITCOIN,
          transaction: {
            inputs: [{ txid: "tx", vout: 0 }],
            outputs: [{ value: 1, scriptPubKey: "script" }],
          },
        },
        accountAddress: "btc-account",
      })
    ).rejects.toThrow(UnsupportedChainError);
  });

  it("rejects an already-aborted inspection", async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = new MockSignatureProvider();

    await expect(
      provider.inspectTransaction(stellarRequest, controller.signal)
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("keeps legacy providers compatible with the optional API", () => {
    const legacyProvider = {
      providerId: "legacy",
      connect: jest.fn(),
      disconnect: jest.fn(),
      signTransaction: jest.fn(),
      getCapabilities: jest.fn(),
    };

    expect(TypeGuards.isTransactionInspectingProvider(legacyProvider)).toBe(
      false
    );
    expect(
      TypeGuards.isTransactionInspectingProvider(
        new MockSignatureProvider()
      )
    ).toBe(true);
  });
});
