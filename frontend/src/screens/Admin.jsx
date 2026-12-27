import { useState } from "react";
import { isAddress } from "ethers";
import { authHeaders, explain, getJson, same } from "../lib.js";
import { Status, useLoad } from "../ui.jsx";

const FIELDS = ["premiumMaxBps", "depositMinBps", "depositMaxBps", "graceHours", "penaltyBpsPerHour", "penaltyCapBps",
  "fundingWindow", "confirmWindow", "toleranceHours", "disputeTimeout", "predictionTtl"];

export default function Admin({ ctx, send, toast, version }) {
  const [c, setC] = useState({ address: "", name: "", license: "", oracle: "" });
  const [edit, setEdit] = useState({});
  const q = useLoad(async () => {
    const om = ctx.contracts.OrderManager;
    const model = await getJson("/v1/model");
    return { owner: await om.owner(), params: await om.params(), paused: await om.paused(), oracle: await om.oracleSigner(), model };
  }, [ctx, version]);
  if (!q.data) return <Status q={q} />;
  const { owner, params, paused, oracle, model } = q.data;
  const set = (k) => (e) => setC({ ...c, [k]: e.target.value });

  async function register() {
    try {
      if (!isAddress(c.address)) throw new Error("Некоректна адреса перевізника.");
      const { profileHash } = await getJson("/v1/carriers/profile", {
        method: "POST", headers: { "Content-Type": "application/json", ...(await authHeaders(ctx)) },
        body: JSON.stringify({ address: c.address, name: c.name, license: c.license }),
      });
      await send("Реєстрація перевізника", "TrustRegistry", "registerCarrier", [c.address, profileHash]);
    } catch (e) { toast("bad", explain(e)); }
  }
  const registerModel = () => send("Реєстрація моделі", "TrustRegistry", "registerModel", [model.modelHash, model.cardHash]);
  const save = () => send("Зміна параметрів", "OrderManager", "setParams",
    [Object.fromEntries(FIELDS.map((f) => [f, BigInt(edit[f] ?? params[f])]))]);

  return (
    <>
      {!same(owner, ctx.account) && <p className="late">Ваш гаманець не є власником: контракт і сервер відхилять зміни.</p>}
      <div className="panel">
        <h2>Модель</h2>
        <p><code>{model.modelHash}</code><br />ROC-AUC {model.test_metrics.roc_auc.toFixed(3)}, Brier {model.test_metrics.brier.toFixed(3)} на тесті.</p>
        {model.registeredOnChain ? <p className="ok">Версію зареєстровано в контракті.</p>
          : <button className="primary" onClick={registerModel}>Зареєструвати версію</button>}
      </div>
      <div className="panel">
        <h2>Новий перевізник</h2>
        <div className="grid">
          <label>Адреса<input value={c.address} onChange={set("address")} /></label>
          <label>Назва компанії<input value={c.name} onChange={set("name")} /></label>
          <label>Ліцензія<input value={c.license} onChange={set("license")} /></label>
        </div>
        <div className="row"><button className="primary" onClick={register}>Зареєструвати</button></div>
      </div>
      <div className="panel">
        <h2>Параметри ціни й штрафів</h2>
        <p className="muted">Діють лише для нових замовлень. 100 bps = 1 %. Вікна в секундах.</p>
        <div className="grid">{FIELDS.map((f) => <label key={f}>{f}<input type="number" value={edit[f] ?? Number(params[f])} onChange={(e) => setEdit({ ...edit, [f]: e.target.value })} /></label>)}</div>
        <div className="row">
          <button className="primary" onClick={save}>Зберегти параметри</button>
          <button onClick={() => send(paused ? "Зняття паузи" : "Пауза", "OrderManager", paused ? "unpause" : "pause")}>{paused ? "Зняти паузу" : "Поставити на паузу"}</button>
        </div>
        <div className="row">
          <label>Ключ оракула (зараз {oracle})<input value={c.oracle} onChange={set("oracle")} placeholder="Нова адреса" /></label>
          <button onClick={() => send("Ротація ключа", "OrderManager", "setOracleSigner", [c.oracle])}>Замінити</button>
        </div>
      </div>
    </>
  );
}
