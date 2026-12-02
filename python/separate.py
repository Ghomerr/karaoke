"""Stem separation for the Karaoke app (uses the `audio-separator` package).

Two quality levels:
- "fast": one pass of Demucs htdemucs -> vocals, drums, bass, other
          (+ instrumental = drums + bass + other). About 1 min per song on a
          GTX 1070, a few seconds on recent GPUs.
- "best": BS-RoFormer -> vocals / instrumental (best quality for karaoke),
          then (mode "full") Demucs htdemucs on the instrumental -> drums, bass;
          "other" = instrumental - drums - bass, so the stems always add up
          exactly to the instrumental.

Writes JSON lines on stdout: {"event": "stage" | "device" | "done" | "error", ...}.
Progress bars (tqdm) go to stderr and are parsed by the app.
"""
import argparse
import json
import logging
import os
import shutil
import sys
import traceback

VOCAL_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
DEMUCS_MODEL = "htdemucs.yaml"
ROFORMER_OVERLAP = 2  # model default is 4: half the passes, same quality in practice
DEMUCS_SHIFTS = 1


def emit(**kw):
    print(json.dumps(kw, ensure_ascii=False), flush=True)


def make_separator(out_dir, models_dir):
    from audio_separator.separator import Separator

    os.makedirs(out_dir, exist_ok=True)
    return Separator(
        output_dir=out_dir,
        model_file_dir=models_dir,
        output_format="FLAC",
        log_level=logging.WARNING,
        mdxc_params={
            "segment_size": 256,
            "override_model_segment_size": False,
            "batch_size": None,
            "overlap": ROFORMER_OVERLAP,
            "pitch_shift": 0,
        },
        demucs_params={"segment_size": "Default", "shifts": DEMUCS_SHIFTS, "overlap": 0.25, "segments_enabled": True},
    )


def find_stem(folder, keyword):
    """Finds the file produced for a stem, e.g. 'input_(Vocals)_model....flac'."""
    key = f"({keyword})".lower()
    for name in sorted(os.listdir(folder)):
        if key in name.lower():
            return os.path.join(folder, name)
    return None


def move(src, dst):
    if not src or not os.path.exists(src):
        raise RuntimeError(f"Piste introuvable après séparation : {os.path.basename(dst)}")
    os.replace(src, dst)


def write_sum(dst, sources, signs):
    """Writes sum(sign * source) to dst atomically (24-bit FLAC)."""
    import numpy as np
    import soundfile as sf

    data = []
    sr = None
    for path in sources:
        d, sr = sf.read(path, dtype="float32", always_2d=True)
        data.append(d)
    n = min(len(d) for d in data)
    total = np.zeros((n, data[0].shape[1]), dtype=np.float32)
    for d, sign in zip(data, signs):
        total += sign * d[:n]
    tmp = dst + ".part.flac"
    sf.write(tmp, np.clip(total, -1.0, 1.0), sr, format="FLAC", subtype="PCM_24")
    os.replace(tmp, dst)  # atomic: never leave a truncated stem in the cache


def report_device():
    try:
        import torch

        cuda = torch.cuda.is_available()
        mps_backend = getattr(torch.backends, "mps", None)
        mps = bool(not cuda and mps_backend and mps_backend.is_available())
        name = torch.cuda.get_device_name(0) if cuda else ("Puce Apple (Metal)" if mps else None)
        emit(event="device", cuda=cuda, mps=mps, name=name)
    except Exception as exc:
        emit(event="device", cuda=False, name=None, error=str(exc))


def paths(out_dir):
    return {k: os.path.join(out_dir, f"{k}.flac") for k in ("vocals", "instrumental", "drums", "bass", "other")}


def run_fast(input_path, out_dir, models_dir):
    p = paths(out_dir)
    if all(os.path.exists(v) for v in p.values()):
        return
    work = os.path.join(out_dir, "work-fast")
    shutil.rmtree(work, ignore_errors=True)
    emit(event="stage", stage="load-fast-model")
    sep = make_separator(work, models_dir)
    sep.load_model(model_filename=DEMUCS_MODEL)
    emit(event="stage", stage="fast")
    sep.separate(input_path)
    for key, name in (("drums", "Drums"), ("bass", "Bass"), ("other", "Other"), ("vocals", "Vocals")):
        move(find_stem(work, name), p[key])
    shutil.rmtree(work, ignore_errors=True)
    emit(event="stage", stage="finalize")
    write_sum(p["instrumental"], [p["drums"], p["bass"], p["other"]], [1, 1, 1])


def run_best_vocals(input_path, out_dir, models_dir):
    p = paths(out_dir)
    if os.path.exists(p["vocals"]) and os.path.exists(p["instrumental"]):
        return
    work = os.path.join(out_dir, "work-vocals")
    shutil.rmtree(work, ignore_errors=True)
    emit(event="stage", stage="load-vocal-model")
    sep = make_separator(work, models_dir)
    sep.load_model(model_filename=VOCAL_MODEL)
    emit(event="stage", stage="vocals")
    sep.separate(input_path)
    move(find_stem(work, "Instrumental"), p["instrumental"])
    move(find_stem(work, "Vocals"), p["vocals"])
    shutil.rmtree(work, ignore_errors=True)


def run_best_instruments(out_dir, models_dir):
    p = paths(out_dir)
    if all(os.path.exists(p[k]) for k in ("drums", "bass", "other")):
        return
    work = os.path.join(out_dir, "work-instruments")
    shutil.rmtree(work, ignore_errors=True)
    emit(event="stage", stage="load-instrument-model")
    sep = make_separator(work, models_dir)
    sep.load_model(model_filename=DEMUCS_MODEL)
    emit(event="stage", stage="instruments")
    sep.separate(p["instrumental"])
    move(find_stem(work, "Drums"), p["drums"])
    move(find_stem(work, "Bass"), p["bass"])
    shutil.rmtree(work, ignore_errors=True)
    emit(event="stage", stage="finalize")
    write_sum(p["other"], [p["instrumental"], p["drums"], p["bass"]], [1, -1, -1])


def download_models(models_dir):
    tmp = os.path.join(models_dir, "_download-check")
    emit(event="stage", stage="download-fast-model")
    make_separator(tmp, models_dir).load_model(model_filename=DEMUCS_MODEL)
    emit(event="stage", stage="download-vocal-model")
    make_separator(tmp, models_dir).load_model(model_filename=VOCAL_MODEL)
    shutil.rmtree(tmp, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input")
    parser.add_argument("--out")
    parser.add_argument("--models", required=True)
    parser.add_argument("--mode", choices=["karaoke", "full"], default="karaoke")
    parser.add_argument("--quality", choices=["fast", "best"], default="fast")
    parser.add_argument("--download-only", action="store_true")
    args = parser.parse_args()

    try:
        report_device()
        if args.download_only:
            download_models(args.models)
            emit(event="done")
            return 0
        os.makedirs(args.out, exist_ok=True)
        if args.quality == "fast":
            run_fast(args.input, args.out, args.models)
        else:
            run_best_vocals(args.input, args.out, args.models)
            if args.mode == "full":
                run_best_instruments(args.out, args.models)
        emit(event="done")
        return 0
    except Exception as exc:
        emit(event="error", message=str(exc), trace=traceback.format_exc())
        return 1


if __name__ == "__main__":
    sys.exit(main())
