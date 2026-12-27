import {
  AbiCoder,
  keccak256,
  toUtf8Bytes,
  type Signer,
  type TypedDataDomain,
  type TypedDataField,
} from "ethers";

/** Параметри замовлення (збігаються зі struct OrderInput у контракті). */
export interface OrderInputStruct {
  carrier: string;
  receiver: string;
  basePrice: bigint;
  deadline: bigint | number;
  detailsHash: string;
}

/** Результат моделі (збігається зі struct Prediction у контракті). */
export interface PredictionStruct {
  riskBps: number;
  expectedDelayHours: number;
  modelHash: string;
  featuresHash: string;
  validUntil: number | bigint;
  nonce: bigint;
}

/** Типи EIP-712. Порядок і типи полів мають збігатися з PREDICTION_TYPEHASH у OrderManager. */
export const PREDICTION_TYPES: Record<string, TypedDataField[]> = {
  Prediction: [
    { name: "customer", type: "address" },
    { name: "inputHash", type: "bytes32" },
    { name: "riskBps", type: "uint16" },
    { name: "expectedDelayHours", type: "uint32" },
    { name: "modelHash", type: "bytes32" },
    { name: "featuresHash", type: "bytes32" },
    { name: "validUntil", type: "uint64" },
    { name: "nonce", type: "uint256" },
  ],
};

/** Версія «моделі» заглушки (у ЛР 3 буде SHA-256 файлу справжньої моделі). */
export const STUB_MODEL_HASH = keccak256(toUtf8Bytes("delayshield-stub-model-v0"));

const coder = AbiCoder.defaultAbiCoder();

/** inputHash = keccak256(abi.encode(carrier, receiver, basePrice, deadline, detailsHash)). */
export function computeInputHash(input: OrderInputStruct): string {
  return keccak256(
    coder.encode(
      ["address", "address", "uint128", "uint64", "bytes32"],
      [input.carrier, input.receiver, input.basePrice, input.deadline, input.detailsHash],
    ),
  );
}

/** predictionId = keccak256(abi.encode(customer, nonce, inputHash)). */
export function computePredictionId(customer: string, nonce: bigint, inputHash: string): string {
  return keccak256(coder.encode(["address", "uint256", "bytes32"], [customer, nonce, inputHash]));
}

export interface PredictOptions {
  /** Поточний час (unix, секунди) - від нього рахується validUntil. */
  now: number;
  /** Ризик у bps. Якщо не задано, береться детермінований «псевдоризик» з inputHash. */
  riskBps?: number;
  expectedDelayHours?: number;
  /** Явний validUntil (для тестів прострочених прогнозів). */
  validUntil?: number | bigint;
  modelHash?: string;
  featuresHash?: string;
}

/**
 * Заглушка оракула (ЛР 2, крок 4).
 *
 * Справжня модель з'явиться в ЛР 3. Заглушка робить те саме, що й FastAPI-сервіс: формує
 * результат («ризик», версія моделі, хеш ознак), підписує структуру Prediction за EIP-712 і
 * повертає підпис. Транзакцій вона не надсилає: замовник сам подає підпис у createOrder.
 * У ЛР 3 цей клас замінюється HTTP-викликом POST /v1/predict без змін у контрактах.
 */
export class OracleStub {
  constructor(
    readonly signer: Signer,
    readonly chainId: bigint,
    readonly verifyingContract: string,
    readonly modelHash: string = STUB_MODEL_HASH,
    readonly ttlSeconds: number = 600,
  ) {}

  /** Домен EIP-712: збігається з EIP712("DelayShield", "1") у OrderManager. */
  domain(): TypedDataDomain {
    return {
      name: "DelayShield",
      version: "1",
      chainId: this.chainId,
      verifyingContract: this.verifyingContract,
    };
  }

  /** Детермінований псевдоризик 1000..9000 bps: однаковий вхід дає однаковий результат. */
  heuristicRisk(inputHash: string): number {
    return 1000 + Number(BigInt(inputHash) % 8001n);
  }

  async predict(customer: string, input: OrderInputStruct, nonce: bigint, opts: PredictOptions) {
    const inputHash = computeInputHash(input);
    const riskBps = opts.riskBps ?? this.heuristicRisk(inputHash);
    // Дані містять цілі доби, тому очікувана затримка кратна 24 (визнане обмеження ЛР 1).
    const expectedDelayHours = opts.expectedDelayHours ?? (riskBps > 5000 ? 24 : 0);
    const prediction: PredictionStruct = {
      riskBps,
      expectedDelayHours,
      modelHash: opts.modelHash ?? this.modelHash,
      featuresHash:
        opts.featuresHash ??
        keccak256(toUtf8Bytes(JSON.stringify({ source: "oracle-stub", inputHash, riskBps }))),
      validUntil: opts.validUntil ?? opts.now + this.ttlSeconds,
      nonce,
    };
    const message = { customer, inputHash, ...prediction };
    const signature = await this.signer.signTypedData(this.domain(), PREDICTION_TYPES, message);
    return { prediction, signature, inputHash, predictionId: computePredictionId(customer, nonce, inputHash) };
  }
}
