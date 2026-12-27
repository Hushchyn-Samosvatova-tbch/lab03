"""Виявлення дрейфу: Population Stability Index відносно train."""
from __future__ import annotations

import numpy as np

THRESHOLD = 0.2  # PSI > 0.2 - суттєвий зсув
MIN_SAMPLES = 30


def psi(expected, actual) -> float:
    e = np.clip(np.asarray(expected, float), 1e-4, None)
    a = np.clip(np.asarray(actual, float), 1e-4, None)
    return float(np.sum((a - e) * np.log(a / e)))


def report(profile: dict, rows: list[dict]) -> dict:
    out = []
    for name, spec in profile.items():
        values = [r[name] for r in rows if name in r]
        if not values:
            continue
        if spec["type"] == "cat":
            keys = sorted(set(spec["p"]) | set(values))
            exp = [spec["p"].get(k, 0) for k in keys]
            act = [values.count(k) / len(values) for k in keys]
        else:
            counts = np.bincount(np.searchsorted(spec["edges"], values, side="right"),
                                 minlength=len(spec["edges"]) + 1)
            exp, act = spec["p"], counts / counts.sum()
        score = psi(exp, act)
        out.append({"feature": name, "psi": round(score, 4), "drift": score > THRESHOLD})
    enough = len(rows) >= MIN_SAMPLES
    return {"n": len(rows), "enough": enough, "threshold": THRESHOLD, "features": out,
            "alert": enough and any(f["drift"] for f in out)}
