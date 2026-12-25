# Schematic Import — 회로도 그림 · PDF → KiCad 회로도

스캔 · 사진 · 화면 캡처 · PDF 로 된 회로도를 읽어 **편집할 수 있는 KiCad 9 회로도(.kicad_sch)** 로 바꾼다.
그림 판독은 **Claude Code CLI** 가 하고, KiCad 라이브러리에 없는 부품은 **심볼을 만들어** 프로젝트에 넣는다.
만든 회로도는 KiCad 로 **넷리스트 대조 · ERC** 까지 검사하고, 원본과 나란히 놓고 확인 · 수정한다.

- 웹 화면: <https://samcho93.github.io/webSchematicImport/> (또는 로컬 `http://127.0.0.1:8772/`)
- KiCad · Claude CLI 는 **내 PC 에서** 돌기 때문에, 웹 화면을 쓰기 전에 PC 에서 로컬 서버를 먼저 켠다.
- 회로도 생성 엔진(`engine/`)은 [Circuit Agent](https://github.com/samcho93/webCircuitAgent) 의 것 그대로이고, 결과 형식(`circuit-agent/circuit.json`)도 같다 — 변환한 프로젝트를 Circuit Agent · PCB Agent · Assembly Studio Agent 에서 이어서 쓸 수 있다.

```
그림 · PDF ──(브라우저: PDF → 그림, 전체 보기 + 확대 조각, PDF 글자 추출)──▶ <프로젝트>/source/
   │
   ▼  claude -p (프로젝트 폴더에서 실행, cli.js 로 심볼 검색 · build · render)
circuit-agent/circuit.json   부품 · 핀 · 넷 · 새 심볼 정의(symbols)
   │
   ├─ server/symgen.js : symbols → Imported.kicad_sym (+ sym-lib-table 등록)
   ├─ engine/schgen.js : circuit.json → .kicad_sch (기능 그룹 배치 · 배선 · 전원 심볼)
   └─ kicad-cli        : 넷리스트(= circuit.json 인지 대조) · ERC · SVG · PDF
   ▼
<프로젝트>.kicad_pro / .kicad_sch / Imported.kicad_sym   +   import-notes.json (읽기 어려웠던 부분)
```

## 준비

| 필요한 것 | 비고 |
|---|---|
| Node.js 18+ | 서버 (npm 패키지 설치 필요 없음) |
| KiCad 9 | `kicad-cli` 와 기본 심볼 라이브러리. KiCad 8 도 대부분 동작 |
| Claude Code CLI | `npm i -g @anthropic-ai/claude-code` 후 `claude` 로 한 번 로그인 |
| (선택) ImageMagick | 명령줄 변환(`convert.bat`)에서 큰 그림을 확대 조각으로 나눌 때만 씀 |

## 실행

`start.bat` 을 두 번 누르면 서버가 켜지고 브라우저가 `http://127.0.0.1:8772/` 로 열린다.

```bash
git clone https://github.com/samcho93/webSchematicImport
cd webSchematicImport
node server/index.js            # --port 9000 · --no-open
```

| 환경 변수 | 설명 |
|---|---|
| `SCH_IMPORT_PORT` | 포트 (기본 8772) |
| `SCH_IMPORT_WORKSPACE` | 프로젝트를 두는 폴더 (기본 `workspace/`) |
| `SCH_IMPORT_ORIGINS` | 서버를 쓸 수 있는 웹 주소 추가 (쉼표 구분). 기본: samcho93.github.io, irodmas.com, localhost |
| `KICAD_CLI`, `KICAD_SYMBOL_DIR`, `CLAUDE_CLI` | 기본 위치가 아닌 곳에 설치한 경우 |

## 쓰는 법

1. **프로젝트** — `＋` 로 새 프로젝트 (이름이 KiCad 프로젝트 이름이 된다).
2. **원본 회로도** — 그림 · PDF 를 끌어다 놓거나 붙여넣는다 (여러 파일 · 여러 쪽 가능).
   큰 그림은 전체 보기 1장과 겹치는 확대 조각으로 나뉘고, PDF 에 글자 층이 있으면 부품 번호 · 값을 글자 그대로 뽑아 함께 넘긴다.
3. **변환** — 필요하면 설명을 적고 (예: "U3 은 ESP32-WROOM-32E") **🤖 Claude 로 변환**.
   Claude 가 부품 목록 → 심볼 찾기(없으면 정의) → 넷 추적 → `circuit.json` → 생성 · 검증 → 원본과 비교를 차례로 한다.
4. **확인** — 왼쪽 원본 / 오른쪽 KiCad 회로도 (휠 확대 · 끌어서 이동 · 두 번 눌러 맞춤).
   - **검증**: KiCad 넷리스트 = circuit.json 인지, ERC, 점검(핀 1개짜리 넷 · 연결 없는 부품 · 값이 빈 부품)
   - **확인 필요**: Claude 가 자신 있게 읽지 못한 부분 (흐린 글자, 애매한 교차점 등)
   - **부품 · 넷 · 새 심볼** 표, **circuit.json** 편집기
5. **수정** — 아래 입력창에 말로 ("R7 은 4.7k 가 맞아", "U2 의 5번 핀은 GND 에 연결돼 있어") 또는 circuit.json 을 직접 고쳐 **저장 후 다시 생성**.
6. **KiCad 에서 열기** — 결과는 `workspace/<이름>/` 의 보통 KiCad 프로젝트다.

> 변환 결과는 **초안**이다. KiCad 검증은 "만든 회로도가 circuit.json 과 같은가"를 확인할 뿐, "circuit.json 이 원본 그림과 같은가"는 사람이 봐야 한다. 해상도가 낮거나 선이 빽빽한 도면일수록 값 · 극성 · 교차점을 꼭 확인할 것.

## 확인 필요 표시

검증이나 확인이 필요한 부분은 회로도 위에 **색 영역**(점선 사각형 + 번호)으로 표시된다. KiCad 에서 열어도 그대로 보인다 — 그림 요소라서 넷리스트 · ERC 에는 영향이 없다.

| 색 | 종류 | 내용 |
|---|---|---|
| 주황 | 판독 | Claude 가 읽기 어려웠다고 적은 항목 (`import-notes.json` 의 `uncertain` — `refs` · `nets` 로 위치를 가리킨다) |
| 노랑 | 점검 | `circuit.json` 자동 점검 (핀 1개짜리 넷 · 연결 없는 부품 · 값이 빈 부품) |
| 빨강 | 불일치 | KiCad 넷리스트와 `circuit.json` 이 다른 곳 — 고쳐서 다시 생성해야 없어진다 |

**확인 필요** 탭에서 원본과 비교해 확인한 항목을 고르고(또는 전체 선택) **확인한 항목 일괄 적용**을 누르면 그 표시가 회로도에서 지워진다. 확인 상태는 `circuit-agent/review.json` 에 남아 다시 생성해도 유지되고, **표시 되돌리기**로 되살릴 수 있다. 넓은 넷(GND 등)이나 도면 전체에 대한 항목은 영역 없이 목록에만 나온다.

```
node server/cli.js review workspace/myboard                 # 열린 항목 보기
node server/cli.js review workspace/myboard --confirm-all   # 모두 확인 처리 — 표시 제거
node server/cli.js review workspace/myboard --reset         # 되돌리기
```

## 명령줄

```bash
convert.bat board.pdf                         # 또는 파일을 convert.bat 위에 끌어다 놓기
node server/cli.js convert a.png b.png --name myboard --hint "저항은 전부 0603" --model opus
node server/cli.js build workspace/myboard    # circuit.json 을 고친 뒤 다시 생성 + 검증
node server/cli.js render workspace/myboard   # 결과 PDF
node server/cli.js search "ldo 3.3"           # KiCad 심볼 검색
node server/cli.js symbol "Timer:NE555P"      # 핀 확인
```

`convert` 는 끝나면 요약(JSON)을 출력한다: `ok`, `verify`, `erc`, `customSymbols`, `notes.uncertain` …
명령줄에서는 PDF 를 그림으로 바꾸지 않고 Claude 가 PDF 를 직접 읽는다 — 촘촘한 도면은 웹 화면으로 올리는 쪽이 더 정확하다.

## circuit.json

[Circuit Agent 의 형식](https://github.com/samcho93/webCircuitAgent#circuitjson)에 `symbols` 가 더해진 것이다.

```json
{
  "title": "NE555 + custom module",
  "parts": [
    { "ref": "U1", "symbol": "Timer:NE555P", "value": "NE555P", "group": "Timer" },
    { "ref": "U2", "symbol": "Imported:XY-MOS1", "value": "XY-MOS1", "group": "Driver" }
  ],
  "symbols": {
    "XY-MOS1": { "ref": "U", "description": "MOSFET switch module",
      "pins": [
        { "number": "1", "name": "VIN+", "type": "power_in", "side": "left" },
        { "number": "2", "name": "PWM",  "type": "input",    "side": "left" },
        { "number": "4", "name": "OUT+", "type": "passive",  "side": "right" }
      ] }
  },
  "nets": { "VCC": ["U1.8", "U2.1"], "PWM": ["U1.3", "U2.2"] }
}
```

| 키 | 설명 |
|---|---|
| `symbols.<이름>` | 새 심볼. `parts[].symbol` 에서 `Imported:<이름>` 으로 쓴다 |
| `pins[].number` · `name` | 원본에 적힌 핀 번호 · 이름 |
| `pins[].type` | `input` `output` `bidirectional` `tri_state` `passive` `power_in` `power_out` `open_collector` `no_connect` `unspecified` (없으면 passive) |
| `pins[].side` | `left` `right` `top` `bottom` — 적힌 순서대로 위→아래 / 왼쪽→오른쪽 (없으면 좌우로 나눔) |

새 심볼은 사각형 + 핀 모양으로 `<프로젝트>/Imported.kicad_sym` 에 만들어지고 프로젝트 `sym-lib-table` 에 등록된다. KiCad 심볼 편집기에서 모양을 다듬어도 되지만, 다시 생성하면 `symbols` 정의로 덮어쓴다.

### 큰 회로 — 블록으로 나눠 쓰기

부품이 많은 도면은 `circuit-agent/blocks/01-power.json`, `02-usb.json` … 처럼 기능 블록별 조각(`{ parts, symbols, nets }`)으로 나눠 쓴다. 생성할 때 조각을 `circuit.json` 하나로 합친다.

- 이름이 같은 넷은 한 넷으로 이어진다 — 블록 사이의 연결(GND · +3V3 · 이름 붙은 신호). 이름 없는 넷은 블록 이름을 붙여(`USB_N1`) 회로 전체에서 겹치지 않게 한다.
- 조각이 `circuit.json` 보다 새로울 때만 합친다. 합친 뒤 `circuit.json` 을 직접 고친 내용은 조각을 다시 고치기 전까지 유지된다.
- 나눠 쓰는 이유: Claude CLI 는 한 번의 응답 길이에 한도가 있어(기본 32000 토큰), 큰 회로를 파일 하나로 한 번에 쓰면 응답이 잘려 변환이 멈춘다. 변환기는 이 한도를 64000 으로 올려 띄우고(`CLAUDE_CODE_MAX_OUTPUT_TOKENS`), Claude 에게는 블록 단위로 쓰게 한다.
- 변환이 중간에 멈췄으면 **Claude 로 변환**을 다시 누르면 된다 — 이미 쓴 조각에서 이어 간다. 원본을 새로 올리면 이전 도면의 조각과 `circuit.json` 은 치운다(`circuit.json` 은 `circuit-agent/backups/` 로).

예제: [examples/ne555-custom](examples/ne555-custom/circuit-agent/circuit.json) — `npm run build-example`

## 다른 프로그램에 붙이기 (Assembly Studio Agent 등)

- 결과 폴더가 Circuit Agent 프로젝트와 같은 모양이라 (`circuit-agent/circuit.json` · `layout.json` · `report.json`), 폴더를 그대로 넘기면 된다.
- 서버 없이 쓰려면 `server/pipeline.js` 를 import: `importFiles(dir, files)` → `convertPrompt(dir)` / `systemPrompt(dir, kicad)` 로 Claude 실행 → `buildProject(dir, kicad)`.
- 다른 서버에 끼우려면 `server/index.js` 의 `handle(req, res)` 를 그대로 쓴다 (`/api/*`, `/file/*`).
- HTTP API: `POST /api/project {name}` · `PUT /api/source?project=&name=page-1.png` · `POST /api/convert {project, hint, model}` · `POST /api/chat {project, text}` · `POST /api/build {project, relayout}` · `GET /api/project?name=` · `GET /api/events` (SSE).

## 한계

- 여러 쪽 도면은 한 장의 회로도로 합쳐진다 (계층 시트를 만들지 않음).
- 원본의 그림 배치를 그대로 옮기지 않는다. 연결(넷리스트)을 옮기고 배치 · 배선은 새로 한다.
- 새 심볼은 사각형 모양이다 (트랜지스터 · 릴레이 같은 그림 심볼은 KiCad 라이브러리의 것을 찾아 쓴다).
- PDF → 그림 변환은 브라우저에서 pdf.js(CDN)로 한다 — 인터넷이 없으면 원본 PDF 만 올라가고 Claude 가 직접 읽는다.

## 라이선스

MIT
