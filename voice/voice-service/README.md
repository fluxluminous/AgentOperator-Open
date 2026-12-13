# voice-service

Local, free TTS + STT for AgentOperator: mlx-audio 0.6.4 server with Kokoro-82M (TTS) and Parakeet TDT 0.6b v2 (STT), on `http://127.0.0.1:8000`. Loopback only.

## HTTP contract (Contract A)

- `POST /v1/audio/speech` JSON `{"model":"prince-canuma/Kokoro-82M","input":str,"voice":"af_heart","speed":1.0,"lang_code":"a","response_format":"mp3"}` -> audio bytes (wav also supported). Client clamps speed to [0.5, 2.0].
  - Note: mlx-audio 0.6.4 sends `Content-Type: audio/mp3` for mp3 (not `audio/mpeg`). The bytes are standard MPEG layer III, 24 kHz mono. Proxies that care should rewrite the header to `audio/mpeg`.
- `GET /v1/audio/voices?model=prince-canuma/Kokoro-82M` -> `{"data":[{"id":"af_heart","name":"af_heart"},...]}` (54 voices; prefix letter sets lang_code: a US, b UK, ...).
- `POST /v1/audio/transcriptions` multipart `file` (webm/opus, mp4/m4a, ogg, wav), `model=mlx-community/parakeet-tdt-0.6b-v2`, `response_format=json` -> `{"text":"..."}`. Always send `response_format=json` (default is ndjson).
- `GET /v1/models` -> loaded models. Models load lazily, so this is `[]` right after a restart until the first TTS/STT call.

## Files

- `install.sh` - idempotent: uv venv (python 3.11, --seed) at `.venv`, mlx-audio and TTS deps, spacy (binary only), en_core_web_sm 3.8.0, pre-downloads Parakeet (~2.5 GB) and Kokoro into the HF cache. Never installs `spacy-curated-transformers` or plain `phonemizer` (removes them if present).
- Chinese (`z`) and Japanese (`j`) voices need `misaki[zh,ja]` (jieba, pypinyin, cn2an, pyopenjtalk, fugashi, unidic) plus the UniDic data (`python -m unidic download`, ~530 MB); install.sh does both. Without them mlx-audio answers 200 with an empty body (ImportError in the service log). Latin-only text with a z/j voice is spoken through the English pipeline (accent use); the bridge picks the lang_code.
- `run.sh` - runs the server in the foreground (`PATH=/opt/homebrew/bin:$PATH` so ffmpeg is found).
- `smoke.sh` - 20 TTS calls (several US voices incl. `am_michael` at speed 1.0 and 1.5) with per-call timing, one STT round trip (wav) plus a webm/opus round trip, voices count = 54. Exits non-zero on failure. `BASE=` overrides the URL.
- `com.agentoperator.voice.plist` + `install-launchd.sh` - launchd agent (RunAtLoad, KeepAlive, `PATH=/opt/homebrew/bin:/usr/bin:/bin`, `HF_HUB_OFFLINE=1`), logs in `logs/launchd.*.log`.

## Run

```
./install.sh            # once, or after changing deps
./install-launchd.sh    # installs/reloads the agent and waits for it to answer
./smoke.sh
```

Manage the agent:

```
launchctl kickstart -k gui/$(id -u)/com.agentoperator.voice   # restart
launchctl bootout gui/$(id -u)/com.agentoperator.voice        # stop and unload
```

For a foreground debug run, unload the agent first, then `./run.sh`.

Because the agent runs with `HF_HUB_OFFLINE=1`, any new model must be downloaded first (e.g. via `install.sh`).

## Performance (base M1, 16 GB)

- Warm TTS: about 0.5 to 1.1 s per sentence-length call. First call after a restart: about 2.5 s (model load). First call ever after install was about 15 s (pipeline and spacy setup).
- STT of a 4 s clip: about 0.75 s warm, about 2.9 s first call after a restart.
- Resident memory with both models loaded: about 2.6 GB.

## Tailscale (later, do not run yet)

To expose over the tailnet only:

```
/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg --https=8445 http://127.0.0.1:8000
```

Never enable Funnel for this service. Ports 443 and 8443 are already exposed through Funnel and must not be touched.

## Fallback (not needed)

The plan allows a minimal FastAPI wrapper around parakeet-mlx on port 8001 if mlx-audio's transcription route fails. It did not fail on 0.6.4 (verified wav and webm/opus), so no fallback was built.
