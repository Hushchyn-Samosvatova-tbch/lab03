"""Графіки обов'язкового переліку -> ml/reports/figures."""
from __future__ import annotations

import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import xgboost as xgb
from sklearn.calibration import calibration_curve
from sklearn.metrics import (ConfusionMatrixDisplay, f1_score, log_loss, precision_recall_curve,
                             roc_auc_score, roc_curve)

from ml.drift import THRESHOLD, report
from ml.features import FEATURES, LABELS_UK, SEED

REP = Path(__file__).resolve().parent / "reports"
FIG = REP / "figures"
NAMES = {"B0": "B0 (маршрут)", "linear": "Лог. регресія / Ridge", "rf": "Random Forest", "xgb": "XGBoost"}


def save(name):
    plt.tight_layout()
    plt.savefig(FIG / f"{name}.png", dpi=150)
    plt.close()


def make_all(train, valid, test, models, res, folds):
    FIG.mkdir(parents=True, exist_ok=True)
    preds = pd.read_csv(REP / "test_predictions.csv")
    y, p = preds.y.to_numpy(), preds.clf_xgb.to_numpy()
    real, pred_days = preds.real_days.to_numpy(), preds.reg_xgb.to_numpy()
    clf, params = models["xgb_clf"]
    thr = models["xgb_cal"][1]
    pre = clf.named_steps["pre"]
    Xtr, Xva = pre.transform(train[FEATURES]), pre.transform(valid[FEATURES])

    # 01 криві навчання: ітерації та обсяг вибірки
    fig, ax = plt.subplots(1, 2, figsize=(12, 4))
    m = xgb.XGBClassifier(random_state=SEED, tree_method="hist", eval_metric="logloss",
                          **{**params, "n_estimators": max(params["n_estimators"], 400)})
    m.fit(Xtr, train.late, eval_set=[(Xtr, train.late), (Xva, valid.late)], verbose=False)
    ev = m.evals_result()
    ax[0].plot(ev["validation_0"]["logloss"], label="train")
    ax[0].plot(ev["validation_1"]["logloss"], label="valid")
    ax[0].axvline(params["n_estimators"], ls=":", color="gray", label="обрано")
    ax[0].set(xlabel="Ітерація бустингу", ylabel="Log-loss", title="Крива навчання XGBoost")
    ax[0].legend()
    sizes, tr_s, va_s = [1000, 3000, 8000, 16000, 30000, len(train)], [], []
    for n in sizes:
        part = train.tail(n)  # найсвіжіші n замовлень
        mm = xgb.XGBClassifier(random_state=SEED, tree_method="hist", **params)
        mm.fit(pre.transform(part[FEATURES]), part.late)
        tr_s.append(log_loss(part.late, mm.predict_proba(pre.transform(part[FEATURES]))[:, 1]))
        va_s.append(log_loss(valid.late, mm.predict_proba(Xva)[:, 1]))
    ax[1].plot(sizes, tr_s, "o-", label="train")
    ax[1].plot(sizes, va_s, "o-", label="valid")
    ax[1].set(xlabel="Розмір навчальної вибірки", ylabel="Log-loss", title="Залежність від обсягу даних")
    ax[1].legend()
    save("01_learning_curves")

    ConfusionMatrixDisplay.from_predictions(y, p >= thr, display_labels=["вчасно", "запізнення"],
                                            cmap="Blues")
    plt.title(f"Матриця помилок XGBoost (test, поріг {thr:.3f})")
    save("02_confusion_matrix")

    fig, ax = plt.subplots(1, 2, figsize=(12, 4.5))
    for key, label in NAMES.items():
        q = preds[f"clf_{key}"]
        fpr, tpr, _ = roc_curve(y, q)
        pr, rc, _ = precision_recall_curve(y, q)
        ax[0].plot(fpr, tpr, label=f"{label} ({roc_auc_score(y, q):.3f})")
        ax[1].plot(rc, pr, label=label)
    ax[0].plot([0, 1], [0, 1], "k:")
    ax[1].axhline(y.mean(), color="k", ls=":")
    ax[0].set(xlabel="FPR", ylabel="TPR", title="ROC")
    ax[1].set(xlabel="Recall", ylabel="Precision", title="Precision-Recall")
    ax[0].legend()
    ax[1].legend()
    save("03_roc_pr")

    rng = np.random.default_rng(SEED)
    plt.figure(figsize=(7, 5))
    plt.scatter(real + rng.uniform(-.2, .2, len(real)), pred_days, s=4, alpha=.15)
    plt.plot([0, 6], [0, 6], "k:")
    means = pd.Series(pred_days).groupby(real).mean()
    plt.plot(means.index, means.values, "ro-", label="середній прогноз")
    plt.xlabel("Факт, діб")
    plt.ylabel("Прогноз, діб")
    plt.title("Регресія: прогноз проти факту")
    plt.legend()
    save("04_pred_vs_actual")

    plt.figure(figsize=(7, 4))
    plt.hist(real - pred_days, bins=60)
    plt.axvline(0, color="k", ls=":")
    plt.xlabel("Залишок (факт - прогноз), діб")
    plt.ylabel("Замовлень")
    plt.title("Розподіл залишків регресії")
    save("05_residuals")

    Xte = pre.transform(test[FEATURES])
    contrib = clf.named_steps["m"].get_booster().predict(xgb.DMatrix(Xte), pred_contribs=True)[:, :-1]
    imp = pd.Series(np.abs(contrib).mean(0), index=[LABELS_UK[f] for f in FEATURES]).sort_values()
    imp.plot.barh(figsize=(8, 6))
    plt.xlabel("Середнє |SHAP| (логіти)")
    plt.title("Важливість ознак (TreeSHAP)")
    save("06_shap_importance")

    fig, ax = plt.subplots(1, 2, figsize=(12, 4.5))
    x = np.arange(len(res))
    for a, col, ci, title in ((ax[0], "roc_auc", "roc_auc_ci", "ROC-AUC"),
                              (ax[1], "mae", "mae_ci", "MAE часу доставки, діб")):
        err = [[r[col] - r[ci][0] for _, r in res.iterrows()], [r[ci][1] - r[col] for _, r in res.iterrows()]]
        a.bar(x, res[col], yerr=err, capsize=5)
        a.set_xticks(x, [NAMES[m] for m in res.model], rotation=15)
        a.set_title(f"{title} (95 % bootstrap CI)")
    ax[0].set_ylim(0.6, max(0.85, res.roc_auc.max() + 0.03))
    save("07_model_comparison")

    plt.figure(figsize=(7, 4))
    for name, mat in (("CV на train", None),):
        depths, means, stds = [1, 2, 3, 4, 6, 8, 10], [], []
        from ml.train import build, time_folds
        for d in depths:
            s = []
            for tr, te in time_folds(train.order_dt):
                mm = build("xgb", "clf", {**params, "max_depth": d}).fit(
                    train.iloc[tr][FEATURES], train.late.iloc[tr])
                s.append(roc_auc_score(train.late.iloc[te], mm.predict_proba(train.iloc[te][FEATURES])[:, 1]))
            means.append(np.mean(s))
            stds.append(np.std(s))
        plt.errorbar(depths, means, yerr=stds, marker="o", capsize=4, label=name)
    plt.xlabel("max_depth")
    plt.ylabel("ROC-AUC (5 фолдів)")
    plt.title("Вплив глибини дерев на якість")
    plt.legend()
    save("08_hyperparameter_depth")

    err = test.assign(p=p, wrong=(p >= thr) != y, abs_err=np.abs(real - pred_days))
    fig, ax = plt.subplots(1, 2, figsize=(12, 4.5))
    g = err.groupby("shipping_mode")[["wrong", "abs_err"]].mean()
    g.wrong.plot.bar(ax=ax[0], title="Частка помилок класифікації за режимом", rot=15)
    g.abs_err.plot.bar(ax=ax[1], title="MAE регресії за режимом, діб", rot=15)
    save("09_errors_by_mode")

    bins = pd.cut(err.p, np.linspace(0, 1, 11))
    g = err.groupby(bins, observed=True).agg(wrong=("wrong", "mean"), n=("wrong", "size"))
    fig, ax = plt.subplots(1, 2, figsize=(12, 4.5))
    g.wrong.plot.bar(ax=ax[0], title="Помилки за прогнозованим ризиком")
    g.n.plot.bar(ax=ax[1], title="Кількість замовлень у біні")
    save("10_errors_by_confidence")

    plt.figure(figsize=(6, 5))
    for key in ("B0", "xgb"):
        frac, mean = calibration_curve(y, preds[f"clf_{key}"], n_bins=10)
        plt.plot(mean, frac, "o-", label=NAMES[key])
    plt.plot([0, 1], [0, 1], "k:")
    plt.xlabel("Прогнозований ризик")
    plt.ylabel("Фактична частка запізнень")
    plt.title("Калібрування (test)")
    plt.legend()
    save("11_calibration")

    profile = json.loads((REP.parent / "artifacts/drift_profile.json").read_text("utf-8"))
    rows = report(profile, test.to_dict("records"))["features"]
    d = pd.DataFrame(rows).set_index("feature").psi.sort_values()
    d.index = [LABELS_UK[i] for i in d.index]
    d.plot.barh(figsize=(8, 4))
    plt.axvline(THRESHOLD, color="r", ls="--")
    plt.xlabel("PSI (test відносно train)")
    plt.title("Дрейф даних")
    save("12_drift_psi")
    print("f1 test:", round(f1_score(y, p >= thr), 4), "графіки:", FIG)
