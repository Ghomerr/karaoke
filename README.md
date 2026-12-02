# 🎤 Karaoké

Application de bureau (Windows, macOS, Linux) pour écouter un morceau, changer sa tonalité ou son tempo,
enlever la voix ou un instrument, puis exporter le résultat.

![Karaoké : lecteur, tonalité, tempo et pistes séparées](docs/karaoke.webp)

## Télécharger

Dernière version : [Releases GitHub](https://github.com/Ghomerr/karaoke/releases/latest).

| Système | Fichier | Utilisation |
| --- | --- | --- |
| Windows | `Karaoke-x.y.z-windows-portable.zip` | Décompresser, puis double-cliquer sur `Karaoke.exe` (sans installation) |
| Windows | `Karaoke-x.y.z-windows-installation.exe` | Installateur classique (raccourcis, désinstallation) |
| macOS Apple Silicon | `Karaoke-x.y.z-mac-arm64.dmg` | Ouvrir l’image disque, glisser Karaoke dans Applications |
| macOS Intel | `Karaoke-x.y.z-mac-x64.dmg` | Idem |
| Linux | `Karaoke-x.y.z-linux-x86_64.AppImage` | Rendre exécutable (`chmod +x`), puis lancer |

L’application n’est pas signée par un éditeur reconnu, d’où une confirmation au premier lancement :

- **Windows** : « Windows a protégé votre ordinateur » › *Informations complémentaires › Exécuter quand même*.
- **macOS** : après le premier refus, ouvrir *Réglages Système › Confidentialité et sécurité* et cliquer
  sur *Ouvrir quand même* (sur macOS 14 et avant : clic droit sur l’application › *Ouvrir*). Si macOS
  dit l’application « endommagée » : `xattr -dr com.apple.quarantine /Applications/Karaoke.app`.
- **Linux** : l’AppImage a besoin de `libfuse2` (`sudo apt install libfuse2t64` sur Ubuntu 24.04).

### Premier lancement : les composants

Pour rester légère, l’application télécharge ses outils la première fois, depuis leurs sources
officielles, dans le **dossier de votre choix** (fenêtre « 🧩 Composants », qui indique le poids de
chaque élément et la progression) :

| Composant | Poids | Utilité |
| --- | --- | --- |
| FFmpeg | ≈ 20 à 30 Mo | Indispensable pour exporter et séparer les pistes |
| Moteur de séparation (Python, PyTorch, modèles Demucs et BS-RoFormer) | ≈ 1 à 4 Go selon la carte graphique | Facultatif : pour enlever la voix ou un instrument (Windows, Linux, Mac Apple Silicon avec macOS 14 ou plus ; pas disponible sur Mac Intel) |

Ce dossier est mémorisé dans `karaoke-settings.json`, **à côté de l’application** (à côté de
`Karaoke.exe`, de `Karaoke.app` ou de l’AppImage) : on peut déplacer l’application et son dossier de
données ensemble, sur une clé USB par exemple. Pour l’installateur Windows, ou si cet emplacement n’est
pas modifiable (ou s’il s’agit du dossier Applications du Mac), les réglages vont dans le dossier de
l’utilisateur et les données, par défaut, dans `%LOCALAPPDATA%\Karaoke`,
`~/Library/Application Support/Karaoke` ou `~/.local/share/karaoke`. Les composants sont vérifiés
à chaque démarrage, et la fenêtre « 🧩 Composants » reste accessible depuis la barre du haut.

## Fonctionnalités

- **Ouvrir un morceau** : glisser-déposer ou bouton « Choisir un morceau » (MP3, WAV, FLAC, OGG, M4A…).
- **Lecture** : lecture/pause, barre de position, ±10 s, retour au début.
- **Tonalité** : demi-ton par demi-ton, de −12 à +12, en temps réel, avec option « timbre de voix naturel ».
- **Tempo** : de 50 % à 150 % par pas de 5 %, sans changer la tonalité.
- **Séparation des pistes** (intelligence artificielle, sur carte graphique NVIDIA, puce Apple ou processeur) :
  - ⚡ **Rapide** : voix / batterie / basse / autres (≈ 40 s par chanson sur une GTX 1070) ;
  - 💎 **Haute qualité** : voix BS-RoFormer, idéale pour le karaoké (≈ 3 à 5 fois la durée du morceau sur
    une GTX 1070, environ 1 min sur une carte récente) ;
  - chaque piste s’active/se coupe et a son volume ; préréglages « Karaoké », « Tout écouter », « Voix seule » ;
  - les pistes séparées sont gardées en cache : rouvrir un morceau est instantané.
- **Export** MP3 (192 ou 320 kb/s) ou WAV, du mix complet ou d’une piste par fichier, avec tonalité et
  tempo appliqués en qualité maximale.
- **Accessibilité** : gros boutons colorés avec icône et texte, navigation au clavier, annonces pour
  lecteur d’écran, raccourcis (`Espace`, `↑` `↓`, `+` `−`, `←` `→`, `V`, `Ctrl+O`).

## Licence

Karaoké est un logiciel libre sous licence **GPL-3.0-or-later** (voir [LICENSE](LICENSE)) :
il embarque la bibliothèque [Rubber Band](https://breakfastquay.com/rubberband/) (GPL-2.0-or-later),
ce qui impose une licence GPL à l’ensemble. Les autres composants (FFmpeg, Python, PyTorch,
audio-separator, modèles) ne sont pas distribués avec l’application : elle les télécharge chez
l’utilisateur. Détail des composants et de leurs licences : [THIRD_PARTY.md](THIRD_PARTY.md).

## Développement

```bash
npm install
npm start        # lancer l’application (les composants se téléchargent au premier lancement)
npm test         # tests unitaires
npm run test:ui -- "chemin/morceau.mp3" [--fresh] [--separate karaoke|full]   # test complet de l’interface
npm run dist     # construire les paquets du système courant dans dist/
npm run smoke:packaged   # tester l’application construite
```

Les paquets des trois systèmes sont construits et testés par GitHub Actions
(`.github/workflows/desktop.yml`) à chaque push sur `main` ; un tag `vX.Y.Z` publie une version
avec les notes du [CHANGELOG](CHANGELOG.md).

Organisation du code : `src/main` (processus principal, composants téléchargeables, moteur de
séparation, export), `src/renderer` (interface), `src/shared` (moteur audio Rubber Band),
`python` (scripts de séparation), `scripts` (lancement, build, tests).
