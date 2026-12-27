from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
import xgboost as xgb

from ml.features import CAT, FEATURES, LABELS_UK, SCHEDULED_DAYS


class AnomalousInput(ValueError):
    def __init__(self, problems: list[str]):
        super().__init__("; ".join(problems))
        self.problems = problems


class ModelService:
    def __init__(self, directory: Path):
        raw = (directory / "model.joblib").read_bytes()
        self.model_hash = "0x" + hashlib.sha256(raw).hexdigest()
        self.card = json.loads((directory / "model_card.json").read_text("utf-8"))
        if self.card["modelHash"] != self.model_hash:
            raise RuntimeError("Хеш model.joblib не збігається з карткою моделі: файл підмінено")
        self.card_hash = "0x" + hashlib.sha256((directory / "model_card.json").read_bytes()).hexdigest()
        self.bundle = joblib.load(directory / "model.joblib")
        self.reference = json.loads((directory / "reference.json").read_text("utf-8"))
        self.drift_profile = json.loads((directory / "drift_profile.json").read_text("utf-8"))

    def build_features(self, form: dict, now: int) -> dict:
        ref, problems = self.reference, []
        when = datetime.fromtimestamp(now, tz=timezone.utc)
        f = {
            "payment_type": form["payment_type"], "shipping_mode": form["shipping_mode"],
            "order_region": form["order_region"], "order_country": form["order_country"],
            "customer_segment": form["customer_segment"], "category_name": form["category_name"],
            "market": ref["market_by_region"].get(form["order_region"], "Unknown"),
            "department_name": ref["department_by_category"].get(form["category_name"], "Unknown"),
            "scheduled_days": float(SCHEDULED_DAYS.get(form["shipping_mode"], -1)),
            "n_items": float(form["n_items"]), "total_quantity": float(form["total_quantity"]),
            "sales_total": round(float(form["total_quantity"]) * float(form["unit_price"]), 2),
            "mean_discount_rate": float(form["discount_rate"]),
            "max_unit_price": float(form["unit_price"]),
            "order_month": float(when.month), "order_dow": float(when.weekday()),
            "order_hour": float(when.hour),
        }
        for c in CAT:
            if f[c] not in ref["categories"][c]:
                problems.append(f"{LABELS_UK[c]}: значення «{f[c]}» не траплялося в навчальних даних")
        if not problems and f["order_country"] not in ref["countries_by_region"][f["order_region"]]:
            problems.append("Країна не належить обраному регіону")
        for c in ("n_items", "total_quantity", "sales_total", "mean_discount_rate", "max_unit_price"):
            lo, hi = ref["limits"][c]
            if not lo - 1e-9 <= f[c] <= hi + 1e-9:
                problems.append(f"{LABELS_UK[c]}: {f[c]:g} поза межами навчальних даних [{lo:g}; {hi:g}]")
        if f["total_quantity"] < f["n_items"]:
            problems.append("Кількість одиниць менша за кількість позицій")
        if problems:
            raise AnomalousInput(problems)
        return f

    def predict(self, f: dict) -> dict:
        b = self.bundle
        X = pd.DataFrame([f])[FEATURES]
        p = float(b["calibrator"].predict(b["clf"].predict_proba(X)[:, 1])[0])
        days = float(b["reg"].predict(X)[0])
        Xt = b["clf"].named_steps["pre"].transform(X)
        contrib = b["clf"].named_steps["m"].get_booster().predict(xgb.DMatrix(Xt), pred_contribs=True)[0][:-1]
        top = np.argsort(-np.abs(contrib))[:5]
        route = self.reference["b0"].get(f"{f['order_region']}|{f['shipping_mode']}", self.reference["b0"]["*"])
        return {
            "riskBps": int(round(p * 10_000)), "risk": p, "late": p >= b["threshold"],
            "threshold": b["threshold"], "confidence": max(p, 1 - p),
            "predictedDays": round(days, 2),
            "expectedDelayHours": int(round(max(0.0, days - f["scheduled_days"]))) * 24,
            "baselineRisk": route[0],
            "factors": [{"feature": FEATURES[i], "label": LABELS_UK[FEATURES[i]], "value": f[FEATURES[i]],
                         "impact": round(float(contrib[i]), 4)} for i in top],
        }
