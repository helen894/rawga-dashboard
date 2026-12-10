# vendor/amaranth10

`client.js` 는 **amaranth10-mcp** (비공식 OSS, MIT) v0.16.0 의 `src/client.js` 복사본이다.
출처: https://github.com/nubison/amaranth10-mcp

## 왜 복사해 두는가

MCP 커넥터 설치 경로(`%LOCALAPPDATA%\amaranth10-mcp-local\...`)는 **Windows 작업 스케줄러
프로세스에서는 보이지 않는다.** 클로드 환경에서만 보이기 때문에, 거기서 손으로 돌리면
멀쩡히 되는데 예약작업만 `ERR_MODULE_NOT_FOUND` 로 조용히 죽는다 — 실제로 두 번 그렇게
실패했다(2026-12-09). 저장소는 양쪽에서 다 보이므로 여기에 둔다.

`client.js` 는 node 내장 모듈만 쓴다(외부 의존 0). 그래서 파일 하나 복사로 끝난다.

## 쓰는 곳

- `scripts/a10-approval-plan-ingest.mjs` — vendor 본을 먼저 찾고, 없으면 MCP 설치 경로로 폴백

## 갱신

커넥터를 업데이트하면 이 파일도 같이 갱신할 것. 원본 경로에서 그대로 복사하면 된다.
단, 로컬 패치(법인카드 기능 등)는 `src/read.js`·`src/server.js` 쪽이라 이 파일과 무관하다.

## 자격증명

이 파일의 `loadCredentials()` 가 `~/.config/amaranth10-mcp/credentials.json` 을 직접 읽는다.
**비밀번호는 평문으로 저장된다.** 저장소에 넣지 말 것. 스크립트는 이 값을 만지지 않는다.
