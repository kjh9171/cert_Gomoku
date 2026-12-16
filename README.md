# GOMOKU PRO — Victory Pass Edition

15×15 오목 게임 + $1.00 Victory Pass(3판 핸디캡 · 황금 수 힌트 · 무제한 무르기)를
Cloudflare Workers Static Assets 위에서 운영하는 서버리스 웹 앱입니다. 결제는 Stripe와 PayPal을 모두 지원합니다.

- **Frontend:** Vanilla HTML/CSS/JS, Canvas 2D, Web Audio API (외부 이미지/오디오 에셋 없음)
- **Backend:** Cloudflare Workers + TypeScript (표준 `fetch` 핸들러)
- **State:** Cloudflare KV (`PASS_KV`, `USED_EVENTS_KV`)
- **Payments:** Stripe Checkout + PayPal Orders v2 ($1.00), 서명 검증 Webhook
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
│       ├── types.ts         # 공통 인터페이스 (BoardState, MoveRequest, MoveResponse, PassRecord, Env ...)
│       ├── jwt.ts           # HS256 JWT 발급/검증 (crypto.subtle)
│       ├── stripe.ts        # Checkout 세션 생성/조회, Webhook 서명 검증
│       ├── paypal.ts        # PayPal Orders v2, 캡처 검증, Webhook 서명 검증
│       ├── gomokuEngine.ts  # 5목 판정, 보드 검증, 일반/핸디캡 AI, 황금 수 계산
│       └── index.ts         # API 라우터, KV 패스 상태, CORS, Stripe/PayPal Webhook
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

`.dev.vars`는 Git에 커밋하지 않습니다( `.gitignore` ). 실제 Stripe/PayPal 키를 로컬에 둘 필요는 없으며,
결제 흐름을 제외한 게임/패스/보안 로직은 더미 값으로 검증할 수 있습니다. PayPal API는
`PAYPAL_API_BASE`로 mock 서버에 연결할 수 있습니다( `scripts/integration-test.mjs` 참고).

### 검증 명령어

```bash
npm run typecheck              # tsc --noEmit
npm test                       # 엔진 + JWT + Stripe/PayPal 서명 단위 테스트
node scripts/integration-test.mjs  # wrangler dev가 실행 중일 때 E2E 검증
npx wrangler deploy --dry-run   # 번들/바인딩/에셋 검증
```

---

## 3. Cloudflare / Stripe / PayPal 설정

### KV 네임스페이스

Cloudflare 계정에 KV 네임스페이스를 만들고 ID를 `wrangler.toml`에 기록합니다.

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
npx wrangler secret put STRIPE_SECRET_KEY     # sk_test_... / sk_live_...
npx wrangler secret put STRIPE_WEBHOOK_SECRET # whsec_...
npx wrangler secret put JWT_SECRET            # 32바이트 이상 랜덤 문자열
npx wrangler secret put PAYPAL_CLIENT_ID
npx wrangler secret put PAYPAL_CLIENT_SECRET
npx wrangler secret put PAYPAL_WEBHOOK_ID      # 선택: PayPal Webhook 사용 시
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

### Stripe Webhook

Stripe Dashboard → Developers → Webhooks:

- Endpoint: `https://<배포-도메인>/api/webhook/stripe`
- Event: `checkout.session.completed`
- Signing secret을 `STRIPE_WEBHOOK_SECRET`에 등록

Checkout 성공 URL은 서버가 요청 출처 기준으로 생성합니다
(`/?session_id={CHECKOUT_SESSION_ID}`).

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
   - 생성된 Webhook ID를 `PAYPAL_WEBHOOK_ID` 시크릿으로 등록

결제 흐름: `/api/paypal/create-order` → PayPal 승인 → `return_url` 복귀
(`?paypal_return=1&token=<orderId>`) → `/api/paypal/capture`에서 금액·통화·상태를 재검증한 뒤 패스 발급.

