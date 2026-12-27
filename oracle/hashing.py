from __future__ import annotations

import json

from eth_abi import encode
from eth_account import Account
from eth_account.messages import encode_typed_data
from eth_utils import keccak

PREDICTION_TYPES = {"Prediction": [
    {"name": "customer", "type": "address"}, {"name": "inputHash", "type": "bytes32"},
    {"name": "riskBps", "type": "uint16"}, {"name": "expectedDelayHours", "type": "uint32"},
    {"name": "modelHash", "type": "bytes32"}, {"name": "featuresHash", "type": "bytes32"},
    {"name": "validUntil", "type": "uint64"}, {"name": "nonce", "type": "uint256"},
]}


def hx(b: bytes) -> str:
    return "0x" + b.hex()


def canonical_json(value) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def details_hash(details: dict, salt: str) -> str:
    return hx(keccak(canonical_json(details).encode() + bytes.fromhex(salt[2:])))


def input_hash(carrier: str, receiver: str, base_price: int, deadline: int, dhash: str) -> str:
    return hx(keccak(encode(["address", "address", "uint128", "uint64", "bytes32"],
                            [carrier, receiver, base_price, deadline, bytes.fromhex(dhash[2:])])))


def prediction_id(customer: str, nonce: int, ihash: str) -> str:
    return hx(keccak(encode(["address", "uint256", "bytes32"], [customer, nonce, bytes.fromhex(ihash[2:])])))


def typed_data(chain_id: int, manager: str, message: dict):
    domain = {"name": "DelayShield", "version": "1", "chainId": chain_id, "verifyingContract": manager}
    return encode_typed_data(domain_data=domain, message_types=PREDICTION_TYPES, message_data=message)


def sign_prediction(key: str, chain_id: int, manager: str, message: dict) -> str:
    return hx(Account.sign_message(typed_data(chain_id, manager, message), key).signature)
