# Please See Me Studio

Panel de producción para crear un videoclip animado a partir de una canción, una imagen de referencia, un concepto narrativo y letras bilingües. El backend prepara un storyboard, reanuda el Pod existente, comprueba los modelos persistentes, genera escenas animadas con Wan 2.2, ensambla el MP4 y solicita el apagado del Pod.

## Ejecutar localmente

Requisitos: Node.js 20.6 o posterior, FFmpeg y ffprobe.

```bash
npm install
install -m 600 .env.example .env
npm run build
npm start
```

Abrir <http://localhost:3000>. `npm start` carga `.env` desde el servidor; el navegador no recibe secretos. Nunca enviar `.env` a GitHub.

Añadir `RUNPOD_API_KEY` y `RUNPOD_POD_ID` directamente en `.env` con el editor local. No pegarlos en el chat, terminal compartida, capturas ni archivos versionados. El ID también se puede copiar desde los detalles del Pod existente en RunPod. La clave API nunca se devuelve desde el backend.

## Configuración

Completar `.env` localmente. Variables leídas por backend/scripts:

| Variable | Necesaria para | Valor inicial / descripción |
| --- | --- | --- |
| `PORT` | Servidor web | `3000` |
| `PUBLIC_BASE_URL` | Monitor externo de apagado | URL alcanzable desde la máquina del monitor |
| `RUNPOD_API_KEY` | Consultar/reanudar/detener RunPod | Secreto privado |
| `RUNPOD_POD_ID` | Controlar el Pod existente | ID del Pod a controlar |
| `RUNPOD_BILLING_APPROVED` | Habilitar inicio pagado | `false`; cambiar a `true` solo con aprobación |
| `RUNPOD_GPU_RATE_USD` | Presupuestar y calcular coste real | Precio/hora confirmado para ese Pod |
| `RUNPOD_MAX_BUDGET_USD` | Tope acumulado de gasto | `6`; el código no permite exceder US$6 |
| `RUNPOD_ESTIMATED_SECONDS_PER_SCENE` | Estimar el render | `300` segundos; ajustar con mediciones reales |
| `RUNPOD_STARTUP_ESTIMATE_SECONDS` | Estimar arranque y carga de modelos | `300` segundos |
| `RUNPOD_AUTO_STOP_TOKEN` | Autorizar al monitor de apagado | Token aleatorio, privado |
| `COMFYUI_URL` | Conectar el backend a ComfyUI | Opcional; si se deja vacío, usa `https://<RUNPOD_POD_ID>-8188.proxy.runpod.net` |
| `COMFYUI_API_KEY` | Autenticar ComfyUI si está protegido | Opcional |
| `COMFY_STARTUP_TIMEOUT_MS` | Esperar a que ComfyUI esté listo | `300000` |
| `COMFY_POLL_INTERVAL_MS` | Consultar el progreso de ComfyUI | `4000` |

Para RunPod, `COMFYUI_URL` usa el proxy HTTPS del puerto 8188 del Pod existente, accesible desde el servidor backend. Al reanudar el Pod, el backend espera que ComfyUI arranque en el contenedor y comprueba su API; no ejecuta comandos Jupyter ni descarga modelos. La comprobación de `object_info` requiere que los tres modelos existentes sean visibles para ComfyUI desde su configuración de rutas de modelos. Si falta un peso o nodo, la producción falla explícitamente y apaga el Pod.

`.env` y `.env.*` están excluidos por `.gitignore`; `.env.example` contiene solo nombres/valores no secretos. Confírmalo con `git check-ignore -v .env`.

## RunPod: consentimiento y presupuesto

- El arranque pagado permanece bloqueado salvo que `RUNPOD_BILLING_APPROVED=true` **y** la petición incluya confirmación explícita. La UI también requiere confirmación.
- Solo reanuda `RUNPOD_POD_ID`; no crea Pods ni modifica sus recursos.
- Antes de reanudar, estima el tiempo por escena configurado, el coste, el presupuesto restante y el margen de apagado. Una sesión activa impide otro inicio.
- El límite acumulado absoluto es US$6, aunque se intente configurar un valor superior. Se registra coste estimado según el precio/hora y el tiempo desde inicio hasta apagado.
- La sesión persiste su fecha límite en `data/runpod-session.json` (ignorado por Git).
- El backend comprueba la fecha límite cada 15 segundos, detiene el Pod al finalizar o fallar una producción y confirma el estado detenido antes de registrar el coste.
- El endpoint `POST /api/runpod/auto-stop` permite un monitor externo autenticado con `X-Auto-Stop-Token`.

### Monitor externo opcional

Para añadir una comprobación periódica desde un scheduler externo, configurar `PUBLIC_BASE_URL` y `RUNPOD_AUTO_STOP_TOKEN`, y programar `scripts/auto-stop.sh` cada minuto:

```cron
* * * * * cd /ruta/please-see-me && ./scripts/auto-stop.sh >> data/auto-stop.log 2>&1
```

El script llama al backend; no puede detener el Pod si el backend y su host están fuera de servicio. El backend activo reserva dos minutos de margen y aplica el mismo límite de presupuesto. Para tolerancia a una caída completa del host, se necesita un monitor externo que llame directamente a RunPod.

No habilitar el inicio pagado ni iniciar recursos hasta comprobar el precio exacto, el monitor y el saldo. No se hacen recargas ni se crean suscripciones.

## Producción desde la interfaz

1. En la interfaz, subir el audio final y una imagen JPEG, PNG o WebP; añadir el concepto, detalles de personaje opcionales y letras en inglés y español, con una frase por línea.
2. Studio calcula la duración y prepara una escena por cada 5,04 segundos. Los prompts recorren un arco visual, usan los momentos de la letra y repiten la misma imagen y descripción para mantener la continuidad del personaje.
3. Revisar el storyboard y el coste estimado. La producción pagada solo empieza con `RUNPOD_BILLING_APPROVED=true` y aprobación explícita en la interfaz.
4. Studio reanuda el Pod configurado, espera la API de ComfyUI, valida los pesos/nodos y envía la secuencia Wan 2.2 TI2V 5B. Cada escena se reintenta hasta tres veces y su estado queda persistido para recuperación tras reiniciar el backend.
5. FFmpeg concatena las escenas, ajusta a 1920×1080, añade el audio y exporta el MP4 con subtítulos bilingües quemados y dos pistas SRT descargables. Cada frase se distribuye uniformemente sobre la duración de la canción y el resaltado karaoke distribuye el tiempo por palabra; no se realiza reconocimiento de voz ni alineación fonética automática.
6. Después de guardar y validar el resultado, Studio solicita detener el Pod y confirma el estado detenido. También hay un watchdog de presupuesto mientras el backend está activo.

La configuración del workflow validado está en [docs/workflow-selection.md](docs/workflow-selection.md). Las pruebas automatizadas simulan RunPod y ComfyUI localmente; no reanudan ni cobran el Pod real.

## Desarrollo y pruebas

```bash
npm run dev
npm test
npm run build
```
