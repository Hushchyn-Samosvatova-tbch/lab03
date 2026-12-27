import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { id, parseEther, toUtf8Bytes } from "ethers";
import { deployAll } from "./deploy.ts";
import { getActors, getOracleWallet, type Actors } from "./actors.ts";
import { OracleStub } from "./oracleStub.ts";
import { FileStore, hashBytes, makeDetailsHash, newSalt, verifyIntegrity } from "./offchain.ts";

export interface DemoCtx {
  ethers: any;
  networkName: string;
  chainId: bigint;
  live: boolean;
  actors: Actors;
  manager: any;
  vault: any;
  registry: any;
  stub: OracleStub;
  store: FileStore;
  basePrice: bigint;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const chainNow = async (ethers: any): Promise<number> => (await ethers.provider.getBlock("latest")).timestamp;

/**
 * Підключає демонстраційний контекст: бере адреси з deployments/<мережа>.json, а якщо за ними
 * немає коду (наприклад, in-process мережа Hardhat, яка щоразу нова), розгортає систему заново.
 */
export async function buildContext(ethers: any, networkName: string): Promise<DemoCtx> {
  const chainId: bigint = (await ethers.provider.getNetwork()).chainId;
  const actors = await getActors(ethers);
  const oracle = getOracleWallet(chainId);
  const file = `deployments/${networkName}.json`;

  let managerAddr: string | undefined;
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if ((await ethers.provider.getCode(saved.OrderManager)) !== "0x") managerAddr = saved.OrderManager;
  }

  let manager: any, vault: any, registry: any;
  if (managerAddr) {
    manager = await ethers.getContractAt("OrderManager", managerAddr);
    vault = await ethers.getContractAt("EscrowVault", await manager.vault());
    registry = await ethers.getContractAt("TrustRegistry", await manager.registry());
    const signerOnChain: string = await manager.oracleSigner();
    if (signerOnChain.toLowerCase() !== oracle.address.toLowerCase()) {
      throw new Error(`Ключ оракула з .env (${oracle.address}) не збігається з oracleSigner контракту (${signerOnChain})`);
    }
  } else {
    console.log("Розгортаємо систему (немає збереженого розгортання з кодом за адресою)...");
    const d = await deployAll(ethers, {
      owner: actors.owner.address,
      oracleSigner: oracle.address,
      arbiter: (actors.arbiter ?? actors.owner).address,
    });
    manager = d.manager; vault = d.vault; registry = d.registry;
  }

  const stub = new OracleStub(oracle, chainId, await manager.getAddress());
  const basePrice = parseEther(process.env.BASE_PRICE_ETH ?? (actors.live ? "0.001" : "1"));
  return { ethers, networkName, chainId, live: actors.live, actors, manager, vault, registry, stub, store: new FileStore("offchain-store/files"), basePrice };
}

/** Перемотує час (локальна мережа) або чекає (публічна) до моменту ts. */
export async function waitUntil(ctx: DemoCtx, ts: number) {
  const now = await chainNow(ctx.ethers);
  if (now >= ts) return;
  if (!ctx.live) {
    await ctx.ethers.provider.send("evm_increaseTime", [ts - now + 1]);
    await ctx.ethers.provider.send("evm_mine", []);
    return;
  }
  console.log(`   очікування ${ts - now} с до ${new Date(ts * 1000).toISOString()}...`);
  while ((await chainNow(ctx.ethers)) < ts) await sleep(4000);
}

interface Row { step: string; gas: bigint; fee: bigint; hash: string }

async function send(rows: Row[], step: string, txPromise: Promise<any>) {
  const tx = await txPromise;
  const rc = await tx.wait();
  rows.push({ step, gas: rc.gasUsed, fee: rc.gasUsed * rc.gasPrice, hash: rc.hash });
  console.log(`   ✔ ${step}  (газ ${rc.gasUsed}, tx ${rc.hash.slice(0, 12)}…)`);
  return rc;
}

