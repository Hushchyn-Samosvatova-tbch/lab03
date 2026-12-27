import { network } from "hardhat";
import { buildContext, seedSystem, runMainScenario, verifyLastScenario } from "./lib/demo.ts";

const conn = (await network.create()) as any;
const ctx = await buildContext(conn.ethers, conn.networkName ?? "default");
await seedSystem(ctx);
console.log();
await runMainScenario(ctx);
console.log("\n== Окрема перевірка цілісності ==");
await verifyLastScenario(ctx);
