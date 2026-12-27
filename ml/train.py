from __future__ import annotations

import hashlib
import json
import os
import pickle
import random
import time
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
import sklearn
import xgboost as xgb
from sklearn.compose import ColumnTransformer
from sklearn.ensemble import RandomForestClassifier, RandomForestRegressor
from sklearn.isotonic import IsotonicRegression
from sklearn.linear_model import LogisticRegression, Ridge
from sklearn.metrics import (accuracy_score, average_precision_score, brier_score_loss, f1_score,
                             mean_absolute_error, mean_squared_error, precision_score, r2_score,
                             recall_score, roc_auc_score)
from sklearn.model_selection import ParameterGrid, ParameterSampler
from sklearn.pipeline import Pipeline, make_pipeline
from sklearn.preprocessing import FunctionTransformer, OneHotEncoder, OrdinalEncoder, StandardScaler

from ml.features import CAT, FEATURES, NUM, SEED
from ml.prepare import GAP, OUT, main as prepare
from ml.transforms import QuantileClipper
from ml.audit import main as audit

ROOT = Path(__file__).resolve().parent
ART = ROOT / "artifacts"
REP = ROOT / "reports"
ROUTE = ["order_region", "shipping_mode"]


def time_folds(dt: pd.Series, k: int = 5):
    edges = dt.quantile(np.linspace(0.4, 1.0, k + 1)).tolist()
    for i in range(k):
        tr = np.where(dt < edges[i] - GAP)[0]
        upper = dt <= edges[i + 1] if i == k - 1 else dt < edges[i + 1]
        te = np.where((dt >= edges[i]) & upper)[0]
        yield tr, te


def ordinal():
    return ColumnTransformer([("cat", OrdinalEncoder(handle_unknown="use_encoded_value",
                                                     unknown_value=-1), CAT),
                              ("num", "passthrough", NUM)])


LINEAR_NUM = [c for c in NUM if c != "scheduled_days"]


def onehot():
    return ColumnTransformer([
        ("cat", OneHotEncoder(handle_unknown="ignore", min_frequency=20), CAT),
        ("num", make_pipeline(QuantileClipper(),
                              FunctionTransformer(np.log1p, feature_names_out="one-to-one"),
                              StandardScaler()), LINEAR_NUM)])


def build(name: str, task: str, p: dict) -> Pipeline:
    clf = task == "clf"
    if name == "linear":
        model = LogisticRegression(max_iter=3000, **p) if clf else Ridge(**p)
        return Pipeline([("pre", onehot()), ("m", model)])
    if name == "rf":
        cls = RandomForestClassifier if clf else RandomForestRegressor
        return Pipeline([("pre", ordinal()), ("m", cls(random_state=SEED, n_jobs=-1, **p))])
    cls = xgb.XGBClassifier if clf else xgb.XGBRegressor
    extra = {"eval_metric": "logloss"} if clf else {}
    return Pipeline([("pre", ordinal()),
                     ("m", cls(random_state=SEED, n_jobs=4, tree_method="hist", **extra, **p))])


def predict(model, X, task):
    return model.predict_proba(X)[:, 1] if task == "clf" else model.predict(X)


SPACES = {
    ("linear", "clf"): list(ParameterGrid({"C": [0.01, 0.1, 1.0, 10.0]})),
    ("linear", "reg"): list(ParameterGrid({"alpha": [0.1, 1.0, 10.0, 100.0]})),
    ("rf", "clf"): list(ParameterGrid({"n_estimators": [200], "max_depth": [8, 12, 16],
                                       "min_samples_leaf": [10, 50]})),
    ("rf", "reg"): list(ParameterGrid({"n_estimators": [150], "max_depth": [8, 12],
                                       "min_samples_leaf": [20, 50]})),
}
XGB_SPACE = {"n_estimators": [100, 200, 400], "max_depth": [2, 3, 4, 6],
             "learning_rate": [0.02, 0.05, 0.1], "subsample": [0.8, 1.0],
             "colsample_bytree": [0.7, 1.0], "min_child_weight": [1, 10, 30],
             "reg_lambda": [1.0, 10.0]}