**요금제 ID(`P-...`)에 대해:** PayPal의 `P-...` ID는 구독(Billing Plan)용입니다. 현재 상품은
"$1 = 3판" 1회 결제이므로 Orders v2를 사용하며 요금제 ID는 사용하지 않습니다.
`wrangler.toml`의 `PAYPAL_PLAN_BASIC_MONTHLY`는 향후 월 구독 상품을 위한 예약 값일 뿐입니다.
정기 구독 모델을 원한다면 Subscriptions API와 패스 갱신 정책을 별도로 설계해야 합니다.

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
| POST | `/api/checkout` | — | $1.00 Stripe Checkout 세션 생성, `{ url, sessionId }` 반환 |
| POST | `/api/webhook/stripe` | Stripe-Signature | 결제 완료 이벤트 검증 후 `PASS_KV`에 3판 지급 |
| POST | `/api/session/exchange` | — | `{ sessionId }` 검증 후 JWT + 잔여 횟수 발급 (Webhook 지연 폴백 포함) |
| POST | `/api/paypal/create-order` | — | $1.00 PayPal 주문 생성, `{ orderId, approveUrl }` 반환 |
| POST | `/api/paypal/capture` | — | `{ orderId }` 캡처·금액 검증 후 JWT + 잔여 횟수 발급 |
| POST | `/api/paypal/webhook` | PayPal 서명 헤더 | PayPal Webhook 검증 및 패스 지급 (멱등) |
| GET | `/api/pass/status` | Bearer JWT | 패스 활성 여부/잔여 횟수 조회 |
| POST | `/api/game/start` | Bearer JWT (선택) | 게임 1판 소비/재개. 패스가 없으면 `passActive: false` |
| POST | `/api/move` | Bearer JWT (선택) | 보드 검증 → AI 응수 → 승리 판정 → (패스 시) 황금 수 반환 |

`/api/move` 요청:

```json
{ "board": [[0, 0, "... 15x15 ..."]], "lastMove": { "row": 7, "col": 7 } }
```

`/api/move` 응답:

```json
{
  "status": "playing",
  "aiMove": { "row": 6, "col": 6 },
  "hintMove": { "row": 7, "col": 8 },
  "winningLine": null,
  "passActive": true,
  "remainingGames": 2
}
```

`status`: `playing | player_win | ai_win | draw`

---

## 5. 보안 설계

- **AI/힌트/패스 판정은 모두 Worker에서 수행.** 프론트엔드는 `board`와 `lastMove`만 전송하며,
  `isPaid` 같은 클라이언트 플래그를 신뢰하지 않습니다.
- **JWT:** HMAC-SHA256 서명, `alg` 검증, `exp`/`iat` 검증. 만료·위조 토큰은 에러 대신
  일반 AI 모드로 폴백(`passActive: false`)합니다.
- **Stripe Webhook:** `Stripe-Signature`의 `t`/`v1`을 **원문 바이트** 기준 HMAC으로 검증하고
  타임스탬프 허용 오차 300초를 적용합니다. `event.id`는 `USED_EVENTS_KV`로 멱등 처리합니다.
- **세션 교환:** Stripe API로 `payment_status === "paid"`, `status === "complete"`,
  `amount_total === 100`, `currency === "usd"`, 상품 metadata를 모두 확인합니다.
  KV에 만료된 패스 기록이 남아 있으면 재지급하지 않습니다.
- **PayPal:** 주문 생성 시 `pp_order:<orderId>` 마커를 KV에 저장하고, 캡처 시
  `COMPLETED`, `USD`, 정확히 `$1.00`인지 검증합니다. 재시도는 `PayPal-Request-Id`와 기존 패스 조회로
  멱등 처리하며, Webhook은 PayPal의 `verify-webhook-signature` API로 검증합니다.
- **보드 검증:** 15×15 크기, 셀 값 `0|1|2`, 흑 = 백 + 1(플레이어 착수 직후), `lastMove` 일치,
  이미 종료된 보드 거부. 점유 좌표에는 AI가 착수하지 않습니다.
- **CORS:** `ALLOWED_ORIGIN`과 Worker 자신의 Origin 외에는 403. 로컬 예외는 요청 host가 로컬일 때만 적용.
- **시크릿 격리:** Stripe/PayPal/JWT 키는 `wrangler secret`으로만 주입하며 프론트엔드 번들에 없습니다.
- **정적 자산:** CSP, `nosniff`, `Referrer-Policy: no-referrer`, `frame-ancestors 'none'` 등
  (`public/_headers`).

### 오목 승리 규칙

- 15×15 프리스타일 오목. 가로/세로/대각선 **5목 이상**이면 승리하며 **장목(6목 이상)도 승리**입니다.
- 흑(플레이어)이 먼저 둡니다.

