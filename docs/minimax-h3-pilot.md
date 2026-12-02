# MiniMax H3 experimental pilot

Status: planning only; no paid execution or production integration authorized by this document.

Keep Wan 2.2 as default. Add H3 Ref2VA as an opt-in experimental engine only after validating native ComfyUI workflow and checkpoint discovery. Use the current four pilot scene inputs and preserve the original song, discarding generated audio during assembly. Compare identity, motion, narrative coherence, render seconds, peak VRAM, and actual USD for each engine. Start at 480p, 5 seconds per scene, then assess 768p. Use the existing 1080p export pipeline.

## Fail-closed gates
- Verify compute location and applicable H3 license before downloading weights or starting a pod; US, EU, UK and South Korea excluded under community license. Verify output distribution terms separately.
- Confirm host RAM, persistent storage, exact quantized checkpoint compatibility, and available funds. 24 GB VRAM alone is insufficient evidence.
- Retain independent watchdog, explicit cost approval, shutdown verification and cumulative budget; never auto-start on discovery or use paid API fallback.
- Pin workflow and model versions, run offline tests, and validate actual output before enabling engine. Do not infer visual quality from mocks.
- Do not commit private character references or credentials to this public repository.

References: https://design.minimax.io/h3 ; https://huggingface.co/MiniMaxAI/MiniMax-H3 ; https://huggingface.co/Comfy-Org/MiniMax-H3
