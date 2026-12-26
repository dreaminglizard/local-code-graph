# Local Code Graph

[English](README.md) · [설치 및 MCP 설정](docs/clients.md) · [재현 가능한 벤치마크](benchmarks/README.md)

Codex, Antigravity와 터미널에서 함수 정의, 실제 호출 위치, 변경 영향과 관련 테스트를 찾는 로컬 도구입니다. Tree-sitter로 구문을 분석하고 SQLite에 증분 색인을 저장합니다. 그래프 조회에 클라우드 계정이나 API 키가 필요하지 않습니다.

## 1분 예제

Node.js 24 이상과 Git을 준비해 다음 명령을 실행하세요.

```sh
git clone https://github.com/dreaminglizard/local-code-graph.git
cd local-code-graph
npm ci
npm run demo
```

![주문 함수가 별칭 delivery를 거쳐 실제 배송비 함수에 도달하는 과정](docs/checkout.svg)

예제에는 이름이 같은 배송비 함수가 두 개 있습니다. 주문 경로에서는 `shipping.ts`의 `shippingFee`를 `delivery`라는 이름으로 가져옵니다. 데모는 실제 호출 두 곳을 찾고, 배송비 기준을 변경했을 때 어떤 테스트를 다시 실행할지 보여 줍니다.

```sh
node bin/lcg.mjs callees submitOrder --root examples/checkout --depth 2 --strict --compact
node bin/lcg.mjs impact shippingFee --file shipping.ts --root examples/checkout --strict --compact
```

## 토큰 벤치마크

이 저장소의 공개 함수 202개를 같은 이름으로 한 번씩 조회했습니다. Local Code Graph 1.4.7의 도구 입력과 응답에 사용된 토큰은 SpannerCG보다 **78.0% 적었습니다**. 첫 응답에 줄 번호와 함수 본문 전체가 들어간 경우는 Local Code Graph 182건, SpannerCG 172건이었습니다.

[![함수 202개 조회에 사용한 토큰 수. SpannerCG 849,123개, Local Code Graph 186,653개](docs/benchmark.svg)](benchmarks/README.md)

| 측정 항목 | 비교 기준 토큰 수 | Local Code Graph 1.4.7 | 절감률 |
|---|---:|---:|---:|
| 함수 본문 기본 조회 202건 | SpannerCG 0.1.19 · 849,123 | 186,653 | **78.0%** |
| 양쪽이 본문 전체를 반환한 162건 | SpannerCG · 675,362 | 143,508 | 78.8% |
| 파일과 줄 번호 202건 개별 조회 | ripgrep · 3,142 | 2,811 | 10.5% |
| 같은 위치를 최대 16개씩 13회 조회 | ripgrep · 2,575 | 2,411 | 6.4% |

위치 조회에서는 두 도구 모두 202개 위치를 찾았습니다. Local Code Graph가 동명 후보를 더 보여 준 경우는 14건이었습니다. 함수 본문 조회에는 두 도구 모두 로컬 SQLite를 사용했고, 반환하는 주변 문맥의 양은 달랐습니다. 토큰은 입력 인자와 응답 텍스트를 `o200k_base`로 계산했습니다. 초기 설정, 후속 읽기, 모델의 추론과 답변은 제외했습니다.

공개 실험을 재현하려면 `ripgrep`을 설치한 뒤 다음 명령을 실행하세요. 비교용 패키지는 별도 폴더에 설치합니다. 유료 API나 Cloud Spanner 인스턴스를 사용하지 않습니다.

```sh
npm run benchmark:check
npm ci --prefix benchmarks/reference --ignore-scripts
npm run benchmark:bodies -- --check
```

[측정 방법과 결과](benchmarks/README.md) · [공개 함수별 원자료](benchmarks/public-bodies.json) · [위치 조회 결과](benchmarks/public-results.json)

## 설치와 연결

