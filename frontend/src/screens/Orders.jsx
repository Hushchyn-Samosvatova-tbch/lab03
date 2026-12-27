import { useState } from "react";
import { id, parseEther, formatEther } from "ethers";
import { api, authHeaders, chainEvents, chainNow, eth, explain, getJson, same, short, STATES, when } from "../lib.js";
import { Decision, Status, Table, Tx, useLoad } from "../ui.jsx";

const PATH = [0, 1, 2, 3, 4, 5];
const PARTY = { customer: "customer", carrier: "carrier", receiver: "receiver", arbiter: "arbiter" };

export default function Orders({ ctx, role, send, toast, version }) {
  const [open, setOpen] = useState(null);
  const list = useLoad(async () => {
    const om = ctx.contracts.OrderManager;
    const n = Number(await om.nextOrderId());
    const all = await Promise.all(Array.from({ length: n }, (_, i) => om.getOrder(i + 1).then((o) => ({ id: i + 1, o }))));
    return all.filter(({ o }) => same(o[PARTY[role]], ctx.account)).reverse();
  }, [ctx, role, version]);

  return (
    <>
      <div className="panel">
        <h2>Мої замовлення</h2>
        {!list.data ? <Status q={list} /> : (
          <Table head={["№", "Стан", "Перевізник", "Дедлайн", "Ціна", "Ризик", ""]}
            empty="Для цього гаманця в обраній ролі замовлень немає. Перемкніть акаунт у MetaMask або відкрийте замовлення за номером."
            rows={list.data.map(({ id: n, o }) => [n, STATES[Number(o.state)], short(o.carrier), when(o.deadline), eth(o.price),
              `${Number(o.riskBps) / 100} %`, <button onClick={() => setOpen(n)}>Відкрити</button>])} />
        )}
        <div className="row">
          <label>Відкрити за номером <input type="number" min="1" onChange={(e) => setOpen(+e.target.value || null)} style={{ width: 100 }} /></label>
        </div>
      </div>
      {open && <Order key={open} n={open} ctx={ctx} role={role} send={send} toast={toast} version={version} />}
    </>
  );
}

