# Аудит набору DataCo

Рядків 180519, колонок 53, замовлень 65752, повних дублікатів 0.

## Пропуски

|  | пропусків |
| --- | --- |
| Customer Lname | 8 |
| Customer Zipcode | 3 |
| Order Zipcode | 155679 |
| Product Description | 180519 |

Жодна з колонок із пропусками не є ознакою моделі.

## Мітка проти правила real > scheduled

Розбіжностей: 4423 (2.45%).

| Order Status | позицій |
| --- | --- |
| SUSPECTED_FRAUD | 2316 |
| CANCELED | 2107 |

Типи оплати в цих рядках: TRANSFER. Це скасовані замовлення з хибною міткою «вчасно», тому їх прибрано.

Після очищення: 172765 позицій, 62897 замовлень.

## Викиди (правило 1,5 IQR)

|  | рядків |
| --- | --- |
| Sales | 488 |
| Order Item Product Price | 2048 |
| Order Item Quantity | 0 |

Це дорогі товари, а не помилки: не видаляються; для лінійних моделей обмежені квантилями 1 % і 99 %.

## Зміна структури даних у часі

| quarter | позицій | замовлень | одиниць | позицій на замовлення |
| --- | --- | --- | --- | --- |
| 2015Q1 | 14728.0 | 4920.0 | 2.23 | 2.99 |
| 2015Q2 | 14910.0 | 4974.0 | 2.2 | 3.0 |
| 2015Q3 | 15075.0 | 5016.0 | 2.21 | 3.01 |
| 2015Q4 | 15241.0 | 5085.0 | 2.2 | 3.0 |
| 2016Q1 | 14809.0 | 4977.0 | 2.19 | 2.98 |
| 2016Q2 | 14768.0 | 4922.0 | 2.19 | 3.0 |
| 2016Q3 | 15134.0 | 5024.0 | 2.19 | 3.01 |
| 2016Q4 | 15215.0 | 5032.0 | 2.22 | 3.02 |
| 2017Q1 | 14853.0 | 4933.0 | 2.22 | 3.01 |
| 2017Q2 | 14745.0 | 4943.0 | 2.1 | 2.98 |
| 2017Q3 | 15094.0 | 5028.0 | 2.06 | 3.0 |
| 2017Q4 | 6156.0 | 6006.0 | 1.04 | 1.02 |
| 2018Q1 | 2037.0 | 2037.0 | 1.0 | 1.0 |

З 2017Q4 замовлення складаються з однієї одиниці товару. Тестова вибірка припадає саме на цей період.

## Колонки

Джерела ознак: Category Name, Customer Segment, Days for shipment (scheduled), Department Name, Market, Order Country, Order Item Discount Rate, Order Item Product Price, Order Item Quantity, Order Region, Sales, Shipping Mode, Type.

Витік (відомі після події): Delivery Status, Days for shipping (real), shipping date (DateOrders), Order Status, Benefit per order, Order Profit Per Order, Order Item Profit Ratio.

Не використовуються (ідентифікатори, персональні дані, дублі): Sales per customer, Late_delivery_risk, Category Id, Customer City, Customer Country, Customer Email, Customer Fname, Customer Id, Customer Lname, Customer Password, Customer State, Customer Street, Customer Zipcode, Department Id, Latitude, Longitude, Order City, Order Customer Id, order date (DateOrders), Order Id, Order Item Cardprod Id, Order Item Discount, Order Item Id, Order Item Total, Order State, Order Zipcode, Product Card Id, Product Category Id, Product Description, Product Image, Product Name, Product Price, Product Status.
