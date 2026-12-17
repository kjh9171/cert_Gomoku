# GOMOKU PRO — Victory Pass Edition

15×15 오목 게임 + $1.00 Victory Pass(3판 핸디캡 · 황금 수 힌트 · 무제한 무르기)를
Cloudflare Workers Static Assets 위에서 운영하는 서버리스 웹 앱입니다. 결제는 PayPal Orders v2로 처리합니다.

- **Frontend:** Vanilla HTML/CSS/JS, Canvas 2D, Web Audio API (외부 이미지/오디오 에셋 없음)
- **Backend:** Cloudflare Workers + TypeScript (표준 `fetch` 핸들러)
- **State:** Cloudflare Durable Objects가 게임/패스/플레이어 상태의 단일 권위
  (`GAME_ROOMS`, `PLAYERS`). KV(`PASS_KV`, `USED_EVENTS_KV`)는 PayPal 주문 마커,
  Webhook 멱등성, 레거시 마이그레이션에만 사용.
- **Payments:** PayPal Orders v2 ($1.00), 서명 검증 Webhook
- **Auth:** Web Crypto HMAC-SHA256 JWT (Victory Pass 토큰)

---

## 1. 프로젝트 구조

```text
.
├── package.json
├── tsconfig.json
├── wrangler.toml
├── src/
│   └── worker/
│       ├── types.ts         # 공통 인터페이스 (BoardState, MoveResponse, PassRecord, Env ...)
│       ├── jwt.ts           # HS256 JWT 발급/검증 (crypto.subtle)
│       ├── paypal.ts        # PayPal Orders v2, 캡처 검증, Webhook 서명 검증
│       ├── gomokuEngine.ts  # 5목 판정, 보드 검증, 일반/핸디캡 AI, 황금 수 계산
│       ├── puzzles.ts       # 데일리 퍼즐 카탈로그와 날짜 기반 회전/대칭 변형
│       ├── gameRoom.ts      # Durable Object: 패스/무료 게임 상태, 착수·무르기 직렬화
│       ├── playerRoom.ts    # Durable Object: 익명 플레이어 연승/티어/데일리 완료 프로필
│       └── index.ts         # API 라우터, DO 라우팅, CORS, PayPal Webhook, 레거시 KV 마이그레이션
├── public/
│   ├── index.html
│   ├── style.css
│   ├── app.js              # Canvas 렌더링, Web Audio, API 연동
│   └── _headers            # CSP 등 정적 자산 보안 헤더
├── tests/
│   ├── engine.test.mjs     # 엔진/JWT/Webhook 서명 단위 테스트
│   └── paypal.test.mjs     # PayPal 주문/캡처/웹훅 파싱 테스트
└── scripts/
    ├── setup-kv.mjs        # KV 네임스페이스 생성 + wrangler.toml 패치
    └── integration-test.mjs # wrangler dev + PayPal mock E2E 검증
```

---

## 2. 로컬 실행

```bash
npm install
cp .dev.vars.example .dev.vars   # 로컬 전용 더미 값으로 채우기
npm run dev                     # http://127.0.0.1:8787
```

`.dev.vars`는 Git에 커밋하지 않습니다( `.gitignore` ). 실제 PayPal 키를 로컬에 둘 필요는 없으며,
결제 흐름을 제외한 게임/패스/보안 로직은 더미 값으로 검증할 수 있습니다. PayPal API는
`PAYPAL_API_BASE`로 mock 서버에 연결할 수 있습니다( `scripts/integration-test.mjs` 참고).
`wrangler dev`는 `GAME_ROOMS` Durable Object를 로컬 저장소로 자동 실행하므로 별도 설치는 필요 없습니다.

### 검증 명령어

```bash
npm run typecheck              # tsc --noEmit
npm test                       # 엔진 + JWT + PayPal 서명 단위 테스트
node scripts/integration-test.mjs  # wrangler dev가 실행 중일 때 E2E 검증
npx wrangler deploy --dry-run   # 번들/바인딩/에셋 검증
```

---

## 3. Cloudflare / PayPal 설정

### Durable Object

