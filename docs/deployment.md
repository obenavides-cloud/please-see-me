# Production hosting

The website/backend and the shutdown watchdog are separate Node services. Run them on different hosts (not just different ports or containers on one machine), place both behind HTTPS, and configure process supervision/restarts at the hosting layer. Production starts fail closed unless the watchdog's authenticated health check succeeds and its hostname differs from `PUBLIC_BASE_URL`.

## Application service

1. Deploy this repository with Node.js 20.6+, FFmpeg, and ffprobe. Mount a persistent writable volume and set `DATA_DIR` to its mount path. Keep the same volume across app deployments/restarts; it contains the song/reference uploads, scene/final videos, generated subtitles, production state, active session, and accumulated cost records.
2. Provide `RUNPOD_API_KEY` through the host's secret manager. Grant only the Pod permissions needed to inspect, resume, stop, and execute commands in the configured Pod. Never put the key in browser code or a versioned file.
3. Configure `RUNPOD_POD_ID`, `RUNPOD_GPU_RATE_USD`, `RUNPOD_MAX_BUDGET_USD`, `PUBLIC_BASE_URL`, `RUNPOD_WATCHDOG_URL`, and `RUNPOD_WATCHDOG_TOKEN`. Set `RUNPOD_BILLING_APPROVED=true` only when paid starts are explicitly authorized. The default configurable cumulative limit is US$10.
4. Configure `COMFYUI_URL` as the HTTPS Runpod proxy for port 8188, e.g. `https://<pod-id>-8188.proxy.runpod.net`. Ensure the Pod exposes `8188/http` and that the backend host can reach it. Protect the ComfyUI proxy with Runpod/network access controls appropriate to the deployment.
5. Configure `PSM_MODELS_DIR=/workspace/psm-models` and `COMFYUI_ROOT=/opt/comfyui-baked` for the supplied installation. If its Python or startup arguments differ, set `COMFYUI_PYTHON` and `COMFYUI_START_ARGS` (a JSON string array). The bootstrap command runs only after a budget-approved Pod resume, uses authenticated Runpod REST v2 Pod exec, creates non-destructive links to existing model files, verifies `object_info`, and launches/restarts ComfyUI when needed. It never downloads Wan weights.

## Offline forced lyric alignment

The backend runs WhisperX on CPU before it enables a paid run. The model must already be cached; operational alignment runs with Hugging Face/Transformers offline mode enabled and does not download alignment weights during a production request.

During deployment provisioning, install Python 3.10–3.12 and the pinned dependency, then cache the source-language aligner model while network access is available:

```bash
python3 -m pip install -r requirements-aligner.txt
python3 scripts/cache-lyrics-model.py --language en
```

Set `LYRIC_ALIGNMENT_LANGUAGE=es` and cache the Spanish alignment model instead when the sung source lyrics are Spanish. `WHISPERX_ALIGN_MODEL` may select a model supported by WhisperX. The supplied translation is synchronized to the aligned source-language phrase; translated-word highlights are paced across that phrase and are not represented as phonetic alignment.

If Python, WhisperX, or the cached model is missing, song preparation fails before any Pod start. It never falls back to guessed uniform timestamps.

## Independent watchdog service

Deploy the same repository on a genuinely separate host with `npm run watchdog`. Give this host:

- The same narrowly scoped `RUNPOD_API_KEY` and exact `RUNPOD_POD_ID`, so it can read and stop only the intended Pod.
- The same high-entropy `RUNPOD_WATCHDOG_TOKEN` as the app service.
- A persistent mount for `WATCHDOG_DATA_FILE` (for example, `/var/lib/please-see-me-watchdog/session.json`).
- `RUNPOD_REST_API_URL=https://api.runpod.io/v2`, `WATCHDOG_PORT`, and a supervised/restarting service process.

Set `RUNPOD_WATCHDOG_URL` on the application to the watchdog's HTTPS base URL. Before resuming a Pod, Studio authenticates to the watchdog, checks its Runpod API connectivity and persistence readiness, then registers the deadline and waits for durable acknowledgement. The watchdog stores the schedule independently and directly requests/validates Pod shutdown through Runpod REST v2 if the app host disappears. The application's own timer is only a secondary safeguard.

If the external watchdog is not deployed, has the wrong Pod ID/token, shares the app hostname, cannot reach Runpod, or cannot persist its schedule, paid production is rejected before the Pod is resumed. Do not treat a healthy app-host timer as independent shutdown protection.

## End-user operation and checks

End users use only the web interface: upload, start the four-scene pilot, review/approve it, approve the new full-production estimate, and download the result. They do not use JupyterLab or a terminal. Operators use the host's secret manager, persistent-volume controls, and process supervisor for deployment and recovery.

Run `npm test` and `npm run build` in CI/deployment validation. Tests exercise persistent `DATA_DIR` storage, the ComfyUI proxy, offline alignment through a local mock, cold-start bootstrap, the separate watchdog, and pilot/full approval using local mocked Runpod/ComfyUI services. They do not start or contact the user's real Pod.

Before browser approval, Studio checks live stock, CUDA compatibility, and the original global-volume mount, then selects the compatible GPU with the lowest estimated total rendering cost. The start request refreshes those checks, verifies no duplicate recovery Pod exists, and proceeds only if the approved GPU, data center, stock, CUDA versions, hourly rate, budget, and estimate still match. If they change, the user must refresh and approve again. A live RTX A5000 at US$0.27/hour is preferred only when total estimates tie; pilot starts are capped at US$2.
