# Computer Use для DSH в Windows

**5.0.1 Preview** — независимый проект сообщества, в котором можно заранее попробовать улучшения встроенной функции Computer Use в DeepSeek Harness. DSH управляет доступом к приложениям, окнами и показом действий в реальном времени. Вы можете перехватить управление, проверить последнее действие и распознать текст на последнем снимке разрешённого окна.

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Español](README.es.md) · [Português](README.pt.md) · [العربية](README.ar.md) · Русский · [فارسی](README.fa.md)

Найдите `dsh-codex-style-computer-use-5.0.1.tgz` в разделе `v5.0.1` на [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases). Если файл доступен, сверьте его контрольную сумму SHA-256. Для `dsh-codex-style-computer-use` сравните версию в каталоге и метки `next` и `latest` в [npm](https://www.npmjs.com/package/dsh-codex-style-computer-use?activeTab=versions). Они могут указывать на разные версии.

Для проверки 5.0 используйте проверенный пакет и отдельный профиль на Windows x64 с DSH Desktop `0.3.0-rc.4` и Node.js 22 или новее. Удалите из тестового профиля параметр `helperPath` старого компонента 4.0.5.

## Выбор режима

- По умолчанию используется `desktopMode: enhanced`. Включите встроенную в DSH функцию Computer Use в том же профиле. Попросите агента проверить подключение через `computer_ctrl {action:"backend"}`.
- По умолчанию задано `strictBackground: false`. Значение `true` ограничивает системный ввод и активацию окон через DSH. Приложение может само выйти на передний план.
- Чтобы при обновлении с 4.0.6 воспроизвести настройки сравнительных испытаний версии 5.0, отключите встроенную функцию Computer Use в отдельном профиле. Явно задайте `desktopMode: standalone` и `strictBackground: true`. Оставьте `workerExe` пустым и перезапустите DSH.

Во время работы **Ctrl+Esc** приостанавливает управление, **Ctrl+Alt+R** возобновляет его, **Ctrl+Alt+Q** завершает управление до следующего запроса. Если результат сохранения неясен, перечитайте запись и проверьте подтверждение. Не отправляйте команду повторно.

[Установка и переход на новую версию на английском](README.md#install-and-migrate) · [Руководство 4.0.6](https://github.com/ltmroberthk915/dsh-computer-use/blob/v4.0.6/README.ru.md) · [Изменения](CHANGELOG.md) · [Лицензия MIT](LICENSE)