`GAME_ROOMS`(`GameRoom`)와 `PLAYERS`(`PlayerRoom`) 바인딩은 `wrangler.toml`에 선언되어 있습니다.
`wrangler deploy` 시 `[[migrations]]`의 `v1`/`v2` 태그로 Durable Object 네임스페이스가 생성되며,
별도 수동 설정은 필요 없습니다. 로컬 개발은 `wrangler dev`의 로컬 DO 저장소를 사용합니다.

### KV 네임스페이스

KV는 PayPal 주문 마커, Webhook 멱등성 기록, 그리고 기존 패스/세션 레코드의 1회성 마이그레이션에
사용됩니다. Cloudflare 계정에 KV 네임스페이스를 만들고 ID를 `wrangler.toml`에 기록합니다.

```bash
npx wrangler login
node scripts/setup-kv.mjs
```

`setup-kv.mjs`는 `cert-gomoku-pass-kv`, `cert-gomoku-used-events-kv` 네임스페이스를
생성하거나 기존 것을 재사용한 뒤 `wrangler.toml`의 placeholder ID를 교체합니다.
이미 대시보드에서 만든 ID가 있다면 직접 전달할 수도 있습니다.

```bash
node scripts/setup-kv.mjs --pass-id <32-hex-id> --events-id <32-hex-id>
```

`wrangler dev`는 로컬 KV를 사용하므로 로컬 개발만 할 때는 placeholder로도 동작합니다.
하지만 `wrangler deploy`는 실제 네임스페이스를 요구합니다.

### 시크릿

```bash
npx wrangler secret put JWT_SECRET            # 32바이트 이상 랜덤 문자열
npx wrangler secret put PAYPAL_CLIENT_ID
npx wrangler secret put PAYPAL_CLIENT_SECRET
```

`JWT_SECRET` 예시 생성: `openssl rand -base64 48`

> **주의:** 결제 대시보드의 Secret key를 채팅·이슈·커밋에 붙여넣었다면 이미 노출된 것으로 간주하고
> 대시보드에서 즉시 재발급(rotate)하세요. 이 저장소는 키 값을 포함하지 않습니다.

### CORS 도메인

`ALLOWED_ORIGIN`은 **교차 출처** API 클라이언트를 위한 허용 목록입니다.
같은 출처(Worker 자체 도메인)와 로컬 개발(localhost) 요청은 항상 허용되므로,
별도 설정 없이도 배포된 페이지에서 API를 호출할 수 있습니다.

```toml
[vars]
ALLOWED_ORIGIN = "https://your-custom-domain.example"
```

로컬 개발 시에는 요청 자체가 `localhost`/`127.0.0.1`일 때만 로컬 Origin을 허용합니다.

### PayPal

1. PayPal Developer Dashboard에서 REST API 앱을 만들고 Client ID / Secret을 발급합니다.
2. Worker 시크릿으로 등록합니다.

   ```bash
   npx wrangler secret put PAYPAL_CLIENT_ID
   npx wrangler secret put PAYPAL_CLIENT_SECRET
   ```

3. `wrangler.toml`의 `PAYPAL_ENV`를 설정합니다: `sandbox`(기본) 또는 `live`.

4. (권장) PayPal Webhook을 추가합니다.
   - URL: `https://<배포-도메인>/api/paypal/webhook`
   - Event: `PAYMENT.CAPTURE.COMPLETED`
   - 생성된 Webhook ID를 `wrangler.toml`의 `PAYPAL_WEBHOOK_ID`에 설정

결제 흐름: `/api/paypal/create-order` → PayPal 승인 → `return_url` 복귀
(`?paypal_return=1&token=<orderId>`) → `/api/paypal/capture`에서 금액·통화·상태를 재검증한 뒤 패스 발급.

**요금제 ID(`P-...`)에 대해:** PayPal의 `P-...` ID는 구독(Billing Plan)용입니다. 현재 상품은
"$1 = 3판" 1회 결제이므로 Victory Pass 버튼을 누를 때마다 Orders v2로 새 주문을 생성하며,
요금제 ID는 사용하지 않습니다. 정기 구독 모델을 원한다면 Subscriptions API와 패스 갱신 정책을
별도로 설계해야 합니다.

### 배포

```bash
npm run typecheck
npm test
npm run deploy
```

