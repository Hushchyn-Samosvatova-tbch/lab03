from __future__ import annotations

import logging
import secrets
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from eth_account import Account
from eth_account.messages import encode_defunct
from eth_utils import is_address, keccak, to_checksum_address
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select

from ml.drift import report as drift_report
from oracle import db as tables
from oracle.chain import ChainUnavailable
from oracle.config import ROOT, Settings
from oracle.hashing import (canonical_json, details_hash, hx, input_hash, prediction_id,
                            sign_prediction)
from oracle.model import AnomalousInput

log = logging.getLogger("oracle")
MAX_FILE = 5 * 1024 * 1024
AUTH_WINDOW = 600


def _address(v: str) -> str:
    if not is_address(v):
        raise ValueError("некоректна адреса")
    return to_checksum_address(v)


class Details(BaseModel):
    cargo: str = Field(min_length=1, max_length=500)
    pickupAddress: str = Field(min_length=1, max_length=300)
    deliveryAddress: str = Field(min_length=1, max_length=300)
    contact: str = Field(default="", max_length=200)


class Order(BaseModel):
    carrier: str
    receiver: str
    basePrice: str = Field(pattern=r"^[1-9]\d{0,27}$", description="wei")
    deadline: int = Field(gt=0, description="unix, секунди")
    _a = field_validator("carrier", "receiver")(_address)


class Features(BaseModel):
    shipping_mode: Literal["Same Day", "First Class", "Second Class", "Standard Class"]
    order_region: str
    order_country: str
    payment_type: str
    customer_segment: str
    category_name: str
    n_items: int = Field(ge=1, le=50)
    total_quantity: int = Field(ge=1, le=500)
    unit_price: float = Field(gt=0, le=100_000)
    discount_rate: float = Field(ge=0, le=1)


class PredictRequest(BaseModel):
    customer: str
    order: Order
    features: Features
    details: Details
    _a = field_validator("customer")(_address)


class CarrierProfile(BaseModel):
    address: str
    name: str = Field(min_length=2, max_length=100)
    license: str = Field(min_length=2, max_length=100)
    _a = field_validator("address")(_address)


