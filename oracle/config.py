from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")


def env(name: str, default: str = "") -> str:
    return os.environ.get(name) or default


@dataclass
class Settings:
    rpc_url: str = field(default_factory=lambda: env("RPC_URL", "http://127.0.0.1:8545"))
    public_rpc_url: str = field(default_factory=lambda: env("PUBLIC_RPC_URL", "http://127.0.0.1:8545"))
    oracle_key: str = field(default_factory=lambda: env("ORACLE_SIGNER_PRIVATE_KEY"), repr=False)
    database_url: str = field(default_factory=lambda: env("DATABASE_URL", f"sqlite:///{ROOT / 'offchain-store/oracle.db'}"))
    deployment: Path = field(default_factory=lambda: Path(env("DEPLOYMENT_FILE", str(ROOT / "deployments/app.json"))))
    abi_dir: Path = field(default_factory=lambda: Path(env("ABI_DIR", str(ROOT / "deployments/abi"))))
    artifacts: Path = field(default_factory=lambda: Path(env("ARTIFACTS_DIR", str(ROOT / "ml/artifacts"))))
    store: Path = field(default_factory=lambda: Path(env("STORE_DIR", str(ROOT / "offchain-store"))))
    file_key: str = field(default_factory=lambda: env("FILE_ENCRYPTION_KEY"), repr=False)
    pinata_jwt: str = field(default_factory=lambda: env("IPFS_PINNING_JWT"), repr=False)
    ttl: int = field(default_factory=lambda: int(env("PREDICTION_TTL_SECONDS", "600")))
    confirmations: int = field(default_factory=lambda: int(env("CONFIRMATIONS", "0")))
    log_chunk: int = field(default_factory=lambda: int(env("LOG_CHUNK", "2000")))
    poll_seconds: float = field(default_factory=lambda: float(env("POLL_SECONDS", "2")))
