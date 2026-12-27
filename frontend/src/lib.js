import { BrowserProvider, Contract, Interface, JsonRpcProvider, formatEther } from "ethers";

export const STATES = ["Відкрите", "Прийняте", "Оплачене", "У дорозі", "Доставлене", "Розраховане", "Спір", "Скасоване"];
export const API = import.meta.env.VITE_API || "";

export const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
export const eth = (wei) => `${Number(formatEther(wei)).toLocaleString("uk", { maximumFractionDigits: 6 })} ETH`;
export const when = (ts) => (Number(ts) ? new Date(Number(ts) * 1000).toLocaleString("uk") : "—");
export const same = (a, b) => a?.toLowerCase() === b?.toLowerCase();

export async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(API + path, options);
  } catch {
    throw new Error("Сервіс-оракул недоступний. Перевірте, чи він запущений.");
  }
  if (!res.ok) {
    const d = (await res.json().catch(() => ({}))).detail;
    if (d?.problems) throw new Error(`${d.message}: ${d.problems.join("; ")}`);
    if (Array.isArray(d)) throw new Error(d.map((e) => `${e.loc.at(-1)}: ${e.msg}`).join("; "));
    throw new Error(d || `Помилка сервера ${res.status}`);
  }
  return res;
}
export const getJson = (path, options) => api(path, options).then((r) => r.json());

export async function authHeaders(ctx) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = await ctx.signer.signMessage(`DelayShield auth:${ctx.account.toLowerCase()}:${ts}`);
  return { "X-Address": ctx.account, "X-Timestamp": String(ts), "X-Signature": sig };
}

const MESSAGES = {
  NotCustomer: "Ця дія доступна лише замовнику цього замовлення.",
  NotCarrier: "Ця дія доступна лише перевізнику цього замовлення.",
  NotReceiver: "Ця дія доступна лише отримувачу цього замовлення.",
  NotArbiter: "Рішення може ухвалити лише арбітр цього замовлення.",
  NotParty: "Ви не є стороною цього замовлення.",
  InvalidState: "Ця дія неможлива в поточному стані замовлення.",
  BadSignature: "Підпис оракула недійсний: дані прогнозу або замовлення змінено.",
  PredictionExpired: "Прогноз прострочений. Оцініть ризик ще раз.",
  InvalidNonce: "Цей прогноз уже використано. Оцініть ризик ще раз.",
  DeadlineInPast: "Дедлайн уже минув.",
  DepositTooLow: "Депозит менший за необхідний.",
  WrongPayment: "Сума оплати не дорівнює ціні.",
  FundingWindowExpired: "Строк оплати минув.",
  TimeoutNotReached: "Строк очікування ще не минув.",
  TimestampOutOfRange: "Час доставки раніший за передачу вантажу або ще не настав.",
  CarrierNotRegistered: "Перевізник не зареєстрований.",
  OwnableUnauthorizedAccount: "Дія доступна лише власнику системи.",
  EnforcedPause: "Система на паузі.",
  NothingToWithdraw: "Немає коштів для виведення.",
  AlreadyRegistered: "Цю адресу вже зареєстровано.",
  ModelAlreadyRegistered: "Цю версію моделі вже зареєстровано.",
  ParamOutOfBounds: "Параметр поза дозволеними межами.",
};

export function explain(e, abis) {
  if (e?.code === "ACTION_REJECTED") return "Ви відхилили запит у гаманці.";
  if (e?.code === "INSUFFICIENT_FUNDS") return "Недостатньо ETH на рахунку.";
  const data = [e?.data, e?.info?.error?.data?.data, e?.info?.error?.data, e?.error?.data?.data, e?.error?.data]
    .find((d) => typeof d === "string" && d.length >= 10);
  if (data && abis) {
    for (const abi of Object.values(abis)) {
      const parsed = new Interface(abi).parseError(data);
      if (parsed) return MESSAGES[parsed.name] || `Контракт відхилив дію: ${parsed.name}`;
    }
  }
  return e?.shortMessage || e?.message || String(e);
}

export async function connectWallet(config) {
  if (!window.ethereum) throw new Error("Гаманець не знайдено. Встановіть MetaMask.");
  await window.ethereum.request({ method: "eth_requestAccounts" });
  const hexId = "0x" + config.chainId.toString(16);
  if ((await window.ethereum.request({ method: "eth_chainId" })) !== hexId) {
    try {
      await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hexId }] });
    } catch (e) {
      if (e.code !== 4902 || config.chainId !== 31337) throw new Error(`Перемкніть гаманець на мережу ${config.chainId}.`);
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: hexId, chainName: "Hardhat", rpcUrls: [config.rpcUrl],
                   nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 } }],
      });
    }
  }
  const provider = new BrowserProvider(window.ethereum, "any", { cacheTimeout: -1 });
  const signer = await provider.getSigner();
  const contracts = Object.fromEntries(Object.entries(config.abis).map(
    ([n, abi]) => [n, new Contract(config.deployment[n], abi, signer)]));
  const rpc = config.chainId === 31337 ? new JsonRpcProvider(config.rpcUrl, 31337, { cacheTimeout: -1 }) : null;
  return { provider, signer, account: await signer.getAddress(), contracts, config, rpc };
}

/** Події напряму з ланцюга, порціями (безкоштовні RPC обмежують діапазон). */
export async function chainEvents(ctx, contract, name) {
  const c = ctx.contracts[contract];
  const head = await ctx.provider.getBlockNumber();
  const step = ctx.config.logChunk;
  const out = [];
  for (let from = ctx.config.deployment.deployBlock || 0; from <= head; from += step) {
    out.push(...(await c.queryFilter(name, from, Math.min(from + step - 1, head))));
  }
  return out;
}

export const chainNow = async (ctx) => (await ctx.provider.getBlock("latest")).timestamp;