[설치 파일](https://github.com/dreaminglizard/local-code-graph/releases/download/v1.4.7/local-code-graph-1.4.7.tgz)과 [SHA256SUMS](https://github.com/dreaminglizard/local-code-graph/releases/download/v1.4.7/SHA256SUMS)를 내려받으세요. SHA-256을 확인한 뒤 다운로드한 폴더에서 아래 명령을 실행합니다. 이 방식은 npm에서 URL 직접 설치를 차단한 환경에서도 사용할 수 있습니다. 첫 설치에는 npm 의존성을 내려받을 인터넷 연결이 필요합니다.

```sh
npm install -g ./local-code-graph-1.4.7.tgz --ignore-scripts --no-audit --no-fund
lcg doctor
```

- **Codex**에서는 [설정 예시](examples/codex/config.toml)의 경로를 바꿔 `~/.codex/config.toml`에 서버 항목을 추가합니다. 자동 관리 방식과 수동 방식은 한 가지만 사용하세요.
- **Antigravity**에서는 [서버 예시](examples/antigravity/mcp_config.json)를 `~/.gemini/config/mcp_config.json`에 병합합니다. 세 도구를 기본 로딩 방식으로 유지하면 `call_mcp_tool`로 모두 호출할 수 있습니다. [우선 사용 규칙](examples/antigravity/local-code-graph.md)은 원하는 경우에만 `~/.gemini/config/rules/`에 저장하세요.
- **오프라인 전송용** 파일은 소스 폴더에서 `npm ci`와 `npm run pack:offline`으로 만듭니다. 이때 `dist/`에 의존성을 포함한 파일이 생성됩니다. [설치·해제 안내](docs/clients.md)와 [분석기 설정](OPERATIONS.ko.md)을 참고하세요.

## 동작과 원인 파악

1. `graph_explore`에 절대 경로 `root`와 `query`를 보냅니다. 기본 `evidence`는 구현과 줄 번호, 호출 위치, 직접 의존하는 함수의 구현 일부, 두 단계 연결, 미확인 호출과 테스트 후보를 보여 줍니다. 같은 이름이 여러 개인 경우 `file`이나 `파일:줄`로 대상을 고릅니다. 유사도 순위로 고른 후보는 원문에서 확인합니다.
2. 빠진 코드에는 `view="read"`와 `query="파일경로"`, 안내된 `line`, `column`을 사용합니다. `query="함수명"`에 `file`을 함께 주면 그 파일 안의 유일한 선언부터 읽습니다. `line`을 직접 지정할 때는 파일 전체 기준입니다. 읽은 원문은 인덱스 해시와 대조합니다. 줄과 열은 1부터 시작하고 열은 UTF-16 코드 단위입니다. 줄바꿈을 LF로 통일하며 긴 한 줄도 문자 중간에서 끊지 않습니다. `next`가 있으면 이어 읽을 수 있습니다. `end of symbol`이면 선택한 선언의 끝이며 뒤에 다른 코드가 있을 수 있습니다. `end of file`은 파일 범위를 읽었을 때만 표시합니다.
3. 호출 관계를 확인할 때는 `graph_trace`에서 `kind="path"`와 `query`, `to`를 사용합니다. 함수가 정의된 줄과 실제로 호출된 줄을 따로 표시합니다. 동작을 수정하기 전에는 `kind="impact"`로 영향을 확인합니다. 정적 분석에 잡히지 않는 관계는 텍스트 검색과 직접 읽기로 보완하고 테스트를 실행합니다.

기본 구현은 최대 96줄, 원문 약 12,500자까지 먼저 읽습니다. 긴 함수는 중간 생략을 표시하고 끝부분도 따로 보여 줍니다. 주변 호출 위치와 구현 미리보기는 최대 4건씩입니다. 근거 응답은 최대 30,000자로 제한하고 잘린 경우 표시합니다. `read`는 기본 100줄, 한 번에 최대 200줄과 약 16,000자이며 원문 중간부터 이어 읽을 수 있습니다. 이 한도는 개별 도구의 표시 단위입니다. 모델 추론 설정이나 후속 요청 횟수는 변경하지 않습니다.

## 필요한 정보만 요청하기

여러 프로젝트를 오가는 전역 서버는 `lcg mcp`로 실행하고 매 요청에 절대 경로 `root`를 지정합니다. 한 프로젝트만 조회할 때는 `lcg mcp --root "C:\work\shop"`으로 전용 서버를 시작할 수 있습니다. 전용 서버는 시작할 때 경로를 확인하므로 `{"names":["checkout","tax"]}`처럼 이름만 보낼 수 있습니다. 연결마다 독립적으로 동작하며 응답에는 동일한 원문과 진단이 들어갑니다.

전역 MCP에서 프로젝트를 조회할 때는 절대 경로 `root`나 이미 색인한 프로젝트의 `repo` ID가 필요합니다. 둘 다 생략하면 요청을 거절합니다. `graph_status`의 프로젝트 목록 조회만 예외입니다. 하위 폴더를 선택해도 상위의 무시 규칙을 적용합니다. 적용 범위와 예외는 [운영 안내](OPERATIONS.ko.md)를 참고하세요.

| 원하는 정보 | 터미널 | Codex MCP |
|---|---|---|
| 구현과 근거, 관련 호출과 테스트 | `lcg evidence checkout` | `query: "checkout"` |
| 여러 본문과 호출 경로 | `lcg batch checkout pay "submit=>pay"` | `batch: [{query: "checkout"}, {query: "pay"}, {query: "submit", to: "pay"}]` |
| 호출·도착 파일 모두 지정 | `lcg path submit pay --file cart.ts --to-file fees.ts` | `batch: [{query: "submit", file: "cart.ts", to: "pay", toFile: "fees.ts"}]` |
| 지정한 함수 본문과 직접 연결 | `lcg node checkout` | `query: "checkout", view: "focus"` |
| 긴 원문 이어 읽기 | `lcg read src/cart.ts --line 97 --column 1` | `query: "src/cart.ts", view: "read", line: 97, column: 1` |
| 정의 위치 | `lcg where checkout` | `graph_explore`에 `names: ["checkout"]` |
| 여러 정의 위치 | `lcg where checkout submit save` | `names`에 최대 16개. 입력 순서대로 반환 |
| 여러 함수의 줄 번호와 본문 | `lcg batch checkout submit save` | `names: ["checkout", "submit", "save"], view: "focus"` |
| 위치와 원문 | `lcg peek checkout --lines 12` | `query: "checkout", view: "peek", lines: 12` |
| 위치·원문·짧은 호출자 목록 | `lcg explore checkout --compact` | `query: "checkout", view: "brief"` |
| 상세 관계와 테스트 | `lcg explore checkout` | `query: "checkout", view: "explore"` |
| 각 행 번호가 있는 기존 상세 표시 | `lcg node checkout` | `query: "checkout", view: "explore", format: "full"` |

정확한 심볼이 하나일 때 `brief`는 `파일:시작행`을 한 번 표시하고 실제 코드와 직접 호출자 이름 최대 두 개를 돌려줍니다. `peek`는 이름을 추측해 소스를 열지 않습니다. 두 모드에서 한 줄 800자, 구간 12,000자, 개별 응답 상한을 넘으면 생략 표시가 붙습니다. 소스를 숨기려면 `lines=0`을 사용하세요. 위치만 필요한 경우 `lcg where checkout --root .`으로 현재 폴더만 조회할 수 있습니다.

## 바로 사용하기

전역 설치 후 PowerShell에서 프로젝트 폴더로 이동하세요. 첫 조회 시 색인이 만들어집니다. 소스 저장소 안에 설정 파일이나 DB를 만들지 않습니다.

```powershell
lcg doctor
lcg overview
lcg explore checkout
lcg callers checkout
lcg callees checkout
lcg path handleRequest calculateTax
lcg impact calculateTax --depth 4
lcg affected
```

현재 프로젝트에서 바로 재현할 수 있는 예시입니다.

```powershell
lcg explore synchronize --file src/indexer.mjs --lines 8
lcg path execute relink --strict
lcg impact synchronize --depth 3 --limit 20
lcg report execute --file src/service.mjs --out "$env:TEMP\lcg-report-example.html"
```

`lcg report`는 새 파일만 만듭니다. 브라우저에서 HTML을 열면 심볼 검색, 호출자와 대상 이동, 로컬 검사기 필터, 3단계 영향 범위, 5단계 테스트 후보를 탐색할 수 있습니다. 화면에 보이는 수치는 생성 시점의 스냅샷입니다. 선택한 심볼은 주소의 `#symbol=`에 저장됩니다. 보고서에 파일명과 개발 구조가 있으므로 공유 범위를 확인하세요.

## Codex 전역 연결을 자동 관리할 때

관리 스크립트를 실행하면 사용자 설정 `~/.codex/config.toml`에 `local_code_graph` MCP 서버와 코드 작업 시 우선 조회 지침을 등록합니다. `AGENTS.md`는 변경하지 않습니다. 새 세션에서 적용됩니다. 기존 대화의 도구 목록은 그대로일 수 있습니다.

| 도구 | 주 용도 |
|---|---|
| `graph_explore` | 첫 탐색, 구현과 호출 근거, 일괄 위치, 정의, 소스 구간, 검색과 개요를 제공합니다. |
| `graph_trace` | 호출자·피호출자, 참조, 최단 호출 경로, 영향 범위, 관련 테스트를 조회합니다. |
| `graph_status` | 프로젝트 목록, 색인 통계, 파싱 경고, 전체 해시 검사를 제공합니다. |

코드 작업을 시작할 때 현재 프로젝트 절대 경로로 그래프를 먼저 조회하고, 동작을 바꾸기 전에 영향 분석을 수행하도록 지시합니다. MCP 서버는 `required=true`로 설정하며 시작 시 실제 연결을 확인합니다. 모델의 모든 셸 명령을 가로채지는 않습니다. 상위 정책, 사용자의 요청, 저장소 규칙과 실행 환경에 따라 실제 호출은 달라질 수 있습니다. 아래 명령은 모델 응답을 생성하지 않고 앱 서버에 직접 도구를 요청합니다.

```powershell
codex mcp get local_code_graph --json
node "$env:APPDATA\npm\node_modules\local-code-graph\scripts\verify-codex.mjs"
```

## 상황별 명령

경로가 없다고 나오면 먼저 응답 상단의 경고를 확인합니다.

- `Possible path`와 `Possible tests`는 여러 구현 중 하나를 거쳐 도달할 수 있는 후보입니다. 확정 경로 수와 별도로 제공합니다.
- `Compiler analysis incomplete`가 나오면 `graph_status`로 같은 루트의 분석 상태를 확인합니다. 용량 한도가 원인이면 허용 범위 안에서 `mode="full"`을 요청하거나 분석 범위를 좁힙니다. 모드는 요청마다 지정합니다.
- `Traversal incomplete`는 탐색 한도에 도달했다는 뜻입니다. `budget`은 방문할 심볼 수, `limit`은 보여 줄 결과 수입니다. 예를 들어 `lcg tests submit --budget 2000 --limit 40`으로 탐색 범위를 넓힐 수 있습니다.

| 작업 | 명령 |
|---|---|
| 소스 없이 구조만 확인 | `lcg explore submit --lines 0 --compact` |
| 동명 함수 구별 | `lcg node submit --file src/cart.ts` 또는 `lcg node src/cart.ts:42` |
| 소스 일부만 표시 | `lcg source src/cart.ts --line 40 --lines 12` |
| 이름과 구현 후보 검색 | `lcg context "결제 요청 처리" --limit 30` |
| 명시적 타입만 검색 | `lcg search Order --kind class` |
| 호출자 두 단계 | `lcg callers submit --depth 2 --limit 40` |
| 호출 이외 참조 포함 | `lcg refs submit` |
| 테스트 후보만 | `lcg tests submit --depth 5` |
| Git 변경 파일 또는 지정 경로 | `lcg affected` 또는 `lcg affected src/cart.ts src/fees.ts` |
| 직접 검사한 경로만 | `lcg path start finish --strict` |
| 이름 기반 추정까지 조사 | `lcg impact submit --guesses` |
| 파싱 오류·미해결 호출 통계 | `lcg status --json` |
| 누락 여부 검사 | `lcg sync --verify` |
| 캐시를 새로 생성 | `lcg index --rebuild` |
| 로컬 프로젝트 선택 | `lcg repos` 후 `lcg overview --repo <ID>` |
| 저장한 색인 비우기 | `lcg forget --root "C:\work\shop"` |

`--file`은 시작 심볼을, `--to-file`은 도착 심볼을 구분합니다. 같은 줄에 여러 선언이 있으면 `파일:줄:열`을 쓰세요. `--strict`는 로컬 검사기가 직접 찾은 연결에 한정합니다. 외부에서 가져온 SCIP 연결은 일반 모드에서 `scip`으로 표시합니다. 일반 모드도 이름만 같은 추정은 제외합니다. `--guesses`와 `--strict`는 함께 쓰지 않습니다. `@숫자` 형식의 심볼 ID는 현재 색인에서만 쓰세요.

## 한 번에 여러 조회

`graph_explore`와 `graph_trace`는 한 요청에 16개까지 처리합니다. 같은 프로젝트와 같은 색인 시점을 사용합니다. 입력 순서대로 결과를 나누고, 개별 실패와 생략을 표시합니다. `graph_trace`의 `kind`는 묶음 전체에 적용됩니다. `kind="affected"`는 기존 `files` 배열을 사용합니다.

```json
{
  "root": "C:\\work\\shop",
  "batch": [
    {"query": "checkout", "file": "src/cart.ts"},
    {"query": "submit", "to": "charge", "toFile": "src/payment.ts"},
    {"query": "src/cart.ts", "view": "read", "line": 80, "lines": 15}
  ]
}
```

묶음의 기본 `focus`는 행 번호를 붙인 본문과 직접 연결을 보여 줍니다. `to`가 있으면 정적 최단 호출 경로와 각 호출 행을 반환합니다. 긴 경로가 반복되면 결과 첫머리에 `F1 = 파일 경로`처럼 대응표가 나옵니다. 선언 경로에서만 사용하는 약칭이며 코드의 실제 내용은 바꾸지 않습니다. `partial` 표시는 해당 항목을 단독으로 다시 요청해 확인합니다. 링크가 정적으로 확인돼도 런타임 분기, 동적 디스패치, 외부 등록 코드까지 증명되지는 않습니다.

## 여러 저장소

등록된 다른 프로젝트는 `--repo`로 개별 조회할 수 있습니다. 서로 호출하는 저장소는 공통 부모 폴더와 분석할 직계 하위 폴더를 명시합니다. 예를 들어 `C:\work\app`에서 `C:\work\billing`의 공개 함수를 사용하는 경우입니다.

```powershell
lcg path placeOrder computeTax --root C:\work --include app --include billing
lcg tests computeTax --root C:\work --include app --include billing
lcg forget --root C:\work --include app --include billing
```

선택한 폴더 조합은 독립 캐시로 관리됩니다. MCP의 `include` 배열도 같은 역할을 합니다. 각 폴더의 무시 규칙을 적용하고, 지정하지 않은 형제 저장소는 탐색하지 않습니다. JS/TS는 로컬 패키지 이름과 진입점, Python은 import 경로 등을 사용합니다. 원격 저장소를 내려받거나 RPC 호출을 자동으로 연결하지 않습니다.

## 1.4.7에서 달라진 점

- Python 파일과 CSS가 한 폴더에 있어도 전체 모듈을 참조하면서 요청을 나누어 처리합니다. 메모리나 시간 한도에 걸리면 더 작은 단위로 재시도합니다.
- 구버전 세션, 빠른 구문 분석, 컴파일러 분석이 서로 다른 색인 파일을 사용합니다. 기존 세션에는 서버를 다시 연결한 뒤 새 버전이 적용됩니다.
- `lcg health`로 최근 30일간의 MCP 호출 건수, 오류, 빈 색인, 동명 후보와 분석기 누락을 확인합니다. 집계는 로컬에만 저장하며 질의, 경로, 소스와 오류 원문은 기록하지 않습니다. MCP 서버 환경에서 `LCG_METRICS=0`으로 설정하면 이후 집계를 끌 수 있습니다.
- Kotlin 컴파일러 파일 보관과 Android 테스트 의존성 설정은 [운영 안내](OPERATIONS.ko.md)를 참고하세요.

## 동작 범위와 보호 장치

- Git·일반 폴더 모두 지원합니다. 기본은 현재 위치에서 상위 Git 루트 또는 프로젝트 표식을 찾으며 `--root`를 주면 그 경로만 사용합니다. 홈, 드라이브 루트, 네트워크 공유 경로 등 광범위하거나 위험한 경로는 거부합니다.
- 지원하는 19개 형식은 TypeScript, TSX, JavaScript·JSX, Python, Java, Kotlin(`.kt`·`.kts`), C#, Go, Rust, C, C++, PHP, Ruby, Swift, Dart, Solidity, Elixir, Vue의 script, CSS입니다. CSS는 선택자 정의를 찾습니다. `.kts`와 Vue는 구문 분석 대상입니다. 형식마다 의미 분석의 범위는 다릅니다.
- 기본 제외 대상에는 `.gitignore`와 `.lcgignore` 패턴, Git 내부 폴더, 중첩 저장소, 심볼릭 링크, `node_modules`, 빌드 결과, 일부 자격증명 파일과 `.d.ts` 선언 파일이 포함됩니다. 원치 않는 경로는 해당 프로젝트 `.lcgignore`에 Git 방식 패턴으로 추가하세요. 기본 제외 목록은 비밀정보 탐지기가 아닙니다.
- `locked_holdouts`, `_archive`, `.runtime`은 탐색하지 않으며 해당 폴더를 직접 루트로 지정할 수 없습니다.
- UTF-8 소스 기준으로 파일당 2 MiB, 전체 50,000개·512 MiB까지 처리합니다. 범위를 넘으면 루트를 좁히세요. 구문 복구·인코딩 문제와 크기 제외 수는 `status`에 표시됩니다. 색인에 없다는 사실만으로 코드나 의존성이 없다고 결론 내리지 마세요.
- `--mode auto`는 언어별 용량과 도구 상태에 맞춰 검사합니다. `--mode full`은 대형 프로젝트용 상한을 적용합니다. `--mode fast`는 구문 기반으로 처리합니다. MCP에서도 `mode`로 지정할 수 있습니다. 상세 한계는 [분석기와 분산 작업 안내](OPERATIONS.ko.md)에 정리했습니다.
- 조회할 때 변경을 확인합니다. 파일이 바뀌면 해당 파일만 구문을 다시 추출합니다. 관계가 달라졌다면 역방향 연결과 단어 색인을 다시 계산할 수 있습니다. 상주 데몬이나 예약 작업은 만들지 않습니다.
- Windows 기본 캐시는 `%LOCALAPPDATA%\LocalCodeGraph\cache`입니다. CLI는 `LCG_HOME`으로 경로를 변경할 수 있습니다. SQLite는 심볼·경로·참조, 파일 해시, 분석 결과와 일부 진단을 저장합니다. 암호화하지 않습니다. 원문 전체는 DB에 저장하지 않으며 필요한 구간을 조회할 때 디스크에서 검증합니다. 언어별 검사 중 허용된 소스를 임시 폴더에 복사하고 종료 시 정리합니다.
- 인덱서와 조회 도구는 자체적으로 네트워크에 연결하지 않습니다. MCP가 반환한 코드와 메타데이터는 Codex가 사용하는 모델의 입력으로 들어갈 수 있습니다. 로컬 엔진 사용료는 0원입니다. 사용 중인 AI 서비스 요금이나 토큰 한도는 별도입니다.

## 설치·복구·제거

Node.js 24 이상과 npm이 필요합니다. 자동 등록 스크립트는 Python 3.11 이상의 표준 라이브러리만 사용합니다. `lcg affected`가 인자 없이 Git 변경을 읽을 때는 Git이 필요합니다. 아래 Windows 설치 스크립트에는 직접 만든 의존성 포함 오프라인 파일이 필요합니다. JDK, Kotlin, Roslyn, Go 보조 프로그램, rust-analyzer와 프로젝트 라이브러리는 별도로 준비합니다.

```powershell
npm ci
npm run pack:offline
.\scripts\install.ps1
lcg doctor
```

자동 등록을 해제할 때는 등록 블록부터 제거하세요. 필수 MCP의 실행 파일만 먼저 지우면 새 세션이 시작되지 않을 수 있습니다. 도구는 자체 관리 표시가 없는 사용자 설정을 덮어쓰지 않습니다. 기존 설정 백업은 `~/.codex/backups/local-code-graph`에 있습니다.

```powershell
python "$env:APPDATA\npm\node_modules\local-code-graph\scripts\codex_config.py" remove
npm uninstall -g local-code-graph --ignore-scripts --offline --no-update-notifier --no-audit --no-fund
```

색인을 지우려면 제거 전에 각 프로젝트에 `lcg forget`을 실행하세요. 제거 명령이 사용자 소스나 별도 색인 폴더를 일괄 삭제하지 않습니다. 새 설치본 등록은 `.\scripts\install.ps1`을 다시 실행하면 됩니다.

## 검증

마지막 명령은 Codex를 설치하고 MCP를 등록했을 때만 사용합니다.

```powershell
npm test
npm run smoke
node scripts/verify-codex.mjs
```

`scripts/bench.mjs`는 비교 실험 전용으로 `rg`와 Python `tiktoken`의 `o200k_base` 인코딩을 사용합니다. `scripts/check-report.mjs`는 로컬 Chrome과 Playwright로 오프라인 화면을 검증합니다. 두 의존성 모두 일반 그래프 조회에는 필요하지 않습니다.


[MIT 라이선스](LICENSE) · [외부 구성 요소와 고지](THIRD_PARTY.md)
