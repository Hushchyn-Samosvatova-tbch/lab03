from __future__ import annotations

import logging
import threading

from oracle.chain import ChainUnavailable

log = logging.getLogger("oracle")


class Indexer:
    def __init__(self, chain, db, settings):
        self.chain, self.db, self.s = chain, db, settings
        self.stop = threading.Event()
        self.last_error = ""
        self.lock = threading.Lock()

    def sync(self) -> int:
        with self.lock:
            self.chain.reload()
            key = f"{self.chain.chain_id}:{self.chain.manager_address}"
            cur = self.db.get_cursor(key)
            head = self.chain.head() - self.s.confirmations
            # ланцюг перезапущено або реорганізовано: індекс будується наново
            if cur and (cur["block"] > head or self.chain.block_hash(cur["block"]) != cur["block_hash"]):
                self.db.record("reindex", "warn", "ланцюг змінився, індекс очищено")
                self.db.reset_index()
                cur = None
            if not cur and self.db.all(_any_cursor()):
                self.db.reset_index()  # інше розгортання
            start = cur["block"] + 1 if cur else self.chain.deployment.get("deployBlock", 0)
            added = 0
            while start <= head:
                end = min(start + self.s.log_chunk - 1, head)
                for row in self.chain.logs(start, end):
                    if self.db.add_event(row):
                        added += 1
                        self.db.record("event", "ok", f"{row['name']} {row['tx_hash']}")
                self.db.set_cursor(key, end, self.chain.block_hash(end))
                start = end + 1
            return added

    def run(self):
        delay = self.s.poll_seconds
        while not self.stop.is_set():
            try:
                self.sync()
                self.last_error, delay = "", self.s.poll_seconds
            except ChainUnavailable as e:
                self.last_error, delay = str(e), min(delay * 2, 30)
                log.warning("індексатор: ланцюг недоступний, повтор через %.0f с", delay)
            except Exception as e:  # цикл не повинен помирати
                self.last_error, delay = repr(e), min(delay * 2, 30)
                log.exception("індексатор")
            self.stop.wait(delay)

    def start(self):
        threading.Thread(target=self.run, daemon=True).start()


def _any_cursor():
    from sqlalchemy import select

    from oracle.db import cursor
    return select(cursor)
