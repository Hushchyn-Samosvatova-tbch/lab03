import { network } from "hardhat";
import { buildContext, verifyLastScenario } from "./lib/demo.ts";

const conn = (await network.create()) as any;
const ctx = await buildContext(conn.ethers, conn.networkName ?? "default");
await verifyLastScenario(ctx);
