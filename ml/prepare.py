from __future__ import annotations

import os
from pathlib import Path

import pandas as pd

from ml.features import CAT, FEATURES, SOURCE_COLUMNS

ROOT = Path(__file__).resolve().parent
RAW = Path(os.environ.get("DATACO_CSV", ROOT / "data/raw/DataCoSupplyChainDataset.csv"))
OUT = ROOT / "data/processed/orders.csv"
GAP = pd.Timedelta(days=6)  


def clean(df: pd.DataFrame) -> pd.DataFrame:
    """Прибирає скасовані та шахрайські замовлення.

    Їх не доставляли, а Late_delivery_risk у них завжди 0, тобто "вчасно" - це хибна мітка.
    Delivery Status потрібен лише тут, для фільтра; ознакою він не стає.
    """
    return df[df["Delivery Status"].str.strip() != "Shipping canceled"]


def aggregate_orders(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    df["order_dt"] = pd.to_datetime(df["order date (DateOrders)"], format="mixed")
    df = df.sort_values(["Order Id", "Order Item Product Price", "Order Item Id"],
                        ascending=[True, False, True])
    src = SOURCE_COLUMNS
    first = ["payment_type", "shipping_mode", "market", "order_region", "order_country",
             "customer_segment", "category_name", "department_name", "scheduled_days"]
    agg = {name: (src[name], "first") for name in first}
    agg.update(
        n_items=("Order Item Id", "size"),
        total_quantity=(src["total_quantity"], "sum"),
        sales_total=(src["sales_total"], "sum"),
        mean_discount_rate=(src["mean_discount_rate"], "mean"),
        max_unit_price=(src["max_unit_price"], "max"),
        order_dt=("order_dt", "min"),
        late=("Late_delivery_risk", "first"),
        real_days=("Days for shipping (real)", "first"),
    )
    o = df.groupby("Order Id").agg(**agg).reset_index()
    o["order_month"] = o.order_dt.dt.month
    o["order_dow"] = o.order_dt.dt.dayofweek
    o["order_hour"] = o.order_dt.dt.hour
    o[CAT] = o[CAT].fillna("Unknown").astype(str).apply(lambda s: s.str.strip())
    num = [c for c in FEATURES if c not in CAT]
    o[num] = o[num].astype(float)
    return o


def split(o: pd.DataFrame) -> pd.DataFrame:
    """70/15/15 за часом; GAP між train/valid і valid/test, щоб не було витоку майбутньої інформації."""
    o = o.sort_values(["order_dt", "Order Id"]).reset_index(drop=True)
    n = len(o)
    va_start, te_start = o.order_dt.iloc[int(n * 0.70)], o.order_dt.iloc[int(n * 0.85)]
    o["split"] = "gap"
    o.loc[o.order_dt < va_start - GAP, "split"] = "train"
    o.loc[(o.order_dt >= va_start) & (o.order_dt < te_start - GAP), "split"] = "valid"
    o.loc[o.order_dt >= te_start, "split"] = "test"
    return o


def main() -> pd.DataFrame:
    if not RAW.exists():
        raise SystemExit(f"Немає {RAW}. Покладіть DataCoSupplyChainDataset.csv у ml/data/raw/.")
    df = pd.read_csv(RAW, encoding="latin-1")
    kept = clean(df)
    print(f"Очищення: прибрано {len(df) - len(kept)} позицій скасованих замовлень із {len(df)}")
    o = split(aggregate_orders(kept))
    OUT.parent.mkdir(parents=True, exist_ok=True)
    o.to_csv(OUT, index=False)
    print(o.groupby("split").agg(n=("late", "size"), late=("late", "mean"),
                                 start=("order_dt", "min"), end=("order_dt", "max")))
    return o


if __name__ == "__main__":
    main()
