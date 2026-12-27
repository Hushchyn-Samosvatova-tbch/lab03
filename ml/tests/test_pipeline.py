import pandas as pd

from ml.features import FEATURES, LEAKY_COLUMNS, SOURCE_COLUMNS
from ml.prepare import GAP, aggregate_orders, clean, split
from ml.train import time_folds


def raw(n=200):
    rows = []
    for i in range(n):
        for item in range(2):
            rows.append({"Order Id": i, "Order Item Id": i * 10 + item, "Type": "DEBIT", "Shipping Mode": "Same Day",
                         "Market": "Europe", "Order Region": "R", "Order Country": "C", "Customer Segment": "Consumer",
                         "Category Name": "A", "Delivery Status": "Late delivery", "Department Name": "D", "Days for shipment (scheduled)": 0,
                         "Order Item Quantity": 1, "Sales": 10.0, "Order Item Discount Rate": 0.1,
                         "Order Item Product Price": 10.0 + item, "Late_delivery_risk": i % 2,
                         "Days for shipping (real)": 1,
                         "order date (DateOrders)": pd.Timestamp("2016-01-01") + pd.Timedelta(days=i)})
    return pd.DataFrame(rows)


def test_no_leaky_columns_in_features():
    assert not set(LEAKY_COLUMNS) & set(SOURCE_COLUMNS.values())
    assert not {"late", "real_days"} & set(FEATURES)


def test_one_row_per_order_and_chronological_split():
    o = split(aggregate_orders(raw()))
    assert o["Order Id"].is_unique
    tr, va, te = (o[o.split == s] for s in ("train", "valid", "test"))
    assert tr.order_dt.max() < va.order_dt.min() - GAP + pd.Timedelta(seconds=1)
    assert va.order_dt.max() < te.order_dt.min() - GAP + pd.Timedelta(seconds=1)


def test_folds_never_train_on_future():
    o = split(aggregate_orders(raw()))
    for tr, te in time_folds(o.order_dt):
        assert o.order_dt.iloc[tr].max() < o.order_dt.iloc[te].min()


def test_canceled_orders_are_removed():
    df = raw(10)
    df.loc[df["Order Id"] == 3, "Delivery Status"] = "Shipping canceled"
    assert 3 not in set(clean(df)["Order Id"])
    assert clean(df)["Order Id"].nunique() == 9
