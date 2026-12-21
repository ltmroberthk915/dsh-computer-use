# Computer Use para DSH en Windows

**5.0.1 Preview** es un proyecto comunitario independiente que ofrece un adelanto de mejoras para Computer Use, integrado en DeepSeek Harness. DSH gestiona los permisos de las aplicaciones, las ventanas y la vista previa en directo. Puede retomar el control, comprobar la última acción y leer texto de la última captura de una ventana autorizada.

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · Español · [Português](README.pt.md) · [العربية](README.ar.md) · [Русский](README.ru.md) · [فارسی](README.fa.md)

Busque `dsh-codex-style-computer-use-5.0.1.tgz` en la sección `v5.0.1` de [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases). Si el archivo está disponible, compruebe su suma SHA-256. Para `dsh-codex-style-computer-use`, compare la versión del catálogo con las etiquetas `next` y `latest` en [npm](https://www.npmjs.com/package/dsh-codex-style-computer-use?activeTab=versions). Pueden diferir.

Para probar la 5.0, use un paquete verificado en un perfil independiente con Windows x64, DSH Desktop `0.3.0-rc.4` y Node.js 22 o posterior. Quite de ese perfil el ajuste `helperPath` del antiguo componente 4.0.5.

## Elegir el modo

- `desktopMode: enhanced` es el modo predeterminado. Active la función Computer Use integrada en DSH en el mismo perfil. Pida al agente que compruebe la conexión con `computer_ctrl {action:"backend"}`.
- El valor predeterminado es `strictBackground: false`. Con `true` se limitan la entrada del sistema y la activación de ventanas a través de DSH. Una aplicación aún puede pasar al primer plano.
- Para reproducir la configuración de las pruebas comparativas de 5.0 al actualizar desde 4.0.6, desactive Computer Use integrado en un perfil aparte. Seleccione explícitamente `desktopMode: standalone` y `strictBackground: true`. Deje `workerExe` vacío y reinicie DSH.

Durante la operación, **Ctrl+Esc** pausa el control, **Ctrl+Alt+R** lo reanuda y **Ctrl+Alt+Q** lo finaliza para ese turno. Si no sabe si se guardaron los cambios, vuelva a leer el registro y compruebe el justificante sin repetir la operación.

[Instalación y migración en inglés](README.md#install-and-migrate) · [Manual 4.0.6](https://github.com/ltmroberthk915/dsh-computer-use/blob/v4.0.6/README.es.md) · [Cambios](CHANGELOG.md) · [Licencia MIT](LICENSE)