function Order({ n, ctx, role, send, toast, version }) {
  const [form, setForm] = useState({ time: "", reason: "", deposit: "", force: false, proof: "" });
  const [all, setAll] = useState(false);
  const [priv, setPriv] = useState(null);
  const q = useLoad(async () => {
    const om = ctx.contracts.OrderManager;
    const o = await om.getOrder(n);
    if (!Number(o.deadline)) throw new Error("Такого замовлення немає.");
    const names = ["OrderCreated", "OrderAccepted", "OrderFunded", "HandoverConfirmed", "DeliveryReported",
      "ReceiptConfirmed", "DisputeOpened", "DisputeResolved", "OrderSettled", "OrderCancelled"];
    const events = (await Promise.all(names.map((x) => chainEvents(ctx, "OrderManager", x)))).flat()
      .filter((e) => Number(e.args.orderId) === n).sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
    const times = await Promise.all(events.map((e) => ctx.provider.getBlock(e.blockNumber).then((b) => b.timestamp)));
    const decision = await getJson(`/v1/predictions/${o.predictionId}`).catch(() => null);
    const record = await ctx.contracts.TrustRegistry.getPrediction(o.predictionId);
    return { o, events, times, decision, record, now: await chainNow(ctx) };
  }, [ctx, n, version]);
  if (!q.data) return <div className="panel"><Status q={q} /></div>;

  const { o, events, times, decision, record } = q.data;
  const state = Number(o.state);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });
  const om = (label, method, args, overrides) => send(label, "OrderManager", method, args, overrides);
  const can = (r, ...states) => all || (role === r && states.includes(state));
  const delivered = async () => (form.time ? Math.floor(new Date(form.time).getTime() / 1000)
    : Number(o.deliveredAt) || (await chainNow(ctx)));
  const settled = events.find((e) => e.fragment.name === "OrderSettled");

  async function privateDetails() {
    try {
      setPriv(await getJson(`/v1/orders/${n}/details`, { headers: await authHeaders(ctx) }));
    } catch (e) { toast("bad", explain(e)); }
  }
  async function upload(file) {
    try {
      const body = new FormData();
      body.append("file", file);
      const r = await getJson(`/v1/orders/${n}/files`, { method: "POST", body, headers: await authHeaders(ctx) });
      setForm((f) => ({ ...f, proof: r.hash }));
      toast("ok", `Файл зашифровано й збережено. Хеш ${r.hash}`);
    } catch (e) { toast("bad", explain(e)); }
  }
  async function download(hash) {
    try {
      const blob = await (await api(`/v1/files/${hash}`, { headers: await authHeaders(ctx) })).blob();
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `proof-${hash.slice(2, 10)}` });
      a.click();
      toast("ok", "Файл отримано, хеш перевірено.");
    } catch (e) { toast("bad", explain(e)); }
  }
  const timeInput = <label>Час доставки (порожньо: {Number(o.deliveredAt) ? "заявлений" : "поточний"})<input type="datetime-local" value={form.time} onChange={set("time")} /></label>;

  return (
    <div className="panel">
      <h2>Замовлення №{n}: {STATES[state]}</h2>
      <ol className="route">
        {PATH.map((s) => {
          const reached = state === 6 ? s <= (Number(o.deliveredAt) ? 4 : 3) : state === 7 ? s === 0 : s <= state;
          return <li key={s} className={(reached ? "done " : "") + (s === state ? "now" : "")}>{STATES[s]}</li>;
        })}
      </ol>
      <p>
        Замовник {short(o.customer)}, перевізник {short(o.carrier)}, отримувач {short(o.receiver)}.<br />
        Дедлайн {when(o.deadline)}. Ціна <b>{eth(o.price)}</b>, депозит <b>{eth(o.deposit)}</b>.
        {settled && <><br />Затримка <b className="late">{Number(settled.args.delayHours)} год</b>, штраф <b className="late">{eth(settled.args.penalty)}</b>.
          Прогноз: ризик {Number(record.riskBps) / 100} %, затримка {Number(record.expectedDelayHours)} год. Факт: {record.late ? "запізнення" : "вчасно"}.</>}
      </p>

      <div className="row">
        {can("carrier", 0) && <>
          <label>Депозит, ETH<input value={form.deposit} placeholder={formatEther(o.deposit)} onChange={set("deposit")} /></label>
          <button className="primary" onClick={() => om("Прийняття", "acceptOrder", [n], { value: form.deposit ? parseEther(form.deposit) : o.deposit })}>Прийняти й внести депозит</button>
        </>}
        {can("customer", 1) && <button className="primary" onClick={() => om("Оплата", "fundOrder", [n], { value: o.price })}>Оплатити {eth(o.price)}</button>}
        {can("customer", 2) && <button className="primary" onClick={() => om("Передача вантажу", "confirmHandover", [n])}>Підтвердити передачу</button>}
        {can("customer", 0, 1) && <button onClick={() => om("Скасування", "cancelOrder", [n])}>Скасувати</button>}
        {can("carrier", 3) && <>
          <label>Доказ доставки (файл)<input type="file" onChange={(e) => e.target.files[0] && upload(e.target.files[0])} /></label>
          {timeInput}
          <button className="primary" onClick={async () => om("Повідомлення про доставку", "markDelivered", [n, await delivered(), form.proof || id("no-proof")])}>Повідомити про доставку</button>
        </>}
        {can("receiver", 4) && <>{timeInput}
          <button className="primary" onClick={async () => om("Підтвердження отримання", "confirmReceipt", [n, await delivered()])}>Підтвердити отримання</button>
        </>}
        {can("arbiter", 6) && <>{timeInput}
          <label><input type="checkbox" checked={form.force} onChange={set("force")} style={{ width: "auto" }} /> Форс-мажор</label>
          <button className="primary" onClick={async () => om("Рішення арбітра", "resolveDispute", [n, await delivered(), form.force])}>Ухвалити рішення</button>
        </>}
        {(all || [3, 4].includes(state)) && role !== "arbiter" && <>
          <input placeholder="Причина спору" value={form.reason} onChange={set("reason")} />
          <button onClick={() => om("Спір", "openDispute", [n, id(form.reason || "без опису")])}>Відкрити спір</button>
        </>}
        {[4, 6].includes(state) && <button onClick={() => om("Завершення за таймаутом", "finalizeByTimeout", [n])}>Завершити за таймаутом</button>}
        {[1, 2].includes(state) && <button onClick={() => om("Скасування простроченого", "cancelExpired", [n])}>Скасувати прострочене</button>}
      </div>
      <label style={{ marginTop: 12 }}><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} style={{ width: "auto" }} /> Показати всі дії (перевірка, що контракт відхиляє чужу роль)</label>

      <h3>Хронологія в ланцюгу</h3>
      <Table head={["Подія", "Час блока", "Транзакція", "Доказ"]} rows={events.map((e, i) => [
        e.fragment.name, when(times[i]), <Tx ctx={ctx} hash={e.transactionHash} />,
        e.fragment.name === "DeliveryReported" && e.args.proofHash !== id("no-proof")
          ? <button onClick={() => download(e.args.proofHash)} title={e.args.proofHash}>Завантажити</button> : ""])} />
      {events.filter((e) => e.fragment.name === "DeliveryReported").map((e) => (
        <p key={e.index} className="muted">Хеш доказу: <code>{e.args.proofHash}</code></p>))}

      <h3>Деталі замовлення</h3>
      {priv ? <>
        <p>{priv.details.cargo}. {priv.details.pickupAddress} → {priv.details.deliveryAddress}</p>
        <p className={priv.intact ? "ok" : "bad"}>{priv.intact ? "Дані збігаються з хешем у ланцюгу." : "Дані змінено: хеш не збігається з ланцюгом!"}</p>
      </> : <button onClick={privateDetails}>Показати й перевірити (потрібен підпис)</button>}

      {decision && <>
        <h3>Рішення моделі для цього замовлення</h3>
        <p className={decision.storedFeaturesHash === record.featuresHash ? "ok" : "bad"}>
          {decision.storedFeaturesHash === record.featuresHash ? "Ознаки збігаються з хешем у реєстрі." : "Ознаки не збігаються з хешем у реєстрі!"}
        </p>
        <Decision m={decision} modelHash={record.modelHash} />
        <p>Транзакція запису: <Tx ctx={ctx} hash={events[0]?.transactionHash} /></p>
      </>}
    </div>
  );
}
