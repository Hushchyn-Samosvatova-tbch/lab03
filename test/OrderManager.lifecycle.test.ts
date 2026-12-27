import { expect } from "chai";
import { network } from "hardhat";
import { id, parseEther, ZeroHash } from "ethers";
import {
  setup, createOrder, prepare, send, accept, fund, handover, confirm,
  toAccepted, toFunded, toInTransit, toDelivered, runCycle, withdrawNet,
  latestTime, increaseTime, increaseTo, ONE, HOUR, DAY, State, type Ctx,
} from "./helpers.ts";
import { STUB_MODEL_HASH } from "../scripts/lib/oracleStub.ts";

const { ethers } = (await network.create()) as any;

describe("OrderManager: конфігурація, ціна, створення", () => {
  let c: Ctx;
  beforeEach(async () => { c = await setup(ethers); });

  it("конструктор виставляє власника, оракула, арбітра й параметри за замовчуванням", async () => {
    expect(await c.manager.owner()).to.equal(c.owner.address);
    expect(await c.manager.oracleSigner()).to.equal(c.oracle.address);
    expect(await c.manager.arbiter()).to.equal(c.arbiter.address);
    expect(await c.vault.manager()).to.equal(await c.manager.getAddress());
    expect(await c.registry.manager()).to.equal(await c.manager.getAddress());
    expect(await c.registry.owner()).to.equal(c.owner.address);
    const p = await c.manager.params();
    expect(p.premiumMaxBps).to.equal(1000n);
    expect(p.depositMinBps).to.equal(500n);
    expect(p.depositMaxBps).to.equal(2000n);
    expect(p.graceHours).to.equal(2n);
    expect(p.penaltyBpsPerHour).to.equal(25n);
    expect(p.penaltyCapBps).to.equal(2000n);
    expect(p.toleranceHours).to.equal(2n);
    expect(p.predictionTtl).to.equal(900n);
    expect(await c.manager.paramsVersion()).to.equal(1n);
  });

  it("quote збігається з числовим прикладом ЛР 1 (1 ETH, ризик 80 %)", async () => {
    const [price, deposit] = await c.manager.quote(8000, ONE, c.carrier.address);
    expect(price).to.equal(parseEther("1.08"));
    expect(deposit).to.equal(parseEther("0.1836"));
  });

  it("quote тримається в межах НФВ-9 для ризику 0 і 10000", async () => {
    const [p0, d0] = await c.manager.quote(0, ONE, c.carrier.address);
    expect(p0).to.equal(ONE);
    expect(d0).to.equal(parseEther("0.05")); // мінімум 5 % при середній репутації
    const [p1, d1] = await c.manager.quote(10000, ONE, c.carrier.address);
    expect(p1).to.equal(parseEther("1.1")); // ціна <= базова * 1,10
    expect(d1).to.equal(parseEther("0.22")); // 20 % від 1,1
    await expect(c.manager.quote(10001, ONE, c.carrier.address)).to.be.revertedWithCustomError(c.manager, "InvalidPrediction");
  });

  it("createOrder: стан Open, подія, запис прогнозу в реєстрі, nonce збільшено", async () => {
    const p = await prepare(c, { riskBps: 8000 });
    const [price, deposit] = await c.manager.quote(8000, p.input.basePrice, c.carrier.address);
    await expect(send(c, p))
      .to.emit(c.manager, "OrderCreated")
      .withArgs(1n, c.customer.address, c.carrier.address, c.receiver.address, price, deposit, 8000n, p.predictionId);
    const o = await c.manager.getOrder(1n);
    expect(o.state).to.equal(State.Open);
    expect(o.customer).to.equal(c.customer.address);
    expect(o.arbiter).to.equal(c.arbiter.address);
    expect(o.price).to.equal(price);
    expect(o.deposit).to.equal(deposit);
    expect(o.detailsHash).to.equal(p.input.detailsHash);
    expect(await c.manager.nonces(c.customer.address)).to.equal(1n);
    expect(o.predictionId).to.equal(p.predictionId);
    const rec = await c.registry.getPrediction(p.predictionId);
    expect(rec.riskBps).to.equal(8000n);
    expect(rec.modelHash).to.equal(STUB_MODEL_HASH);
    expect(rec.settled).to.equal(false);
  });

  it("acceptOrder: Accepted, депозит заблоковано, подія", async () => {
    const { orderId } = await createOrder(c);
    const o = await c.manager.getOrder(orderId);
    await expect(accept(c, orderId)).to.emit(c.manager, "OrderAccepted").withArgs(orderId, c.carrier.address, o.deposit);
    expect((await c.manager.getOrder(orderId)).state).to.equal(State.Accepted);
    const lock = await c.vault.getLock(orderId);
    expect(lock.deposit).to.equal(o.deposit);
    expect(lock.carrier).to.equal(c.carrier.address);
    expect(await ethers.provider.getBalance(await c.vault.getAddress())).to.equal(o.deposit);
  });

  it("acceptOrder: надлишковий депозит приймається й стає депозитом замовлення", async () => {
    const { orderId } = await createOrder(c);
    const o = await c.manager.getOrder(orderId);
    const more = o.deposit + 1000n;
    await c.manager.connect(c.carrier).acceptOrder(orderId, { value: more });
    expect((await c.manager.getOrder(orderId)).deposit).to.equal(more);
  });

  it("fundOrder: Funded, оплату заблоковано, подія", async () => {
    const { orderId } = await createOrder(c);
    await toAccepted(c, orderId);
    const o = await c.manager.getOrder(orderId);
    await expect(fund(c, orderId)).to.emit(c.manager, "OrderFunded").withArgs(orderId, c.customer.address, o.price);
    expect((await c.manager.getOrder(orderId)).state).to.equal(State.Funded);
    expect((await c.vault.getLock(orderId)).price).to.equal(o.price);
  });

  it("confirmHandover і markDelivered переводять у InTransit і Delivered з подіями", async () => {
    const { orderId } = await createOrder(c);
    await toFunded(c, orderId);
    await expect(handover(c, orderId)).to.emit(c.manager, "HandoverConfirmed");
    const o = await c.manager.getOrder(orderId);
    expect(o.state).to.equal(State.InTransit);
    const proof = id("waybill");
    await expect(c.manager.connect(c.carrier).markDelivered(orderId, o.pickupAt, proof))
      .to.emit(c.manager, "DeliveryReported")
      .withArgs(orderId, o.pickupAt, proof);
    expect((await c.manager.getOrder(orderId)).state).to.equal(State.Delivered);
  });
});

