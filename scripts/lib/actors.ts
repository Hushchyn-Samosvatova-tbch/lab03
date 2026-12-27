import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Wallet, id, parseEther } from "ethers";

export const LOCAL_CHAIN_ID = 31337n;

/**
 * Ключ оракула. Для локальної мережі використовується відомий демонстраційний ключ,
 * для публічної обов'язковий ORACLE_SIGNER_PRIVATE_KEY (той самий, чия адреса передана
 * в конструктор OrderManager під час розгортання).
 */
export function getOracleWallet(chainId: bigint): Wallet {
  if (process.env.ORACLE_SIGNER_PRIVATE_KEY) return new Wallet(process.env.ORACLE_SIGNER_PRIVATE_KEY);
  if (chainId === LOCAL_CHAIN_ID) return new Wallet(id("delayshield-demo-oracle-key"));
  throw new Error("Для публічної мережі потрібен ORACLE_SIGNER_PRIVATE_KEY у .env");
}

export interface Actors {
  live: boolean;
  owner: any;
  arbiter: any | null;
  customer: any;
  carrier: any;
  receiver: any;
  carrier2: any;
  carrier3: any;
}

/**
 * Ролі демонстрації. У локальній мережі це акаунти Hardhat (збігаються з тестами).
 * У публічній мережі є лише розгортальник (він же власник): решта ролей - нові тестові
 * гаманці, які він фінансує. Їхні ключі зберігаються в offchain-store/demo-actors.json
 * (файл у .gitignore; ключі ТІЛЬКИ тестові), щоб seed і scenario працювали з тими самими адресами.
 */
export async function getActors(ethers: any): Promise<Actors> {
  const signers = await ethers.getSigners();
  const chainId: bigint = (await ethers.provider.getNetwork()).chainId;
  if (chainId === LOCAL_CHAIN_ID && signers.length >= 8) {
    const [owner, arbiter, customer, carrier, receiver, , carrier2, carrier3] = signers;
    return { live: false, owner, arbiter, customer, carrier, receiver, carrier2, carrier3 };
  }

  const owner = signers[0];
  const file = "offchain-store/demo-actors.json";
  let keys: Record<string, string> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const fund = parseEther(process.env.DEMO_FUND_ETH ?? "0.02");
  const names = ["customer", "carrier", "receiver", "carrier2", "carrier3"];
  const out: Record<string, any> = {};
  for (const n of names) {
    if (!keys[n]) keys[n] = Wallet.createRandom().privateKey;
    const w = new Wallet(keys[n], ethers.provider);
    const bal: bigint = await ethers.provider.getBalance(w.address);
    if (bal < fund / 2n) {
      console.log(`Поповнення ${n} (${w.address}) на ${fund} wei`);
      await (await owner.sendTransaction({ to: w.address, value: fund })).wait();
    }
    out[n] = w;
  }
  mkdirSync("offchain-store", { recursive: true });
  writeFileSync(file, JSON.stringify(keys, null, 2));
  return { live: true, owner, arbiter: null, customer: out.customer, carrier: out.carrier, receiver: out.receiver, carrier2: out.carrier2, carrier3: out.carrier3 };
}
