import { expect } from "chai";
import { network } from "hardhat";
import { Wallet, id, ZeroHash, ZeroAddress } from "ethers";
import {
  setup, createOrder, prepare, send, accept, fund, handover, confirm,
  toAccepted, toFunded, toInTransit, toDelivered, runCycle, withdrawNet,
  latestTime, increaseTime, ONE, DAY, State, type Ctx,
} from "./helpers.ts";
import { OracleStub } from "../scripts/lib/oracleStub.ts";

const { ethers } = (await network.create()) as any;

describe("OrderManager.createOrder: підпис оракула й вхідні перевірки", () => {
  let c: Ctx;
  beforeEach(async () => { c = await setup(ethers); });

  it("відхиляє підпис чужого ключа (BadSignature)", async () => {
    const fake = new OracleStub(Wallet.createRandom(), c.chainId, await c.manager.getAddress());
    await expect(send(c, await prepare(c, { stub: fake }))).to.be.revertedWithCustomError(c.manager, "BadSignature");
  });

  it("відхиляє підпис для іншого домену (чужий контракт), захист від replay між контрактами", async () => {
    const other = new OracleStub(c.oracle, c.chainId, await c.vault.getAddress());
    await expect(send(c, await prepare(c, { stub: other }))).to.be.revertedWithCustomError(c.manager, "BadSignature");
  });

  it("відхиляє підпис для іншої мережі (chainId)", async () => {
    const other = new OracleStub(c.oracle, c.chainId + 1n, await c.manager.getAddress());
    await expect(send(c, await prepare(c, { stub: other }))).to.be.revertedWithCustomError(c.manager, "BadSignature");
  });

  it("підпис прив'язаний до параметрів замовлення: зміна ціни після підпису відхиляється", async () => {
    const p = await prepare(c);
    p.input.basePrice = p.input.basePrice * 90n / 100n;
    await expect(send(c, p)).to.be.revertedWithCustomError(c.manager, "BadSignature");
  });

  it("підпис прив'язаний до замовника: чужа адреса не може його використати (front-running)", async () => {
    const p = await prepare(c);
    p.customer = c.stranger;
    await expect(send(c, p)).to.be.revertedWithCustomError(c.manager, "BadSignature");
  });

  it("відхиляє прострочений прогноз (PredictionExpired)", async () => {
    const t = await latestTime(ethers);
    await expect(send(c, await prepare(c, { validUntil: t - 1 }))).to.be.revertedWithCustomError(c.manager, "PredictionExpired");
  });

  it("відхиляє прогноз із завеликим терміном дії (> 15 хв)", async () => {
    const t = await latestTime(ethers);
    await expect(send(c, await prepare(c, { validUntil: t + 3600 }))).to.be.revertedWithCustomError(c.manager, "InvalidPrediction");
  });

  it("відхиляє ризик понад 100 %", async () => {
    await expect(send(c, await prepare(c, { riskBps: 10001 }))).to.be.revertedWithCustomError(c.manager, "InvalidPrediction");
  });

  it("повторне використання підпису відхиляється (InvalidNonce)", async () => {
    const p = await prepare(c);
    await (await send(c, p)).wait();
    await expect(send(c, p)).to.be.revertedWithCustomError(c.manager, "InvalidNonce");
  });

  it("підпис із пропущеним nonce відхиляється", async () => {
    await expect(send(c, await prepare(c, { nonce: 5n }))).to.be.revertedWithCustomError(c.manager, "InvalidNonce");
  });

  it("незареєстрований перевізник (CarrierNotRegistered)", async () => {
    await expect(send(c, await prepare(c, { carrier: c.carrier2.address })))
      .to.be.revertedWithCustomError(c.manager, "CarrierNotRegistered");
  });

  it("дедлайн у минулому (DeadlineInPast)", async () => {
    await expect(send(c, await prepare(c, { deadlineIn: -10 }))).to.be.revertedWithCustomError(c.manager, "DeadlineInPast");
  });

  it("нульова ціна або нульова адреса отримувача (InvalidInput)", async () => {
    await expect(send(c, await prepare(c, { basePrice: 0n }))).to.be.revertedWithCustomError(c.manager, "InvalidInput");
    await expect(send(c, await prepare(c, { receiver: ZeroAddress })))
      .to.be.revertedWithCustomError(c.manager, "InvalidInput");
  });

  it("ротація ключа оракула: старі підписи відхиляються, нові приймаються", async () => {
    const stale = await prepare(c);
    const newKey = Wallet.createRandom();
    await expect(c.manager.connect(c.owner).setOracleSigner(newKey.address))
      .to.emit(c.manager, "OracleSignerChanged").withArgs(c.oracle.address, newKey.address);
    await expect(send(c, stale)).to.be.revertedWithCustomError(c.manager, "BadSignature");
    const fresh = new OracleStub(newKey, c.chainId, await c.manager.getAddress());
    await (await send(c, await prepare(c, { stub: fresh }))).wait();
    expect(await c.manager.nextOrderId()).to.equal(1n);
  });
});

