import logging
import sys

from oracle.api import create_app
from oracle.chain import Chain
from oracle.config import Settings
from oracle.db import DB
from oracle.files import FileStore
from oracle.indexer import Indexer
from oracle.model import ModelService

settings = Settings()
settings.store.mkdir(parents=True, exist_ok=True)
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s",
                    handlers=[logging.StreamHandler(sys.stdout),
                              logging.FileHandler(settings.store / "oracle.log", encoding="utf-8")])
database = DB(settings.database_url)
chain = Chain(settings)
app = create_app(settings, chain, ModelService(settings.artifacts), database,
                 FileStore(settings.store, settings.file_key, settings.pinata_jwt),
                 Indexer(chain, database, settings))