SPACES[("xgb", "clf")] = list(ParameterSampler(XGB_SPACE, 20, random_state=SEED))
SPACES[("xgb", "reg")] = list(ParameterSampler(XGB_SPACE, 12, random_state=SEED))


def tune(name, task, train):
    y = train["late" if task == "clf" else "real_days"].to_numpy()
    folds = list(time_folds(train.order_dt))
    cache = REP / f".cache_{name}_{task}.json"
    if os.environ.get("TUNE_CACHE") and cache.exists(): 
        rows = json.loads(cache.read_text())
    else:
        rows = []
    for p in SPACES[(name, task)][len(rows):]:
        scores = []
        for tr, te in folds:
            m = build(name, task, p).fit(train.iloc[tr][FEATURES], y[tr])
            pred = predict(m, train.iloc[te][FEATURES], task)
            scores.append(roc_auc_score(y[te], pred) if task == "clf"
                          else mean_absolute_error(y[te], pred))
        rows.append({"model": name, "task": task, "params": json.dumps(p),
                     "cv_mean": np.mean(scores), "cv_std": np.std(scores),
                     "folds": json.dumps([round(float(s), 4) for s in scores])})
        cache.write_text(json.dumps(rows, default=float))
    best = (max if task == "clf" else min)(rows, key=lambda r: r["cv_mean"])
    print(f"  {name}/{task}: CV {best['cv_mean']:.4f} ± {best['cv_std']:.4f} {best['params']}")
    return json.loads(best["params"]), rows


class Route:

    def __init__(self, train):
        g = train.groupby(ROUTE)[["late", "real_days"]].mean()
        self.table, self.default = g, train[["late", "real_days"]].mean()

    def predict(self, X, col):
        m = X[ROUTE].join(self.table, on=ROUTE)
        return m[col].fillna(self.default[col]).to_numpy()


def ece(y, p, bins=10):
    idx = np.minimum((p * bins).astype(int), bins - 1)
    return float(sum(abs(y[idx == b].mean() - p[idx == b].mean()) * (idx == b).mean()
                     for b in range(bins) if (idx == b).any()))


def clf_metrics(y, p, thr):
    hat = (p >= thr).astype(int)
    return {"roc_auc": roc_auc_score(y, p), "pr_auc": average_precision_score(y, p),
            "f1": f1_score(y, hat), "macro_f1": f1_score(y, hat, average="macro"),
            "precision": precision_score(y, hat), "recall": recall_score(y, hat),
            "accuracy": accuracy_score(y, hat), "brier": brier_score_loss(y, p), "ece": ece(y, p)}


def reg_metrics(y, pred, scheduled):
    delay, delay_hat = np.maximum(y - scheduled, 0), np.maximum(pred - scheduled, 0)
    return {"mae": mean_absolute_error(y, pred), "rmse": mean_squared_error(y, pred) ** 0.5,
            "r2": r2_score(y, pred), "mae_delay": mean_absolute_error(delay, delay_hat)}


def bootstrap(y, p, fn, n=500):
    rng = np.random.default_rng(SEED)
    vals = []
    for _ in range(n):
        i = rng.integers(0, len(y), len(y))
        vals.append(fn(y[i], p[i]))
    return [float(np.percentile(vals, 2.5)), float(np.percentile(vals, 97.5))]


def best_threshold(y, p):
    grid = np.linspace(0.2, 0.8, 121)
    return float(max(grid, key=lambda t: f1_score(y, p >= t, average="macro")))


def one_ms(model, X, task):
    rows = [X.iloc[[i]] for i in range(30)]
    t = time.perf_counter()
    for r in rows:
        predict(model, r, task)
    return (time.perf_counter() - t) / len(rows) * 1000


