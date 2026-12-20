# Computer Use pour DSH sous Windows

**5.0.0 Preview** est une extension communautaire indépendante qui propose en avant-première des améliorations de Computer Use, intégré à DeepSeek Harness. DSH gère les autorisations, les fenêtres et l’aperçu en direct. Vous pouvez reprendre la main, vérifier la dernière action et lire le texte de la dernière capture d’une fenêtre autorisée.

[English](README.md) · [中文](README.zh.md) · Français · [Deutsch](README.de.md) · [Español](README.es.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [Русский](README.ru.md) · [فارسی](README.fa.md)

Cherchez `dsh-codex-style-computer-use-5.0.0.tgz` sous `v5.0.0` dans [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases). Si le fichier est disponible, vérifiez son empreinte SHA-256. Pour `dsh-codex-style-computer-use`, comparez la version du catalogue avec les étiquettes `next` et `latest` sur [npm](https://www.npmjs.com/package/dsh-codex-style-computer-use?activeTab=versions). Elles peuvent différer.

Pour tester la version 5.0, utilisez une archive vérifiée dans un profil distinct sous Windows x64, avec DSH Desktop `0.3.0-rc.4` et Node.js 22 ou plus récent. Retirez le réglage `helperPath` de l’ancien assistant 4.0.5 dans ce profil.

## Choisir le mode

- `desktopMode: enhanced` est le mode par défaut. Activez la fonction Computer Use intégrée à DSH dans le même profil. Demandez à l’agent de vérifier `computer_ctrl {action:"backend"}`.
- Par défaut, `strictBackground: false`. Avec `true`, DSH limite les entrées système et l’activation des fenêtres. Une application peut toujours passer au premier plan.
- Pour reproduire la configuration des tests comparatifs de 5.0 après une mise à niveau depuis 4.0.6, désactivez Computer Use intégré dans un profil distinct. Choisissez explicitement `desktopMode: standalone` et `strictBackground: true`. Laissez `workerExe` vide et redémarrez DSH.

Pendant le contrôle, **Ctrl+Esc** met en pause, **Ctrl+Alt+R** reprend et **Ctrl+Alt+Q** met fin au contrôle pour ce tour. En cas de doute après un enregistrement, relisez la fiche et vérifiez la confirmation sans renvoyer la commande.

[Installation et migration en anglais](README.md#install-and-migrate) · [Manuel 4.0.6](https://github.com/ltmroberthk915/dsh-computer-use/blob/v4.0.6/README.fr.md) · [Historique](CHANGELOG.md) · [Licence MIT](LICENSE)