describe("OrderManager: контроль доступу й недопустимі переходи", () => {
  let c: Ctx;
  beforeEach(async () => { c = await setup(ethers); });

  it("acceptOrder: лише призначений перевізник, мінімальний депозит, один раз", async () => {
    const { orderId } = await createOrder(c);
    const o = await c.manager.getOrder(orderId);
    await expect(c.manager.connect(c.stranger).acceptOrder(orderId, { value: o.deposit })).to.be.revertedWithCustomError(c.manager, "NotCarrier");
    await expect(c.manager.connect(c.carrier).acceptOrder(orderId, { value: o.deposit - 1n })).to.be.revertedWithCustomError(c.manager, "DepositTooLow");
    await (await accept(c, orderId)).wait();
    await expect(accept(c, orderId)).to.be.revertedWithCustomError(c.manager, "InvalidState");
  });

  it("fundOrder: лише замовник і лише точна сума", async () => {
    const { orderId } = await createOrder(c);
    await toAccepted(c, orderId);
    const o = await c.manager.getOrder(orderId);
    await expect(c.manager.connect(c.stranger).fundOrder(orderId, { value: o.price })).to.be.revertedWithCustomError(c.manager, "NotCustomer");
    await expect(c.manager.connect(c.customer).fundOrder(orderId, { value: o.price - 1n })).to.be.revertedWithCustomError(c.manager, "WrongPayment");
    await expect(c.manager.connect(c.customer).fundOrder(orderId, { value: o.price + 1n })).to.be.revertedWithCustomError(c.manager, "WrongPayment");
  });

  it("fundOrder до прийняття та confirmHandover до оплати відхиляються (InvalidState)", async () => {
    const { orderId } = await createOrder(c);
    const o = await c.manager.getOrder(orderId);
    await expect(c.manager.connect(c.customer).fundOrder(orderId, { value: o.price })).to.be.revertedWithCustomError(c.manager, "InvalidState");
    await toAccepted(c, orderId);
    await expect(handover(c, orderId)).to.be.revertedWithCustomError(c.manager, "InvalidState");
  });

  it("cancelOrder: лише замовник, недоступний після оплати", async () => {
    const { orderId } = await createOrder(c);
    await expect(c.manager.connect(c.stranger).cancelOrder(orderId)).to.be.revertedWithCustomError(c.manager, "NotCustomer");
    await toFunded(c, orderId);
    await expect(c.manager.connect(c.customer).cancelOrder(orderId)).to.be.revertedWithCustomError(c.manager, "InvalidState");
  });

  it("confirmHandover: лише замовник", async () => {
    const { orderId } = await createOrder(c);
    await toFunded(c, orderId);
    await expect(handover(c, orderId, c.carrier)).to.be.revertedWithCustomError(c.manager, "NotCustomer");
  });

  it("markDelivered: лише перевізник, час не раніше передачі й не в майбутньому", async () => {
    const { orderId } = await createOrder(c);
    await toInTransit(c, orderId);
    const o = await c.manager.getOrder(orderId);
    await expect(c.manager.connect(c.stranger).markDelivered(orderId, o.pickupAt, id("p"))).to.be.revertedWithCustomError(c.manager, "NotCarrier");
    await expect(c.manager.connect(c.carrier).markDelivered(orderId, o.pickupAt - 1n, id("p"))).to.be.revertedWithCustomError(c.manager, "TimestampOutOfRange");
    const future = BigInt(await latestTime(ethers)) + 1000n;
    await expect(c.manager.connect(c.carrier).markDelivered(orderId, future, id("p"))).to.be.revertedWithCustomError(c.manager, "TimestampOutOfRange");
  });

  it("confirmReceipt недоступний, поки перевізник не повідомив про доставку (InvalidState)", async () => {
    const created = await createOrder(c);
    await toInTransit(c, created.orderId);
    await expect(confirm(c, created.orderId, 1n)).to.be.revertedWithCustomError(c.manager, "InvalidState");
  });

  it("confirmReceipt: чужа адреса й час поза діапазоном відхиляються", async () => {
    const created = await createOrder(c);
    const at = await toDelivered(c, created.orderId);
    await expect(confirm(c, created.orderId, at, c.stranger)).to.be.revertedWithCustomError(c.manager, "NotReceiver");
    await expect(confirm(c, created.orderId, at - 1n)).to.be.revertedWithCustomError(c.manager, "TimestampOutOfRange");
  });

  it("повторне підтвердження отримання відхиляється", async () => {
    const { orderId, deliveredAt } = await runCycle(c);
    await expect(confirm(c, orderId, deliveredAt)).to.be.revertedWithCustomError(c.manager, "InvalidState");
  });

  it("openDispute: лише сторони, лише з хешем причини, лише в InTransit/Delivered", async () => {
    const { orderId } = await createOrder(c);
    await toFunded(c, orderId);
    await expect(c.manager.connect(c.customer).openDispute(orderId, id("r"))).to.be.revertedWithCustomError(c.manager, "InvalidState");
    await handover(c, orderId).then((t) => t.wait());
    await expect(c.manager.connect(c.stranger).openDispute(orderId, id("r"))).to.be.revertedWithCustomError(c.manager, "NotParty");
    await expect(c.manager.connect(c.customer).openDispute(orderId, ZeroHash)).to.be.revertedWithCustomError(c.manager, "InvalidInput");
  });

  it("resolveDispute: лише арбітр, лише у стані Disputed, час у допустимому діапазоні", async () => {
    const { orderId } = await createOrder(c);
    await toInTransit(c, orderId);
    const o = await c.manager.getOrder(orderId);
    await expect(c.manager.connect(c.arbiter).resolveDispute(orderId, o.pickupAt, false)).to.be.revertedWithCustomError(c.manager, "InvalidState");
    await (await c.manager.connect(c.customer).openDispute(orderId, id("r"))).wait();
    await expect(c.manager.connect(c.owner).resolveDispute(orderId, o.pickupAt, false)).to.be.revertedWithCustomError(c.manager, "NotArbiter");
    await expect(c.manager.connect(c.arbiter).resolveDispute(orderId, o.pickupAt - 1n, false)).to.be.revertedWithCustomError(c.manager, "TimestampOutOfRange");
  });

  it("Settled і Cancelled - кінцеві стани: жодні виклики не змінюють їх", async () => {
    const settled = await runCycle(c);
    await expect(c.manager.cancelExpired(settled.orderId)).to.be.revertedWithCustomError(c.manager, "InvalidState");
    await expect(c.manager.connect(c.customer).openDispute(settled.orderId, id("r"))).to.be.revertedWithCustomError(c.manager, "InvalidState");
    const cancelled = await createOrder(c);
    await (await c.manager.connect(c.customer).cancelOrder(cancelled.orderId)).wait();
    await expect(accept(c, cancelled.orderId)).to.be.revertedWithCustomError(c.manager, "InvalidState");
    await expect(c.manager.connect(c.customer).cancelOrder(cancelled.orderId)).to.be.revertedWithCustomError(c.manager, "InvalidState");
  });

  it("неіснуючий orderId не дає виконати жодної дії", async () => {
    await expect(c.manager.connect(c.carrier).acceptOrder(999n, { value: 1n })).to.be.revertedWithCustomError(c.manager, "NotCarrier");
    await expect(c.manager.connect(c.customer).cancelOrder(999n)).to.be.revertedWithCustomError(c.manager, "NotCustomer");
    await expect(c.manager.cancelExpired(999n)).to.be.revertedWithCustomError(c.manager, "InvalidState");
    await expect(c.manager.finalizeByTimeout(999n)).to.be.revertedWithCustomError(c.manager, "InvalidState");
  });
});

