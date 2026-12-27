import time

import pytest
from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi.testclient import TestClient
from sqlalchemy import select

from oracle import db as tables
from oracle.api import create_app
from oracle.chain import ChainUnavailable, retry
from oracle.config import ROOT, Settings
from oracle.db import DB
from oracle.files import FileStore
from oracle.hashing import input_hash, typed_data
from oracle.indexer import Indexer
from oracle.model import ModelService

ORACLE, CUSTOMER, STRANGER, OWNER = (Account.create() for _ in range(4))
CARRIER, RECEIVER, MANAGER = (Account.create().address for _ in range(3))


class FakeChain:
    chain_id, manager_address = 31337, MANAGER
    deployment, abis = {"deployBlock": 0}, {}

    def __init__(self):
        self.registered, self.down, self.blocks = True, False, 3

    def reload(self): pass
    def now(self):
        if self.down:
            raise ChainUnavailable("down")
        return int(time.time())
    def is_carrier(self, a): return a == CARRIER
    def is_model_registered(self, h): return self.registered
    def nonce_of(self, a): return 0
    def call(self, *a): return (110, 11)
    def owner(self): return OWNER.address
    def order_parties(self, i):
        return {"customer": CUSTOMER.address, "carrier": CARRIER, "receiver": RECEIVER,
                "arbiter": OWNER.address, "predictionId": "0x" + "0" * 64, "detailsHash": "0x" + "0" * 64}
    def head(self): return self.blocks
    def block_hash(self, n): return "0x" + f"{n:064x}"
    def logs(self, a, b):
        return [{"tx_hash": "0x" + "1" * 64, "log_index": 0, "block": 1, "contract": "OrderManager",
                 "name": "OrderCreated", "args": {}}] if a <= 1 <= b else []


@pytest.fixture(scope="session")
def model():
    return ModelService(ROOT / "ml/artifacts")


@pytest.fixture()
def env(tmp_path, model):
    s = Settings(oracle_key=ORACLE.key.hex(), database_url=f"sqlite:///{tmp_path}/t.db", store=tmp_path)
    chain, database = FakeChain(), DB(s.database_url)
    app = create_app(s, chain, model, database, FileStore(tmp_path))
    return TestClient(app), chain, database, s


def body(**features):
    return {
        "customer": CUSTOMER.address,
        "order": {"carrier": CARRIER, "receiver": RECEIVER, "basePrice": "1000", "deadline": int(time.time()) + 3600},
        "features": {"shipping_mode": "Standard Class", "order_region": "Western Europe", "order_country": "Francia",
                     "payment_type": "DEBIT", "customer_segment": "Consumer", "category_name": "Cleats",
                     "n_items": 1, "total_quantity": 2, "unit_price": 59.99, "discount_rate": 0.05, **features},
        "details": {"cargo": "коробка", "pickupAddress": "A", "deliveryAddress": "B"},
    }


def auth(account):
    ts = int(time.time())
    sig = account.sign_message(encode_defunct(text=f"DelayShield auth:{account.address.lower()}:{ts}")).signature
    return {"X-Address": account.address, "X-Timestamp": str(ts), "X-Signature": "0x" + sig.hex().removeprefix("0x")}


def test_predict_is_signed_by_oracle(env):
    client, *_ = env
    r = client.post("/v1/predict", json=body()).json()
    o, p = r["input"], r["prediction"]
    msg = {"customer": CUSTOMER.address,
           "inputHash": input_hash(o["carrier"], o["receiver"], int(o["basePrice"]), o["deadline"], o["detailsHash"]),
           **p, "nonce": int(p["nonce"])}
    assert Account.recover_message(typed_data(31337, MANAGER, msg), signature=r["signature"]) == ORACLE.address
    assert 0 <= p["riskBps"] <= 10_000 and len(r["model"]["factors"]) == 5


def test_same_request_returns_same_decision(env):
    client, _, database, _ = env
    b = body()
    assert client.post("/v1/predict", json=b).json() == client.post("/v1/predict", json=b).json()
    assert len(database.all(select(tables.predictions))) == 1


