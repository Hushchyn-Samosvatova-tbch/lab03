from __future__ import annotations

import logging

import requests
from cryptography.fernet import Fernet
from eth_utils import keccak

log = logging.getLogger("oracle")


class FileStore:
    def __init__(self, directory, key: str = "", pinata_jwt: str = ""):
        self.dir = directory / "files"
        self.dir.mkdir(parents=True, exist_ok=True)
        if not key:  # локальний ключ створюється один раз і лежить поза git
            path = directory / "file.key"
            if not path.exists():
                path.write_bytes(Fernet.generate_key())
            key = path.read_text()
        self.fernet, self.jwt = Fernet(key), pinata_jwt

    def save(self, data: bytes) -> tuple[str, str]:
        digest = "0x" + keccak(data).hex()
        sealed = self.fernet.encrypt(data)
        (self.dir / digest[2:]).write_bytes(sealed)
        return digest, self._pin(sealed, digest)

    def load(self, digest: str) -> bytes:
        return self.fernet.decrypt((self.dir / digest[2:]).read_bytes())

    def _pin(self, sealed: bytes, name: str) -> str:
        if not self.jwt:
            return ""
        try:
            r = requests.post("https://api.pinata.cloud/pinning/pinFileToIPFS", timeout=20,
                              headers={"Authorization": f"Bearer {self.jwt}"}, files={"file": (name, sealed)})
            r.raise_for_status()
            return r.json()["IpfsHash"]
        except requests.RequestException as e:
            log.warning("IPFS недоступний, файл лише локально: %s", e)
            return ""