def create_app(settings: Settings, chain, model, database, store, indexer=None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_):
        if indexer:
            indexer.start()
        yield
        if indexer:
            indexer.stop.set()

    app = FastAPI(title="DelayShield Oracle API", version="1.0", lifespan=lifespan,
                  description="Прогноз ризику затримки з підписом EIP-712, файли, аналітика подій.")
    app.add_middleware(CORSMiddleware, allow_methods=["*"], allow_headers=["*"],
                       allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"])

    @app.exception_handler(ChainUnavailable)
    async def _chain_down(_, e):
        database.record("rpc", "error", str(e))
        return JSONResponse({"detail": "Блокчейн-вузол тимчасово недоступний, спробуйте пізніше"}, 503)


    def signer(x_address: str = Header(), x_timestamp: int = Header(), x_signature: str = Header()) -> str:
        if abs(time.time() - x_timestamp) > AUTH_WINDOW:
            raise HTTPException(401, "Підпис автентифікації прострочений")
        msg = encode_defunct(text=f"DelayShield auth:{x_address.lower()}:{x_timestamp}")
        try:
            who = Account.recover_message(msg, signature=x_signature)
        except Exception:
            raise HTTPException(401, "Некоректний підпис")
        if who.lower() != x_address.lower():
            raise HTTPException(401, "Підпис не відповідає адресі")
        return who

    def party(order_id: int, who: str) -> dict:
        p = chain.order_parties(order_id)
        if who.lower() not in {p[k].lower() for k in ("customer", "carrier", "receiver", "arbiter")}:
            database.record("access", "denied", f"order {order_id} {who}")
            raise HTTPException(403, "Ви не є стороною цього замовлення")
        return p

    def owner(who: str = Depends(signer)) -> str:
        if who.lower() != chain.owner().lower():
            raise HTTPException(403, "Лише власник системи")
        return who

    @app.get("/v1/health")
    def health():
        return {"status": "ok", "modelHash": model.model_hash}

    @app.get("/v1/config")
    def config():
        chain.reload()
        return {"chainId": chain.chain_id, "rpcUrl": settings.public_rpc_url, "deployment": chain.deployment,
                "abis": chain.abis, "modelHash": model.model_hash, "logChunk": settings.log_chunk}

    @app.get("/v1/reference")
    def reference():
        r = model.reference
        profiles = {c["address"]: c["profile"]["name"] for c in database.all(select(tables.carriers))}
        return {"categories": r["categories"], "countriesByRegion": r["countries_by_region"],
                "limits": r["limits"], "carrierNames": profiles}

    @app.get("/v1/model")
    def model_info():
        return {**model.card, "cardHash": model.card_hash, "registeredOnChain": chain.is_model_registered(model.model_hash)}

    @app.post("/v1/predict")
    def predict(req: PredictRequest):
        chain.reload()
        now = chain.now()
        if req.order.deadline <= now:
            raise HTTPException(422, "Дедлайн має бути в майбутньому")
        if not chain.is_carrier(req.order.carrier):
            raise HTTPException(422, "Перевізник не зареєстрований")
        if not chain.is_model_registered(model.model_hash):
            database.record("predict", "error", "модель не зареєстрована")
            raise HTTPException(503, "Поточна версія моделі не зареєстрована в контракті")
        if not settings.oracle_key:
            raise HTTPException(503, "Не задано ORACLE_SIGNER_PRIVATE_KEY")
        nonce = chain.nonce_of(req.customer)
        key = hx(keccak(canonical_json([req.model_dump(), nonce, model.model_hash,
                                        chain.manager_address]).encode()))
        old = database.one(select(tables.predictions).where(tables.predictions.c.request_key == key))
        if old and old["valid_until"] > now + 60:  # той самий запит -> те саме рішення
            return old["response"]
        try:
            f = model.build_features(req.features.model_dump(), now)
        except AnomalousInput as e:
            database.record("predict", "rejected", str(e))
            raise HTTPException(422, {"message": "Аномальні вхідні дані", "problems": e.problems})
        out = model.predict(f)
        o, salt, details = req.order, "0x" + secrets.token_hex(32), req.details.model_dump()
        dhash = details_hash(details, salt)
        ihash = input_hash(o.carrier, o.receiver, int(o.basePrice), o.deadline, dhash)
        fhash = hx(keccak(canonical_json(f).encode()))
        msg = {"riskBps": out["riskBps"], "expectedDelayHours": out["expectedDelayHours"],
               "modelHash": model.model_hash, "featuresHash": fhash,
               "validUntil": now + settings.ttl, "nonce": nonce}
        sig = sign_prediction(settings.oracle_key, chain.chain_id, chain.manager_address,
                              {"customer": req.customer, "inputHash": ihash, **msg})
        price, deposit = chain.call("OrderManager", "quote", out["riskBps"], int(o.basePrice), o.carrier)
        pid = prediction_id(req.customer, nonce, ihash)
        response = {
            "predictionId": pid, "input": {**o.model_dump(), "detailsHash": dhash},
            "prediction": {**msg, "nonce": str(nonce)}, "signature": sig,
            "quote": {"price": str(price), "deposit": str(deposit)}, "model": out,
        }
        database.upsert(tables.predictions, "request_key", {
            "request_key": key, "prediction_id": pid, "customer": req.customer, "created_at": time.time(),
            "valid_until": msg["validUntil"], "public": {"features": f, "featuresHash": fhash,
                                                         "modelHash": model.model_hash, **out},
            "response": response, "details": details, "salt": salt})
        database.record("predict", "ok", f"{pid} risk={out['riskBps']}")
        return response

    def _prediction(pid: str):
        row = database.one(select(tables.predictions).where(tables.predictions.c.prediction_id == pid.lower())
                           .order_by(tables.predictions.c.created_at.desc()))
        if not row:
            raise HTTPException(404, "Ознак для цього прогнозу немає у сховищі")
        return row

    @app.get("/v1/predictions/{pid}")
    def prediction(pid: str):
        data = _prediction(pid)["public"]
        actual = hx(keccak(canonical_json(data["features"]).encode()))
        return {**data, "storedFeaturesHash": actual}

    @app.get("/v1/orders/{order_id}/details")
    def order_details(order_id: int, who: str = Depends(signer)):
        p = party(order_id, who)
        row = _prediction(p["predictionId"])
        computed = details_hash(row["details"], row["salt"])
        return {"details": row["details"], "computedHash": computed, "chainHash": p["detailsHash"],
                "intact": computed == p["detailsHash"]}

    @app.post("/v1/orders/{order_id}/files")
    def upload(order_id: int, file: UploadFile = File(), who: str = Depends(signer)):
        party(order_id, who)
        data = file.file.read(MAX_FILE + 1)
        if not data or len(data) > MAX_FILE:
            raise HTTPException(413, "Файл порожній або більший за 5 МБ")
        digest, cid = store.save(data)
        database.upsert(tables.files, "hash", {"hash": digest, "name": Path(file.filename or "file").name[:200],
                                               "uploader": who, "order_id": order_id, "cid": cid})
        database.record("file", "ok", f"order {order_id} {digest}")
        return {"hash": digest, "cid": cid}

    @app.get("/v1/files/{digest}")
    def download(digest: str, who: str = Depends(signer)):
        row = database.one(select(tables.files).where(tables.files.c.hash == digest.lower()))
        if not row:
            raise HTTPException(404, "Файл не знайдено")
        party(row["order_id"], who)
        try:
            data = store.load(row["hash"])
        except Exception:
            raise HTTPException(409, "Файл у сховищі пошкоджено або підмінено")
        if hx(keccak(data)) != row["hash"]:
            raise HTTPException(409, "Хеш файлу не збігається: файл підмінено")
        return Response(data, media_type="application/octet-stream")

    @app.post("/v1/integrity/verify")
    def verify(file: UploadFile = File(), expected: str = Form(pattern=r"^0x[0-9a-fA-F]{64}$")):
        data = file.file.read(MAX_FILE + 1)
        if len(data) > MAX_FILE:
            raise HTTPException(413, "Файл більший за 5 МБ")
        actual = hx(keccak(data))
        ok = actual == expected.lower()
        database.record("verify", "ok" if ok else "mismatch", actual)
        return {"match": ok, "actual": actual, "expected": expected.lower()}

    @app.post("/v1/carriers/profile")
    def carrier_profile(p: CarrierProfile, _: str = Depends(owner)):
        h = hx(keccak(canonical_json(p.model_dump()).encode()))
        database.upsert(tables.carriers, "address", {"address": p.address, "profile": p.model_dump(), "profile_hash": h})
        return {"profileHash": h}

    def _events(name: str):
        return database.all(select(tables.events).where(tables.events.c.name == name).order_by(tables.events.c.block))

    @app.get("/v1/metrics")
    def metrics():
        """Прогноз проти факту: джерело істини - події ланцюга."""
        recorded = {e["args"]["predictionId"]: e["args"] for e in _events("PredictionRecorded")}
        excluded = {int(e["args"]["orderId"]) for e in _events("DisputeResolved") if e["args"]["forceMajeure"]}
        rows = []
        for e in _events("OutcomeRecorded"):
            a = e["args"]
            pred = recorded.get(a["predictionId"])
            if not pred or int(a["orderId"]) in excluded:
                continue
            stored = database.one(select(tables.predictions).where(
                tables.predictions.c.prediction_id == a["predictionId"]))
            rows.append({"orderId": int(a["orderId"]), "modelHash": pred["modelHash"],
                         "risk": pred["riskBps"] / 1e4, "expectedDelayHours": pred["expectedDelayHours"],
                         "actualDelayHours": a["actualDelayHours"], "late": a["late"],
                         "baselineRisk": stored["public"]["baselineRisk"] if stored else None,
                         "txHash": e["tx_hash"]})
        models = {}
        for h in {r["modelHash"] for r in rows}:
            part = [r for r in rows if r["modelHash"] == h]
            base = [r for r in part if r["baselineRisk"] is not None]
            models[h] = {
                "n": len(part),
                "brier": sum((r["risk"] - r["late"]) ** 2 for r in part) / len(part),
                "maeHours": sum(abs(r["expectedDelayHours"] - r["actualDelayHours"]) for r in part) / len(part),
                "baselineBrier": sum((r["baselineRisk"] - r["late"]) ** 2 for r in base) / len(base) if base else None,
            }
        return {"rows": rows, "models": models}

    @app.get("/v1/drift")
    def drift():
        rows = database.all(select(tables.predictions).order_by(tables.predictions.c.created_at.desc()).limit(500))
        result = drift_report(model.drift_profile, [r["public"]["features"] for r in rows])
        if result["alert"]:
            database.record("drift", "warn", ",".join(f["feature"] for f in result["features"] if f["drift"]))
        return result

    @app.get("/v1/monitor")
    def monitor():
        if indexer:
            try:
                indexer.sync()
            except ChainUnavailable:
                pass
        recent = lambda t, key, n: database.all(select(t).order_by(t.c[key].desc()).limit(n))
        return {
            "head": chain.head(), "indexerError": indexer.last_error if indexer else "",
            "oracle": Account.from_key(settings.oracle_key).address if settings.oracle_key else None,
            "modelRegistered": chain.is_model_registered(model.model_hash),
            "events": recent(tables.events, "id", 25), "operations": recent(tables.ops, "id", 25),
        }

    dist = ROOT / "frontend/dist"
    if dist.exists():
        app.mount("/", StaticFiles(directory=dist, html=True), name="ui")
    return app
