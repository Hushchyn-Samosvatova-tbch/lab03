import { useState } from "react";
import { chainEvents, explain, getJson, short, when } from "../lib.js";
import { Status, Table, Tx, useLoad } from "../ui.jsx";

/** Історія рішень, прочитана безпосередньо з блокчейну (без участі сервера). */
export function Audit({ ctx, version }) {
  const q = useLoad(async () => {
    const reg = ctx.contracts.TrustRegistry;
    const [preds, outs, models] = await Promise.all(["PredictionRecorded", "OutcomeRecorded", "ModelRegistered"]
      .map((n) => chainEvents(ctx, "TrustRegistry", n)));
    const byId = new Map(outs.map((e) => [e.args.predictionId, e]));
    const records = await Promise.all(preds.map((e) => reg.getPrediction(e.args.predictionId)));
    const stats = await Promise.all(models.map((m) => reg.getModelStats(m.args.modelHash)));
    return { preds, byId, records, models, stats };
  }, [ctx, version]);
  if (!q.data) return <Status q={q} />;
  const { preds, byId, records, models, stats } = q.data;
  return (
    <>
      <div className="panel">
        <h2>Версії моделі в контракті</h2>
        <Table head={["Версія (SHA-256 файлу)", "Закритих прогнозів", "Brier", "MAE, год", "Транзакція"]} rows={models.map((m, i) => {
          const n = Number(stats[i].n);
          return [<code title={m.args.modelHash}>{short(m.args.modelHash)}</code>, n,
            n ? (Number(stats[i].sumBrier) / n / 1e8).toFixed(4) : "—",
            n ? (Number(stats[i].sumAbsErrHours) / n).toFixed(1) : "—", <Tx ctx={ctx} hash={m.transactionHash} />];
        })} />
      </div>
      <div className="panel">
        <h2>Історія рішень</h2>
        <Table head={["Замовлення", "Час", "Ризик", "Очік. затримка", "Модель", "Хеш ознак", "Факт", "Транзакція прогнозу", "Транзакція результату"]}
          rows={preds.map((e, i) => {
            const out = byId.get(e.args.predictionId);
            return [Number(e.args.orderId), when(records[i].createdAt), `${Number(e.args.riskBps) / 100} %`,
              `${Number(e.args.expectedDelayHours)} год`, <code title={e.args.modelHash}>{short(e.args.modelHash)}</code>,
              <code title={records[i].featuresHash}>{short(records[i].featuresHash)}</code>,
              out ? (out.args.late ? `запізнення ${Number(out.args.actualDelayHours)} год` : "вчасно") : "ще триває",
              <Tx ctx={ctx} hash={e.transactionHash} />, <Tx ctx={ctx} hash={out?.transactionHash} />];
          }).reverse()} />
      </div>
    </>
  );
}

export function Analytics({ version }) {
  const q = useLoad(async () => {
    const [monitor, metrics, drift] = await Promise.all(["/v1/monitor", "/v1/metrics", "/v1/drift"].map((p) => getJson(p)));
    return { monitor, metrics, drift };
  }, [version]);
  if (!q.data) return <Status q={q} />;
  const { metrics, drift, monitor } = q.data;
  const bins = [0, 1, 2, 3, 4].map((i) => {
    const part = metrics.rows.filter((r) => Math.min(Math.floor(r.risk * 5), 4) === i);
    return [`${i * 20}–${(i + 1) * 20} %`, part.length, part.length ? `${Math.round((100 * part.filter((r) => r.late).length) / part.length)} %` : "—"];
  });
  return (
    <>
      <div className="row" style={{ marginBottom: 12 }}><button onClick={q.reload}>Оновити</button></div>
      <div className="panel">
        <h2>Прогноз проти факту</h2>
        <Table head={["Модель", "n", "Brier моделі", "Brier базового методу", "MAE, год"]} empty="Ще немає розрахованих замовлень."
          rows={Object.entries(metrics.models).map(([h, m]) => [short(h), m.n, m.brier.toFixed(4), m.baselineBrier?.toFixed(4) ?? "—", m.maeHours.toFixed(1)])} />
        <h3>Прогнозований ризик і фактична частка запізнень</h3>
        <Table head={["Ризик", "Замовлень", "Запізнилися"]} rows={bins} />
      </div>
      <div className="panel">
        <h2>Дрейф вхідних даних</h2>
        <p className={drift.alert ? "bad" : "muted"}>
          {drift.alert ? "Увага: розподіл запитів відрізняється від навчальних даних. Модель варто перенавчити."
            : drift.enough ? "Суттєвого дрейфу не виявлено." : `Зібрано ${drift.n} запитів; сповіщення вмикається з 30.`}
        </p>
        {drift.features.map((f) => (
          <div key={f.feature} style={{ marginBottom: 6 }}>
            {f.feature}: PSI {f.psi}
            <div className="bar"><i style={{ width: `${Math.min(f.psi / 1, 1) * 100}%`, background: f.drift ? "var(--bad)" : "var(--ok)" }} /></div>
          </div>
        ))}
      </div>
      <div className="panel">
        <h2>Стан оракула</h2>
        <p>Блок {monitor.head}. Ключ підпису {short(monitor.oracle)}. Модель {monitor.modelRegistered ? "зареєстрована" : "НЕ зареєстрована"}.
          {monitor.indexerError && <span className="bad"> Індексатор: {monitor.indexerError}</span>}</p>
        <h3>Останні операції</h3>
        <Table head={["Час", "Операція", "Статус", "Деталі"]} rows={monitor.operations.map((o) => [when(o.at), o.op, o.status, o.info.slice(0, 90)])} />
      </div>
    </>
  );
}

export function Integrity({ toast }) {
  const [expected, setExpected] = useState("");
  const [file, setFile] = useState(null);
  const [res, setRes] = useState(null);
  async function check() {
    setRes(null);
    try {
      const body = new FormData();
      body.append("file", file);
      body.append("expected", expected.trim());
      setRes(await getJson("/v1/integrity/verify", { method: "POST", body }));
    } catch (e) { toast("bad", explain(e)); }
  }
  return (
    <div className="panel">
      <h2>Перевірка цілісності файлу</h2>
      <p className="muted">Скопіюйте хеш доказу з хронології замовлення (він записаний у ланцюгу) і оберіть файл, який вам надали.</p>
      <label>Хеш із ланцюга<input value={expected} onChange={(e) => setExpected(e.target.value)} placeholder="0x…" /></label>
      <label>Файл<input type="file" onChange={(e) => setFile(e.target.files[0])} /></label>
      <div className="row"><button className="primary" disabled={!file || !expected} onClick={check}>Перевірити</button></div>
      {res && <p className={res.match ? "ok" : "bad"}>{res.match ? "Файл справжній: хеш збігається." : "Файл підмінено: хеш не збігається."}<br /><code>{res.actual}</code></p>}
    </div>
  );
}
