FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg nodejs npm && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY apps/media-ml-worker/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .
RUN python3 apps/media-ml-worker/ml/train_models.py

EXPOSE 8000
CMD ["uvicorn", "apps.media-ml-worker.ml.app:app", "--host", "0.0.0.0", "--port", "8000"]
