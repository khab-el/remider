FROM python:3.12-slim-bookworm

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends opus-tools \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt ./
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu -r requirements.txt

ADD --checksum=sha256:2e637606092c9947617004a19c55782e59393a368cff52a2aec5ccdaf9810ada https://models.silero.ai/models/tts/ru/v5_2_ru.pt /app/model.pt
RUN chmod 644 model.pt
RUN mkdir /cache && chown 65532:65532 /cache
COPY server.py ./

USER 65532:65532
CMD ["/opt/venv/bin/python", "-u", "server.py"]
