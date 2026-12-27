import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { network, artifacts } from "hardhat";
import { id, isAddress } from "ethers";
import { deployAll } from "./lib/deploy.ts";
import { getOracleWallet, LOCAL_CHAIN_ID } from "./lib/actors.ts";

const { ethers, networkName } = (await network.create()) as any;
const signers = await ethers.getSigners();
const deployer = signers[0];
const chainId: bigint = (await ethers.provider.getNetwork()).chainId;
const local = chainId === LOCAL_CHAIN_ID;
const owner = (!local && process.env.OWNER_ADDRESS) || deployer.address;
const arbiter = local ? signers[1].address : process.env.ARBITER_ADDRESS || deployer.address;
const oracle = getOracleWallet(chainId);
const file = `deployments/${networkName}.json`;
const cardBytes = readFileSync("ml/artifacts/model_card.json");
const card = JSON.parse(cardBytes.toString("utf8"));
const cardHash = "0x" + createHash("sha256").update(cardBytes).digest("hex");

let dep: any = !local && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
if (dep?.deployBlock === undefined) dep = null; // старе розгортання ЛР 2 не має registerModel
if (!dep) {
  const deployBlock = await ethers.provider.getBlockNumber();
  const res = await deployAll(ethers, { owner, oracleSigner: oracle.address, arbiter });
  dep = {
    network: networkName, chainId: Number(chainId), deployer: deployer.address, owner, arbiter,
    oracleSigner: oracle.address, deployBlock,
    EscrowVault: await res.vault.getAddress(),
    TrustRegistry: await res.registry.getAddress(),
    OrderManager: await res.manager.getAddress(),
    constructorArgs: res.constructorArgs,
  };
  mkdirSync("deployments", { recursive: true });
  writeFileSync(file, JSON.stringify(dep, null, 2));
}
// поточний для застосунку запис
writeFileSync("deployments/app.json", JSON.stringify(dep, null, 2));

mkdirSync("deployments/abi", { recursive: true });
for (const name of ["OrderManager", "EscrowVault", "TrustRegistry"]) {
  const art = await artifacts.readArtifact(name);
  writeFileSync(`deployments/abi/${name}.json`, JSON.stringify(art.abi));
}

const registry = await ethers.getContractAt("TrustRegistry", dep.TrustRegistry);
if ((await registry.owner()) === deployer.address) {
  if ((await registry.getModelInfo(card.modelHash)).registeredAt === 0n) {
    await (await registry.registerModel(card.modelHash, cardHash)).wait();
    console.log("Зареєстровано модель", card.modelHash);
  }
  const carrier = local ? signers[3].address : process.env.CARRIER_ADDRESS;
  const carriers = local ? [carrier, signers[6].address] : carrier && isAddress(carrier) ? [carrier] : [];
  for (const [i, c] of carriers.entries()) {
    if (!(await registry.isRegistered(c))) {
      await (await registry.registerCarrier(c, id(`carrier-profile-${i}`))).wait();
      console.log("Зареєстровано перевізника", c);
    }
  }
} else {
  console.log("Ви не власник TrustRegistry: зареєструйте модель через екран «Адмін».");
}
console.log(dep);
if (local) {
  console.log("\nАкаунти для MetaMask (ключі друкує `hardhat node`):");
  ["власник/адмін", "арбітр", "замовник", "перевізник", "отримувач"].forEach((r, i) =>
    console.log(`  #${i} ${r}: ${signers[i].address}`));
}
