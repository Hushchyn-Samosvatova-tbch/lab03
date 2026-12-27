import { expect } from "chai";
import { network } from "hardhat";
import { id, ZeroAddress } from "ethers";
import { setup, prepare, send, createOrder, increaseTime, latestTime, State, HOUR, DAY } from "./helpers.ts";
import { STUB_MODEL_HASH } from "../scripts/lib/oracleStub.ts";

const { ethers } = (await network.create()) as any;


function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BPS = 10000n;

function mirrorQuote(risk: bigint, base: bigint, mult: bigint) {
  const premium = (1000n * risk) / BPS;
  const price = (base * (BPS + premium)) / BPS;
  const depositBps = 500n + (1500n * risk) / BPS;
  const deposit = (((price * depositBps) / BPS) * mult) / BPS;
  return { price, deposit };
}

function mirrorPenalty(price: bigint, deposit: bigint, deadline: bigint, deliveredAt: bigint) {
  if (deliveredAt <= deadline) return 0n;
  const hours = (deliveredAt - deadline + 3599n) / 3600n;
  if (hours <= 2n) return 0n;
  let bps = (hours - 2n) * 25n;
  if (bps > 2000n) bps = 2000n;
  const penalty = (price * bps) / BPS;
  return penalty > deposit ? deposit : penalty;
}

describe("Fuzz: властивості формул ціни, депозиту й штрафу", function () {
  this.timeout(0);

  it("quote: збігається з еталоном і тримається в межах НФВ-9 на 1500 випадкових входах", async () => {
    const c = await setup(ethers);
    const rand = mulberry32(Number(process.env.FUZZ_SEED ?? 20261130));
    for (let i = 0; i < 1500; i++) {
      const risk = BigInt(Math.floor(rand() * 10001));
      const base = BigInt(Math.floor(rand() * 1e15)) * BigInt(1 + Math.floor(rand() * 1e6)) + 1n;
      const [price, deposit] = await c.manager.quote(risk, base, c.carrier.address);
      const m = mirrorQuote(risk, base, 10000n); // репутація 500 -> множник 1,0
      expect(price).to.equal(m.price);
      expect(deposit).to.equal(m.deposit);
      expect(price * BPS).to.be.lte(base * 11000n); // ціна <= базова * 1,10
      expect(price).to.be.gte(base);
      expect(deposit * BPS).to.be.gte(price * 500n - BPS); // >= 5 % ціни з точністю до округлення
    }
  });

  it("computePenalty: збігається з еталоном, не перевищує депозит і ліміт у % від ціни", async () => {
    const c = await setup(ethers);
    const rand = mulberry32(Number(process.env.FUZZ_SEED ?? 20261130) + 1);
    const created = await createOrder(c, { riskBps: 6500 });
    const o = await c.manager.getOrder(created.orderId);
    for (let i = 0; i < 1500; i++) {
      const offset = BigInt(Math.floor((rand() - 0.2) * 400 * 3600)); // від -80 год до +320 год
      const deliveredAt = o.deadline + offset;
      const got: bigint = await c.manager.computePenalty(created.orderId, deliveredAt);
      expect(got).to.equal(mirrorPenalty(o.price, o.deposit, o.deadline, deliveredAt));
      expect(got).to.be.lte(o.deposit);
      expect(got * BPS).to.be.lte(o.price * 2000n); // не більше 20 % ціни
    }
  });
});

