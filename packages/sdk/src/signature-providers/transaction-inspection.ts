import { ChainId } from "../types";
import {
  InvalidTransactionError,
  UnsupportedChainError,
} from "./errors";
import {
  SignatureRequest,
  TransactionInspectionOperation,
  TransactionInspectionResult,
} from "./types";

function invalid(
  providerId: string,
  chainId: ChainId,
  message: string
): never {
  throw new InvalidTransactionError(message, providerId, chainId);
}

function cloneValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) {
    throw new Error("transaction details contain a circular reference");
  }

  seen.add(value);
  const cloned = Array.isArray(value)
    ? value.map((item) => cloneValue(item, seen))
    : Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          cloneValue(item, seen),
        ])
      );
  seen.delete(value);
  return cloned;
}

function cloneDetails(
  value: Record<string, unknown>,
  providerId: string,
  chainId: ChainId
): Readonly<Record<string, unknown>> {
  try {
    return cloneValue(value, new WeakSet()) as Readonly<
      Record<string, unknown>
    >;
  } catch (error) {
    invalid(
      providerId,
      chainId,
      error instanceof Error ? error.message : "transaction details are invalid"
    );
  }
}

function operation(
  type: string,
  details: Record<string, unknown>,
  providerId: string,
  chainId: ChainId,
  destination?: string
): TransactionInspectionOperation {
  return {
    type,
    ...(destination !== undefined ? { destination } : {}),
    details: cloneDetails(details, providerId, chainId),
  };
}

function inspectBitcoin(
  transaction: unknown,
  providerId: string
): TransactionInspectionOperation[] {
  if (!transaction || typeof transaction !== "object") {
    invalid(providerId, ChainId.BITCOIN, "Bitcoin transaction is missing");
  }

  const tx = transaction as {
    inputs?: unknown;
    outputs?: unknown;
  };
  if (!Array.isArray(tx.inputs) || tx.inputs.length === 0) {
    invalid(providerId, ChainId.BITCOIN, "Bitcoin transaction must have inputs");
  }
  if (!Array.isArray(tx.outputs) || tx.outputs.length === 0) {
    invalid(providerId, ChainId.BITCOIN, "Bitcoin transaction must have outputs");
  }

  return tx.outputs.map((output, index) => {
    if (!output || typeof output !== "object") {
      invalid(
        providerId,
        ChainId.BITCOIN,
        `Bitcoin output ${index} is invalid`
      );
    }
    const details = output as Record<string, unknown>;
    const destination = details.scriptPubKey;
    if (typeof destination !== "string" || destination.length === 0) {
      invalid(
        providerId,
        ChainId.BITCOIN,
        `Bitcoin output ${index} must have a scriptPubKey destination`
      );
    }
    return operation(
      "output",
      details,
      providerId,
      ChainId.BITCOIN,
      destination
    );
  });
}

function inspectStellar(
  transaction: unknown,
  providerId: string
): TransactionInspectionOperation[] {
  if (!transaction || typeof transaction !== "object") {
    invalid(providerId, ChainId.STELLAR, "Stellar transaction is missing");
  }

  const tx = transaction as {
    sourceAccount?: unknown;
    operations?: unknown;
  };
  if (typeof tx.sourceAccount !== "string" || tx.sourceAccount.length === 0) {
    invalid(
      providerId,
      ChainId.STELLAR,
      "Stellar transaction must have a source account"
    );
  }
  if (!Array.isArray(tx.operations) || tx.operations.length === 0) {
    invalid(
      providerId,
      ChainId.STELLAR,
      "Stellar transaction must have operations"
    );
  }

  return tx.operations.map((rawOperation, index) => {
    if (!rawOperation || typeof rawOperation !== "object") {
      invalid(
        providerId,
        ChainId.STELLAR,
        `Stellar operation ${index} is invalid`
      );
    }
    const details = rawOperation as Record<string, unknown>;
    if (typeof details.type !== "string" || details.type.length === 0) {
      invalid(
        providerId,
        ChainId.STELLAR,
        `Stellar operation ${index} must have a type`
      );
    }
    const destination =
      typeof details.destination === "string"
        ? details.destination
        : undefined;
    return operation(
      details.type,
      details,
      providerId,
      ChainId.STELLAR,
      destination
    );
  });
}

function inspectStarknet(
  transaction: unknown,
  providerId: string
): TransactionInspectionOperation[] {
  if (!transaction || typeof transaction !== "object") {
    invalid(providerId, ChainId.STARKNET, "Starknet transaction is missing");
  }

  const tx = transaction as {
    contractAddress?: unknown;
    entrypoint?: unknown;
    calldata?: unknown;
  };
  if (
    typeof tx.contractAddress !== "string" ||
    tx.contractAddress.length === 0
  ) {
    invalid(
      providerId,
      ChainId.STARKNET,
      "Starknet transaction must have a contract address"
    );
  }
  if (typeof tx.entrypoint !== "string" || tx.entrypoint.length === 0) {
    invalid(
      providerId,
      ChainId.STARKNET,
      "Starknet transaction must have an entrypoint"
    );
  }
  if (!Array.isArray(tx.calldata)) {
    invalid(
      providerId,
      ChainId.STARKNET,
      "Starknet transaction calldata must be an array"
    );
  }

  return [
    operation(
      "invoke",
      tx as Record<string, unknown>,
      providerId,
      ChainId.STARKNET,
      tx.contractAddress
    ),
  ];
}

/**
 * Inspect a transaction without connecting to a provider or requesting
 * authorization. The returned operation details are independent copies.
 */
export function inspectTransaction(
  request: SignatureRequest,
  providerId: string
): TransactionInspectionResult {
  if (!request || typeof request !== "object") {
    throw new InvalidTransactionError(
      "Invalid transaction: request is missing",
      providerId
    );
  }
  if (
    typeof request.accountAddress !== "string" ||
    request.accountAddress.length === 0
  ) {
    throw new InvalidTransactionError(
      "Invalid transaction: account address is required",
      providerId
    );
  }

  const transactionData = request.transactionData as
    | { chainId?: unknown; transaction?: unknown }
    | undefined;
  if (!transactionData || typeof transactionData !== "object") {
    throw new InvalidTransactionError(
      "Invalid transaction: transaction data is missing",
      providerId
    );
  }

  const chainId = transactionData.chainId;
  if (
    chainId !== ChainId.BITCOIN &&
    chainId !== ChainId.STELLAR &&
    chainId !== ChainId.STARKNET
  ) {
    throw new UnsupportedChainError(chainId as ChainId, providerId);
  }

  let operations: TransactionInspectionOperation[];
  switch (chainId) {
    case ChainId.BITCOIN:
      operations = inspectBitcoin(transactionData.transaction, providerId);
      break;
    case ChainId.STELLAR:
      operations = inspectStellar(transactionData.transaction, providerId);
      break;
    case ChainId.STARKNET:
      operations = inspectStarknet(transactionData.transaction, providerId);
      break;
  }

  return {
    chainId,
    accountAddress: request.accountAddress,
    operations,
    destinations: operations
      .map((current) => current.destination)
      .filter((destination): destination is string => destination !== undefined),
  };
}