Workers Builds에서 배포한다면 Worker 이름은 CI가 기대하는 `cert-gomoku`와 일치해야 합니다
(`wrangler.toml`에 반영되어 있음).

#### 빌드 실패: `KV namespace '...' not found`

`wrangler.toml`에 placeholder ID가 남아 있거나, ID가 다른 계정의 네임스페이스를 가리킬 때
발생합니다. `npx wrangler login` 후 `node scripts/setup-kv.mjs`를 실행하고 변경된
`wrangler.toml`을 커밋·푸시한 뒤 다시 배포하세요.

---

## 4. API

| Method | Path | Auth | 설명 |
| --- | --- | --- | --- |
| POST | `/api/paypal/create-order` | — | $1.00 PayPal 주문 생성, `{ orderId, approveUrl }` 반환 |
| POST | `/api/paypal/capture` | — | `{ orderId }` 캡처·금액 검증 후 JWT + 잔여 횟수 발급 |
| POST | `/api/paypal/webhook` | PayPal 서명 헤더 | PayPal Webhook 검증 및 패스 지급 (멱등) |
| GET | `/api/pass/status` | Bearer JWT | 패스 활성 여부/잔여 횟수 조회 |
| POST | `/api/game/start` | Bearer JWT (선택) | DO 게임 세션 시작/재개. `{ "resume": true }`는 소비 없이 재개, `{ "abandon": true }`는 현재 패스 판 포기 |
| POST | `/api/game/undo` | Bearer JWT (선택) | DO 세션 무르기. 무료는 1회, 패스는 무제한 |
| POST | `/api/puzzle/start` | — | 오늘의 퍼즐 시드 게임 생성. `{ gameId, board, ply, undoFloor, puzzleDate, puzzleTitle }` |
| POST | `/api/player/init` | — | 익명 플레이어 생성/복구. `{ playerId?, legacyStreak?, legacyBest? }` → `{ playerId, profile }` |
| POST | `/api/player/state` | — | `{ playerId }` 프로필(연승·최고·데일리 완료·복구 대기) 조회 |
| POST | `/api/player/restore` | Bearer JWT | 패스 보유 시 24시간 내 끊긴 연승 복구 |
| POST | `/api/move` | Bearer JWT (선택) | `gameId` 서버 보드에 1수 적용 → AI 응수 → 승리 판정 → (패스 시) 황금 수 |

모든 모드가 동일한 세션 프로토콜을 사용합니다. 무료 게임은 토큰 없이, 패스 게임은
`Authorization: Bearer <JWT>`와 함께 호출합니다.

`/api/game/start` 응답:

```json
{
  "passActive": false,
  "remainingGames": 0,
  "gameId": "<32-hex game id>",
  "board": [[0, 0, "... 15x15 ..."]],
  "ply": 0
}
```

`/api/move` 요청:

```json
{ "gameId": "<32-hex game id>", "move": { "row": 7, "col": 7 }, "ply": 0 }
```

`ply`는 현재까지 완료된 플레이어 착수 수입니다. Durable Object는 세션의 `ply`와 일치하지 않는
요청을 `409`로 거부하므로 재전송·중복 제출·과거 보드 재생이 차단됩니다.

`/api/move` 응답:

```json
{
  "status": "playing",
  "board": [[0, 0, "... 15x15 ..."]],
  "playerMove": { "row": 7, "col": 7 },
  "aiMove": { "row": 6, "col": 6 },
  "hintMove": { "row": 7, "col": 8 },
  "winningLine": null,
  "passActive": true,
  "remainingGames": 2,
  "ply": 1,
  "undoAvailable": true
}
```

`status`: `playing | player_win | ai_win | draw`

---

## 5. 보안 설계

- **AI/힌트/보드/패스 판정은 모두 서버에서 수행.** 무료·패스 모두 Durable Object 세션을 사용하며,
  클라이언트는 `gameId`, 좌표 1개, `ply`만 보냅니다. 전체 보드나 `isPaid` 같은 플래그는 신뢰하지 않습니다.
- **JWT:** HMAC-SHA256 서명, `alg` 검증, `exp`/`iat` 검증. 만료·위조 토큰은 패스 혜택 없이
  무료 모드로 폴백(`passActive: false`)합니다.