/** Створює демонстраційне замовлення: опис поза ланцюгом, підписаний прогноз, createOrder. */
export async function createDemoOrder(ctx: DemoCtx, rows: Row[], o: { carrier: any; riskBps: number; deadlineIn: number; label: string }) {
  const { ethers, manager, actors } = ctx;
  const details = {
    cargo: "Медичні пристрої (демо)", route: "Харків -> Київ", weightKg: 120, label: o.label,
    note: "персональні дані зберігаються поза ланцюгом",
  };
  const salt = newSalt();
  const detailsHash = makeDetailsHash(details, salt);
  const stored = ctx.store.save(JSON.stringify({ details, salt }));
  const now = await chainNow(ethers);
  const input = {
    carrier: o.carrier.address, receiver: actors.receiver.address, basePrice: ctx.basePrice,
    deadline: BigInt(now + o.deadlineIn), detailsHash,
  };
  const nonce: bigint = await manager.nonces(actors.customer.address);
  const { prediction, signature, predictionId } = await ctx.stub.predict(actors.customer.address, input, nonce, {
    now, riskBps: o.riskBps, expectedDelayHours: o.riskBps > 5000 ? 24 : 0,
  });
  const rc = await send(rows, `createOrder (${o.label})`, manager.connect(actors.customer).createOrder(input, prediction, signature));
  let orderId = 0n;
  for (const log of rc.logs) {
    try {
      const parsed = manager.interface.parseLog(log);
      if (parsed?.name === "OrderCreated") orderId = parsed.args.orderId;
    } catch { /* лог іншого контракту */ }
  }
  return { orderId, predictionId, detailsHash, offchainId: stored.id, input, prediction };
}

/** Наповнення системи демонстраційними даними: перевізники й замовлення в різних станах. */
export async function seedSystem(ctx: DemoCtx) {
  const { registry, actors, manager } = ctx;
  const rows: Row[] = [];
  console.log("== Наповнення демонстраційними даними ==");
  const profiles: [any, string][] = [
    [actors.carrier, "ТОВ «Швидкий рейс» (демо)"],
    [actors.carrier2, "ФОП «Північний вітер» (демо)"],
    [actors.carrier3, "ТОВ «Дніпро-Логістик» (демо)"],
  ];
  for (const [carrier, name] of profiles) {
    if (await registry.isRegistered(carrier.address)) continue;
    const salt = newSalt();
    const profile = { name, licence: "демо-ліцензія" };
    ctx.store.save(JSON.stringify({ profile, salt }));
    await send(rows, `registerCarrier (${name})`, registry.connect(actors.owner).registerCarrier(carrier.address, makeDetailsHash(profile, salt)));
  }

  const week = 7 * 24 * 3600;
  const a = await createDemoOrder(ctx, rows, { carrier: actors.carrier, riskBps: 2500, deadlineIn: week, label: "Open" });
  const b = await createDemoOrder(ctx, rows, { carrier: actors.carrier2, riskBps: 6000, deadlineIn: week, label: "Funded" });
  const c = await createDemoOrder(ctx, rows, { carrier: actors.carrier, riskBps: 8800, deadlineIn: week, label: "InTransit" });
  for (const [o, carrier] of [[b, actors.carrier2], [c, actors.carrier]] as const) {
    const ord = await manager.getOrder(o.orderId);
    await send(rows, `acceptOrder #${o.orderId}`, manager.connect(carrier).acceptOrder(o.orderId, { value: ord.deposit }));
    await send(rows, `fundOrder #${o.orderId}`, manager.connect(actors.customer).fundOrder(o.orderId, { value: ord.price }));
  }
  await send(rows, `confirmHandover #${c.orderId}`, manager.connect(actors.customer).confirmHandover(c.orderId));
  console.log(`Готово: замовлення #${a.orderId} (Open), #${b.orderId} (Funded), #${c.orderId} (InTransit).`);
  return rows;
}

/**
 * Головний сценарій теми: оформлення, ризик за прогнозом, депозит за ризиком, доставка із
 * запізненням, автоматичний штраф і оновлення репутації, порівняння прогнозу з фактом.
 */
