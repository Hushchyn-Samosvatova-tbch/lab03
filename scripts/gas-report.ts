import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { network } from "hardhat";
import { Wallet, id } from "ethers";
import {
  setup, prepare, send, accept, fund, handover, confirm,
  toAccepted, toFunded, toInTransit, toDelivered, increaseTime, increaseTo, DAY, HOUR,
} from "../test/helpers.ts";

const { ethers } = (await network.create()) as any;

const label = process.env.GAS_LABEL ?? "run";
const ethUsd = Number(process.env.ETH_USD ?? 3000);
const gwei = [Number(process.env.GAS_PRICE_LOW_GWEI ?? 2), Number(process.env.GAS_PRICE_HIGH_GWEI ?? 30)];

const c = await setup(ethers);
const gas: Record<string, number> = {};

async function measure(name: string, tx: Promise<any>) {
  const rc = await (await tx).wait();
  gas[name] = Number(rc.gasUsed);
}
async function newOrder(o: any = {}) {
  const p = await prepare(c, o);
  await (await send(c, p)).wait();
  return (await c.manager.nextOrderId()) as bigint;
}


for (const [name, key] of [["EscrowVault", "vault"], ["TrustRegistry", "registry"], ["OrderManager", "manager"]] as const) {
  const rc = await (c as any)[key].deploymentTransaction().wait();
  gas[`deploy ${name}`] = Number(rc.gasUsed);
}


await measure("registerCarrier", c.registry.connect(c.owner).registerCarrier(c.carrier2.address, id("profile:carrier2")));


const p1 = await prepare(c);
await measure("createOrder (перше замовлення клієнта)", send(c, p1));
const id1: bigint = await c.manager.nextOrderId();
await measure("acceptOrder", accept(c, id1));
await measure("fundOrder", fund(c, id1));
await measure("confirmHandover", handover(c, id1));
const o1 = await c.manager.getOrder(id1);
const late = o1.deadline + BigInt(30 * HOUR);
await increaseTo(ethers, Number(late) + 1);
await measure("markDelivered", c.manager.connect(c.carrier).markDelivered(id1, late, id("proof")));
await measure("confirmReceipt (зі штрафом)", confirm(c, id1, late));
await measure("withdraw (перевізник)", c.vault.connect(c.carrier).withdraw());
await measure("withdraw (замовник)", c.vault.connect(c.customer).withdraw());

const mainScenario = [
  "createOrder (перше замовлення клієнта)", "acceptOrder", "fundOrder", "confirmHandover",
  "markDelivered", "confirmReceipt (зі штрафом)", "withdraw (перевізник)", "withdraw (замовник)",
];


const p2 = await prepare(c);
await measure("createOrder (наступне замовлення)", send(c, p2));
const id2: bigint = await c.manager.nextOrderId();
const at2 = await toDelivered(c, id2);
await measure("confirmReceipt (вчасно)", confirm(c, id2, at2));

const id3 = await newOrder();
await toAccepted(c, id3);
await measure("cancelOrder (Accepted)", c.manager.connect(c.customer).cancelOrder(id3));
const id4 = await newOrder();
await measure("cancelOrder (Open)", c.manager.connect(c.customer).cancelOrder(id4));


const id5 = await newOrder();
await toFunded(c, id5);
await increaseTime(ethers, 7 * DAY + 60);
await measure("cancelExpired (Funded)", c.manager.cancelExpired(id5));


const id6 = await newOrder();
const at6 = await toDelivered(c, id6);
await measure("openDispute", c.manager.connect(c.carrier).openDispute(id6, id("reason")));
await measure("resolveDispute", c.manager.connect(c.arbiter).resolveDispute(id6, at6, false));


const id7 = await newOrder();
await toDelivered(c, id7);
await increaseTime(ethers, 48 * HOUR + 60);
await measure("finalizeByTimeout (Delivered)", c.manager.finalizeByTimeout(id7));


const params = await c.manager.params();
await measure("setParams", c.manager.connect(c.owner).setParams({
  premiumMaxBps: params.premiumMaxBps, depositMinBps: params.depositMinBps, depositMaxBps: params.depositMaxBps,
  graceHours: 3, penaltyBpsPerHour: params.penaltyBpsPerHour, penaltyCapBps: params.penaltyCapBps,
  fundingWindow: params.fundingWindow, confirmWindow: params.confirmWindow, toleranceHours: params.toleranceHours,
  disputeTimeout: params.disputeTimeout, predictionTtl: params.predictionTtl,
}));
await measure("setOracleSigner", c.manager.connect(c.owner).setOracleSigner(Wallet.createRandom().address));
await measure("setArbiter", c.manager.connect(c.owner).setArbiter(c.stranger.address));
await measure("pause", c.manager.connect(c.owner).pause());
await measure("unpause", c.manager.connect(c.owner).unpause());