- **PayPal:** 주문 생성 시 `pp_order:<orderId>` 마커를 KV에 저장하고, 캡처 시
  `COMPLETED`, `USD`, 정확히 `$1.00`인지 검증합니다. 재시도는 기존 패스 조회와 DO의 멱등 생성으로
  처리하며, Webhook은 PayPal의 `verify-webhook-signature` API로 검증합니다.
  만료된 패스는 DO에 남아 있어도 재지급하지 않습니다.
- **Durable Object 직렬화:** 패스·게임별 DO가 착수, 무르기, 잔여 횟수 차감을 한 번에 하나씩
  처리합니다. `ply` 불일치(재전송·과거 보드 재생)는 `409`, 점유 좌표는 `400`으로 거부합니다.
- **무료/패스 격리:** 무료 게임은 `free:<gameId>`, 패스 게임은 `pass:<passId>` DO로 분리됩니다.
  패스 게임 ID는 유효한 JWT 없이는 접근할 수 없고, 무료 게임은 패스 혜택을 받지 않습니다.
- **CORS:** `ALLOWED_ORIGIN`과 Worker 자신의 Origin 외에는 403. 로컬 예외는 요청 host가 로컬일 때만 적용.
- **시크릿 격리:** PayPal/JWT 키는 `wrangler secret`으로만 주입하며 프론트엔드 번들에 없습니다.
- **정적 자산:** CSP, `nosniff`, `Referrer-Policy: no-referrer`, `frame-ancestors 'none'` 등
  (`public/_headers`).

### 오목 승리 규칙

- 15×15 프리스타일 오목. 가로/세로/대각선 **5목 이상**이면 승리하며 **장목(6목 이상)도 승리**입니다.
- 흑(플레이어)이 먼저 둡니다.

### 패스 수명 주기

- 결제 1건 = 3판. 패스 유효기간 7일.
- 게임을 시작(첫 수 또는 `/api/game/start`)할 때 패스 DO가 원자적으로 1판을 차감하고
  `gameId`를 발급합니다. 동시 요청이 겹쳐도 Durable Object가 순차 처리합니다.
- 새로고침·재방문 시 `{ "resume": true }`로 같은 세션을 이어가며 추가 차감이 없습니다.
- 한 판은 최대 6시간 동안 활성 상태로 유지되어, 3번째 판이 `remainingGames: 0`이 된 뒤에도
  끝까지 플레이할 수 있습니다.
- 무르기는 패스 게임에서 무제한, 무료 게임에서 1회 제공됩니다.
- 3판을 모두 쓰면 `/api/paypal/capture`는 410을 반환하며 재지급하지 않습니다.

### 리텐션·수익화 UX

- **연승/티어:** 연승 수에 따라 `입문자 → 중수 → 고수 → 오목왕` 배지가 바뀝니다. 프로필은
  `PlayerRoom` Durable Object에 저장되고, 브라우저에는 익명 `playerId`만 보관됩니다.
  게임 결과는 `GameRoom`이 서버에서 기록하므로 클라이언트가 승리를 위조할 수 없습니다.
- **데일리 퍼즐:** KST 날짜로 고정된 시드 국면을 `?puzzle=1` 탭에서 플레이합니다. 서버가 보드를 생성하고
  `undoFloor` 이하로는 무르기를 허용하지 않습니다. 승리하면 그날의 완료가 서버 프로필에 기록됩니다.
- **공유 카드:** Canvas로 연승 카드를 생성하고 Web Share API → 클립보드 순으로 공유합니다.
  URL의 `?challenge=N`으로 친구에게 도전장을 보냅니다.
- **연승 보호 업셀:** 2연승 이상에서 패배하면 서버에 24시간 유효한 복구 대기 기록이 남고,
  승리 패스를 구매하면 `/api/player/restore`가 연승을 복구합니다.

---

## 6. 알려진 한계 및 운영 강화 포인트

이 프로젝트는 Worker + Durable Object + KV 구조의 프로덕션 레퍼런스입니다. 게임·패스 상태의
동시성과 무료 모드 보드 권위화는 Durable Object로 해결되었습니다. 아래 항목은 실제 유료 서비스 전에
검토하세요.

