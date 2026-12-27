import { expect } from "chai";
import { network } from "hardhat";
import { id } from "ethers";
import { deployAll } from "../scripts/lib/deploy.ts";

const { ethers } = (await network.create()) as any;

describe("TrustRegistry: версії моделі (ЛР 3)", () => {
  async function setup() {
    const [owner, other] = await ethers.getSigners();
    const { registry } = await deployAll(ethers, { owner: owner.address, oracleSigner: owner.address, arbiter: owner.address });
    return { registry, other };
  }

  it("власник реєструє версію, повтор відхиляється", async () => {
    const { registry } = await setup();
    const hash = id("model-v1");
    await expect(registry.registerModel(hash, id("card"))).to.emit(registry, "ModelRegistered").withArgs(hash, id("card"));
    expect((await registry.getModelInfo(hash)).registeredAt).to.be.greaterThan(0n);
    await expect(registry.registerModel(hash, id("card"))).to.be.revertedWithCustomError(registry, "ModelAlreadyRegistered");
  });

  it("сторонній не може зареєструвати модель", async () => {
    const { registry, other } = await setup();
    await expect(registry.connect(other).registerModel(id("x"), id("c")))
      .to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");
  });
});
