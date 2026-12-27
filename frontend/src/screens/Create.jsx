import { useState } from "react";
import { isAddress, parseEther } from "ethers";
import { chainNow, eth, explain, getJson, short } from "../lib.js";
import { Decision, Status, Tx, useLoad } from "../ui.jsx";

const DAYS = { "Same Day": 0, "First Class": 1, "Second Class": 2, "Standard Class": 4 };

export default function Create({ ctx, send, toast }) {
  const ref = useLoad(async () => {
    const r = await getJson("/v1/reference");
    const events = await ctx.contracts.TrustRegistry.queryFilter("CarrierRegistered", ctx.config.deployment.deployBlock || 0);
    return { ...r, carriers: events.map((e) => e.args.carrier) };
  }, [ctx]);
  const [f, setF] = useState({
    carrier: "", receiver: "", basePrice: "0.01", deadlineMin: "", shipping_mode: "Standard Class",
    order_region: "Western Europe", order_country: "", payment_type: "DEBIT", customer_segment: "Consumer",
    category_name: "Cleats", n_items: 1, total_quantity: 2, unit_price: 59.99, discount_rate: 0.05,
    cargo: "Спортивне взуття, 1 коробка", pickupAddress: "Івано-Франківськ, склад 1", deliveryAddress: "Львів, пункт 7",
  });
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [txHash, setTx] = useState("");

  const set = (k) => (e) => { setF({ ...f, [k]: e.target.value }); setResult(null); setTx(""); };
  if (!ref.data) return <Status q={ref} />;
  const countries = ref.data.countriesByRegion[f.order_region] || [];
  const country = countries.includes(f.order_country) ? f.order_country : countries[0];
  const carrier = f.carrier || ref.data.carriers[0] || "";

  async function estimate() {
    setBusy(true); setError(""); setResult(null); setTx("");
    try {
      if (!isAddress(f.receiver)) throw new Error("Вкажіть адресу гаманця отримувача.");
      const now = await chainNow(ctx);
      const seconds = f.deadlineMin ? Number(f.deadlineMin) * 60 : Math.max(DAYS[f.shipping_mode], 0.5) * 86400;
      setResult(await getJson("/v1/predict", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customer: ctx.account,
          order: { carrier, receiver: f.receiver, basePrice: parseEther(f.basePrice || "0").toString(),
                   deadline: Math.floor(Math.max(now, Date.now() / 1000) + seconds) },
          features: { shipping_mode: f.shipping_mode, order_region: f.order_region, order_country: country,
                      payment_type: f.payment_type, customer_segment: f.customer_segment, category_name: f.category_name,
                      n_items: +f.n_items, total_quantity: +f.total_quantity, unit_price: +f.unit_price, discount_rate: +f.discount_rate },
          details: { cargo: f.cargo, pickupAddress: f.pickupAddress, deliveryAddress: f.deliveryAddress },
        }),
      }));
    } catch (e) {
      setError(explain(e));
    }
    setBusy(false);
  }

  async function create() {
    const { input, prediction, signature } = result;
    const receipt = await send("Створення замовлення", "OrderManager", "createOrder", [input, prediction, signature]);
    if (receipt) { setTx(receipt.hash); toast("ok", "Замовлення з’явилося на вкладці «Замовлення»."); }
  }

  const input = (k, label, props = {}) => <label>{label}<input value={f[k]} onChange={set(k)} {...props} /></label>;
  const select = (k, label, options, value = f[k]) => (
    <label>{label}<select value={value} onChange={set(k)}>{options.map((o) => <option key={o}>{o}</option>)}</select></label>
  );

  return (
    <div className="split">
      <div className="panel">
        <h2>Нове замовлення</h2>
        <div className="grid">
          <label>Перевізник
            <select value={carrier} onChange={set("carrier")}>
              {ref.data.carriers.map((c) => <option key={c} value={c}>{ref.data.carrierNames[c] || short(c)}</option>)}
            </select>
          </label>
          {input("receiver", "Адреса отримувача", { placeholder: "0x…" })}
          {input("basePrice", "Базова ціна, ETH")}
          {input("deadlineMin", "Дедлайн через, хв (порожньо: за режимом)", { type: "number", min: 1 })}
          {select("shipping_mode", "Режим доставки", ref.data.categories.shipping_mode)}
          {select("order_region", "Регіон", ref.data.categories.order_region)}
          {select("order_country", "Країна", countries, country)}
          {select("payment_type", "Тип оплати", ref.data.categories.payment_type)}
          {select("customer_segment", "Сегмент клієнта", ref.data.categories.customer_segment)}
          {select("category_name", "Категорія товару", ref.data.categories.category_name)}
          {input("n_items", "Позицій", { type: "number" })}
          {input("total_quantity", "Одиниць товару", { type: "number" })}
          {input("unit_price", "Ціна одиниці, $", { type: "number" })}
          {input("discount_rate", "Знижка (0–0.25)", { type: "number", step: 0.01 })}
        </div>
        <h3>Деталі (зберігаються поза ланцюгом, у ланцюг іде лише хеш)</h3>
        <div className="grid">{input("cargo", "Вантаж")}{input("pickupAddress", "Звідки")}{input("deliveryAddress", "Куди")}</div>
        <div className="row"><button className="primary" onClick={estimate} disabled={busy}>{busy ? "Оцінюємо…" : "Оцінити ризик"}</button></div>
        {error && <p className="bad">{error}</p>}
      </div>
      <div className="panel">
        <h2>Рішення моделі</h2>
        {!result ? <p className="muted">Заповніть форму й натисніть «Оцінити ризик».</p> : (
          <>
            <Decision m={result.model} modelHash={result.prediction.modelHash} />
            <p>Ціна з надбавкою: <b>{eth(result.quote.price)}</b><br />Депозит перевізника: <b>{eth(result.quote.deposit)}</b></p>
            {txHash ? <p className="ok">Записано в ланцюг: <Tx ctx={ctx} hash={txHash} /></p>
                    : <button className="primary" onClick={create}>Підписати й створити</button>}
          </>
        )}
      </div>
    </div>
  );
}
