# Agentic Debugger

<img src="docs/assets/agentic-debugger-mascot.png" alt="Пиздюк" width="360">

Короче, это MCP для отладки браузера. Даёшь агенту страницу и говоришь, куда нажать. Он гоняет сценарий в отдельном Chrome, собирает ошибки, сетевые запросы и замеры, а потом может повторить всё после правки. SDK в приложение пихать не надо.

## Как запустить

Нужны Git, Node.js 24, Chrome и один MCP-клиент. Сначала скопируй блок под свою систему, потом в том же терминале запусти команду для своего клиента. Команды подключения одинаковые для Bash и PowerShell. Замеры будут лежать в локальной папке пользователя.

### Linux · Bash

```bash
git clone --depth 1 https://github.com/YAKKUZA13/agentic-debugger.git &&
cd agentic-debugger &&
npm ci &&
npm run build --workspace @yakkuza13/agentic-debugger &&
mcpNode="$(command -v node)" mcpCli="$PWD/packages/server/dist/cli.mjs" mcpStore="${XDG_DATA_HOME:-$HOME/.local/share}/agentic-debugger/store"
```

### Windows · PowerShell

```powershell
git clone --depth 1 https://github.com/YAKKUZA13/agentic-debugger.git
if ($LASTEXITCODE) { throw 'git clone failed' }
Set-Location agentic-debugger -ErrorAction Stop
npm.cmd ci
if ($LASTEXITCODE) { throw 'npm ci failed' }
npm.cmd run build --workspace @yakkuza13/agentic-debugger
if ($LASTEXITCODE) { throw 'MCP build failed' }
$mcpNode = (Get-Command node.exe).Source
$mcpCli = (Resolve-Path 'packages/server/dist/cli.mjs').Path
$mcpStore = Join-Path $env:LOCALAPPDATA 'AgenticDebugger\store'
```

### Codex

```sh
codex mcp add agentic-debugger -- "$mcpNode" "$mcpCli" --offline --store-dir "$mcpStore"
codex mcp list
```

<details>
<summary>OpenCode</summary>

```sh
opencode mcp add --global agentic-debugger -- "$mcpNode" "$mcpCli" --offline --store-dir "$mcpStore"
opencode mcp list
```