const total = mainScenario.reduce((s, n) => s + gas[n], 0);
const limitOf = (n: string): number | null => {
  if (n.startsWith("deploy")) return null;
  if (n.startsWith("createOrder")) return 320_000;
  if (/^(confirmReceipt|finalizeByTimeout|resolveDispute)/.test(n)) return 220_000;
  return 120_000;
};
const costs = gwei.map((g) => {
  const eth = (total * g) / 1e9;
  return { gwei: g, eth, usd: eth * ethUsd };
});

mkdirSync("gas", { recursive: true });
writeFileSync(`gas/${label}.json`, JSON.stringify({ label, gas, mainScenario, total, ethUsd, costs }, null, 2));

let md = `# Газ (${label})\n\n| Функція | Газ | Ліміт НФВ-4 | Вкладається |\n|---|---:|---:|:---:|\n`;
for (const [n, g] of Object.entries(gas)) {
  const lim = limitOf(n);
  md += `| ${n} | ${g.toLocaleString("uk-UA")} | ${lim ? lim.toLocaleString("uk-UA") : "-"} | ${lim ? (g <= lim ? "так" : "**ні**") : "-"} |\n`;
}
md += `\n## Вартість головного сценарію (замовлення із запізненням: створення, прийняття, оплата, передача, доставка, розрахунок, 2 виведення)\n\n`;
md += `Сумарно: **${total.toLocaleString("uk-UA")}** газу. Курс ETH = ${ethUsd} USD.\n\n| Ціна газу, gwei | ETH | USD |\n|---:|---:|---:|\n`;
for (const k of costs) md += `| ${k.gwei} | ${k.eth.toFixed(6)} | ${k.usd.toFixed(2)} |\n`;
writeFileSync(`gas/${label}.md`, md);
console.log(md);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function chart(names: string[], series: { name: string; color: string; values: number[] }[]) {
  const W = 1000, left = 300, rowH = 16 * series.length + 12, top = 50;
  const H = top + names.length * rowH + 20;
  const max = Math.max(...series.flatMap((s) => s.values), 1);
  const k = (W - left - 110) / max;
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="Arial, sans-serif" font-size="12">`;
  svg += `<rect width="${W}" height="${H}" fill="white"/><text x="10" y="22" font-size="15" font-weight="bold">Газ по функціях, що змінюють стан</text>`;
  series.forEach((s, j) => {
    svg += `<rect x="${left + j * 150}" y="30" width="12" height="12" fill="${s.color}"/><text x="${left + j * 150 + 18}" y="41">${esc(s.name)}</text>`;
  });
  names.forEach((n, i) => {
    const y = top + i * rowH;
    svg += `<text x="${left - 8}" y="${y + 12}" text-anchor="end">${esc(n)}</text>`;
    series.forEach((s, j) => {
      const v = s.values[i];
      svg += `<rect x="${left}" y="${y + j * 16}" width="${(v * k).toFixed(1)}" height="13" fill="${s.color}"/>`;
      svg += `<text x="${left + v * k + 4}" y="${y + j * 16 + 11}">${v.toLocaleString("uk-UA")}</text>`;
    });
  });
  return svg + "</svg>";
}

const fn = (n: string) => !n.startsWith("deploy");
if (existsSync("gas/before.json") && existsSync("gas/after.json")) {
  const b = JSON.parse(readFileSync("gas/before.json", "utf8"));
  const a = JSON.parse(readFileSync("gas/after.json", "utf8"));
  const names = Object.keys(a.gas).filter((n) => b.gas[n] !== undefined);
  let cmp = `# Порівняння до і після оптимізацій\n\n| Функція | До | Після | Різниця | % |\n|---|---:|---:|---:|---:|\n`;
  for (const n of names) {
    const d = a.gas[n] - b.gas[n];
    cmp += `| ${n} | ${b.gas[n]} | ${a.gas[n]} | ${d} | ${((d / b.gas[n]) * 100).toFixed(1)} |\n`;
  }
  cmp += `| **Головний сценарій (сума)** | ${b.total} | ${a.total} | ${a.total - b.total} | ${(((a.total - b.total) / b.total) * 100).toFixed(1)} |\n`;
  writeFileSync("gas/compare.md", cmp);
  const fnNames = names.filter(fn);
  writeFileSync("gas/gas-chart.svg", chart(fnNames, [
    { name: "до оптимізацій", color: "#c0504d", values: fnNames.map((n) => b.gas[n]) },
    { name: "після оптимізацій", color: "#4f81bd", values: fnNames.map((n) => a.gas[n]) },
  ]));
  console.log(cmp);
  console.log("Діаграма: gas/gas-chart.svg, порівняння: gas/compare.md");
} else {
  const fnNames = Object.keys(gas).filter(fn);
  writeFileSync("gas/gas-chart.svg", chart(fnNames, [{ name: label, color: "#4f81bd", values: fnNames.map((n) => gas[n]) }]));
  console.log("Діаграма: gas/gas-chart.svg (для порівняння потрібні gas/before.json і gas/after.json)");
}
