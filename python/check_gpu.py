"""Reports the Python/PyTorch/CUDA state of the separation engine as JSON."""
import json
import sys
from importlib import metadata

result = {"python": sys.version.split()[0], "cuda": False, "cuda_ok": False, "mps": False, "mps_ok": False}
try:
    import torch

    result["torch"] = torch.__version__
    result["cuda_build"] = torch.version.cuda
    result["cuda"] = bool(torch.cuda.is_available())
    if result["cuda"]:
        result["device_name"] = torch.cuda.get_device_name(0)
        try:
            # Real kernels: a matmul and an STFT (used by the RoFormer models).
            x = torch.randn(512, 512, device="cuda")
            (x @ x).sum().item()
            sig = torch.randn(2, 44100, device="cuda")
            torch.stft(sig, n_fft=2048, hop_length=441, window=torch.hann_window(2048, device="cuda"), return_complex=True)
            torch.cuda.synchronize()
            result["cuda_ok"] = True
        except Exception as exc:  # e.g. "no kernel image is available for execution on the device"
            result["cuda_error"] = str(exc)
    # Apple Silicon (Metal)
    mps = getattr(torch.backends, "mps", None)
    result["mps"] = bool(mps and mps.is_available())
    if result["mps"]:
        result["device_name"] = "Puce Apple (Metal)"
        try:
            x = torch.randn(256, 256, device="mps")
            (x @ x).sum().item()
            result["mps_ok"] = True
        except Exception as exc:
            result["mps_error"] = str(exc)
except Exception as exc:
    result["error"] = f"PyTorch indisponible : {exc}"

try:
    result["audio_separator"] = metadata.version("audio-separator")
except Exception:
    result["audio_separator"] = None

print(json.dumps(result))
