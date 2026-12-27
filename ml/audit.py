"""Аудит сирих даних -> ml/reports/data_audit.md.  Запуск: python -m ml.audit"""
from pathlib import Path

import pandas as pd

from ml.features import LEAKY_COLUMNS, SOURCE_COLUMNS
from ml.prepare import RAW, clean

OUT = Path(__file__).resolve().parent / "reports/data_audit.md"


def table(frame: pd.DataFrame) -> str:
    head = [str(frame.index.name or "")] + [str(c) for c in frame.columns]
    rows = [[str(i)] + [str(v) for v in r] for i, r in zip(frame.index, frame.to_numpy().tolist())]
    return "\n".join("| " + " | ".join(r) + " |" for r in [head, ["---"] * len(head)] + rows)


def main():
    df = pd.read_csv(RAW, encoding="latin-1")
    rule = (df["Days for shipping (real)"] > df["Days for shipment (scheduled)"]).astype(int)
    bad = df[rule != df.Late_delivery_risk]
    missing = df.isna().sum()
    missing = missing[missing > 0].to_frame("пропусків")
    outliers = {}
    for c in ("Sales", "Order Item Product Price", "Order Item Quantity"):
        q1, q3 = df[c].quantile([0.25, 0.75])
        outliers[c] = int(((df[c] < q1 - 1.5 * (q3 - q1)) | (df[c] > q3 + 1.5 * (q3 - q1))).sum())
    k = clean(df)
    dt = pd.to_datetime(k["order date (DateOrders)"], format="mixed")
    quarter = k.assign(quarter=dt.dt.to_period("Q").astype(str)).groupby("quarter").agg(
        позицій=("Order Id", "size"), замовлень=("Order Id", "nunique"), одиниць=("Order Item Quantity", "mean"))
    quarter["позицій на замовлення"] = (quarter["позицій"] / quarter["замовлень"]).round(2)
    quarter["одиниць"] = quarter["одиниць"].round(2)
    used = set(SOURCE_COLUMNS.values())
    other = [c for c in df.columns if c not in used | set(LEAKY_COLUMNS)]
    parts = [
        "# Аудит набору DataCo",
        f"Рядків {len(df)}, колонок {df.shape[1]}, замовлень {df['Order Id'].nunique()}, "
        f"повних дублікатів {int(df.duplicated().sum())}.",
        "## Пропуски", table(missing),
        "Жодна з колонок із пропусками не є ознакою моделі.",
        "## Мітка проти правила real > scheduled",
        f"Розбіжностей: {len(bad)} ({len(bad) / len(df):.2%}).",
        table(bad["Order Status"].value_counts().to_frame("позицій")),
        f"Типи оплати в цих рядках: {', '.join(sorted(bad.Type.unique()))}. "
        "Це скасовані замовлення з хибною міткою «вчасно», тому їх прибрано.",
        f"Після очищення: {len(k)} позицій, {k['Order Id'].nunique()} замовлень.",
        "## Викиди (правило 1,5 IQR)", table(pd.Series(outliers).to_frame("рядків")),
        "Це дорогі товари, а не помилки: не видаляються; для лінійних моделей обмежені квантилями 1 % і 99 %.",
        "## Зміна структури даних у часі", table(quarter),
        "З 2017Q4 замовлення складаються з однієї одиниці товару. Тестова вибірка припадає саме на цей період.",
        "## Колонки",
        f"Джерела ознак: {', '.join(sorted(used))}.",
        f"Витік (відомі після події): {', '.join(LEAKY_COLUMNS)}.",
        f"Не використовуються (ідентифікатори, персональні дані, дублі): {', '.join(other)}.",
    ]
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text("\n\n".join(parts) + "\n", "utf-8")
    print(OUT)


if __name__ == "__main__":
    main()