### 패스 수명 주기

- 결제 1건 = 3판. 패스 유효기간 7일.
- 게임을 시작(첫 수 또는 `/api/game/start`)할 때 1판이 차감됩니다.
- 한 판은 최대 6시간 동안 활성 상태로 유지되어, 3번째 판이 `remainingGames: 0`이 된 뒤에도
  끝까지 플레이할 수 있습니다.
- 3판을 모두 쓰면 `/api/session/exchange`와 `/api/paypal/capture`는 410을 반환하며 재지급하지 않습니다.

---

## 6. 알려진 한계 및 운영 강화 포인트

이 프로젝트는 단일 Worker + KV 구조의 프로덕션 레퍼런스입니다. 아래 항목은 실제 유료 서비스 전에
검토하세요.

1. **KV의 최종 일관성(eventual consistency):** 잔여 횟수 차감은 원자적이지 않습니다. 동시 요청이
   겹치면 1회 이상 차감될 수 있습니다. 엄격한 과금 정합성이 필요하면 D1 트랜잭션 또는
   Durable Object로 패스 상태를 이전하세요.
2. **무상태 보드 검증의 한계:** 보드 모양/돌 개수/차례는 검증하지만, 클라이언트가 그럴듯한 보드를
   조작해 보내는 것까지 막지는 못합니다. 경쟁 모드에서는 서버에 게임 상태를 저장하고
   서버가 생성한 보드만 신뢰해야 합니다.
3. **세션 ID는 bearer 비밀값:** Stripe 성공 URL의 `session_id`를 아는 사람은 토큰으로 교환할 수
   있습니다. `Referrer-Policy: no-referrer`와 짧은 패스 수명으로 완화하며, 필요하면 교환 시
   별도 nonce를 요구하세요.
4. **토큰 저장:** 프론트엔드는 `localStorage`를 사용합니다. XSS 표면을 줄이기 위해 CSP를 적용했지만,
   더 강한 보호가 필요하면 SameSite/httpOnly 쿠키 + CSRF 토큰으로 전환하세요.
5. **Rate limiting:** 포함되어 있지 않습니다. Cloudflare Rate Limiting / WAF를 `/api/*`에 적용하는
   것을 권장합니다.
6. **장목 규칙:** 렌주(Renju)처럼 흑의 장목을 금수로 처리하지 않습니다. 필요하면 `checkWin`과
   보드 검증에 금수 규칙을 추가해야 합니다.
7. **PayPal 수령 지연:** `/api/paypal/capture`는 사용자가 return URL로 돌아와야 패스를 지급합니다.
   Webhook(`PAYPAL_WEBHOOK_ID`)을 설정하면 탭을 닫은 경우도 복구할 수 있습니다. Webhook 미설정 시
   결제 후 브라우저를 닫으면 고객 지원이 필요할 수 있습니다.
8. **PayPal 구독 상품:** 현재는 1회 결제입니다. 제공된 `P-...` 요금제 ID는 구독 플랜이므로 사용하지
   않습니다. 정기 과금을 원하면 Subscriptions API와 패스 갱신 정책을 별도로 구현해야 합니다.

---

## 7. 검증 결과 (로컬)

| 검증 | 결과 |
| --- | --- |
| `tsc --noEmit` | ✅ 0 errors |
| 단위 테스트 (`npm test`) | ✅ 15/15 pass |
| E2E (`scripts/integration-test.mjs`, `wrangler dev` + PayPal mock) | ✅ 19/19 pass |
| 위조/만료 Stripe 서명 | ✅ 400 |
| 패스 없이 `/api/move` | ✅ `hintMove: null`, AI 방어 |
| 패스 토큰으로 `/api/move` | ✅ `hintMove` 반환, AI 방어 회피 |
| 중복 Webhook (Stripe/PayPal) | ✅ 200 + `duplicate: true` |
| PayPal 주문 → 캡처 → 패스 발급 | ✅ mock API로 검증 |
| `wrangler deploy --dry-run` | ✅ KV 2개 + ASSETS 바인딩 확인 |

실제 Stripe/PayPal 결제 리다이렉트는 각 대시보드의 샌드박스 키를 등록한 뒤 수동으로 확인해야 합니다.
