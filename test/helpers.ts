import { Wallet, id, parseEther } from "ethers";
import { deployAll } from "../scripts/lib/deploy.ts";
import { OracleStub } from "../scripts/lib/oracleStub.ts";

export const ONE = parseEther("1");
export const HOUR = 3600;
export const DAY = 86400;

export const State = {
  Open: 0n,
  Accepted: 1n,
  Funded: 2n,
  InTransit: 3n,
  Delivered: 4n,
  Settled: 5n,
  Disputed: 6n,
  Cancelled: 7n,
} as const;



export async function latestTime(ethers: any): Promise<number> {
  return (await ethers.provider.getBlock("latest")).timestamp;
}

export async function increaseTime(ethers: any, seconds: number) {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
}

/** Просуває час так, щоб останній блок мав timestamp >= target. */
export async function increaseTo(ethers: any, target: number) {
  const t = await latestTime(ethers);
  if (target > t) await increaseTime(ethers, target - t + 1);
}


export async function setup(ethers: any) {
  const [owner, arbiter, customer, carrier, receiver, stranger, carrier2] = await ethers.getSigners();
  const oracle = Wallet.createRandom();
  const { vault, registry, manager } = await deployAll(ethers, {
    owner: owner.address,
    oracleSigner: oracle.address,
    arbiter: arbiter.address,
  });
  await (await registry.connect(owner).registerCarrier(carrier.address, id("profile:carrier"))).wait();
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const stub = new OracleStub(oracle, chainId, await manager.getAddress());
  return { ethers, owner, arbiter, customer, carrier, receiver, stranger, carrier2, oracle, chainId, stub, vault, registry, manager };
}

export type Ctx = Awaited<ReturnType<typeof setup>>;


export async function prepare(ctx: Ctx, o: any = {}) {
  const t = await latestTime(ctx.ethers);
  const customer = o.customer ?? ctx.customer;
  const input = {
    carrier: o.carrier ?? ctx.carrier.address,
    receiver: o.receiver ?? ctx.receiver.address,
    basePrice: o.basePrice ?? ONE,
    deadline: BigInt(t + (o.deadlineIn ?? 7 * DAY)),
    detailsHash: o.detailsHash ?? id("details:" + Math.random()),
  };
  const stub: OracleStub = o.stub ?? ctx.stub;
  const nonce: bigint = o.nonce ?? (await ctx.manager.nonces(customer.address));
  const p = await stub.predict(customer.address, input, nonce, {
    now: t,
    riskBps: o.riskBps ?? 8000,
    expectedDelayHours: o.expectedDelayHours,
    validUntil: o.validUntil,
  });
  return { customer, input, ...p };
}

export function send(ctx: Ctx, p: any) {
  return ctx.manager.connect(p.customer).createOrder(p.input, p.prediction, p.signature);
}

export async function createOrder(ctx: Ctx, o: any = {}) {
  const p = await prepare(ctx, o);
  await (await send(ctx, p)).wait();
  const orderId: bigint = await ctx.manager.nextOrderId();
  return { orderId, ...p };
}



export async function accept(ctx: Ctx, orderId: bigint, who: any = ctx.carrier) {
  const o = await ctx.manager.getOrder(orderId);
  return ctx.manager.connect(who).acceptOrder(orderId, { value: o.deposit });
}

export async function fund(ctx: Ctx, orderId: bigint, who: any = ctx.customer) {
  const o = await ctx.manager.getOrder(orderId);
  return ctx.manager.connect(who).fundOrder(orderId, { value: o.price });
}

export async function handover(ctx: Ctx, orderId: bigint, who: any = ctx.customer) {
  return ctx.manager.connect(who).confirmHandover(orderId);
}

export async function toAccepted(ctx: Ctx, orderId: bigint) {
  await (await accept(ctx, orderId)).wait();
}

export async function toFunded(ctx: Ctx, orderId: bigint) {
  await toAccepted(ctx, orderId);
  await (await fund(ctx, orderId)).wait();
}

export async function toInTransit(ctx: Ctx, orderId: bigint) {
  await toFunded(ctx, orderId);
  await (await handover(ctx, orderId)).wait();
}


export async function toDelivered(ctx: Ctx, orderId: bigint, opts: { lateHours?: number; proofHash?: string } = {}) {
  await toInTransit(ctx, orderId);
  const o = await ctx.manager.getOrder(orderId);
  let deliveredAt: bigint = o.pickupAt;
  if (opts.lateHours !== undefined) {
    deliveredAt = o.deadline + BigInt(opts.lateHours) * 3600n;
    await increaseTo(ctx.ethers, Number(deliveredAt) + 1);
  }
  await (
    await ctx.manager.connect(ctx.carrier).markDelivered(orderId, deliveredAt, opts.proofHash ?? id("proof"))
  ).wait();
  return deliveredAt;
}

export async function confirm(ctx: Ctx, orderId: bigint, deliveredAt: bigint, who: any = ctx.receiver) {
  return ctx.manager.connect(who).confirmReceipt(orderId, deliveredAt);
}


export async function runCycle(ctx: Ctx, o: any = {}, opts: { lateHours?: number } = {}) {
  const created = await createOrder(ctx, o);
  const deliveredAt = await toDelivered(ctx, created.orderId, opts);
  await (await confirm(ctx, created.orderId, deliveredAt)).wait();
  return { ...created, deliveredAt };
}


export async function withdrawNet(ctx: Ctx, who: any): Promise<bigint> {
  const before = await ctx.ethers.provider.getBalance(who.address);
  const rc = await (await ctx.vault.connect(who).withdraw()).wait();
  const after = await ctx.ethers.provider.getBalance(who.address);
  return after - before + rc.gasUsed * rc.gasPrice;
}
