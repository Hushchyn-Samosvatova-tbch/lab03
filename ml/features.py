"""Спільні для навчання й оракула визначення ознак (щоб не було train/serve skew)."""
from __future__ import annotations

SEED = 42
CAT = ["payment_type", "shipping_mode", "market", "order_region", "order_country",
       "customer_segment", "category_name", "department_name"]
NUM = ["scheduled_days", "n_items", "total_quantity", "sales_total",
       "mean_discount_rate", "max_unit_price", "order_month", "order_dow", "order_hour"]
FEATURES = CAT + NUM
SCHEDULED_DAYS = {"Same Day": 0, "First Class": 1, "Second Class": 2, "Standard Class": 4}
# Колонки DataCo, відомі лише після події (витік). Не мають потрапити у FEATURES.
LEAKY_COLUMNS = ["Delivery Status", "Days for shipping (real)", "shipping date (DateOrders)",
                 "Order Status", "Benefit per order", "Order Profit Per Order",
                 "Order Item Profit Ratio"]
SOURCE_COLUMNS = {
    "payment_type": "Type", "shipping_mode": "Shipping Mode", "market": "Market",
    "order_region": "Order Region", "order_country": "Order Country",
    "customer_segment": "Customer Segment", "category_name": "Category Name",
    "department_name": "Department Name",
    "scheduled_days": "Days for shipment (scheduled)", "total_quantity": "Order Item Quantity",
    "sales_total": "Sales", "mean_discount_rate": "Order Item Discount Rate",
    "max_unit_price": "Order Item Product Price",
}
LABELS_UK = {
    "payment_type": "Тип оплати", "shipping_mode": "Режим доставки", "market": "Ринок",
    "order_region": "Регіон", "order_country": "Країна", "customer_segment": "Сегмент клієнта",
    "category_name": "Категорія товару", "department_name": "Відділ",
    "scheduled_days": "Плановий строк, діб", "n_items": "Позицій у замовленні",
    "total_quantity": "Кількість одиниць", "sales_total": "Сума продажу, $",
    "mean_discount_rate": "Середня знижка", "max_unit_price": "Макс. ціна одиниці, $",
    "order_month": "Місяць", "order_dow": "День тижня", "order_hour": "Година",
}
