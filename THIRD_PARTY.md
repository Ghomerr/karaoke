# Composants tiers

Karaoké est distribué sous licence **GPL-3.0-or-later** (voir `LICENSE`). Il utilise les composants suivants.

## Embarqués dans l’application

| Composant | Rôle | Licence |
| --- | --- | --- |
| [Electron](https://www.electronjs.org/) (Chromium, Node.js) | Application de bureau | MIT (Chromium : BSD et autres, voir `LICENSES.chromium.html` livré avec l’application) |
| [Rubber Band Library](https://breakfastquay.com/rubberband/) 3.3, compilée en WebAssembly par [rubberband-wasm](https://github.com/Daninet/rubberband-wasm) | Changement de tonalité et de tempo | GPL-2.0-or-later (une licence commerciale existe chez Breakfast Quay) |

## Téléchargés par l’application au premier lancement

Ces composants ne sont pas distribués avec l’application : elle les télécharge depuis leurs sources
officielles, dans le dossier choisi par l’utilisateur.

| Composant | Source | Rôle | Licence |
| --- | --- | --- | --- |
| [FFmpeg](https://ffmpeg.org/) 6.1 | builds de [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static/releases) | Lecture des fichiers, encodage MP3 / WAV | GPL-3.0-or-later (texte copié à côté du binaire : `tools/ffmpeg-LICENSE.txt`) |
| [uv](https://github.com/astral-sh/uv) | GitHub (astral-sh) | Installation de Python et des paquets | MIT ou Apache-2.0 |
| [Python](https://www.python.org/) 3.12 | python-build-standalone, via uv | Exécution de la séparation | PSF-2.0 |
| [PyTorch](https://pytorch.org/) | download.pytorch.org / PyPI | Calcul (carte graphique NVIDIA, puce Apple ou processeur) | BSD-3-Clause |
| [audio-separator](https://github.com/nomadkaraoke/python-audio-separator) 0.49 | PyPI | Exécution des modèles de séparation | MIT |
| librosa, soundfile, NumPy, SciPy, onnxruntime, audioread… | PyPI | Dépendances d’audio-separator | ISC, BSD-3-Clause, BSD, BSD, MIT, MIT |
| Modèle Demucs `htdemucs` (Meta) | téléchargé par audio-separator | Séparation rapide, batterie / basse | MIT |
| Modèle BS-RoFormer `model_bs_roformer_ep_317_sdr_12.9755` (communauté UVR) | téléchargé par audio-separator | Séparation haute qualité de la voix | pas de licence explicite publiée pour les poids : non redistribué par ce projet |

## Outils de développement (non distribués)

| Composant | Rôle | Licence |
| --- | --- | --- |
| [electron-builder](https://www.electron.build/) | Construction des paquets | MIT |
| [Playwright](https://playwright.dev/) (playwright-core) | Tests de l’interface | Apache-2.0 |
| [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) | FFmpeg pour les tests automatiques | GPL-3.0-or-later |