describe("Fuzz: випадкові послідовності дій та інваріанти системи", function () {
  this.timeout(0);

  it("інваріанти зберігаються після кожної з тисяч випадкових дій", async () => {
    const seed = Number(process.env.FUZZ_SEED ?? 20261130);
    const steps = Number(process.env.FUZZ_STEPS ?? 12000);
    const rand = mulberry32(seed);
    const ri = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    const pick = <T,>(a: T[]): T => a[Math.floor(rand() * a.length)];

    const c = await setup(ethers);
    await (await c.registry.connect(c.owner).registerCarrier(c.carrier2.address, id("profile:carrier2"))).wait();

    const customers = [c.customer, c.stranger];
    const carriers = [c.carrier, c.carrier2];
    const actors = [c.customer, c.stranger, c.carrier, c.carrier2, c.receiver, c.arbiter, c.owner];
    const byAddr = new Map<string, any>(actors.map((a: any) => [a.address.toLowerCase(), a]));
    const signerOf = (addr: string) => byAddr.get(addr.toLowerCase());
    const vaultAddr = await c.vault.getAddress();

    const ids: bigint[] = [];
    const last = new Map<bigint, bigint>();
    const visited = new Set<bigint>([State.Open]);
    let ledger = 0n; 
    let actions = 0;
    let successes = 0;

    const S = State;
    const allowed = new Map<bigint, bigint[]>([
      [S.Open, [S.Accepted, S.Cancelled]],
      [S.Accepted, [S.Funded, S.Cancelled]],
      [S.Funded, [S.InTransit, S.Cancelled]],
      [S.InTransit, [S.Delivered, S.Disputed]],
      [S.Delivered, [S.Settled, S.Disputed]],
      [S.Disputed, [S.Settled]],
      [S.Settled, []],
      [S.Cancelled, []],
    ]);

    const attempt = async (p: Promise<any>) => {
      actions++;
      try {
        const rc = await (await p).wait();
        successes++;
        return rc;
      } catch {
        return null;
      }
    };

    const checkOrder = async (orderId: bigint) => {
      const o = await c.manager.getOrder(orderId);
      const lock = await c.vault.getLock(orderId);
      const prev = last.get(orderId) ?? S.Open;
      if (o.state !== prev) {
        expect(allowed.get(prev), `перехід ${prev} -> ${o.state} для замовлення ${orderId}`).to.include(o.state);
      }
      last.set(orderId, o.state);
      visited.add(o.state);
      const hasCarrierLock = lock.carrier !== ZeroAddress;
      if (o.state === S.Open) expect(hasCarrierLock).to.equal(false);
      if (o.state === S.Accepted) {
        expect(hasCarrierLock && !lock.closed).to.equal(true);
        expect(lock.customer).to.equal(ZeroAddress);
      }
      if (o.state === S.Funded || o.state === S.InTransit || o.state === S.Delivered || o.state === S.Disputed) {
        expect(hasCarrierLock && !lock.closed, `замовлення ${orderId} у стані ${o.state}: кошти мають бути заблоковані`).to.equal(true);
        expect(lock.customer).to.not.equal(ZeroAddress);
      }
      if (o.state === S.Settled) expect(lock.closed, `замовлення ${orderId} розраховано, а кошти не закрито`).to.equal(true);
      if (o.state === S.Cancelled) expect(!hasCarrierLock || lock.closed).to.equal(true);
    };

    const checkGlobal = async () => {
      let open = 0n;
      for (const oid of ids) {
        const l = await c.vault.getLock(oid);
        if (l.carrier !== ZeroAddress && !l.closed) open += l.price + l.deposit;
      }
      let pending = 0n;
      for (const a of actors) pending += await c.vault.pendingOf(a.address);
      const balance = await ethers.provider.getBalance(vaultAddr);
      expect(balance, "баланс сховища = відкриті блокування + кредити до виведення").to.equal(open + pending);
      for (const car of carriers) {
        const s = await c.registry.getCarrierStats(car.address);
        expect(s.score).to.be.lte(1000n);
        expect(s.completed).to.equal(s.onTime + s.late);
      }
    };

    const pickOrder = (wanted: bigint[]): bigint | null => {
      if (ids.length === 0) return null;
      const fit = ids.filter((i) => wanted.includes(last.get(i)!));
      return fit.length > 0 && rand() < 0.95 ? pick(fit) : pick(ids);
    };

    const weights: [string, number][] = [
      ["create", 6], ["accept", 16], ["fund", 16], ["handover", 16], ["deliver", 16], ["confirm", 14],
      ["dispute", 2], ["resolve", 6], ["cancel", 1], ["cancelExpired", 2], ["finalize", 5], ["withdraw", 6], ["time", 8],
    ];
    const total = weights.reduce((s, [, w]) => s + w, 0);
    const chooseAction = () => {
      let r = rand() * total;
      for (const [name, w] of weights) { if ((r -= w) < 0) return name; }
      return "time";
    };

    for (let step = 1; step <= steps; step++) {
      const action = chooseAction();
      let touched: bigint | null = null;

      if (action === "create" && ids.length < 300) {
        const customer = pick(customers);
        const p = await prepare(c, {
          customer, carrier: pick(carriers).address, riskBps: ri(0, 10000),
          basePrice: BigInt(ri(1, 1000)) * 10n ** 15n, deadlineIn: ri(3 * DAY, 20 * DAY),
        });
        if (await attempt(send(c, p))) {
          const oid: bigint = await c.manager.nextOrderId();
          ids.push(oid);
          last.set(oid, S.Open);
          touched = oid;
        }
      } else if (action === "accept") {
        const oid = pickOrder([S.Open]);
        if (oid !== null) {
          const o = await c.manager.getOrder(oid);
          const roll = rand();
          const value = roll < 0.1 ? (o.deposit > 0n ? o.deposit - 1n : 0n) : roll < 0.2 ? o.deposit + BigInt(ri(1, 1000)) : o.deposit;
          const who = rand() < 0.85 ? signerOf(o.carrier) ?? pick(actors) : pick(actors);
          if (await attempt(c.manager.connect(who).acceptOrder(oid, { value }))) ledger += value;
          touched = oid;
        }
      } else if (action === "fund") {
        const oid = pickOrder([S.Accepted]);
        if (oid !== null) {
          const o = await c.manager.getOrder(oid);
          const value = rand() < 0.1 ? o.price + 1n : o.price;
          const who = rand() < 0.85 ? signerOf(o.customer) ?? pick(actors) : pick(actors);
          if (await attempt(c.manager.connect(who).fundOrder(oid, { value }))) ledger += value;
          touched = oid;
        }
      } else if (action === "handover") {
        const oid = pickOrder([S.Funded]);
        if (oid !== null) {
          const o = await c.manager.getOrder(oid);
          const who = rand() < 0.9 ? signerOf(o.customer) ?? pick(actors) : pick(actors);
          await attempt(c.manager.connect(who).confirmHandover(oid));
          touched = oid;
        }
      } else if (action === "deliver") {
        const oid = pickOrder([S.InTransit]);
        if (oid !== null) {
          const o = await c.manager.getOrder(oid);
          const now = await latestTime(ethers);
          const lo = Number(o.pickupAt);
          const target = rand() < 0.3 ? now : lo + Math.floor(rand() * (now - lo + 1));
          const who = rand() < 0.9 ? signerOf(o.carrier) ?? pick(actors) : pick(actors);
          await attempt(c.manager.connect(who).markDelivered(oid, target, id("proof" + step)));
          touched = oid;
        }
      } else if (action === "confirm") {
        const oid = pickOrder([S.Delivered]);
        if (oid !== null) {
          const o = await c.manager.getOrder(oid);
          const now = await latestTime(ethers);
          let t = Number(o.deliveredAt) + ri(-4, 4) * HOUR;
          if (rand() < 0.15) t = Number(o.pickupAt) + ri(0, 90) * HOUR;
          t = Math.min(Math.max(t, Number(o.pickupAt)), now);
          const who = rand() < 0.9 ? c.receiver : pick(actors);
          await attempt(c.manager.connect(who).confirmReceipt(oid, t));
          touched = oid;
        }
      } else if (action === "dispute") {
        const oid = pickOrder([S.InTransit, S.Delivered]);
        if (oid !== null) {
          await attempt(c.manager.connect(pick(actors)).openDispute(oid, id("reason" + step)));
          touched = oid;
        }
      } else if (action === "resolve") {
        const oid = pickOrder([S.Disputed]);
        if (oid !== null) {
          const o = await c.manager.getOrder(oid);
          const now = await latestTime(ethers);
          const lo = Number(o.pickupAt);
          const t = lo + Math.floor(rand() * (now - lo + 1));
          const who = rand() < 0.9 ? c.arbiter : pick(actors);
          await attempt(c.manager.connect(who).resolveDispute(oid, t, rand() < 0.3));
          touched = oid;
        }
      } else if (action === "cancel") {
        const oid = pickOrder([S.Open, S.Accepted]);
        if (oid !== null) {
          await attempt(c.manager.connect(rand() < 0.9 ? c.customer : pick(actors)).cancelOrder(oid));
          touched = oid;
        }
      } else if (action === "cancelExpired") {
        const oid = pickOrder([S.Accepted, S.Funded]);
        if (oid !== null) {
          await attempt(c.manager.connect(pick(actors)).cancelExpired(oid));
          touched = oid;
        }
      } else if (action === "finalize") {
        const oid = pickOrder([S.Delivered, S.Disputed]);
        if (oid !== null) {
          await attempt(c.manager.connect(pick(actors)).finalizeByTimeout(oid));
          touched = oid;
        }
      } else if (action === "withdraw") {
        const who = pick(actors);
        const before: bigint = await c.vault.pendingOf(who.address);
        if (await attempt(c.vault.connect(who).withdraw())) ledger -= before;
      } else if (action === "time") {
        const roll = rand();
        const secs = roll < 0.9 ? ri(60, 2 * HOUR) : roll < 0.98 ? ri(6 * HOUR, 3 * DAY) : ri(3 * DAY, 16 * DAY);
        await increaseTime(ethers, secs);
      }

      if (touched !== null) await checkOrder(touched);
      expect(await ethers.provider.getBalance(vaultAddr), `крок ${step}, дія ${action}`).to.equal(ledger);
      if (step % 100 === 0) await checkGlobal();
    }
    await checkGlobal();
    for (const oid of ids) await checkOrder(oid);

    for (const ev of await c.manager.queryFilter(c.manager.filters.OrderSettled())) {
      const o = await c.manager.getOrder(ev.args.orderId);
      expect(ev.args.penalty).to.be.lte(o.deposit);
      expect(ev.args.penalty * BPS).to.be.lte(o.price * 2000n);
    }
    const outcomes = (await c.registry.queryFilter(c.registry.filters.OutcomeRecorded())).length;
    const ms = await c.registry.getModelStats(STUB_MODEL_HASH);
    expect(Number(ms.n)).to.be.lte(outcomes);
    expect(ms.sumBrier).to.be.lte(ms.n * 100_000_000n);
    let nonceSum = 0n;
    for (const cu of customers) nonceSum += await c.manager.nonces(cu.address);
    expect(nonceSum).to.equal(BigInt(ids.length));

    const byState: Record<string, number> = {};
    for (const oid of ids) { const k = String(last.get(oid)); byState[k] = (byState[k] ?? 0) + 1; }
    console.log(`      seed=${seed}, дій: ${actions} (успішних ${successes}), замовлень: ${ids.length}, стани (0..7): ${JSON.stringify(byState)}`);
    const names = ["Open", "Accepted", "Funded", "InTransit", "Delivered", "Settled", "Disputed", "Cancelled"];
    console.log(`      відвідані стани: ${[...visited].map((s) => names[Number(s)]).join(", ")}`);
    expect(actions).to.be.gte(Math.floor(steps * 0.3));
    for (const must of [S.Funded, S.InTransit, S.Delivered, S.Settled, S.Cancelled]) {
      expect(visited.has(must), `фазинг не відвідав стан ${names[Number(must)]}`).to.equal(true);
    }
  });
});
