import { useCallback, useEffect, useState } from "react";
import { short } from "./lib.js";

export function Tx({ ctx, hash }) {
  if (!hash) return null;
  return ctx.config.chainId === 11155111
    ? <a href={`https://sepolia.etherscan.io/tx/${hash}`} target="_blank" rel="noreferrer">{short(hash)}</a>
    : <code title="Локальна мережа: натисніть, щоб скопіювати" onClick={() => navigator.clipboard.writeText(hash)}>{hash}</code>;
}

export function useLoad(fn, deps) {
  const [state, set] = useState({ data: null, error: "" });
  const reload = useCallback(() => fn().then((data) => set({ data, error: "" }))
    .catch((e) => set({ data: null, error: e.shortMessage || e.message })), deps);
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload };
}

export const Status = ({ q }) => q.error ? <p className="bad">{q.error}</p> : !q.data ? <p className="muted">Завантаження…</p> : null;

export function Table({ head, rows, empty = "Записів ще немає." }) {
  if (!rows.length) return <p className="muted">{empty}</p>;
  return (
    <div className="scroll">
      <table>
        <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

/** Рішення моделі: результат, упевненість, головні чинники. */
export function Decision({ m, modelHash }) {
  const max = Math.max(...m.factors.map((f) => Math.abs(f.impact)), 0.001);
  return (
    <div>
      <div className={"risk " + (m.late ? "late" : "ok")}>{(m.risk * 100).toFixed(1)} %</div>
      <p>
        Ризик затримки. Рішення: <b>{m.late ? "ймовірне запізнення" : "ймовірно вчасно"}</b> (поріг {(m.threshold * 100).toFixed(1)} %).<br />
        Упевненість {(m.confidence * 100).toFixed(1)} %. Очікуваний час {m.predictedDays} діб, затримка {m.expectedDelayHours} год.<br />
        <span className="muted">Середнє по маршруту (базовий метод): {(m.baselineRisk * 100).toFixed(1)} %</span>
      </p>
      <h3>Що вплинуло найбільше</h3>
      {m.factors.map((f) => (
        <div key={f.feature} style={{ marginBottom: 8 }}>
          {f.label}: {String(f.value)} <span className={f.impact > 0 ? "late" : "ok"}>{f.impact > 0 ? "підвищує" : "знижує"} ризик</span>
          <div className="bar"><i style={{ width: `${(Math.abs(f.impact) / max) * 100}%`, background: f.impact > 0 ? "var(--late)" : "var(--ok)" }} /></div>
        </div>
      ))}
      <p className="muted">Версія моделі: <code>{modelHash}</code></p>
    </div>
  );
}
