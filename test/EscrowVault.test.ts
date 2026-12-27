import { expect } from "chai";
import { network } from "hardhat";
import { parseEther } from "ethers";

const { ethers } = (await network.create()) as any;

describe("EscrowVault (модульні тести)", () => {
  let owner: any, mgr: any, customer: any, carrier: any, stranger: any;
  let vault: any;
  const DEP = parseEther("0.2");
  const PRICE = parseEther("1");

  beforeEach(async () => {
    [owner, mgr, customer, carrier, stranger] = await ethers.getSigners();
    vault = await (await ethers.getContractFactory("EscrowVault")).deploy(mgr.address);
    await vault.waitForDeployment();
  });

  const lockBoth = async (id = 1n) => {
    await vault.connect(mgr).lockDeposit(id, carrier.address, { value: DEP });
    await vault.connect(mgr).lockPayment(id, customer.address, { value: PRICE });
  };

  it("усі змінювальні функції, крім withdraw, доступні лише manager", async () => {
    await expect(vault.connect(stranger).lockDeposit(1, carrier.address, { value: 1 })).to.be.revertedWithCustomError(vault, "NotManager");
    await expect(vault.connect(stranger).lockPayment(1, customer.address, { value: 1 })).to.be.revertedWithCustomError(vault, "NotManager");
    await expect(vault.connect(stranger).settleOnTime(1)).to.be.revertedWithCustomError(vault, "NotManager");
    await expect(vault.connect(stranger).settleLate(1, 0)).to.be.revertedWithCustomError(vault, "NotManager");
    await expect(vault.connect(stranger).refundDeposit(1)).to.be.revertedWithCustomError(vault, "NotManager");
    await expect(vault.connect(stranger).refundAll(1)).to.be.revertedWithCustomError(vault, "NotManager");
  });

  it("lockDeposit і lockPayment: події, суми, подвійне блокування й нульові значення відхиляються", async () => {
    await expect(vault.connect(mgr).lockDeposit(1, carrier.address, { value: DEP }))
      .to.emit(vault, "DepositLocked").withArgs(1n, carrier.address, DEP);
    await expect(vault.connect(mgr).lockPayment(1, customer.address, { value: PRICE }))
      .to.emit(vault, "PaymentLocked").withArgs(1n, customer.address, PRICE);
    await expect(vault.connect(mgr).lockDeposit(1, carrier.address, { value: DEP })).to.be.revertedWithCustomError(vault, "AlreadyLocked");
    await expect(vault.connect(mgr).lockPayment(1, customer.address, { value: PRICE })).to.be.revertedWithCustomError(vault, "AlreadyLocked");
    await expect(vault.connect(mgr).lockDeposit(2, carrier.address, { value: 0 })).to.be.revertedWithCustomError(vault, "ZeroAmount");
    await expect(vault.connect(mgr).lockPayment(2, "0x0000000000000000000000000000000000000000", { value: 1 })).to.be.revertedWithCustomError(vault, "ZeroAddress");
    const lock = await vault.getLock(1);
    expect(lock.deposit).to.equal(DEP);
    expect(lock.price).to.equal(PRICE);
    expect(lock.closed).to.equal(false);
  });

  it("settleOnTime кредитує перевізнику price + deposit й закриває блокування", async () => {
    await lockBoth();
    await expect(vault.connect(mgr).settleOnTime(1)).to.emit(vault, "Credited").withArgs(1n, carrier.address, PRICE + DEP);
    expect(await vault.pendingOf(carrier.address)).to.equal(PRICE + DEP);
    await expect(vault.connect(mgr).settleOnTime(1)).to.be.revertedWithCustomError(vault, "LockClosed");
    await expect(vault.connect(mgr).refundAll(1)).to.be.revertedWithCustomError(vault, "LockClosed");
  });

  it("settleLate ділить кошти: штраф замовнику, решта перевізнику; штраф понад депозит відхиляється", async () => {
    await lockBoth();
    const penalty = parseEther("0.05");
    await vault.connect(mgr).settleLate(1, penalty);
    expect(await vault.pendingOf(customer.address)).to.equal(penalty);
    expect(await vault.pendingOf(carrier.address)).to.equal(PRICE + DEP - penalty);
    await lockBoth(2n);
    await expect(vault.connect(mgr).settleLate(2, DEP + 1n)).to.be.revertedWithCustomError(vault, "PenaltyExceedsDeposit");
  });

  it("settle без внесеної оплати або без депозиту відхиляється (NotLocked)", async () => {
    await expect(vault.connect(mgr).settleOnTime(7)).to.be.revertedWithCustomError(vault, "NotLocked");
    await vault.connect(mgr).lockDeposit(8, carrier.address, { value: DEP });
    await expect(vault.connect(mgr).settleOnTime(8)).to.be.revertedWithCustomError(vault, "NotLocked");
    await expect(vault.connect(mgr).refundAll(8)).to.be.revertedWithCustomError(vault, "NotLocked");
  });

  it("refundDeposit повертає лише депозит; після оплати недоступний (AlreadyFunded)", async () => {
    await vault.connect(mgr).lockDeposit(1, carrier.address, { value: DEP });
    await vault.connect(mgr).refundDeposit(1);
    expect(await vault.pendingOf(carrier.address)).to.equal(DEP);
    await lockBoth(2n);
    await expect(vault.connect(mgr).refundDeposit(2)).to.be.revertedWithCustomError(vault, "AlreadyFunded");
  });

  it("refundAll повертає замовнику ціну, а перевізнику депозит", async () => {
    await lockBoth();
    await vault.connect(mgr).refundAll(1);
    expect(await vault.pendingOf(customer.address)).to.equal(PRICE);
    expect(await vault.pendingOf(carrier.address)).to.equal(DEP);
  });

  it("баланс сховища дорівнює зобов'язанням: нічого не втрачено при розрахунку й виведенні", async () => {
    await lockBoth();
    const addr = await vault.getAddress();
    expect(await ethers.provider.getBalance(addr)).to.equal(PRICE + DEP);
    await vault.connect(mgr).settleLate(1, parseEther("0.05"));
    expect(await ethers.provider.getBalance(addr)).to.equal(PRICE + DEP);
    await vault.connect(carrier).withdraw();
    await vault.connect(customer).withdraw();
    expect(await ethers.provider.getBalance(addr)).to.equal(0n);
  });

  it("withdraw: подія, обнулення балансу, порожній виклик відхиляється", async () => {
    await lockBoth();
    await vault.connect(mgr).settleOnTime(1);
    await expect(vault.connect(carrier).withdraw()).to.emit(vault, "Withdrawn").withArgs(carrier.address, PRICE + DEP);
    expect(await vault.pendingOf(carrier.address)).to.equal(0n);
    await expect(vault.connect(carrier).withdraw()).to.be.revertedWithCustomError(vault, "NothingToWithdraw");
    await expect(vault.connect(stranger).withdraw()).to.be.revertedWithCustomError(vault, "NothingToWithdraw");
  });

  it("захист від повторного входу: контракт-зловмисник не може вивести кошти двічі (T3)", async () => {
    const Attacker = await ethers.getContractFactory("ReentrancyAttacker");
    const attacker = await Attacker.deploy(await vault.getAddress());
    await attacker.waitForDeployment();
    await vault.connect(mgr).lockDeposit(1, await attacker.getAddress(), { value: DEP });
    await vault.connect(mgr).lockPayment(1, customer.address, { value: PRICE });
    await vault.connect(mgr).settleLate(1, parseEther("0.1"));
    await attacker.attack();
    expect(await attacker.reentryBlocked()).to.equal(true);
    expect(await attacker.reentrySucceeded()).to.equal(false);
    expect(await ethers.provider.getBalance(await attacker.getAddress())).to.equal(PRICE + DEP - parseEther("0.1"));
  
    expect(await ethers.provider.getBalance(await vault.getAddress())).to.equal(parseEther("0.1"));
    expect(await vault.pendingOf(customer.address)).to.equal(parseEther("0.1"));
  });

  it("одержувач, який відхиляє ETH, дає TransferFailed і не блокує інших (pull-платежі)", async () => {
    const Rejecter = await ethers.getContractFactory("EtherRejecter");
    const rejecter = await Rejecter.deploy();
    await rejecter.waitForDeployment();
    await vault.connect(mgr).lockDeposit(1, await rejecter.getAddress(), { value: DEP });
    await vault.connect(mgr).lockPayment(1, customer.address, { value: PRICE });
    await vault.connect(mgr).settleLate(1, parseEther("0.1")); // розрахунок проходить попри «проблемного» одержувача
    await expect(rejecter.pull(await vault.getAddress())).to.be.revertedWithCustomError(vault, "TransferFailed");
    await expect(vault.connect(customer).withdraw()).to.emit(vault, "Withdrawn");
  });

  it("прямий переказ ETH на сховище відхиляється (немає receive/fallback)", async () => {
    await expect(owner.sendTransaction({ to: await vault.getAddress(), value: 1n })).to.revert(ethers);
  });
});
