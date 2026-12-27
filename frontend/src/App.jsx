import { useEffect, useRef, useState } from "react";
import { chainNow, connectWallet, explain, getJson, same, short, when } from "./lib.js";
import { Tx, useLoad, Status } from "./ui.jsx";
import Create from "./screens/Create.jsx";
import Orders from "./screens/Orders.jsx";
import Profile from "./screens/Profile.jsx";
import { Audit, Analytics, Integrity } from "./screens/Audit.jsx";
import Admin from "./screens/Admin.jsx";

const ROLES = {
  customer: ["Замовник", ["create", "orders", "wallet", "carrier", "integrity"]],
  carrier: ["Перевізник", ["orders", "carrier", "wallet", "integrity"]],
  receiver: ["Отримувач", ["orders", "integrity"]],
  arbiter: ["Арбітр", ["orders", "integrity"]],
  owner: ["Власник", ["admin", "audit", "analytics"]],
  analyst: ["Аналітик", ["audit", "analytics", "carrier", "integrity"]],
};
const SCREENS = {
  create: ["Нове замовлення", Create], orders: ["Замовлення", Orders], carrier: ["Перевізник", Profile.Carrier],
  wallet: ["Мої кошти", Profile.Wallet], integrity: ["Перевірка файлів", Integrity], admin: ["Керування", Admin],
  audit: ["Аудит рішень", Audit], analytics: ["Прогноз і факт", Analytics],
};

export default function App() {
  const config = useLoad(() => getJson("/v1/config"), []);
  const [ctx, setCtx] = useState(null);
  const [role, setRole] = useState("customer");
  const [screen, setScreen] = useState("create");
  const [toasts, setToasts] = useState([]);
  const [version, setVersion] = useState(0);
  const [clock, setClock] = useState("");
  const ids = useRef(0);

  const toast = (kind, body, id = ++ids.current) => {
    setToasts((t) => [...t.filter((x) => x.id !== id), { id, kind, body }].slice(-4));
    return id;
  };

  async function connect() {
    try {
      const c = await connectWallet(config.data);
      setCtx(c);
      setClock(when(await chainNow(c)));
    } catch (e) {
      toast("bad", explain(e));
    }
  }

  useEffect(() => {
    if (!window.ethereum?.on) return;
    const again = () => config.data && connect();
    window.ethereum.on("accountsChanged", again);
    window.ethereum.on("chainChanged", again);
    return () => {
      window.ethereum.removeListener("accountsChanged", again);
      window.ethereum.removeListener("chainChanged", again);
    };
  }, [config.data]);

  /** Транзакція зі статусами: перевірка -> підпис у гаманці -> очікування блока. */
  async function send(label, contract, method, args = [], overrides = {}) {
    const id = toast("", `${label}: перевірка…`);
    try {
      const fn = ctx.contracts[contract].getFunction(method);
      await fn.staticCall(...args, overrides);
      toast("", `${label}: підтвердіть у гаманці`, id);
      const tx = await fn(...args, overrides);
      toast("", <>{label}: очікує блок <Tx ctx={ctx} hash={tx.hash} /></>, id);
      const receipt = await tx.wait();
      toast("ok", <>{label}: виконано <Tx ctx={ctx} hash={tx.hash} /></>, id);
      setVersion((v) => v + 1);
      return receipt;
    } catch (e) {
      toast("bad", `${label}: ${explain(e, ctx.config.abis)}`, id);
      return null;
    }
  }

  async function skip(hours) {
    await ctx.rpc.send("evm_increaseTime", [hours * 3600]);
    await ctx.rpc.send("evm_mine", []);
    setClock(when(await chainNow(ctx)));
    setVersion((v) => v + 1);
  }

  if (!config.data) return <main><h1>DelayShield</h1><Status q={config} /></main>;

  const [label, Screen] = SCREENS[screen];
  const mine = ctx && role === "owner" ? "owner" : role;
  return (
    <>
      <header>
        <h1>DelayShield</h1>
        {ctx ? <span>Гаманець {short(ctx.account)}, мережа {ctx.config.chainId}</span>
             : <button className="primary" onClick={connect}>Підключити гаманець</button>}
      </header>
      <nav aria-label="Роль">
        {Object.entries(ROLES).map(([k, [name, screens]]) => (
          <button key={k} className={"tab" + (k === role ? " on" : "")} onClick={() => { setRole(k); setScreen(screens[0]); }}>{name}</button>
        ))}
      </nav>
      <nav aria-label="Екран">
        {ROLES[mine][1].map((s) => (
          <button key={s} className={"tab" + (s === screen ? " on" : "")} onClick={() => setScreen(s)}>{SCREENS[s][0]}</button>
        ))}
      </nav>
      <main>
        {ctx?.rpc && (
          <div className="row muted" style={{ marginBottom: 12 }}>
            Тестовий час ланцюга: {clock}
            <button onClick={() => skip(3)}>+3 год</button>
            <button onClick={() => skip(30)}>+30 год</button>
            <button onClick={() => skip(120)}>+5 діб</button>
          </div>
        )}
        {ctx ? <Screen key={`${screen}-${ctx.account}-${role}`} ctx={ctx} role={role} send={send} toast={toast} version={version} title={label} />
             : <p>Підключіть гаманець, щоб працювати із замовленнями.</p>}
      </main>
      <div className="toasts" role="status">
        {toasts.map((t) => (
          <div key={t.id} className={"toast " + t.kind} onClick={() => setToasts((x) => x.filter((i) => i.id !== t.id))}>{t.body}</div>
        ))}
      </div>
    </>
  );
}
