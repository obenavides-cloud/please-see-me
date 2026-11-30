# Workflow Wan 2.2 para 24 GB VRAM

## Workflow seleccionado y compatibilidad

Workflow oficial: [Wan2.2 TI2V 5B de Comfy-Org](https://github.com/Comfy-Org/workflow_templates/blob/main/templates/video_wan2_2_5B_ti2v.json), documentado en el [tutorial de Wan2.2](https://docs.comfy.org/tutorials/video/wan/wan2_2). El workflow usa generación I2V real. Studio construye el prompt API y comprueba la disponibilidad de los modelos y nodos mediante `object_info`; no requiere subir ni exportar un JSON de workflow.

Modelos que Studio espera ver en ComfyUI, ya instalados en el almacenamiento persistente:

- `wan2.2_ti2v_5B_fp16.safetensors` mediante `UNETLoader`.
- `umt5_xxl_fp8_e4m3fn_scaled.safetensors` mediante `CLIPLoader` con tipo `wan`.
- `wan2.2_vae.safetensors` mediante `VAELoader`.

Si un peso o nodo no aparece, la producción se detiene con un error. No hay un paso automático de descarga: se preservan los archivos existentes en `/workspace/psm-models`.

## Ajustes por escena

| Nodo | Ajuste |
| --- | --- |
| `Wan22ImageToVideoLatent` | uploaded reference image, 832×480, 121 frames, batch size 1 |
| `ModelSamplingSD3` | shift 8 |
| `KSampler` | 20 steps, CFG 5, `uni_pc`, `simple`, denoise 1 |
| `CreateVideo` | 24 fps |
| `SaveVideo` | ComfyUI `auto` format/codec, which selects MP4 for this workflow |

La misma imagen y la descripción opcional del personaje se usan en cada escena. Los prompts varían según el momento de la letra y un arco visual de ocho partes. Esto favorece la continuidad, pero no garantiza una identidad idéntica entre clips generados por separado.

Las escenas se validan como MP4 de 832×480. Después, FFmpeg las escala y rellena a 1920×1080, añade la canción, quema subtítulos karaoke bilingües e incluye pistas SRT en inglés y español. Las frases se distribuyen uniformemente sobre la duración completa de la canción y el resaltado de palabras se distribuye dentro de cada frase. La sincronización se basa en la duración, no en transcripción vocal ni alineación fonética.

El tiempo de GPU configurado por escena es una estimación, no una garantía medida. La producción se rechaza si el cálculo, incluido el margen de apagado, supera el presupuesto restante. El límite absoluto de gasto de US$6 se aplica usando los costes acumulados de las sesiones.
