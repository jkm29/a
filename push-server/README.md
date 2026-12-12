# 가계부 무료 Web Push 서버

Cloudflare Workers + D1 무료 플랜과 표준 Web Push를 사용한다. Firebase 데이터나
보안 규칙은 변경하지 않는다. 서버에는 금액·메모를 전송하지 않으며 구독 정보와
내역 ID·가계부·내역 종류만 저장한다.

## 운영 상태

가계부 전용 Worker와 D1에 배포되어 있다. 재배포에는 기존 DB ID와
Cloudflare에 저장된 VAPID 키·연결 코드를 그대로 사용한다.
아래 절차는 새 환경에 처음 설치할 때만 적용한다. 기존 VAPID 키를 바꾸면
모든 기기를 다시 구독해야 한다.

## 배포

1. Cloudflare API 토큰을 클라우드 환경 비밀값 `CLOUDFLARE_API_TOKEN`으로 등록한다.
   해당 계정에 Workers Scripts 편집, D1 편집, Account Settings 읽기 권한이 필요하다.
   계정이 여럿이면 `CLOUDFLARE_ACCOUNT_ID`도 설정한다. 토큰은 Git/채팅에 넣지 않는다.
2. 이 폴더에서 `npm ci` 후 `npx wrangler d1 create ledger-push` 실행.
   반환된 database_id를 `wrangler.jsonc`에 반영한다.
3. `npx wrangler d1 migrations apply ledger-push --remote` 실행.
4. `npx web-push generate-vapid-keys --json`으로 키를 생성한다.
   공개키/비밀키는 각각 `npx wrangler secret put VAPID_PUBLIC_KEY`,
   `npx wrangler secret put VAPID_PRIVATE_KEY`로 저장한다.
5. 암호학적으로 안전한 임의 연결 코드를 생성하고 `npx wrangler secret put ACCESS_CODE`로
   저장한다. 이 코드는 가족에게만 전달한다. 프런트 소스나 Git에는 넣지 않는다.
6. `npm run deploy` 실행. `rich/push-config.js`에 Worker HTTPS URL과 VAPID 공개키만 입력한다.
7. 서버 `/connect` 인증 확인 후 정적 앱 변경을 GitHub Pages에 배포한다.
8. 각 기기의 설정에서 동일한 연결 코드를 입력하고 **알림 연결**을 누른다.
   알림 수신을 원하는 기기는 **알림 허용**도 누른다.

Workers 유료 플랜을 선택하지 않는다. 무료 플랜 한도 초과 시 요청이 실패할 수 있다.
D1에는 최대 20기기, 시간당 120개 새 이벤트를 허용한다. 이벤트 ID는 30일 보관한다.
연결 코드를 아는 사람은 알림 그룹에 참여할 수 있다. 개별 사용자 로그인 대신 가족용
공유 코드 방식이며, 유출되면 ACCESS_CODE를 교체하고 모든 기기를 다시 연결한다.
현재 앱 자체에도 사용자 로그인은 없다.

## 동작과 제한

- Safari/iOS 16.4 이상은 **홈 화면에 추가한 앱**에서 알림을 허용한다.
- 같은 기기의 입력은 제외한다. 같은 사람이 다른 기기에서 입력한 내역은 알림을 받는다.
- 수기 입력과 고정 내역 추가는 알리고 수정·삭제는 알리지 않는다.
- **새 버전 앱에서 연결 코드를 등록한 기기**가 저장할 때 서버로 이벤트를 보낸다.
  Firebase 콘솔이나 구버전 앱에서 직접 추가한 내역은 감지하지 않는다.
- Firestore 저장과 푸시 서버 전송은 별개다. 푸시 전송 실패는 가계부 저장을 실패시키지 않는다.
  전송 실패 내역은 해당 기기에 보관하고 온라인 복귀·다음 실행 시 재시도한다.
  저장 직후 기기를 끄거나 앱 데이터를 지우면 알림이 누락될 수 있다.
- 서버가 이벤트를 받은 후에는 매분 cron이 최대 5회 전송을 재시도한다.
  푸시 공급자·기기 절전·집중 모드 등에 따라 지연/누락될 수 있다.
- 이벤트 중복과 동시 실행은 DB 기본키 및 claim으로 막는다. 외부 공급자 전송 후
  DB 기록 전 장애가 나면 알림이 중복될 수 있고, 같은 tag로 묶는다.
- 푸시 잠금 화면에는 금액·메모 없이 가계부와 수입/지출/투자 종류만 표시한다.
- 서비스 워커는 캐시를 만들지 않는다. 기존 가계부 업데이트를 가로막지 않는다.

## 검증

`npm test`로 인증, 공급자 URL 허용 목록, 중복 제거, 자기 기기 제외, 암호화,
만료 구독 정리를 확인한다. `npx wrangler deploy --dry-run`은 Worker 번들 검증이다.
실제 아이폰 수신은 운영 배포 후 두 기기에서 확인해야 한다.
