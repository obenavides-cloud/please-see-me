# Wan 2.2 TI2V 5B workflow

Studio builds an API-format ComfyUI graph for Wan 2.2 TI2V 5B and validates the graph against the live `object_info` schema before every submission.

## Persistent model bootstrap

Required files are detected under `PSM_MODELS_DIR` (default `/workspace/psm-models`):

- `wan2.2_ti2v_5B_fp16.safetensors` → ComfyUI `diffusion_models` / `unet`.
- `umt5_xxl_fp8_e4m3fn_scaled.safetensors` → `text_encoders` / `clip`.
- `wan2.2_vae.safetensors` → `vae`.

The authenticated Runpod Pod exec bootstrap creates symlinks only when the target names are absent, leaves existing files untouched, verifies model visibility, and starts or restarts ComfyUI when needed. Missing persistent weights stop production with an explicit error; no Wan model download is attempted.

## Validated scene settings

| Node | Setting |
| --- | --- |
| `Wan22ImageToVideoLatent` | Scene reference frame, 832×480, 121 frames, batch size 1 |
| `ModelSamplingSD3` | shift 8 |
| `KSampler` | 20 steps, CFG 5, `uni_pc`, `simple`, denoise 1 |
| `CreateVideo` | 24 fps |
| `SaveVideo` | `mp4` |

The four-scene pilot uses distinct narrative beats. Each scene after the first uses the prior scene's final frame as its image reference; full production begins from the approved pilot scenes and continues the frame chain. This improves continuity but cannot guarantee a visually identical character across independently sampled clips. Only human review of the rendered pilot can assess actual movement, identity, expression, and narrative quality.

## Audio, lyrics, and export

WhisperX forced-aligns source-language lyric words on the backend host using an already cached aligner model in offline mode. The bilingual translation uses the same aligned phrase interval; translated words are paced within that interval, not phoneme-aligned. If alignment is unavailable or incomplete, preparation fails before a paid Pod start rather than inventing timing.

FFmpeg assembles the scenes, trims the pilot to the song excerpt (or the full production to the uploaded song duration), scales/pads to 1920×1080, mixes in the original audio, burns karaoke lyrics, and embeds English and Spanish SRT subtitle tracks. The application validates video dimensions, duration, and the final audio stream before reporting export success.

## Cost estimates

The initial estimate uses the observed first successful render baseline of 660 seconds per scene, configurable startup allowance, and a 25% retry reserve. Subsequent estimates use the measured P90 of completed scene durations and measured startup time. The budget is cumulative and configurable through `RUNPOD_MAX_BUDGET_USD`; estimate approval is separate from authorizing the maximum. A separately hosted watchdog must acknowledge the shutdown schedule before any paid Pod start.
