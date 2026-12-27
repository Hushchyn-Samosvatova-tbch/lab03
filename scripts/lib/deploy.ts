import { getCreateAddress } from "ethers";

export interface DeployConfig {
  /** Власник OrderManager і TrustRegistry (multisig у бойовому розгортанні). */
  owner: string;
  /** Адреса ключа оракула (підписант EIP-712). */
  oracleSigner: string;
  /** Арбітр спорів. */
  arbiter: string;
}

/**
 * Розгортає EscrowVault, TrustRegistry і OrderManager.
 *
 * Контракти посилаються один на одного по колу (vault і registry приймають зміни лише від
 * OrderManager, а OrderManager знає їхні адреси), тому адресу OrderManager обчислюємо
 * заздалегідь за nonce розгортальника: vault = n, registry = n + 1, manager = n + 2.
 * Завдяки цьому `manager` у vault і registry незмінний (immutable) і не потребує кроку
 * «прив'язки», який можна було б випередити.
 *
 * `ethers` - об'єкт, який повертає `network.create()` з Hardhat 3.
 */
export async function deployAll(ethers: any, cfg: DeployConfig) {
  const [deployer] = await ethers.getSigners();
  const nonce = await ethers.provider.getTransactionCount(deployer.address, "pending");
  const managerAddress = getCreateAddress({ from: deployer.address, nonce: nonce + 2 });

  const Vault = await ethers.getContractFactory("EscrowVault");
  const vault = await Vault.deploy(managerAddress);
  await vault.waitForDeployment();

  const Registry = await ethers.getContractFactory("TrustRegistry");
  const registry = await Registry.deploy(cfg.owner, managerAddress);
  await registry.waitForDeployment();

  const Manager = await ethers.getContractFactory("OrderManager");
  const manager = await Manager.deploy(
    cfg.owner,
    cfg.oracleSigner,
    cfg.arbiter,
    await vault.getAddress(),
    await registry.getAddress(),
  );
  await manager.waitForDeployment();

  const actual = await manager.getAddress();
  if (actual.toLowerCase() !== managerAddress.toLowerCase()) {
    throw new Error(`Передбачена адреса OrderManager ${managerAddress} не збігається з фактичною ${actual}`);
  }

  return {
    deployer,
    vault,
    registry,
    manager,
    constructorArgs: {
      EscrowVault: [managerAddress],
      TrustRegistry: [cfg.owner, managerAddress],
      OrderManager: [
        cfg.owner,
        cfg.oracleSigner,
        cfg.arbiter,
        await vault.getAddress(),
        await registry.getAddress(),
      ],
    },
  };
}