export async function runMainScenario(ctx: DemoCtx) {
  const { ethers, manager, registry, vault, actors, store } = ctx;
  const rows: Row[] = [];
  console.log("== Головний сценарій: затримка, штраф, репутація ==");

  if (ctx.live) {
    // У публічній мережі не можна перемотати час, тому пільговий період зменшуємо до 0:
    // тоді навіть запізнення на кілька секунд округлюється до години й штрафується.
    const p = await manager.params();
    if (p.graceHours !== 0n) {
      console.log("   (демо в публічній мережі) graceHours = 0 для нових замовлень");
      await send(rows, "setParams (graceHours = 0)", manager.connect(actors.owner).setParams({
        premiumMaxBps: p.premiumMaxBps, depositMinBps: p.depositMinBps, depositMaxBps: p.depositMaxBps, graceHours: 0,
        penaltyBpsPerHour: p.penaltyBpsPerHour, penaltyCapBps: p.penaltyCapBps, fundingWindow: p.fundingWindow,
        confirmWindow: p.confirmWindow, toleranceHours: p.toleranceHours, disputeTimeout: p.disputeTimeout, predictionTtl: p.predictionTtl,
      }));
    }
  }

  if (!(await registry.isRegistered(actors.carrier.address))) {
    await send(rows, "registerCarrier", registry.connect(actors.owner).registerCarrier(actors.carrier.address, id("profile:demo-carrier")));
  }
  const scoreBefore: bigint = await registry.scoreOf(actors.carrier.address);

  const riskBps = Number(process.env.DEMO_RISK_BPS ?? 8200);
  const created = await createDemoOrder(ctx, rows, {
    carrier: actors.carrier, riskBps, deadlineIn: ctx.live ? 240 : 3 * 24 * 3600, label: "головний сценарій",
  });
  const orderId = created.orderId;
  const order = await manager.getOrder(orderId);
  console.log(`   Ризик за прогнозом: ${riskBps / 100} %, ціна: ${order.price} wei, депозит перевізника: ${order.deposit} wei`);

  await send(rows, "acceptOrder (депозит за ризиком)", manager.connect(actors.carrier).acceptOrder(orderId, { value: order.deposit }));
  await send(rows, "fundOrder", manager.connect(actors.customer).fundOrder(orderId, { value: order.price }));
  await send(rows, "confirmHandover", manager.connect(actors.customer).confirmHandover(orderId));

  // Доставка із запізненням: у локальній мережі на 30 год, у публічній - на 30 с (див. grace = 0).
  const lateBy = ctx.live ? 30 : 30 * 3600;
  const deliveredAt = Number(order.deadline) + lateBy;
  await waitUntil(ctx, deliveredAt + 1);
  const proof = toUtf8Bytes(`ТТН-${orderId}: вантаж доставлено ${new Date(deliveredAt * 1000).toISOString()}, підпис отримувача`);
  const proofSaved = store.save(proof);
  const deliveryRc = await send(rows, "markDelivered (докази: хеш у ланцюгу)", manager.connect(actors.carrier).markDelivered(orderId, deliveredAt, hashBytes(proof)));
  const settleRc = await send(rows, "confirmReceipt -> автоматичний розрахунок", manager.connect(actors.receiver).confirmReceipt(orderId, deliveredAt));

  let delayHours = 0n, penalty = 0n;
  for (const log of settleRc.logs) {
    try {
      const parsed = manager.interface.parseLog(log);
      if (parsed?.name === "OrderSettled") { delayHours = parsed.args.delayHours; penalty = parsed.args.penalty; }
    } catch { /* лог іншого контракту */ }
  }
  const customerCredit: bigint = await vault.pendingOf(actors.customer.address);
  const carrierCredit: bigint = await vault.pendingOf(actors.carrier.address);
  await send(rows, "withdraw (перевізник)", vault.connect(actors.carrier).withdraw());
  await send(rows, "withdraw (замовник)", vault.connect(actors.customer).withdraw());

  const rec = await registry.getPrediction(created.predictionId);
  const scoreAfter: bigint = await registry.scoreOf(actors.carrier.address);
  const stats = await registry.getModelStats(created.prediction.modelHash);
  const y = rec.late ? 10000n : 0n;
  const diff = BigInt(riskBps) > y ? BigInt(riskBps) - y : y - BigInt(riskBps);

  console.log("\n--- Прогноз проти факту ---");
  console.log(`Прогноз: ризик ${riskBps / 100} %, очікувана затримка ${rec.expectedDelayHours} год (modelHash ${String(rec.modelHash).slice(0, 12)}…)`);
  console.log(`Факт:    затримка ${rec.actualDelayHours} год, запізнення: ${rec.late ? "так" : "ні"}`);
  console.log(`Похибка ризику (Brier цього замовлення): ${(Number(diff * diff) / 1e8).toFixed(4)}; агрегат моделі: n = ${stats.n}`);
  console.log(`Штраф: ${penalty} wei (затримка ${delayHours} год); кредит замовника ${customerCredit} wei, перевізника ${carrierCredit} wei`);
  console.log(`Репутація перевізника: ${scoreBefore} -> ${scoreAfter}`);

  // Перевірка цілісності доказів доставки.
  // Запитуємо лише блок доставки: безкоштовні RPC обмежують діапазон eth_getLogs.
  const [ev] = await manager.queryFilter(manager.filters.DeliveryReported(orderId), deliveryRc.blockNumber, deliveryRc.blockNumber);
  const onChain: string = ev.args.proofHash;
  const genuine = store.loadVerified(proofSaved.id, onChain).ok;
  const forged = verifyIntegrity(toUtf8Bytes("підроблений документ"), onChain);
  console.log(`\nЦілісність: справжній файл ${genuine ? "ПРОХОДИТЬ" : "НЕ проходить"}; підмінений ${forged ? "ПРОХОДИТЬ (помилка!)" : "відхилено"}`);

  const ethUsd = Number(process.env.ETH_USD ?? 3000);
  let totalGas = 0n, totalFee = 0n;
  for (const r of rows) { totalGas += r.gas; totalFee += r.fee; }
  const feeEth = Number(totalFee) / 1e18;
  console.log(`\nСценарій: ${rows.length} транзакцій, газ ${totalGas}, комісія ${feeEth.toFixed(6)} ETH ≈ ${(feeEth * ethUsd).toFixed(2)} USD (курс ${ethUsd})`);

  mkdirSync("offchain-store", { recursive: true });
  writeFileSync("offchain-store/last-scenario.json", JSON.stringify({
    orderId: orderId.toString(), proofId: proofSaved.id, proofHashOnChain: onChain, deliveryBlock: deliveryRc.blockNumber,
    transactions: rows.map((r) => ({ step: r.step, gas: r.gas.toString(), hash: r.hash })),
  }, null, 2));
  return { orderId, rows };
}

/** Окрема перевірка цілісності за результатами останнього сценарію. */
export async function verifyLastScenario(ctx: DemoCtx) {
  const file = "offchain-store/last-scenario.json";
  if (!existsSync(file)) throw new Error("Спершу запустіть сценарій (scripts/scenario.ts або scripts/demo.ts)");
  const last = JSON.parse(readFileSync(file, "utf8"));
  const [ev] = await ctx.manager.queryFilter(ctx.manager.filters.DeliveryReported(BigInt(last.orderId)), last.deliveryBlock, last.deliveryBlock);
  const onChain: string = ev.args.proofHash;
  console.log(`Хеш доказів у ланцюгу (замовлення #${last.orderId}): ${onChain}`);
  const good = ctx.store.loadVerified(last.proofId, onChain);
  console.log(`1) справжній файл: ${good.ok ? "OK, хеші збігаються" : "ПОМИЛКА"}`);
  const tampered = new Uint8Array(good.bytes);
  tampered[0] = tampered[0] ^ 0xff;
  console.log(`2) підмінений файл (змінено 1 байт): ${verifyIntegrity(tampered, onChain) ? "ПОМИЛКА: пройшов перевірку" : "ВІДХИЛЕНО, хеші не збігаються"}`);
}