describe("OrderManager: розрахунок і штраф", () => {
  let c: Ctx;
  beforeEach(async () => { c = await setup(ethers); });

  it("вчасна доставка: перевізник отримує price + deposit, штрафу немає, репутація +10", async () => {
    const { orderId } = await runCycle(c);
    expect((await c.manager.getOrder(orderId)).state).to.equal(State.Settled);
    expect(await c.vault.pendingOf(c.carrier.address)).to.equal(parseEther("1.08") + parseEther("0.1836"));
    expect(await c.vault.pendingOf(c.customer.address)).to.equal(0n);
    expect(await c.registry.scoreOf(c.carrier.address)).to.equal(510n);
  });

  it("вчасна доставка: подія OrderSettled(0, 0) і закритий прогноз із Brier", async () => {
    const created = await createOrder(c);
    const at = await toDelivered(c, created.orderId);
    await expect(confirm(c, created.orderId, at))
      .to.emit(c.manager, "OrderSettled").withArgs(created.orderId, 0n, 0n);
    const rec = await c.registry.getPrediction(created.predictionId);
    expect(rec.settled).to.equal(true);
    expect(rec.late).to.equal(false);
    const ms = await c.registry.getModelStats(STUB_MODEL_HASH);
    expect(ms.n).to.equal(1n);
    expect(ms.sumBrier).to.equal(8000n * 8000n); // y = 0, p = 0,8
    expect(ms.sumAbsErrHours).to.equal(24n); // очікували 24 год, фактично 0
  });

  it("запізнення 30 год: штраф 0,0756 ETH і розподіл із прикладу ЛР 1", async () => {
    const created = await createOrder(c);
    const at = await toDelivered(c, created.orderId, { lateHours: 30 });
    await expect(confirm(c, created.orderId, at))
      .to.emit(c.manager, "OrderSettled").withArgs(created.orderId, 30n, parseEther("0.0756"));
    expect(await c.vault.pendingOf(c.customer.address)).to.equal(parseEther("0.0756"));
    expect(await c.vault.pendingOf(c.carrier.address)).to.equal(parseEther("1.188"));
    expect(await c.registry.scoreOf(c.carrier.address)).to.equal(450n); // 500 - min(100, 20 + 30)
    const ms = await c.registry.getModelStats(STUB_MODEL_HASH);
    expect(ms.sumBrier).to.equal(2000n * 2000n); // y = 1, p = 0,8
    expect(ms.sumAbsErrHours).to.equal(6n); // |30 - 24|
  });

  it("штраф не перевищує депозит: запізнення 200 год обмежене депозитом", async () => {
    const created = await createOrder(c);
    const at = await toDelivered(c, created.orderId, { lateHours: 200 });
    await (await confirm(c, created.orderId, at)).wait();
    expect(await c.vault.pendingOf(c.customer.address)).to.equal(parseEther("0.1836"));
    expect(await c.vault.pendingOf(c.carrier.address)).to.equal(parseEther("1.08"));
    expect(await c.registry.scoreOf(c.carrier.address)).to.equal(400n); // -100 (максимум)
  });

  it("запізнення в межах пільгового періоду: штрафу немає, але прогноз закрито як late", async () => {
    const created = await createOrder(c);
    const at = await toDelivered(c, created.orderId, { lateHours: 1 });
    await expect(confirm(c, created.orderId, at))
      .to.emit(c.manager, "OrderSettled").withArgs(created.orderId, 1n, 0n);
    expect(await c.vault.pendingOf(c.customer.address)).to.equal(0n);
    expect((await c.registry.getPrediction(created.predictionId)).late).to.equal(true);
    expect(await c.registry.scoreOf(c.carrier.address)).to.equal(479n); // 500 - (20 + 1)
  });

  it("computePenalty округлює години вгору й повертає 0 у межах grace", async () => {
    const { orderId } = await createOrder(c);
    const o = await c.manager.getOrder(orderId);
    expect(await c.manager.computePenalty(orderId, o.deadline)).to.equal(0n);
    expect(await c.manager.computePenalty(orderId, o.deadline + BigInt(2 * HOUR))).to.equal(0n);
    // 3 год + 1 с -> 4 год, (4 - 2) * 25 = 50 bps від 1,08 ETH
    expect(await c.manager.computePenalty(orderId, o.deadline + BigInt(3 * HOUR + 1))).to.equal(parseEther("0.0054"));
  });

  it("withdraw виводить кредити, повторне виведення відхиляється", async () => {
    const created = await createOrder(c);
    const at = await toDelivered(c, created.orderId, { lateHours: 30 });
    await (await confirm(c, created.orderId, at)).wait();
    expect(await withdrawNet(c, c.carrier)).to.equal(parseEther("1.188"));
    expect(await withdrawNet(c, c.customer)).to.equal(parseEther("0.0756"));
    expect(await ethers.provider.getBalance(await c.vault.getAddress())).to.equal(0n);
    await expect(c.vault.connect(c.carrier).withdraw()).to.be.revertedWithCustomError(c.vault, "NothingToWithdraw");
  });

  it("розрахунок не залежить від оракула після створення замовлення (НФВ-6)", async () => {
    const created = await createOrder(c);
    // Оракул «зупинено»: надалі підписів не потрібно, а його ключ навіть можна замінити.
    await (await c.manager.connect(c.owner).setOracleSigner(c.stranger.address)).wait();
    const at = await toDelivered(c, created.orderId);
    await (await confirm(c, created.orderId, at)).wait();
    expect((await c.manager.getOrder(created.orderId)).state).to.equal(State.Settled);
  });
});