Если PowerShell ругается на `opencode.ps1`, зови `opencode.cmd`. [Дока OpenCode по MCP](https://opencode.ai/docs/mcp-servers/#local)

</details>

<details>
<summary>OMP (Oh My Pi)</summary>

Этот блок добавит MCP в пользовательский `mcp.json` дефолтного профиля OMP. Остальные серверы в конфиге сохранятся.

```sh
node -e "
const fs = require('node:fs');
const { join } = require('node:path');
const { homedir } = require('node:os');
const dir = process.env.PI_CODING_AGENT_DIR || join(process.env.PI_CONFIG_DIR || join(homedir(), '.omp'), 'agent');
const file = join(dir, 'mcp.json');
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
config.mcpServers ??= {};
config.mcpServers['agentic-debugger'] = {
  type: 'stdio', command: process.execPath,
  args: [process.argv[1], '--offline', '--store-dir', process.argv[2]],
};
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
" -- "$mcpCli" "$mcpStore"
```

Запусти `omp` и проверь подключение через `/mcp test agentic-debugger`. [Дока OMP по MCP](https://github.com/can1357/oh-my-pi/blob/main/docs/mcp-config.md)

</details>

Для остальных клиентов есть [пример обычного stdio](packages/server/README.md#host-setup).

Если нужен `.tgz`, собери его через `npm pack --workspace @yakkuza13/agentic-debugger`. Пока это dev-сборка `0.3.0-dev.0`. Статус 0.4 лежит [тут](docs/implementation/0.4/LIVE-ACCEPTANCE.md).

## Как оно работает

```mermaid
flowchart TD
    Agent["Агент задаёт шаги и условия успеха"] --> Capture["MCP прогоняет сценарий в отдельном Chrome"]
    Capture --> Before["Прогон до правки · замеры сохранены локально"]
    Before --> Diagnose["Отчёт со ссылками на замеры"]
    Diagnose --> Change["Правка в приложении"]
    Change --> Replay["MCP повторяет тот же сценарий"]
    Before --> Compare["Сравнение до и после"]
    Replay --> Compare
    Compare --> Verify["Проверка заранее заданных критериев"]
    Verify --> Result["PASS · FAIL · INCONCLUSIVE"]
```

Агент ищет причину и предлагает правку. MCP гоняет одни и те же шаги, сохраняет замеры и даёт ссылки на то, что реально увидел. Если данных для вывода мало, проверка может вернуть `inconclusive`. Для проверки готовых прогонов есть skill `regression-verification`, в нём порядок вызовов уже прописан.

## Чо ему дать порулить

Запусти `npm run demo`. Это тестовый каталог на `http://127.0.0.1:4173/`. С `?fixture=network` сервер нарочно тормозит ответ на поиск.

Передай адрес в `debug_connect` и забери `sessionId` через `debug_status`. В `debug_record` передай этот ID и сценарий ниже.

```json
{
  "schemaVersion": 1,
  "name": "catalog-search",
  "startUrl": "http://127.0.0.1:4173/?fixture=network",
  "steps": [
    {"id":"fill","action":"fill","locator":{"css":"#items-query"},"value":"bracket"},
    {"id":"search","action":"click","locator":{"role":"button","name":"Search"}},
    {"id":"results","action":"waitFor","condition":{"kind":"elementCount","locator":{"css":"#items li"},"count":2}}
  ],
  "assertions": [
    {"id":"part","kind":"textVisible","text":"Corner bracket"},
    {"id":"no-errors","kind":"noPageErrors"}
  ]
}
```

Из `debug_status` забери `runId`. `debug_diagnose` соберёт отчёт, `debug_inspect` покажет, на чём он держится. В этом примере можно ещё дёрнуть `debug_query` с `network.slowest` и посмотреть, сколько занял запрос.

Поменял код — прогони тот же сценарий через `debug_replay`. `debug_compare` сравнит прогоны, а `debug_verify` проверит критерии, которые ты задал заранее. В конце закрой Chrome через `debug_close`. Если запустил лишнее, есть `debug_cancel`.

`observed` — это реально увидели. `candidate` — похоже, что вот тут собака зарыта. `inconclusive` — данных не хватило. Для `verified` нужен контролируемый повтор с правкой и замеры, по которым видно её эффект.

## Нахуя тут ещё и скрипты

Когда порядок вызовов уже известен, проще один раз написать его в скрипте. В пакете есть готовые сценарии для горячих мест по CPU, аллокаций, трёх снимков кучи и проверки регрессий. Агент запускает нужный и разбирается с результатом. [Как запустить skill](packages/server/README.md#installed-workflows)

## Если чо-то не взлетело

- `agentic-debugger doctor` покажет, видит ли сервер Chrome и Perfetto и может ли писать в хранилище. Из репы та же команда — `node packages/server/dist/cli.mjs doctor`.
- Chrome по умолчанию скрыт. Хочешь видеть, куда агент жмёт, добавь `--headful`. Свой Chrome указывается через `--chrome-path`, Perfetto v59.1 — через `--perfetto-path`. Без Perfetto часть данных из трассы будет недоступна.
- `--offline` отключает скачивание зависимостей. По умолчанию открываются локальные адреса, свой origin можно явно разрешить через `--allow-origin`. Страница обращается за ресурсами как в обычном Chrome. Гоняй сценарии там, где можно без последствий нажимать кнопки.
- Сырые трассы лежат в `--store-dir`. Сохранённое можно смотреть через `--read-only --offline`. Обычный `debug_export` убирает сырую трассу и введённые значения. Для сырой выгрузки нужны `--allow-raw` и `includeRaw: true`. Перед шарингом всё равно загляни в выгрузку.
- `--source-map-dir` включает разбор локальных source map. `--experimental-webmcp` включает экспериментальные чтения из приложения с рекордером.

## Если полез в код

`npm test` гоняет тесты. `npm run verify:mcp -- --handshake-only` проверяет, что пакет нормально подключается по stdio. Для полной проверки укажи `AGENTIC_DEBUGGER_CHROME` и `AGENTIC_DEBUGGER_PERFETTO`. Можно проверить конкретный архив через `AGENTIC_DEBUGGER_ARCHIVE`. Для прогона отдельного SDK есть `npm run verify:consumer`.

Про отдельный SDK и старый Snapshot v1 есть [дока по рекордеру](docs/browser-recorder.md).