def reference(train: pd.DataFrame) -> dict:
    """Довідники форми та межі для відсіву аномальних запитів (лише з train)."""
    cats = {c: sorted(train[c].unique().tolist()) for c in CAT}
    countries = {r: sorted(g.order_country.unique().tolist()) for r, g in train.groupby("order_region")}
    markets = train.groupby("order_region").market.first().to_dict()
    departments = train.groupby("category_name").department_name.first().to_dict()
    limits = {c: [float(train[c].min()), float(train[c].max())] for c in NUM}
    route = train.groupby(ROUTE)[["late", "real_days"]].mean()
    b0 = {f"{r}|{m}": [float(v.late), float(v.real_days)] for (r, m), v in route.iterrows()}
    b0["*"] = [float(train.late.mean()), float(train.real_days.mean())]
    return {"b0": b0, "categories": cats, "countries_by_region": countries, "market_by_region": markets,
            "department_by_category": departments, "limits": limits}


def psi_profile(train: pd.DataFrame) -> dict:
    prof = {}
    for c in ["shipping_mode", "order_region", "payment_type", "customer_segment"]:
        prof[c] = {"type": "cat", "p": train[c].value_counts(normalize=True).to_dict()}
    for c in ["total_quantity", "sales_total", "mean_discount_rate", "max_unit_price", "n_items"]:
        edges = np.unique(train[c].quantile(np.linspace(0, 1, 11)).to_numpy())[1:-1]
        counts = np.bincount(np.searchsorted(edges, train[c], side="right"), minlength=len(edges) + 1)
        prof[c] = {"type": "num", "edges": edges.tolist(), "p": (counts / counts.sum()).tolist()}
    return prof


