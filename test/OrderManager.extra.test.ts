import { expect } from "chai";
import { network } from "hardhat";
import { ZeroAddress } from "ethers";
import { setup, createOrder, accept, fund, handover, toAccepted, toFunded, increaseTime, type Ctx } from "./helpers.ts";

const { ethers } = (await network.create()) as any;

describe("OrderManager: перевірки дедлайну (додаткові гілки)", () => {
  let c: Ctx;
  beforeEach(async () => { c = await setup(ethers); });

  it("acceptOrder після дедлайну відхиляється (DeadlineInPast)", async () => {
    const { orderId } = await createOrder(c, { deadlineIn: 3600 });
    await increaseTime(ethers, 7200);
    await expect(accept(c, orderId)).to.be.revertedWithCustomError(c.manager, "DeadlineInPast");
  });

  it("fundOrder після дедлайну відхиляється, навіть якщо строк оплати ще не минув", async () => {
    const { orderId } = await createOrder(c, { deadlineIn: 3600 });
    await toAccepted(c, orderId);
    await increaseTime(ethers, 7200);
    await expect(fund(c, orderId)).to.be.revertedWithCustomError(c.manager, "DeadlineInPast");
  });

  it("confirmHandover після дедлайну відхиляється (перевізника не штрафують за чужу затримку)", async () => {
    const { orderId } = await createOrder(c, { deadlineIn: 3600 });
    await toFunded(c, orderId);
    await increaseTime(ethers, 7200);
    await expect(handover(c, orderId)).to.be.revertedWithCustomError(c.manager, "DeadlineInPast");
  });
});

describe("EscrowVault: нульові значення (додаткові гілки)", () => {
  it("lockDeposit відхиляє нульову адресу перевізника, lockPayment - нульову суму", async () => {
    const [, mgr, customer] = await ethers.getSigners();
    const vault = await (await ethers.getContractFactory("EscrowVault")).deploy(mgr.address);
    await vault.waitForDeployment();
    await expect(vault.connect(mgr).lockDeposit(1, ZeroAddress, { value: 1 })).to.be.revertedWithCustomError(vault, "ZeroAddress");
    await expect(vault.connect(mgr).lockPayment(1, customer.address, { value: 0 })).to.be.revertedWithCustomError(vault, "ZeroAmount");
  });
});
