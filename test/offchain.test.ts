import { expect } from "chai";
import { network } from "hardhat";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUtf8Bytes } from "ethers";
import { FileStore, canonicalJson, hashBytes, makeDetailsHash, newSalt, verifyIntegrity, sha256Hex } from "../scripts/lib/offchain.ts";
import { setup, createOrder, toInTransit, toDelivered, confirm, type Ctx } from "./helpers.ts";
import { OracleStub, computeInputHash, STUB_MODEL_HASH } from "../scripts/lib/oracleStub.ts";

const { ethers } = (await network.create()) as any;

describe("Позаланцюгове сховище й перевірка цілісності", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "delayshield-"));

  it("справжній файл проходить перевірку, підмінений - ні", () => {
    const store = new FileStore(dir());
    const original = toUtf8Bytes("ТТН №123: вантаж доставлено, підпис отримувача");
    const { id, path } = store.save(original);
    expect(store.loadVerified(id, id).ok).to.equal(true);
    writeFileSync(path, toUtf8Bytes("ТТН №123: вантаж доставлено, підпис отримувача (змінено)"));
    expect(store.loadVerified(id, id).ok).to.equal(false);
  });

  it("зміна одного байта змінює хеш", () => {
    const a = toUtf8Bytes("document");
    const b = toUtf8Bytes("documenT");
    expect(hashBytes(a)).to.not.equal(hashBytes(b));
    expect(verifyIntegrity(a, hashBytes(a))).to.equal(true);
    expect(verifyIntegrity(b, hashBytes(a))).to.equal(false);
  });

  it("detailsHash залежить від солі й не залежить від порядку ключів", () => {
    const d1 = { cargo: "медичні пристрої", from: "Харків", to: "Львів" };
    const d2 = { to: "Львів", from: "Харків", cargo: "медичні пристрої" };
    expect(canonicalJson(d1)).to.equal(canonicalJson(d2));
    const salt = newSalt();
    expect(makeDetailsHash(d1, salt)).to.equal(makeDetailsHash(d2, salt));
    expect(makeDetailsHash(d1, salt)).to.not.equal(makeDetailsHash(d1, newSalt()));
  });

  it("modelHash: SHA-256 вмісту, довжина 32 байти", () => {
    expect(sha256Hex(toUtf8Bytes("model"))).to.match(/^0x[0-9a-f]{64}$/);
  });

  it("докази доставки: хеш у ланцюгу збігається зі справжнім файлом і не збігається з підміненим", async () => {
    const c: Ctx = await setup(ethers);
    const store = new FileStore(dir());
    const proof = toUtf8Bytes("фото вантажу + підпис отримувача");
    const { id: cid } = store.save(proof);
    const { orderId } = await createOrder(c);
    await toDelivered(c, orderId, { proofHash: hashBytes(proof) });
    const [ev] = await c.manager.queryFilter(c.manager.filters.DeliveryReported(orderId));
    const onChain: string = ev.args.proofHash;
    expect(store.loadVerified(cid, onChain).ok).to.equal(true);
    const forged = toUtf8Bytes("інше фото");
    expect(verifyIntegrity(forged, onChain)).to.equal(false);
  });
});

describe("Заглушка оракула", () => {
  it("детермінована: однаковий вхід дає однаковий результат, різні nonce дають різні підписи", async () => {
    const c: Ctx = await setup(ethers);
    const input = {
      carrier: c.carrier.address, receiver: c.receiver.address, basePrice: 10n ** 18n,
      deadline: 2_000_000_000n, detailsHash: "0x" + "11".repeat(32),
    };
    const a = await c.stub.predict(c.customer.address, input, 0n, { now: 1000 });
    const b = await c.stub.predict(c.customer.address, input, 0n, { now: 1000 });
    const d = await c.stub.predict(c.customer.address, input, 1n, { now: 1000 });
    expect(a.signature).to.equal(b.signature);
    expect(a.prediction.riskBps).to.equal(b.prediction.riskBps);
    expect(a.signature).to.not.equal(d.signature);
    expect(a.prediction.riskBps).to.be.within(1000, 9000);
    expect(a.prediction.modelHash).to.equal(STUB_MODEL_HASH);
    expect(a.inputHash).to.equal(computeInputHash(input));
  });

  it("з ризиком за замовчуванням (без явного riskBps) контракт приймає підпис заглушки", async () => {
    const c: Ctx = await setup(ethers);
    const stub = new OracleStub(c.oracle, c.chainId, await c.manager.getAddress());
    const input = {
      carrier: c.carrier.address, receiver: c.receiver.address, basePrice: 10n ** 18n,
      deadline: BigInt((await ethers.provider.getBlock("latest")).timestamp + 86400),
      detailsHash: "0x" + "22".repeat(32),
    };
    const t = (await ethers.provider.getBlock("latest")).timestamp;
    const { prediction, signature } = await stub.predict(c.customer.address, input, 0n, { now: t });
    await (await c.manager.connect(c.customer).createOrder(input, prediction, signature)).wait();
    const o = await c.manager.getOrder(1n);
    expect(o.riskBps).to.equal(BigInt(prediction.riskBps));
  });
});
