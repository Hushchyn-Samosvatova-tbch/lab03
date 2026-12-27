import { useState } from "react";
import { chainEvents, eth, getJson, same, when } from "../lib.js";
import { Status, Table, Tx, useLoad } from "../ui.jsx";

function Carrier({ ctx, role, version }) {
  const [address, setAddress] = useState(role === "carrier" ? ctx.account : "");
  const q = useLoad(async () => {
    const reg = ctx.contracts.TrustRegistry;
    const list = (await chainEvents(ctx, "TrustRegistry", "CarrierRegistered")).map((e) => e.args.carrier);
    const pick = address || list[0];
    const { carrierNames } = await getJson("/v1/reference");
    return { list, carrierNames, pick, stats: pick && (await reg.getCarrierStats(pick)), mult: pick && (await reg.depositMultiplierBps(pick)) };
  }, [ctx, address, version]);
  if (!q.data) return <Status q={q} />;
  const { list, stats, mult, pick, carrierNames } = q.data;
  return (
    <div className="panel">
      <h2>Репутація перевізника</h2>
      <select value={pick || ""} onChange={(e) => setAddress(e.target.value)}>
        {[...new Set([...list, pick].filter(Boolean))].map((a) => <option key={a} value={a}>{carrierNames[a] ? `${carrierNames[a]} (${a})` : a}</option>)}
      </select>
      {!stats?.registered ? <p>Ця адреса не зареєстрована як перевізник.</p> : <>
        <p className="risk">{Number(stats.score)}<span className="muted" style={{ fontSize: 16 }}> з 1000</span></p>
        <Table head={["Виконано", "Вчасно", "Із запізненням", "Середня затримка", "Множник депозиту"]} rows={[[
          Number(stats.completed), Number(stats.onTime), Number(stats.late),
          Number(stats.late) ? `${(Number(stats.totalDelayHours) / Number(stats.late)).toFixed(1)} год` : "—", `×${Number(mult) / 10000}`]]} />
      </>}
    </div>
  );
}

function Wallet({ ctx, send, version }) {
  const q = useLoad(async () => {
    const vault = ctx.contracts.EscrowVault;
    const pending = await vault.pendingOf(ctx.account);
    const history = (await chainEvents(ctx, "EscrowVault", "Withdrawn")).filter((e) => same(e.args.to, ctx.account));
    const times = await Promise.all(history.map((e) => ctx.provider.getBlock(e.blockNumber).then((b) => b.timestamp)));
    return { pending, history, times, balance: await ctx.provider.getBalance(ctx.account) };
  }, [ctx, version]);
  if (!q.data) return <Status q={q} />;
  return (
    <div className="panel">
      <h2>Мої кошти</h2>
      <p>Баланс гаманця {eth(q.data.balance)}</p>
      <p>Доступно для виведення з ескроу: <b>{eth(q.data.pending)}</b></p>
      <button className="primary" disabled={!q.data.pending} onClick={() => send("Виведення", "EscrowVault", "withdraw")}>Вивести кошти</button>
      <h3>Історія виведень</h3>
      <Table head={["Час", "Сума", "Транзакція"]} rows={q.data.history.map((e, i) => [when(q.data.times[i]), eth(e.args.amount), <Tx ctx={ctx} hash={e.transactionHash} />])} />
    </div>
  );
}

export default { Carrier, Wallet };