describe("OrderManager: адміністрування, пауза, власність", () => {
  let c: Ctx;
  beforeEach(async () => { c = await setup(ethers); });

  const newParams = (over: Record<string, number> = {}) => ({
    premiumMaxBps: 800, depositMinBps: 600, depositMaxBps: 1800, graceHours: 4, penaltyBpsPerHour: 30,
    penaltyCapBps: 1500, fundingWindow: DAY, confirmWindow: 2 * DAY, toleranceHours: 3,
    disputeTimeout: 10 * DAY, predictionTtl: 600, ...over,
  });

  it("setParams: лише власник, створює нову версію й подію", async () => {
    await expect(c.manager.connect(c.stranger).setParams(newParams()))
      .to.be.revertedWithCustomError(c.manager, "OwnableUnauthorizedAccount").withArgs(c.stranger.address);
    await expect(c.manager.connect(c.owner).setParams(newParams())).to.emit(c.manager, "ParamsUpdated");
    expect(await c.manager.paramsVersion()).to.equal(2n);
    expect((await c.manager.params()).graceHours).to.equal(4n);
    expect((await c.manager.paramsAt(1)).graceHours).to.equal(2n);
  });

  it("setParams: значення поза межами відхиляються (ParamOutOfBounds)", async () => {
    const bad = [
      { premiumMaxBps: 1001 }, { depositMinBps: 499 }, { depositMinBps: 2500 }, { depositMaxBps: 5001 },
      { graceHours: 169 }, { penaltyBpsPerHour: 0 }, { penaltyBpsPerHour: 101 }, { penaltyCapBps: 0 },
      { penaltyCapBps: 5001 }, { fundingWindow: 10 }, { confirmWindow: 31 * DAY }, { toleranceHours: 25 },
      { disputeTimeout: 100 * DAY }, { predictionTtl: 901 }, { predictionTtl: 59 },
    ];
    for (const b of bad) {
      await expect(c.manager.connect(c.owner).setParams(newParams(b)), JSON.stringify(b))
        .to.be.revertedWithCustomError(c.manager, "ParamOutOfBounds");
    }
  });

  it("зміна параметрів не зачіпає наявні замовлення (знімок версії, загроза T5)", async () => {
    const created = await createOrder(c);
    await (await c.manager.connect(c.owner).setParams(newParams({ graceHours: 100 }))).wait();
    expect((await c.manager.getOrder(created.orderId)).paramsVersion).to.equal(1n);
    const o = await c.manager.getOrder(created.orderId);
    // За старою версією 10 год запізнення вже штрафуються; за новою (grace 100) - ні.
    expect(await c.manager.computePenalty(created.orderId, o.deadline + 36000n)).to.be.gt(0n);
    const fresh = await createOrder(c);
    expect((await c.manager.getOrder(fresh.orderId)).paramsVersion).to.equal(2n);
    expect(await c.manager.computePenalty(fresh.orderId, (await c.manager.getOrder(fresh.orderId)).deadline + 36000n)).to.equal(0n);
  });

  it("setOracleSigner і setArbiter: лише власник, нульова адреса відхиляється", async () => {
    await expect(c.manager.connect(c.stranger).setOracleSigner(c.stranger.address)).to.be.revertedWithCustomError(c.manager, "OwnableUnauthorizedAccount");
    await expect(c.manager.connect(c.stranger).setArbiter(c.stranger.address)).to.be.revertedWithCustomError(c.manager, "OwnableUnauthorizedAccount");
    const zero = ZeroAddress;
    await expect(c.manager.connect(c.owner).setOracleSigner(zero)).to.be.revertedWithCustomError(c.manager, "ZeroAddress");
    await expect(c.manager.connect(c.owner).setArbiter(zero)).to.be.revertedWithCustomError(c.manager, "ZeroAddress");
    await expect(c.manager.connect(c.owner).setArbiter(c.stranger.address))
      .to.emit(c.manager, "ArbiterChanged").withArgs(c.arbiter.address, c.stranger.address);
  });

  it("пауза блокує створення, прийняття й фінансування, але не розрахунок і виведення (FR-16)", async () => {
    const a = await createOrder(c);
    await toAccepted(c, a.orderId);
    const b = await createOrder(c);
    await toDelivered(c, b.orderId); // b доведено до Delivered до паузи
    await expect(c.manager.connect(c.stranger).pause()).to.be.revertedWithCustomError(c.manager, "OwnableUnauthorizedAccount");
    await (await c.manager.connect(c.owner).pause()).wait();

    await expect(send(c, await prepare(c))).to.be.revertedWithCustomError(c.manager, "EnforcedPause");
    await expect(fund(c, a.orderId)).to.be.revertedWithCustomError(c.manager, "EnforcedPause");
    const d = await c.manager.getOrder(a.orderId); // order a: Accepted; нове accept недоступне
    await expect(c.manager.connect(c.carrier).acceptOrder(a.orderId, { value: d.deposit })).to.be.revertedWithCustomError(c.manager, "EnforcedPause");

    // Розрахунок і виведення працюють під час паузи.
    const at = (await c.manager.getOrder(b.orderId)).deliveredAt;
    await (await confirm(c, b.orderId, at)).wait();
    expect((await c.manager.getOrder(b.orderId)).state).to.equal(State.Settled);
    expect(await withdrawNet(c, c.carrier)).to.be.gt(0n);

    await (await c.manager.connect(c.owner).unpause()).wait();
    await (await send(c, await prepare(c))).wait();
  });

  it("Ownable2Step: передача власності потребує підтвердження новим власником", async () => {
    await (await c.manager.connect(c.owner).transferOwnership(c.stranger.address)).wait();
    expect(await c.manager.owner()).to.equal(c.owner.address);
    await expect(c.manager.connect(c.carrier).acceptOwnership()).to.be.revertedWithCustomError(c.manager, "OwnableUnauthorizedAccount");
    await (await c.manager.connect(c.stranger).acceptOwnership()).wait();
    expect(await c.manager.owner()).to.equal(c.stranger.address);
  });

  it("конструктори відхиляють нульові адреси", async () => {
    const zero = ZeroAddress;
    const Manager = await ethers.getContractFactory("OrderManager");
    const v = await c.vault.getAddress();
    const r = await c.registry.getAddress();
    await expect(Manager.deploy(c.owner.address, zero, c.arbiter.address, v, r)).to.be.revertedWithCustomError(c.manager, "ZeroAddress");
    const Vault = await ethers.getContractFactory("EscrowVault");
    await expect(Vault.deploy(zero)).to.be.revertedWithCustomError(c.vault, "ZeroAddress");
  });
});

describe("НФВ-7: у ланцюгу немає персональних даних і великих файлів", () => {
  it("ABI контрактів не містить рядкових (string) полів: лише адреси, числа, хеші й підпис", async () => {
    const c = await setup(ethers);
    const hasString = (p: any): boolean => {
      if (p.baseType === "string") return true;
      if (p.baseType === "array") return hasString(p.arrayChildren);
      return Array.isArray(p.components) && p.components.some(hasString);
    };
    for (const contract of [c.manager, c.vault, c.registry]) {
      for (const f of contract.interface.fragments as any[]) {
        // Службові елементи EIP-712 від OpenZeppelin: назва й версія домену, не дані користувачів.
        if (["eip712Domain", "StringTooLong", "InvalidShortString"].includes(f.name)) continue;
        const params = [...(f.inputs ?? []), ...(f.outputs ?? [])];
        for (const p of params) expect(hasString(p), `${f.name}: ${p.name}`).to.equal(false);
      }
    }
  });
});
