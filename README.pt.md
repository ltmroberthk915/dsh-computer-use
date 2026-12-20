# Computer Use para DSH no Windows

**5.0.0 Preview** é um projeto independente da comunidade que antecipa melhorias para o Computer Use integrado ao DeepSeek Harness. O DSH gerencia permissões de aplicativos, janelas e prévias ao vivo. Você pode reassumir o controle, conferir a última ação e ler o texto da última captura de uma janela autorizada.

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Español](README.es.md) · Português · [العربية](README.ar.md) · [Русский](README.ru.md) · [فارسی](README.fa.md)

Procure `dsh-codex-style-computer-use-5.0.0.tgz` na versão `v5.0.0` em [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases). Se o arquivo estiver disponível, confira o SHA-256. Para `dsh-codex-style-computer-use`, compare a versão oferecida no catálogo com as etiquetas `next` e `latest` no [npm](https://www.npmjs.com/package/dsh-codex-style-computer-use?activeTab=versions). As versões podem ser diferentes.

Para testar a versão 5.0, use um pacote verificado em um perfil separado com Windows x64, DSH Desktop `0.3.0-rc.4` e Node.js 22 ou superior. Remova desse perfil a configuração `helperPath` do antigo componente 4.0.5.

## Escolher o modo

- `desktopMode: enhanced` é o padrão. Ative a função Computer Use integrada ao DSH no mesmo perfil e peça ao agente para verificar a conexão com `computer_ctrl {action:"backend"}`.
- O padrão é `strictBackground: false`. Com `true`, o DSH limita a entrada do sistema e a ativação de janelas. Um aplicativo ainda pode passar para o primeiro plano.
- Para reproduzir a configuração dos testes comparativos da versão 5.0 ao atualizar da 4.0.6, desative o Computer Use integrado em um perfil separado. Selecione explicitamente `desktopMode: standalone` e `strictBackground: true`. Deixe `workerExe` vazio e reinicie o DSH.

Durante a operação, **Ctrl+Esc** pausa o controle, **Ctrl+Alt+R** retoma e **Ctrl+Alt+Q** encerra o controle naquele turno. Em caso de dúvida sobre o salvamento, releia o registro e confira a confirmação sem repetir a operação.

[Instalação e migração em inglês](README.md#install-and-migrate) · [Manual 4.0.6](https://github.com/ltmroberthk915/dsh-computer-use/blob/v4.0.6/README.pt.md) · [Alterações](CHANGELOG.md) · [Licença MIT](LICENSE)
