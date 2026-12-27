FROM node:22-bookworm-slim AS ui
WORKDIR /ui
COPY frontend/package*.json ./
RUN npm ci
COPY frontend .
RUN npm run build

FROM python:3.12-slim
RUN apt-get update && apt-get install -y libgomp1 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY ml ml
COPY oracle oracle
COPY --from=ui /ui/dist frontend/dist
CMD ["uvicorn", "oracle.main:app", "--host", "0.0.0.0", "--port", "8000"]
