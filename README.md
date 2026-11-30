# Please See Me Studio

Studio turns a song, character image, story concept, and bilingual lyrics into a reviewed animated-video production. The application first renders a four-scene, approximately 20-second pilot. Full-length generation stays blocked until a person reviews the actual pilot and approves its visual quality and the full-production cost estimate.

## Production setup

Deploy the Node backend with [persistent storage, private credentials, the offline lyric aligner, and a separately hosted Runpod watchdog](docs/deployment.md). The application fails closed before any paid Pod start if the aligner or independent watchdog is unavailable.

The backend's `DATA_DIR` must be a persistent writable volume. It stores uploads, pilot/final MP4s, subtitles, production state, and usage records. The user-facing production flow runs entirely in the browser; end users do not need JupyterLab or shell commands.

Runpod ComfyUI access must be reachable from the backend at the Pod's HTTPS port-8188 proxy. On each approved start, Studio uses authenticated Runpod Pod exec to idempotently link the existing files under `/workspace/psm-models`, start or restart ComfyUI if needed, and verify model discovery. It does not download Wan weights.

## Production flow

1. Upload a song (at least 19.8 seconds), one reference image, a story concept, and corresponding English/Spanish lyric lines.
2. Studio aligns the sung source-language words with the cached local WhisperX forced aligner, builds four narratively distinct Wan 2.2 scenes, and shows an estimate.
3. Explicit cost approval starts the existing Pod only after the external watchdog has authenticated against Runpod and durably accepted its shutdown deadline.
4. The pilot chains the final frame of each scene into the next scene, exports a roughly 20-second preview, and requests verified Pod shutdown.
5. Review the real preview for movement, identity continuity, expression, and narrative coherence. Explicit quality approval then prepares the full-length storyboard and reuses the four reviewed pilot scenes.
6. Approve the new full-length estimate to render the remaining scenes, assemble the song, and export a 1920×1080 MP4 with bilingual karaoke subtitles and separate SRT tracks.

English or Spanish source-language words are forced-aligned to the supplied lyrics. The translated subtitle line shares that vocal phrase's timing; individual translated words are paced across the phrase because translated words are not present in the source audio. No visual quality is inferred from mock tests.

## Budget and measured estimates

`RUNPOD_MAX_BUDGET_USD` is a configurable cumulative hard limit; the default is US$10. US$10–15 are possible settings, not spending authorization. The UI requires explicit estimate approval and the server reserves a shutdown margin. An independent watchdog on a different host stops the configured Pod directly through Runpod's REST API when the deadline is reached. If it is unhealthy, unreachable, or not configured on a distinct host, paid starts are blocked.

The first estimate uses the observed initial render baseline of 660 seconds per scene and a configurable startup allowance. After the pilot, scene-time estimates use the measured P90 from completed renders plus a 25% retry reserve. Later startups use measured startup time. The estimate is not a guarantee; the configured budget deadline remains the maximum.

## Offline validation

```bash
npm ci
npm test
npm run build
```

Tests use local mocked Runpod and ComfyUI services, including a simulated cold ComfyUI start, external watchdog shutdown, pilot quality approval, scene reuse, and final export. They do not call or start the real Pod.