def main():
    random.seed(SEED)
    np.random.seed(SEED)
    ART.mkdir(exist_ok=True)
    REP.mkdir(exist_ok=True)
    prepare()
    audit()
    data = pd.read_csv(OUT, parse_dates=["order_dt"], keep_default_na=False)
    train, valid, test = (data[data.split == s].reset_index(drop=True) for s in ("train", "valid", "test"))
    yv, yt = valid.late.to_numpy(), test.late.to_numpy()
    rt, sched = test.real_days.to_numpy(), test.scheduled_days.to_numpy()
    print("Підбір гіперпараметрів (лише train, 5 ковзних фолдів)")

    table, models, trials, preds, folds = [], {}, [], {"y": yt, "real_days": rt}, {}
    b0 = Route(train)
    p_valid, p_test = b0.predict(valid, "late"), b0.predict(test, "late")
    d_test = b0.predict(test, "real_days")
    thr = best_threshold(yv, p_valid)
    preds.update({"clf_B0": p_test, "reg_B0": d_test})
    table.append({"model": "B0", **clf_metrics(yt, p_test, thr), **reg_metrics(rt, d_test, sched),
                  "threshold": thr, "fit_s": 0.0, "predict_ms": 0.0,
                  "size_kb": len(pickle.dumps(b0.table)) / 1024,
                  "roc_auc_ci": bootstrap(yt, p_test, roc_auc_score),
                  "mae_ci": bootstrap(rt, d_test, mean_absolute_error)})

    for name in ("linear", "rf", "xgb"):
        row = {"model": name}
        for task, target in (("clf", "late"), ("reg", "real_days")):
            params, rows = tune(name, task, train)
            trials += rows
            best = [r for r in rows if r["params"] == json.dumps(params)][0]
            folds[f"{name}_{task}"] = json.loads(best["folds"])
            t = time.perf_counter()
            m = build(name, task, params).fit(train[FEATURES], train[target])
            row[f"fit_s_{task}"] = time.perf_counter() - t
            models[f"{name}_{task}"] = (m, params)
        clf, reg = models[f"{name}_clf"][0], models[f"{name}_reg"][0]
        cal = IsotonicRegression(out_of_bounds="clip", y_min=0.001, y_max=0.999).fit(
            predict(clf, valid[FEATURES], "clf"), yv)
        thr = best_threshold(yv, cal.predict(predict(clf, valid[FEATURES], "clf")))
        p_test = cal.predict(predict(clf, test[FEATURES], "clf"))
        d_test = predict(reg, test[FEATURES], "reg")
        preds.update({f"clf_{name}": p_test, f"reg_{name}": d_test})
        row.update(clf_metrics(yt, p_test, thr), **reg_metrics(rt, d_test, sched), threshold=thr,
                   fit_s=row.pop("fit_s_clf") + row.pop("fit_s_reg"),
                   predict_ms=one_ms(clf, test[FEATURES], "clf") + one_ms(reg, test[FEATURES], "reg"),
                   size_kb=(len(pickle.dumps(clf)) + len(pickle.dumps(reg))) / 1024,
                   roc_auc_ci=bootstrap(yt, p_test, roc_auc_score),
                   mae_ci=bootstrap(rt, d_test, mean_absolute_error))
        models[f"{name}_cal"] = (cal, thr)
        table.append(row)

    pd.DataFrame(trials).to_csv(REP / "hyperparameters.csv", index=False)
    res = pd.DataFrame(table)
    res.to_csv(REP / "comparison.csv", index=False)
    pd.DataFrame(preds).to_csv(REP / "test_predictions.csv", index=False)
    print(res[["model", "roc_auc", "pr_auc", "f1", "macro_f1", "brier", "ece", "mae", "rmse"]].round(4))

    cal, thr = models["xgb_cal"]
    bundle = {"clf": models["xgb_clf"][0], "reg": models["xgb_reg"][0], "calibrator": cal,
              "threshold": thr, "features": FEATURES}
    joblib.dump(bundle, ART / "model.joblib", compress=3)
    model_hash = "0x" + hashlib.sha256((ART / "model.joblib").read_bytes()).hexdigest()
    xgb_row = res[res.model == "xgb"].iloc[0]
    card = {
        "name": "DelayShield XGBoost (risk classifier + delivery-time regressor)",
        "modelHash": model_hash, "seed": SEED,
        "data": {"source": "DataCo Smart Supply Chain (CC BY 4.0), DOI 10.17632/8gx2fvg2k6.3",
                 "unit": "order", "splits": data.split.value_counts().to_dict(),
                 "period": [str(data.order_dt.min()), str(data.order_dt.max())],
                 "cleaning": "прибрано скасовані та шахрайські замовлення (Delivery Status = Shipping canceled)",
                 "split": "хронологічний 70/15/15 за замовленнями, проміжок 6 діб"},
        "features": FEATURES,
        "hyperparameters": {"classifier": models["xgb_clf"][1], "regressor": models["xgb_reg"][1]},
        "calibration": "isotonic (valid)", "threshold": thr,
        "test_metrics": {k: (v if isinstance(v, list) else float(v))
                         for k, v in xgb_row.drop("model").items()},
        "intended_use": "Оцінка ризику затримки під час оформлення замовлення; визначає премію й депозит.",
        "not_for": "Автоматичні рішення про людей; маршрути та ринки поза набором; доведення вини перевізника.",
        "limitations": ["Дані 2015-2018 із ознаками синтетичності",
                        "З жовтня 2017 р. у даних 1 позиція й 1 одиниця на замовлення; test припадає на цей період",
                        "Регіони в наборі йдуть блоками в часі, тому географія train і test різна",
                        "Час доставки в даних - цілі доби, тому затримка кратна 24 год",
                        "Найсильніша ознака - режим доставки; решта сигналу слабкі",
                        "Калібрування виконане на valid і потребує моніторингу дрейфу"],
        "versions": {"scikit-learn": sklearn.__version__, "xgboost": xgb.__version__},
    }
    (ART / "model_card.json").write_text(json.dumps(card, ensure_ascii=False, indent=2), "utf-8")
    (ART / "reference.json").write_text(json.dumps(reference(train), ensure_ascii=False), "utf-8")
    (ART / "drift_profile.json").write_text(json.dumps(psi_profile(train), ensure_ascii=False), "utf-8")

    from ml.plots import make_all
    make_all(train, valid, test, models, res, folds)
    print("modelHash:", model_hash)


if __name__ == "__main__":
    main()