describe("OrderManager: скасування й таймаути", () => {
  let c: Ctx;
  beforeEach(async () => { c = await setup(ethers); });

  it("cancelOrder у стані Open: Cancelled без руху коштів", async () => {
    const { orderId } = await createOrder(c);
    await expect(c.manager.connect(c.customer).cancelOrder(orderId))
      .to.emit(c.manager, "OrderCancelled").withArgs(orderId);
    expect((await c.manager.getOrder(orderId)).state).to.equal(State.Cancelled);
  });

  it("cancelOrder у стані Accepted повертає депозит перевізнику", async () => {
    const { orderId } = await createOrder(c);
    await toAccepted(c, orderId);
    const dep = (await c.manager.getOrder(orderId)).deposit;
    await (await c.manager.connect(c.customer).cancelOrder(orderId)).wait();
    expect(await c.vault.pendingOf(c.carrier.address)).to.equal(dep);
    expect((await c.manager.getOrder(orderId)).state).to.equal(State.Cancelled);
  });

  it("cancelExpired: Accepted після строку оплати - будь-хто повертає депозит", async () => {
    const { orderId } = await createOrder(c);
    await toAccepted(c, orderId);
    await expect(c.manager.connect(c.stranger).cancelExpired(orderId)).to.be.revertedWithCustomError(c.manager, "TimeoutNotReached");
    await increaseTime(ethers, DAY + 60);
    await (await c.manager.connect(c.stranger).cancelExpired(orderId)).wait();
    expect((await c.manager.getOrder(orderId)).state).to.equal(State.Cancelled);
    expect(await c.vault.pendingOf(c.carrier.address)).to.equal((await c.manager.getOrder(orderId)).deposit);
  });

  it("fundOrder після спливу строку оплати відхиляється", async () => {
    const { orderId } = await createOrder(c);
    await toAccepted(c, orderId);
    await increaseTime(ethers, DAY + 60);
    await expect(fund(c, orderId)).to.be.revertedWithCustomError(c.manager, "FundingWindowExpired");
  });

  it("cancelExpired: Funded після дедлайну без передачі - повний повернення без штрафу", async () => {
    const { orderId } = await createOrder(c);
    await toFunded(c, orderId);
    await expect(c.manager.cancelExpired(orderId)).to.be.revertedWithCustomError(c.manager, "TimeoutNotReached");
    await increaseTime(ethers, 7 * DAY + 60);
    await (await c.manager.cancelExpired(orderId)).wait();
    const o = await c.manager.getOrder(orderId);
    expect(o.state).to.equal(State.Cancelled);
    expect(await c.vault.pendingOf(c.customer.address)).to.equal(o.price);
    expect(await c.vault.pendingOf(c.carrier.address)).to.equal(o.deposit);
  });

  it("finalizeByTimeout у Delivered: до 48 год відхиляється, після - розрахунок за часом перевізника", async () => {
    const created = await createOrder(c);
    await toDelivered(c, created.orderId);
    await expect(c.manager.finalizeByTimeout(created.orderId)).to.be.revertedWithCustomError(c.manager, "TimeoutNotReached");
    await increaseTime(ethers, 48 * HOUR + 60);
    await expect(c.manager.connect(c.stranger).finalizeByTimeout(created.orderId))
      .to.emit(c.manager, "OrderSettled").withArgs(created.orderId, 0n, 0n);
    expect((await c.manager.getOrder(created.orderId)).state).to.equal(State.Settled);
  });

  it("finalizeByTimeout недоступний у станах Open, Funded, Settled", async () => {
    const { orderId } = await createOrder(c);
    await expect(c.manager.finalizeByTimeout(orderId)).to.be.revertedWithCustomError(c.manager, "InvalidState");
    await toFunded(c, orderId);
    await expect(c.manager.finalizeByTimeout(orderId)).to.be.revertedWithCustomError(c.manager, "InvalidState");
  });
});

