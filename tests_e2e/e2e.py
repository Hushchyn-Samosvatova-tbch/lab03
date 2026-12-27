import os
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

RPC, APP = "http://127.0.0.1:8545", "http://127.0.0.1:8000"
SHOTS = Path(os.environ.get("SHOTS", "docs/screenshots"))
CUSTOMER, CARRIER, RECEIVER = ("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
                               "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
                               "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65")
SHIM = """
(() => {
  let account = localStorage.getItem('acc') || '%s'; const handlers = {};
  const rpc = async (method, params = []) => {
    const r = await (await fetch('%s', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({jsonrpc:'2.0', id:1, method, params})})).json();
    if (r.error) { const e = new Error(r.error.message); e.code = r.error.code; e.data = r.error.data; throw e; }
    return r.result;
  };
  window.ethereum = {
    request: async ({method, params}) => {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [account];
      if (method.startsWith('wallet_')) return null;
      return rpc(method, params);
    },
    on: (e, f) => (handlers[e] = f), removeListener: () => {},
  };
  window.setAccount = (a) => { account = a; handlers.accountsChanged?.([a]); };
})();
""" % (CUSTOMER, RPC)


def main():
    SHOTS.mkdir(parents=True, exist_ok=True)
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1280, "height": 900})
        page.set_default_timeout(20_000)
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.add_init_script(SHIM)
        page.goto(APP)
        btn = lambda name: page.get_by_role("button", name=name, exact=True)
        shot = lambda name: page.screenshot(path=SHOTS / f"{name}.png", full_page=True)
        done = lambda text: expect(page.locator(".toast.ok").filter(has_text=text)).to_be_visible()
        clear = lambda: [t.click() for t in reversed(page.locator(".toast").all())]

        def as_user(account, role):
            clear()
            page.evaluate("a => window.setAccount(a)", account)
            expect(page.locator("header")).to_contain_text(account[:6])
            page.locator('nav[aria-label="Роль"]').get_by_role("button", name=role).click()

        def open_order():
            page.locator('nav[aria-label="Екран"]').get_by_role("button", name="Замовлення", exact=True).click()
            page.get_by_role("button", name="Відкрити").first.click()

        btn("Підключити гаманець").click()
       
        page.get_by_label("Адреса отримувача").fill(RECEIVER)
        page.get_by_label("Дедлайн через").fill("60")
        btn("Оцінити ризик").click()
        expect(page.locator(".risk")).to_be_visible()
        btn("Підписати й створити").click()
        done("Створення замовлення: виконано")
        shot("01_decision_created")
       
        as_user(CARRIER, "Перевізник"); open_order()
        btn("Прийняти й внести депозит").click(); done("Прийняття: виконано"); shot("02_accepted")
        as_user(CUSTOMER, "Замовник"); open_order()
        page.get_by_role("button", name="Оплатити").click(); done("Оплата: виконано"); shot("03_funded")
        clear(); btn("Підтвердити передачу").click(); done("Передача вантажу: виконано"); shot("04_handover")
        
        btn("+30 год").click()
        as_user(CARRIER, "Перевізник"); open_order()
        proof = SHOTS / "proof.txt"
        proof.write_text("Накладна №1: вантаж доставлено")
        page.get_by_label("Доказ доставки").set_input_files(proof)
        done("Файл зашифровано")
        btn("Повідомити про доставку").click(); done("Повідомлення про доставку: виконано"); shot("05_delivered")
        as_user(RECEIVER, "Отримувач"); open_order()
        btn("Підтвердити отримання").click(); done("Підтвердження отримання: виконано")
        expect(page.get_by_text("штраф", exact=False).first).to_be_visible()
        shot("06_settled_late")
        as_user(CUSTOMER, "Замовник"); open_order()
        btn("Показати й перевірити (потрібен підпис)").click()
        expect(page.get_by_text("Дані збігаються з хешем у ланцюгу.")).to_be_visible()
        btn("Мої кошти").click(); btn("Вивести кошти").click(); done("Виведення: виконано"); shot("07_withdraw")
        btn("Перевізник").last.click()
        page.locator('nav[aria-label="Роль"]').get_by_role("button", name="Аналітик").click()
        expect(page.get_by_text("Історія рішень")).to_be_visible(); shot("08_audit")
        btn("Прогноз і факт").click(); expect(page.get_by_text("Стан оракула")).to_be_visible(); shot("09_analytics")

        clear()
        page.locator('nav[aria-label="Роль"]').get_by_role("button", name="Замовник").click()
        page.get_by_label("Адреса отримувача").fill(RECEIVER)
        page.get_by_label("Одиниць товару").fill("400")
        btn("Оцінити ризик").click()
        expect(page.get_by_text("Аномальні вхідні дані", exact=False)).to_be_visible(); shot("10_neg_anomaly")
        page.get_by_label("Одиниць товару").fill("2")
        page.get_by_label("Дедлайн через").fill("60")
        btn("Оцінити ризик").click(); btn("Підписати й створити").click(); done("Створення замовлення: виконано")
        clear(); open_order()
        page.get_by_label("Показати всі дії").check()
        btn("Прийняти й внести депозит").click()
        expect(page.locator(".toast.bad")).to_contain_text("лише перевізнику"); shot("11_neg_wrong_role")
        clear()
        page.locator('nav[aria-label="Екран"]').get_by_role("button", name="Перевірка файлів").click()
        from eth_utils import keccak
        page.get_by_label("Хеш із ланцюга").fill("0x" + keccak(proof.read_bytes()).hex())
        fake = SHOTS / "fake.txt"
        fake.write_text("Накладна №1: підроблено")
        page.get_by_label("Файл").set_input_files(fake)
        btn("Перевірити").click()
        expect(page.get_by_text("Файл підмінено", exact=False)).to_be_visible(); shot("12_neg_tampered_file")
        page.locator('nav[aria-label="Роль"]').get_by_role("button", name="Власник").click()
        expect(page.get_by_text("Версію зареєстровано")).to_be_visible(); shot("13_admin")
        proof.unlink(); fake.unlink()
        browser.close()
    assert not errors, errors
    print("E2E OK")


if __name__ == "__main__":
    main()
