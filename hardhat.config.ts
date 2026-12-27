import "dotenv/config";
import type { HardhatUserConfig } from "hardhat/config";
import hardhatToolboxMochaEthersPlugin from "@nomicfoundation/hardhat-toolbox-mocha-ethers";

const sepoliaUrl = process.env.SEPOLIA_RPC_URL || "http://127.0.0.1:8545";
const deployerKey = process.env.DEPLOYER_PRIVATE_KEY;

const config: HardhatUserConfig = {
  plugins: [hardhatToolboxMochaEthersPlugin],
  solidity: {
    version: "0.8.28",
    settings: {
      optimizer: { enabled: true, runs: 200 },
    },
  },
  networks: {
    hardhatMainnet: { type: "edr-simulated", chainType: "l1" },
    localhost: { type: "http", chainType: "l1", url: process.env.LOCAL_RPC_URL || "http://127.0.0.1:8545" },
    sepolia: {
      type: "http",
      chainType: "l1",
      url: sepoliaUrl,
      accounts: deployerKey ? [deployerKey] : [],
    },
  },
  ...(process.env.ETHERSCAN_API_KEY
    ? { verify: { etherscan: { apiKey: process.env.ETHERSCAN_API_KEY } } }
    : {}),
  test: {
    mocha: { timeout: 120_000 },
  },
};

export default config;