@pytest.mark.parametrize("bad", [{"total_quantity": 400}, {"unit_price": 90000}, {"order_region": "Mars"},
                                 {"discount_rate": 0.9}, {"order_country": "Japón"}])
def test_anomalous_input_is_rejected(env, bad):
    client, _, database, _ = env
    assert client.post("/v1/predict", json=body(**bad)).status_code == 422
    assert not database.all(select(tables.predictions))


def test_unregistered_model_is_not_signed(env):
    client, chain, *_ = env
    chain.registered = False
    assert client.post("/v1/predict", json=body()).status_code == 503


def test_chain_down_gives_503(env):
    client, chain, *_ = env
    chain.down = True
    assert client.post("/v1/predict", json=body()).status_code == 503


def test_unknown_carrier(env):
    client, *_ = env
    b = body()
    b["order"]["carrier"] = STRANGER.address
    assert client.post("/v1/predict", json=b).status_code == 422


def test_file_access_only_for_parties(env):
    client, *_ = env
    files = {"file": ("a.txt", b"proof")}
    assert client.post("/v1/orders/1/files", files=files, headers=auth(STRANGER)).status_code == 403
    digest = client.post("/v1/orders/1/files", files=files, headers=auth(CUSTOMER)).json()["hash"]
    assert client.get(f"/v1/files/{digest}", headers=auth(CUSTOMER)).content == b"proof"


def test_tampered_file_detected(env):
    client, _, _, s = env
    digest = client.post("/v1/orders/1/files", files={"file": ("a", b"original")}, headers=auth(CUSTOMER)).json()["hash"]
    ok = client.post("/v1/integrity/verify", files={"file": ("a", b"original")}, data={"expected": digest}).json()
    bad = client.post("/v1/integrity/verify", files={"file": ("a", b"changed")}, data={"expected": digest}).json()
    assert ok["match"] and not bad["match"]
    (s.store / "files" / digest[2:]).write_bytes(b"garbage")
    assert client.get(f"/v1/files/{digest}", headers=auth(CUSTOMER)).status_code == 409


def test_only_owner_adds_carrier_profile(env):
    client, *_ = env
    p = {"address": CARRIER, "name": "Нова", "license": "UA-1"}
    assert client.post("/v1/carriers/profile", json=p, headers=auth(STRANGER)).status_code == 403
    assert client.post("/v1/carriers/profile", json=p, headers=auth(OWNER)).status_code == 200


def test_event_processed_once_after_restart(env):
    _, chain, database, s = env
    assert Indexer(chain, database, s).sync() == 1
    assert Indexer(chain, database, s).sync() == 0
    database.set_cursor(f"31337:{MANAGER}", 0, chain.block_hash(0))  # повторне читання тих самих блоків
    assert Indexer(chain, database, s).sync() == 0
    assert len(database.all(select(tables.events))) == 1


def test_retry_recovers_from_network_errors():
    calls = []

    def flaky():
        calls.append(1)
        if len(calls) < 3:
            raise ConnectionError("tmp")
        return 7

    assert retry(flaky, sleep=lambda _: None) == 7 and len(calls) == 3


def test_tampered_model_is_not_loaded(tmp_path):
    for name in ("model_card.json", "reference.json", "drift_profile.json"):
        (tmp_path / name).write_bytes((ROOT / "ml/artifacts" / name).read_bytes())
    (tmp_path / "model.joblib").write_bytes((ROOT / "ml/artifacts/model.joblib").read_bytes() + b"x")
    with pytest.raises(RuntimeError):
        ModelService(tmp_path)


def test_openapi_and_metrics(env):
    client, *_ = env
    assert "/v1/predict" in client.get("/openapi.json").json()["paths"]
    assert client.get("/v1/metrics").json() == {"rows": [], "models": {}}
    assert client.get("/v1/drift").json()["alert"] is False
