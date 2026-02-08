# MRCP Service

MRCPv2 + SIP server with admin UI, observability, and runtime ASR model control.

## Quick Start (Docker)

1. Copy `.env.example` to `.env` and update values.
2. Start the stack:

```bash
docker compose up -d --build
```

### Ports
- SIP: `8060/udp`
- MRCP: `8888/tcp`
- RTP: `10000-10100/udp`
- Admin UI/API: `9090/tcp`
- Prometheus: `9091/tcp`
- Grafana: `3000/tcp`

## Admin UI
- URL: `http://localhost:9090`
- Set `ADMIN_AUTH_TOKEN` in `.env` for access control.

## Prometheus + Grafana
- Metrics: `http://localhost:9090/api/metrics`
- Grafana dashboard is auto‑provisioned from `observability/grafana/dashboards/mrcp.json`.

## Runtime ASR Model Switch
Send:

```
POST /api/asr/model
{
  "model": "your_model",
  "language": "en-US"
}
```

Per‑call override via MRCP headers:
- `X-ASR-Model: your_model`
- `X-Transcription-Model: your_model`
- `Speech-Language: en-US`
