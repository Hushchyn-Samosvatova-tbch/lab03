import { expect } from "chai";
import { network } from "hardhat";
import { id, ZeroAddress, ZeroHash } from "ethers";

const { ethers } = (await network.create()) as any;


describe("TrustRegistry (модульні тести)", () => {
  let owner: any, mgr: any, carrier: any, stranger: any;
  let reg: any;
  const MODEL_A = id("model-A");
  const MODEL_B = id("model-B");
  let seq = 0;

  beforeEach(async () => {
    [owner, mgr, carrier, stranger] = await ethers.getSigners();
    reg = await (await ethers.getContractFactory("TrustRegistry")).deploy(owner.address, mgr.address);
    await reg.waitForDeployment();
    await reg.connect(owner).registerCarrier(carrier.address, id("profile"));
    seq = 0;
  });


  const record = async (o: { risk: number; expected?: number; delay: number; late: boolean; fm?: boolean; model?: string }) => {
    seq += 1;
    await reg.connect(mgr).recordPrediction(id("p" + seq), seq, o.risk, o.expected ?? 0, o.model ?? MODEL_A, id("f" + seq));
    await reg.connect(mgr).recordOutcome(id("p" + seq), carrier.address, o.delay, o.late, o.fm ?? false);
    return id("p" + seq);
  };

  it("registerCarrier: лише власник, початкова оцінка 500, множник 10000, подія", async () => {
    expect(await reg.isRegistered(carrier.address)).to.equal(true);
    expect(await reg.scoreOf(carrier.address)).to.equal(500n);
    expect(await reg.depositMultiplierBps(carrier.address)).to.equal(10000n);
    await expect(reg.connect(stranger).registerCarrier(stranger.address, id("x"))).to.be.revertedWithCustomError(reg, "OwnableUnauthorizedAccount");
    await expect(reg.connect(owner).registerCarrier(stranger.address, id("x")))
      .to.emit(reg, "CarrierRegistered").withArgs(stranger.address, id("x"));
    expect((await reg.getCarrierStats(stranger.address)).profileHash).to.equal(id("x"));
  });

  it("registerCarrier: повторна реєстрація й нульові значення відхиляються", async () => {
    await expect(reg.connect(owner).registerCarrier(carrier.address, id("p"))).to.be.revertedWithCustomError(reg, "AlreadyRegistered");
    await expect(reg.connect(owner).registerCarrier(ZeroAddress, id("p"))).to.be.revertedWithCustomError(reg, "ZeroAddress");
    await expect(reg.connect(owner).registerCarrier(stranger.address, ZeroHash)).to.be.revertedWithCustomError(reg, "ZeroAddress");
    expect(await reg.isRegistered(stranger.address)).to.equal(false);
  });

  it("recordPrediction і recordOutcome доступні лише manager", async () => {
    await expect(reg.connect(stranger).recordPrediction(id("p"), 1, 5000, 0, MODEL_A, id("f"))).to.be.revertedWithCustomError(reg, "NotManager");
    await expect(reg.connect(stranger).recordOutcome(id("p"), carrier.address, 0, false, false)).to.be.revertedWithCustomError(reg, "NotManager");
    await expect(reg.connect(owner).recordOutcome(id("p"), carrier.address, 0, false, false)).to.be.revertedWithCustomError(reg, "NotManager");
  });

  it("прогноз незмінний: дублікат ідентифікатора відхиляється, різні прогнози можуть посилатися на одне замовлення", async () => {
    await reg.connect(mgr).recordPrediction(id("p"), 1, 5000, 24, MODEL_A, id("f"));
    await expect(reg.connect(mgr).recordPrediction(id("p"), 2, 5000, 24, MODEL_A, id("f"))).to.be.revertedWithCustomError(reg, "PredictionExists");
    // Унікальність «одне замовлення - один прогноз» гарантує OrderManager, а не реєстр.
    await expect(reg.connect(mgr).recordPrediction(id("p2"), 1, 5000, 24, MODEL_A, id("f"))).to.emit(reg, "PredictionRecorded");
    const rec = await reg.getPrediction(id("p"));
    expect(rec.riskBps).to.equal(5000n);
    expect(rec.expectedDelayHours).to.equal(24n);
    expect(rec.modelHash).to.equal(MODEL_A);
    expect(rec.featuresHash).to.equal(id("f"));
  });

  it("результат можна записати лише раз і лише для наявного прогнозу", async () => {
    await expect(reg.connect(mgr).recordOutcome(id("unknown"), carrier.address, 0, false, false)).to.be.revertedWithCustomError(reg, "PredictionNotFound");
    const predictionId = await record({ risk: 3000, delay: 0, late: false });
    await expect(reg.connect(mgr).recordOutcome(predictionId, carrier.address, 0, false, false)).to.be.revertedWithCustomError(reg, "AlreadySettled");
  });

  it("Brier і абсолютна похибка накопичуються окремо для кожної версії моделі", async () => {
    await record({ risk: 8000, expected: 24, delay: 30, late: true });  // (8000-10000)^2 = 4e6; |30-24| = 6
    await record({ risk: 3000, expected: 0, delay: 0, late: false });   // 3000^2 = 9e6
    await record({ risk: 5000, expected: 0, delay: 10, late: true, model: MODEL_B });
    const a = await reg.getModelStats(MODEL_A);
    expect(a.n).to.equal(2n);
    expect(a.sumBrier).to.equal(13_000_000n);
    expect(a.sumAbsErrHours).to.equal(6n);
    const b = await reg.getModelStats(MODEL_B);
    expect(b.n).to.equal(1n);
    expect(b.sumBrier).to.equal(25_000_000n);
    expect(b.sumAbsErrHours).to.equal(10n);
  });

  it("OutcomeRecorded закриває прогноз і фіксує факт", async () => {
    await reg.connect(mgr).recordPrediction(id("pp"), 1, 7000, 24, MODEL_A, id("f"));
    await expect(reg.connect(mgr).recordOutcome(id("pp"), carrier.address, 12, true, false))
      .to.emit(reg, "OutcomeRecorded").withArgs(1n, id("pp"), 12n, true)
      .and.to.emit(reg, "ReputationUpdated").withArgs(carrier.address, 468n); // 500 - (20 + 12)
    const rec = await reg.getPrediction(id("pp"));
    expect(rec.settled).to.equal(true);
    expect(rec.actualDelayHours).to.equal(12n);
    expect(rec.late).to.equal(true);
  });

  it("репутація: +10 за вчасну доставку, межа 1000, множник депозиту 0,9 при оцінці >= 800", async () => {
    for (let i = 0; i < 30; i++) await record({ risk: 1000, delay: 0, late: false });
    expect(await reg.scoreOf(carrier.address)).to.equal(800n);
    expect(await reg.depositMultiplierBps(carrier.address)).to.equal(9000n);
    for (let i = 0; i < 30; i++) await record({ risk: 1000, delay: 0, late: false });
    expect(await reg.scoreOf(carrier.address)).to.equal(1000n); // верхня межа
    const s = await reg.getCarrierStats(carrier.address);
    expect(s.completed).to.equal(60n);
    expect(s.onTime).to.equal(60n);
  });

  it("репутація: штраф min(100, 20 + години), нижня межа 0, множник 1,2 при оцінці < 300", async () => {
    await record({ risk: 5000, delay: 200, late: true });
    expect(await reg.scoreOf(carrier.address)).to.equal(400n); // -100
    await record({ risk: 5000, delay: 80, late: true });
    expect(await reg.scoreOf(carrier.address)).to.equal(300n);
    expect(await reg.depositMultiplierBps(carrier.address)).to.equal(10000n); // 300 - ще не «< 300»
    await record({ risk: 5000, delay: 80, late: true });
    expect(await reg.scoreOf(carrier.address)).to.equal(200n);
    expect(await reg.depositMultiplierBps(carrier.address)).to.equal(12000n);
    await record({ risk: 5000, delay: 80, late: true });
    await record({ risk: 5000, delay: 80, late: true });
    await record({ risk: 5000, delay: 80, late: true });
    expect(await reg.scoreOf(carrier.address)).to.equal(0n); // нижня межа
    const s = await reg.getCarrierStats(carrier.address);
    expect(s.late).to.equal(6n);
    expect(s.totalDelayHours).to.equal(200n + 5n * 80n);
  });

  it("форс-мажор закриває прогноз, але не змінює репутацію й статистику моделі", async () => {
    await record({ risk: 9000, delay: 50, late: false, fm: true });
    expect(await reg.scoreOf(carrier.address)).to.equal(500n);
    expect((await reg.getModelStats(MODEL_A)).n).to.equal(0n);
    expect((await reg.getCarrierStats(carrier.address)).completed).to.equal(0n);
  });

  it("двоетапна передача власності реєстру", async () => {
    await reg.connect(owner).transferOwnership(stranger.address);
    expect(await reg.owner()).to.equal(owner.address);
    await reg.connect(stranger).acceptOwnership();
    expect(await reg.owner()).to.equal(stranger.address);
    await expect(reg.connect(owner).registerCarrier(stranger.address, id("z"))).to.be.revertedWithCustomError(reg, "OwnableUnauthorizedAccount");
  });

  it("конструктор відхиляє нульову адресу manager", async () => {
    const F = await ethers.getContractFactory("TrustRegistry");
    await expect(F.deploy(owner.address, ZeroAddress)).to.be.revertedWithCustomError(reg, "ZeroAddress");
  });
});
