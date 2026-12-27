from __future__ import annotations

import logging
import time
from pathlib import Path

from sqlalchemy import (JSON, Column, Float, Integer, MetaData, String, Table, Text,
                        UniqueConstraint, create_engine, delete, insert, select, update)
from sqlalchemy.exc import IntegrityError

log = logging.getLogger("oracle")
meta = MetaData()

predictions = Table(
    "predictions", meta,
    Column("request_key", String(66), primary_key=True),
    Column("prediction_id", String(66), index=True), Column("customer", String(42)),
    Column("created_at", Float), Column("valid_until", Integer),
    Column("public", JSON),     # ознаки, пояснення, ризик (без персональних даних)
    Column("response", JSON),   # підписана відповідь для повторної видачі
    Column("details", JSON), Column("salt", String(66)))
events = Table(
    "events", meta,
    Column("id", Integer, primary_key=True, autoincrement=True),
    Column("tx_hash", String(66)), Column("log_index", Integer), Column("block", Integer),
    Column("contract", String(20)), Column("name", String(40), index=True), Column("args", JSON),
    UniqueConstraint("tx_hash", "log_index", name="uq_event"))
cursor = Table("cursor", meta, Column("key", String(80), primary_key=True),
               Column("block", Integer), Column("block_hash", String(66)))
ops = Table("ops_log", meta, Column("id", Integer, primary_key=True, autoincrement=True),
            Column("at", Float), Column("op", String(40)), Column("status", String(10)), Column("info", Text))
files = Table("files", meta, Column("hash", String(66), primary_key=True), Column("name", String(200)),
              Column("uploader", String(42)), Column("order_id", Integer), Column("cid", String(100)))
carriers = Table("carriers", meta, Column("address", String(42), primary_key=True),
                 Column("profile", JSON), Column("profile_hash", String(66)))


class DB:
    def __init__(self, url: str):
        if url.startswith("sqlite:///"):
            Path(url.removeprefix("sqlite:///")).parent.mkdir(parents=True, exist_ok=True)
        url = url.replace("postgresql://", "postgresql+psycopg://")
        args = {"check_same_thread": False} if url.startswith("sqlite") else {}
        self.engine = create_engine(url, connect_args=args, pool_pre_ping=True)
        meta.create_all(self.engine)

    def all(self, stmt):
        with self.engine.connect() as c:
            return [dict(r._mapping) for r in c.execute(stmt)]

    def one(self, stmt):
        rows = self.all(stmt)
        return rows[0] if rows else None

    def upsert(self, table, key: str, row: dict):
        with self.engine.begin() as c:
            c.execute(delete(table).where(table.c[key] == row[key]))
            c.execute(insert(table).values(**row))

    def add_event(self, row: dict) -> bool:
        """False, якщо подію вже оброблено (захист від повторної обробки після перезапуску)."""
        try:
            with self.engine.begin() as c:
                c.execute(insert(events).values(**row))
            return True
        except IntegrityError:
            return False

    def record(self, op: str, status: str, info: str = ""):
        log.log(logging.INFO if status == "ok" else logging.WARNING, "%s %s %s", op, status, info)
        with self.engine.begin() as c:
            c.execute(insert(ops).values(at=time.time(), op=op, status=status, info=info[:500]))

    def set_cursor(self, key: str, block: int, block_hash: str):
        self.upsert(cursor, "key", {"key": key, "block": block, "block_hash": block_hash})

    def get_cursor(self, key: str):
        return self.one(select(cursor).where(cursor.c.key == key))

    def reset_index(self):
        with self.engine.begin() as c:
            c.execute(delete(events))
            c.execute(delete(cursor))

    def patch_prediction(self, request_key: str, **values):
        with self.engine.begin() as c:
            c.execute(update(predictions).where(predictions.c.request_key == request_key).values(**values))
