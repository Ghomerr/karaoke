"""Minimal stand-in for the `diffq` package (macOS / Linux).

audio-separator imports diffq at module level, but only uses it for
*quantized* Demucs models, which this application never loads (htdemucs is
not quantized). The real package has no prebuilt wheels for Python 3.12 on
macOS/Linux and would require a C compiler, so the engine installer skips it
and copies this module instead.
"""

_MESSAGE = "diffq n'est pas disponible : les modèles Demucs quantifiés ne sont pas pris en charge."


class _Unavailable:
    def __init__(self, *args, **kwargs):
        raise RuntimeError(_MESSAGE)


class DiffQuantizer(_Unavailable):
    pass


class UniformQuantizer(_Unavailable):
    pass


def restore_quantized_state(*args, **kwargs):
    raise RuntimeError(_MESSAGE)
