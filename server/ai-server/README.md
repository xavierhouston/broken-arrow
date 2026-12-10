# Nexora AI server

Runs GGUF models with llama.cpp on the GPU and serves them over an OpenAI-compatible API on 127.0.0.1:8680. The IDE does not call it directly: the API server in Docker forwards requests to it (see ../README.md). It has no npm dependencies.

```
npm run supervise    # the AI server under its supervisor, as the start script and the services run it
npm start            # the AI server alone: listen on http://127.0.0.1:8680 and load the default model
npm start -- --no-preload   # load the model on the first request instead
npm test
```

## How it works

```
API server ──HTTP──▶ ai-server (:8680) ──spawns──▶ llama-server (:8678, CUDA)
                       model list, switching,         one model loaded at a time
                     request proxying
```

The server owns a single `llama-server` process. When a request names a different model, it waits for running requests to finish, then restarts llama.cpp with that model.

## Configuration: `nexora.config.json`

| Key | Meaning |
|---|---|
| `port` | Port the API server forwards to (default 8680). |
| `modelsDir` | Folder that is searched for `*.gguf` files. Every model found is listed, and `mmproj-*` files are skipped. |
| `defaultModel` | Model loaded at startup and used when a request does not name one. |
| `models.<id>` | Settings for one model: `file`, `contextSize`, `gpuLayers` (a number or `"auto"`), `cpuMoe`, `nCpuMoe`, `toolCalling`, `maxOutputTokens`, `extraArgs`. |
| `engine.runtimeDir` | Folder holding `llama-server.exe`. When it is `null`, the server looks for `server/ai-server/runtime/`, then LM Studio's newest CUDA backend, then `PATH`. |

Models found on disk but not listed under `models` get `gpuLayers: "auto"`, which lets llama.cpp fit as many layers as free VRAM allows.

Environment overrides: `NEXORA_CONFIG`, `NEXORA_MODELS_DIR`, `NEXORA_DEFAULT_MODEL`, `NEXORA_HOST`, `NEXORA_PORT`, `NEXORA_RUNTIME_DIR`. Set `NEXORA_API_KEY` to require a bearer token, and `NEXORA_VERBOSE=1` to print llama.cpp output.

### Mixture-of-experts models on a small GPU

`qwen4-35b-a3b` is a mixture-of-experts model: 35B parameters in total, but only about 3B are active per token. With `cpuMoe: true`, the attention layers and shared weights go in VRAM, while the expert weights stay in system RAM. That is how a 36 GB model runs on a 4 GB GPU. Generation runs at about 12 tokens/s on a GTX 1050 Ti with an i7-11700.

## API

| Route | |
|---|---|
| `GET /v1/models` | OpenAI model list. Each entry has an extra `nexora` object with context size, tool support, whether it is the default and whether it is loaded. |
| `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/infill` | Proxied to llama.cpp. Loads the requested model first. |
| `GET /health`, `GET /nexora/status`, `GET /nexora/logs?n=100` | Status and recent llama.cpp output. |
| `POST /nexora/load {"model": id}`, `POST /nexora/unload` | Load or free a model ahead of time. After an unload, the next request loads the model again. |
| `GET /nexora/metrics` | CPU, RAM and GPU use (GPU through `nvidia-smi`), request speed from llama.cpp's timings, an hour of history and the watchdog's state. |
| `POST /nexora/shutdown` | Stop llama.cpp and exit. The supervisor uses it to turn the AI server off. |
| `POST /nexora/start {"model"?}`, `/nexora/stop {"reason"?}`, `/nexora/restart {"model"?}` | Start, stop or restart llama.cpp. Start and restart answer at once (202) while the model loads. Stop holds: requests get 503 until a start. |
| `GET`/`POST /nexora/watchdog` | Read or change the watchdog's rules. |

## Watchdog

The watchdog checks the engine every 15 seconds and acts when its performance is bad:

| Problem | Action | Setting (default) |
|---|---|---|
| llama.cpp exited on its own | restart | `restartOnCrash` (true) |
| llama.cpp does not answer its health check | restart | `unresponsiveChecks` (3 checks in a row) |
| A streaming response gets no output | restart | `stallSeconds` (300) |
| Generation is slow: the median tokens/s of requests that ran alone over `slowWindowMinutes` (10), with at least `slowMinRequests` (3) | restart | `minTokensPerSecond` (2) |
| The GPU is too hot (2 checks in a row) | stop; start again once it has cooled to `resumeGpuTempC` (75) | `maxGpuTempC` (90) |

It waits `cooldownMinutes` (5) between two actions. After `maxRestartsPerHour` (3) restarts in an hour it stops trying and leaves the engine to an admin. It leaves alone an engine that an admin stopped. Slow requests that shared the GPU with another request do not count: a busy GPU is slower for everyone, and a restart would not help.

Set defaults in `nexora.config.json` under `"watchdog"`. Changes made in the admin console are saved in `nexora.state.json` (or `NEXORA_STATE_FILE`) and take precedence over the config. Set a number to `null` to turn that rule off.

The watchdog controls the llama.cpp engine, not the AI server process itself. The supervisor looks after the process.

## Supervisor

`src/supervisor.mjs` runs the AI server as its child process. `server\start-ai-server.cmd` and the services in `deploy/` start the supervisor, not the AI server directly. The supervisor:

- starts the AI server, and starts it again 5 s after it crashes. After 5 crashes in 10 minutes it stops trying until an admin turns it on.
- turns the AI server on and off when an admin asks in the admin console (**Model server**). The API server, in Docker, cannot start a process on this machine, so it asks the supervisor.
- turns it off by asking it to shut down (`POST /nexora/shutdown`), so it stops llama.cpp too, and kills the AI server and llama.cpp only if they have not stopped after 30 s.
- remembers that an admin turned it off, in `nexora.supervisor.json` (or `NEXORA_SUPERVISOR_STATE_FILE`), so it stays off after a restart of the supervisor or the machine.
- keeps the AI server's last 500 lines of output, which the admin console shows while the AI server is not answering.

It listens on 127.0.0.1:8681 (`NEXORA_SUPERVISOR_PORT`, or `supervisorPort` in `nexora.config.json`), on the same host as the AI server. Arguments are passed on to the AI server, e.g. `node src/supervisor.mjs --no-preload`. With `NEXORA_API_KEY` set, it asks for the same key.

| Route | |
|---|---|
| `GET /status?lines=100` | `state` (`on`, `starting`, `restarting`, `stopping`, `off`, `failed`, `external`), whether the AI server answers, its process id, start time, last exit, who turned it off and why, and its recent output. |
| `POST /start {"by"?}`, `/stop {"by"?, "reason"?}`, `/restart {"by"?}` | Turn the AI server on or off, or restart it. Each answers with the status once done. Start refuses (409) while an AI server that the supervisor did not start is answering on its port. |

If an AI server started some other way (its own window, or an older service that runs `src/main.mjs`) is already running, the supervisor reports it as `external` and does not start a second one. Stop that one, then turn the AI server on from the admin console.
