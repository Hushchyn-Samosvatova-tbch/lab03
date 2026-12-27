from __future__ import annotations

import json
import logging
import time

import requests
from web3 import Web3
from web3.exceptions import Web3RPCError

from oracle.config import Settings

log = logging.getLogger("oracle")
TRANSIENT = (requests.RequestException, ConnectionError, TimeoutError, OSError, Web3RPCError)


class ChainUnavailable(RuntimeError):
    pass


def retry(fn, attempts: int = 4, base: float = 0.5, sleep=time.sleep):
    for i in range(attempts):
        try:
            return fn()
        except TRANSIENT as e:
            if i == attempts - 1:
                raise ChainUnavailable(str(e)) from e
            log.warning("RPC недоступний (%s), спроба %d/%d", type(e).__name__, i + 2, attempts)
            sleep(base * 2 ** i)


class Chain:
    NAMES = ("OrderManager", "EscrowVault", "TrustRegistry")

    def __init__(self, s: Settings):
        self.settings = s
        self.w3 = Web3(Web3.HTTPProvider(s.rpc_url, request_kwargs={"timeout": 15}))
        self._mtime = None
        self.reload()

    def reload(self):
        """Підхоплює нове розгортання без перезапуску сервісу."""
        path = self.settings.deployment
        if not path.exists():
            raise ChainUnavailable(f"Немає {path}: спершу виконайте scripts/deploy-app.ts")
        mtime = path.stat().st_mtime
        if mtime == self._mtime:
            return
        self.deployment = json.loads(path.read_text())
        self.abis = {n: json.loads((self.settings.abi_dir / f"{n}.json").read_text()) for n in self.NAMES}
        self.contracts = {n: self.w3.eth.contract(address=self.deployment[n], abi=self.abis[n])
                          for n in self.NAMES}
        self._mtime = mtime

    @property
    def chain_id(self) -> int:
        return self.deployment["chainId"]

    @property
    def manager_address(self) -> str:
        return self.deployment["OrderManager"]

    def now(self) -> int:
        """Час для validUntil: не менший за час ланцюга (локально його можна «перемотати»)."""
        def read():
            if self.chain_id == 31337:
                self.w3.provider.make_request("evm_mine", [])
            return max(int(self.w3.eth.get_block("latest")["timestamp"]), int(time.time()))
        return retry(read)

    def call(self, contract: str, fn: str, *args):
        return retry(lambda: self.contracts[contract].functions[fn](*args).call())

    def nonce_of(self, customer: str) -> int:
        return self.call("OrderManager", "nonces", customer)

    def is_model_registered(self, model_hash: str) -> bool:
        return self.call("TrustRegistry", "getModelInfo", model_hash)[0] != 0

    def is_carrier(self, address: str) -> bool:
        return self.call("TrustRegistry", "isRegistered", address)

    def order_parties(self, order_id: int) -> dict:
        o = self.call("OrderManager", "getOrder", order_id)
        # порядок полів struct Order
        return {"customer": o[0], "carrier": o[3], "receiver": o[7], "arbiter": o[9],
                "predictionId": "0x" + o[11].hex(), "detailsHash": "0x" + o[12].hex()}

    def owner(self) -> str:
        return self.call("TrustRegistry", "owner")

    def head(self) -> int:
        return retry(lambda: self.w3.eth.block_number)

    def block_hash(self, number: int) -> str:
        return retry(lambda: "0x" + bytes(self.w3.eth.get_block(number)["hash"]).hex())

    def logs(self, start: int, end: int) -> list[dict]:
        out = []
        for name, c in self.contracts.items():
            topics = {Web3.keccak(text=f"{e['name']}({','.join(_type(i) for i in e['inputs'])})").hex().removeprefix("0x"): e["name"]
                      for e in self.abis[name] if e["type"] == "event"}
            raw = retry(lambda: self.w3.eth.get_logs({"address": c.address, "fromBlock": start, "toBlock": end}))
            for entry in raw:
                event = topics.get(entry["topics"][0].hex().removeprefix("0x"))
                if not event:
                    continue
                d = c.events[event]().process_log(entry)
                out.append({"tx_hash": "0x" + d["transactionHash"].hex().removeprefix("0x"),
                            "log_index": d["logIndex"], "block": d["blockNumber"],
                            "contract": name, "name": event, "args": _jsonable(dict(d["args"]))})
        return sorted(out, key=lambda e: (e["block"], e["log_index"]))


def _type(i: dict) -> str:
    if i["type"].startswith("tuple"):
        return "(" + ",".join(_type(c) for c in i["components"]) + ")" + i["type"][5:]
    return i["type"]


def _jsonable(v):
    if isinstance(v, (bytes, bytearray)):
        return "0x" + bytes(v).hex()
    if isinstance(v, dict) or hasattr(v, "items"):
        return {k: _jsonable(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_jsonable(x) for x in v]
    if isinstance(v, int) and not isinstance(v, bool) and abs(v) > 2**53:
        return str(v)
    return v