1. **PayPal 주문 ID는 bearer 비밀값:** 승인 후 return URL의 `token`(주문 ID)을 아는 사람은
   캡처 API로 패스를 받을 수 있습니다. `Referrer-Policy: no-referrer`와 짧은 패스 수명으로 완화하며,
   필요하면 캡처 시 별도 nonce를 요구하세요.
2. **토큰 저장:** 프론트엔드는 `localStorage`를 사용합니다. XSS 표면을 줄이기 위해 CSP를 적용했지만,
   더 강한 보호가 필요하면 SameSite/httpOnly 쿠키 + CSRF 토큰으로 전환하세요.
3. **Rate limiting:** 포함되어 있지 않습니다. Cloudflare Rate Limiting / WAF를 `/api/*`에 적용하는
   것을 권장합니다. 무료 세션 생성도 rate limit 대상입니다.
4. **장목 규칙:** 렌주(Renju)처럼 흑의 장목을 금수로 처리하지 않습니다. 필요하면 `checkWin`과
   보드 검증에 금수 규칙을 추가해야 합니다.
5. **PayPal 수령 지연:** `/api/paypal/capture`는 사용자가 return URL로 돌아와야 패스를 지급합니다.
   Webhook(`PAYPAL_WEBHOOK_ID`)을 설정하면 탭을 닫은 경우도 복구할 수 있습니다. Webhook 미설정 시
   결제 후 브라우저를 닫으면 고객 지원이 필요할 수 있습니다.
6. **PayPal 구독 상품:** 현재는 1회 결제입니다. 제공된 `P-...` 요금제 ID는 구독 플랜이므로 사용하지
   않습니다. 정기 과금을 원하면 Subscriptions API와 패스 갱신 정책을 별도로 구현해야 합니다.
7. **Durable Object 비용/지연:** 모든 수와 패스 상태 변경이 DO를 거치므로 KV 단독 구성보다
   지연과 비용이 높습니다. 트래픽이 커지면 DO 요청 수·duration·storage 요금을 모니터링하세요.
8. **익명 플레이어 ID:** 연승/티어는 서버에 저장되지만, 계정이 아니라 브라우저 `localStorage`의
   128-bit ID로 식별됩니다. 기기를 바꾸면 이어지지 않으므로, 크로스 디바이스를 원하면 로그인 또는
   복구 코드 기반 계정 연결을 추가해야 합니다.

---

## 7. 검증 결과 (로컬)

| 검증 | 결과 |
| --- | --- |
| `tsc --noEmit` | ✅ 0 errors |
| 단위 테스트 (`npm test`) | ✅ 18/18 pass |
| E2E (`scripts/integration-test.mjs`, `wrangler dev` + PayPal mock) | ✅ 11/11 pass |
| 플레이어 프로필 | ✅ `player/init`·`state`·`restore`(패스 필요), 레거시 연승 이관 |
| 무료 게임 세션 | ✅ 서버 보드, 재전송 409, 무르기 1회, 세션 재개 |
| 패스 게임 세션 | ✅ DO 보드, 황금 수 반환, 보드 주입 400, 무제한 무르기 |
| 패스 차감 | `abandon` 시 다음 1판 차감, 재개 시 추가 차감 없음 |
| 데일리 퍼즐 | ✅ 서버 시드 보드, `undoFloor` 이하 무르기 409 |
| 리텐션 UI | ✅ 티어/연승/최고 기록, 공유 카드, 연승 복구 |
| 중복 PayPal Webhook | ✅ 200 + `duplicate: true` |
| 위조 PayPal Webhook 서명 | ✅ 400 |
| PayPal 주문 → 캡처 → 패스 발급 | ✅ mock API로 검증 |
| `wrangler deploy --dry-run` | ✅ DO + KV 2개 + ASSETS 바인딩 확인 |
| 인앱 브라우저 | ✅ 무료/패스 착수, 황금 수, 무르기, 2-Step 터치, 포기 확인 |

실제 PayPal 결제 리다이렉트는 샌드박스 키를 등록한 뒤 수동으로 확인해야 합니다.
