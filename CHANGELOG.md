# Changements

## 1.0.0 — 2026-12-02

Première version publique.

- Lecture d’un morceau (MP3, WAV, FLAC, OGG, M4A…) par glisser-déposer ou sélection.
- Tonalité demi-ton par demi-ton (−12 à +12) et tempo (50 % à 150 %) en temps réel, avec Rubber Band.
- Séparation de la voix et des instruments : rapide (Demucs) ou haute qualité (BS-RoFormer), sur carte
  graphique NVIDIA, puce Apple ou processeur ; pistes gardées en cache.
- Pistes activables une à une avec leur volume, préréglages « Karaoké », « Tout écouter », « Voix seule ».
- Export MP3 (192 / 320 kb/s) ou WAV, du mix ou d’une piste par fichier.
- Composants téléchargés au premier lancement (FFmpeg, moteur de séparation), dans le dossier choisi,
  avec taille et progression ; choix mémorisé à côté de l’application.
- Interface accessible : gros boutons colorés, clavier, lecteur d’écran ; tient dans la fenêtre sans défilement.
- Windows (archive portable ou installateur), macOS (Apple Silicon, Intel), Linux (AppImage).
