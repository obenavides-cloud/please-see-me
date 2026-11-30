import json
import os
import pathlib
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request


MODEL_LINKS = {
    "wan2.2_ti2v_5B_fp16.safetensors": ("diffusion_models", "unet"),
    "umt5_xxl_fp8_e4m3fn_scaled.safetensors": ("text_encoders", "clip"),
    "wan2.2_vae.safetensors": ("vae",),
}


def fail(message):
    print(json.dumps({"ready": False, "error": message}), flush=True)
    raise SystemExit(1)

def comfy_has_models(port):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/object_info", timeout=5) as response:
            nodes = json.load(response)
        requirements = [
            ("UNETLoader", "unet_name", "wan2.2_ti2v_5B_fp16.safetensors"),
            ("CLIPLoader", "clip_name", "umt5_xxl_fp8_e4m3fn_scaled.safetensors"),
            ("VAELoader", "vae_name", "wan2.2_vae.safetensors"),
        ]
        return all(
            filename in nodes.get(node, {}).get("input", {}).get("required", {}).get(input_name, [[]])[0]
            for node, input_name, filename in requirements
        )
    except (OSError, ValueError, urllib.error.URLError, IndexError, TypeError):
        return False


def stop_stale_comfy(comfy_root, port):
    stopped = []
    for proc in pathlib.Path("/proc").iterdir():
        if not proc.name.isdigit() or int(proc.name) == os.getpid():
            continue
        try:
            command = (proc / "cmdline").read_bytes().decode(errors="ignore").replace("\0", " ")
            cwd = (proc / "cwd").resolve()
            if cwd == comfy_root.resolve() and "main.py" in command:
                os.kill(int(proc.name), signal.SIGTERM)
                stopped.append(int(proc.name))
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            continue
    deadline = time.time() + 8
    while stopped and time.time() < deadline:
        if not any(pathlib.Path("/proc", str(pid)).exists() for pid in stopped):
            break
        time.sleep(0.2)
    if any(pathlib.Path("/proc", str(pid)).exists() for pid in stopped):
        fail("The existing ComfyUI process did not stop after model paths were linked")
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/system_stats", timeout=1):
            fail("ComfyUI is still serving from an unverified process after model paths were linked")
    except (OSError, urllib.error.URLError):
        pass


def main():
    model_root = pathlib.Path(os.environ.get("PSM_MODELS_DIR", "/workspace/psm-models"))
    comfy_root = pathlib.Path(os.environ.get("COMFYUI_ROOT", "/opt/comfyui-baked"))
    missing = []

    for filename, folders in MODEL_LINKS.items():
        sources = list(model_root.rglob(filename))
        if not sources:
            missing.append(filename)
            continue
        source = sources[0].resolve()
        for folder in folders:
            target_dir = comfy_root / "models" / folder
            target_dir.mkdir(parents=True, exist_ok=True)
            target = target_dir / filename
            if target.exists() or target.is_symlink():
                if target.resolve() != source:
                    fail(f"Refusing to overwrite existing model path: {target}")
            else:
                target.symlink_to(source)

    if missing:
        fail("Missing persistent model files: " + ", ".join(missing))

    main_file = comfy_root / "main.py"
    if not main_file.is_file():
        fail(f"ComfyUI main.py was not found under {comfy_root}")

    port = int(os.environ.get("COMFYUI_PORT", "8188"))
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/system_stats", timeout=2):
            if comfy_has_models(port):
                print(json.dumps({"ready": True, "started": False, "modelsLinked": True}), flush=True)
                return
    except (OSError, urllib.error.URLError):
        pass
    stop_stale_comfy(comfy_root, port)

    python = os.environ.get("COMFYUI_PYTHON", sys.executable)
    args = json.loads(os.environ.get(
        "COMFYUI_START_ARGS",
        json.dumps(["main.py", "--listen", "0.0.0.0", "--port", str(port)])
    ))
    if not isinstance(args, list) or not args or not all(isinstance(arg, str) for arg in args):
        fail("COMFYUI_START_ARGS must be a JSON array of command arguments")

    log_path = pathlib.Path(os.environ.get("COMFYUI_BOOTSTRAP_LOG", "/workspace/comfyui-bootstrap.log"))
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("ab", buffering=0) as log:
        process = subprocess.Popen(
            [python, *args],
            cwd=comfy_root,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )
    print(json.dumps({
        "ready": True,
        "started": True,
        "pid": process.pid,
        "modelsLinked": True
    }), flush=True)


if __name__ == "__main__":
    main()