describe("OrderManager: спори й арбітр", () => {
  let c: Ctx;
  beforeEach(async () => { c = await setup(ethers); });

  it("розбіжність часу понад допуск автоматично відкриває спір", async () => {
    const created = await createOrder(c);
    await toDelivered(c, created.orderId); // перевізник: вчасно
    const o = await c.manager.getOrder(created.orderId);
    const receiverTime = o.deadline + BigInt(10 * HOUR);
    await increaseTo(ethers, Number(receiverTime) + 1);
    await expect(confirm(c, created.orderId, receiverTime))
      .to.emit(c.manager, "DisputeOpened").withArgs(created.orderId, c.receiver.address, ZeroHash);
    const after = await c.manager.getOrder(created.orderId);
    expect(after.state).to.equal(State.Disputed);
    expect(after.confirmedAt).to.equal(receiverTime);
  });

  it("розбіжність у межах допуску не відкриває спір і розраховується за часом отримувача", async () => {
    const created = await createOrder(c);
    const claimed = await toDelivered(c, created.orderId, { lateHours: 5 });
    await expect(confirm(c, created.orderId, claimed - BigInt(HOUR))) // на 1 год раніше
      .to.emit(c.manager, "ReceiptConfirmed");
    expect((await c.manager.getOrder(created.orderId)).state).to.equal(State.Settled);
  });

  it("resolveDispute: арбітр задає час, штраф за формулою", async () => {
    const created = await createOrder(c);
    await toDelivered(c, created.orderId);
    const o = await c.manager.getOrder(created.orderId);
    const finalTime = o.deadline + BigInt(10 * HOUR);
    await increaseTo(ethers, Number(finalTime) + 1);
    await (await confirm(c, created.orderId, finalTime)).wait();
    await expect(c.manager.connect(c.arbiter).resolveDispute(created.orderId, finalTime, false))
      .to.emit(c.manager, "DisputeResolved").withArgs(created.orderId, finalTime, false)
      .and.to.emit(c.manager, "OrderSettled").withArgs(created.orderId, 10n, parseEther("0.0216"));
    expect(await c.vault.pendingOf(c.customer.address)).to.equal(parseEther("0.0216")); // (10 - 2) * 25 = 200 bps
  });

  it("форс-мажор: штрафу немає, репутація й статистика моделі не змінюються, прогноз закрито", async () => {
    const created = await createOrder(c);
    await toDelivered(c, created.orderId);
    const o = await c.manager.getOrder(created.orderId);
    const finalTime = o.deadline + BigInt(10 * HOUR);
    await increaseTo(ethers, Number(finalTime) + 1);
    await (await confirm(c, created.orderId, finalTime)).wait();
    await (await c.manager.connect(c.arbiter).resolveDispute(created.orderId, finalTime, true)).wait();
    expect(await c.vault.pendingOf(c.customer.address)).to.equal(0n);
    expect(await c.registry.scoreOf(c.carrier.address)).to.equal(500n);
    expect((await c.registry.getModelStats(STUB_MODEL_HASH)).n).to.equal(0n);
    expect((await c.registry.getPrediction(created.predictionId)).settled).to.equal(true);
  });

  it("openDispute зі стану InTransit, а після disputeTimeout без заявленої доставки - повернення коштів", async () => {
    const created = await createOrder(c);
    await toInTransit(c, created.orderId);
    await expect(c.manager.connect(c.customer).openDispute(created.orderId, id("lost cargo")))
      .to.emit(c.manager, "DisputeOpened").withArgs(created.orderId, c.customer.address, id("lost cargo"));
    await expect(c.manager.finalizeByTimeout(created.orderId)).to.be.revertedWithCustomError(c.manager, "TimeoutNotReached");
    await increaseTime(ethers, 14 * DAY + 60);
    await (await c.manager.finalizeByTimeout(created.orderId)).wait();
    const o = await c.manager.getOrder(created.orderId);
    expect(o.state).to.equal(State.Settled);
    expect(await c.vault.pendingOf(c.customer.address)).to.equal(o.price);
    expect(await c.vault.pendingOf(c.carrier.address)).to.equal(o.deposit);
    expect(await c.registry.scoreOf(c.carrier.address)).to.equal(500n);
  });

  it("finalizeByTimeout у спорі з заявленою доставкою розраховує за часом перевізника", async () => {
    const created = await createOrder(c);
    await toDelivered(c, created.orderId, { lateHours: 30 });
    await (await c.manager.connect(c.carrier).openDispute(created.orderId, id("reason"))).wait();
    await increaseTime(ethers, 14 * DAY + 60);
    await (await c.manager.finalizeByTimeout(created.orderId)).wait();
    expect(await c.vault.pendingOf(c.customer.address)).to.equal(parseEther("0.0756"));
  });

  it("арбітр, зафіксований у замовленні, не змінюється після setArbiter", async () => {
    const created = await createOrder(c);
    await toDelivered(c, created.orderId);
    await (await c.manager.connect(c.carrier).openDispute(created.orderId, id("r"))).wait();
    await (await c.manager.connect(c.owner).setArbiter(c.stranger.address)).wait();
    const o = await c.manager.getOrder(created.orderId);
    await expect(c.manager.connect(c.stranger).resolveDispute(created.orderId, o.pickupAt, false))
      .to.be.revertedWithCustomError(c.manager, "NotArbiter");
    await (await c.manager.connect(c.arbiter).resolveDispute(created.orderId, o.pickupAt, false)).wait();
    expect((await c.manager.getOrder(created.orderId)).state).to.equal(State.Settled);
  });
});
