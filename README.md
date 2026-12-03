# 모일곳 서버

Node.js·Express·PostgreSQL로 모임방, 후보 검토, 투표와 결과 API를 제공합니다. 별도 워커가 자동 마감·Excel 결과 메일·보존 기간 정리를 처리합니다. 화면은 [모일곳 클라이언트](https://github.com/josj5435/moilgot-client)에서 실행합니다.

## 로컬 실행

Node.js 24 이상, npm 11 이상, 실행 중인 PostgreSQL이 필요합니다. 기존 모일곳의 로컬 DB를 사용하는 경우 원래 프로젝트 폴더에서 `npm run db:local:start`로 DB를 먼저 켭니다. 새 서버 폴더에서 `npm run setup`으로 `.env`를 준비하고 `DATABASE_URL`에 접속 정보를 넣습니다. 이미 `.env`가 있으면 기존 값을 사용합니다.

```powershell
npm ci
npm run db:migrate
npm run db:check
npm run dev
```

다른 터미널에서 이 저장소의 `npm run dev:worker`를 실행합니다. 기본 API 포트는 `3001`입니다. `/api/health/live`는 API 응답을, `/api/health/ready`는 DB 연결과 스키마를 확인합니다. 이전 모일곳 서버를 같은 포트에서 쓰고 있다면 먼저 종료합니다.

`APP_BASE_URL`에는 사용자가 여는 클라이언트 주소를 설정합니다. Supabase 로그인에는 `SUPABASE_URL`과 `SUPABASE_PUBLISHABLE_KEY`를 설정합니다. 카카오 REST 키와 SMTP 값은 서버 환경에만 둡니다. `npm test`는 PostgreSQL의 별도 테스트 스키마를 사용합니다.

## 빌드와 배포

`npm run build` 후 API는 `npm start`, 마감·메일 워커는 `npm run start:worker`로 실행합니다. Render에서는 [Blueprint 예제](deploy/render.yaml.example)를 `render.yaml`로 복사해 이 저장소를 연결합니다. 예제의 서비스 플랜을 확인하고 환경 그룹에 `APP_BASE_URL`(Vercel 주소), DB 연결, `LOCATION_TOKEN_SECRET`, 로그인, 카카오 검색과 메일 설정을 추가합니다. 운영 DB는 `DB_SSL_MODE=require`로 연결합니다. Supabase PostgreSQL을 사용하는 경우 모일곳은 서버 연결을 사용하므로 업무 테이블을 외부에 노출하지 않도록 Supabase Data API를 끕니다.

Docker 사용 시 [운영 환경 예제](deploy/production.env.example)로 `deploy/production.env`를 준비합니다. API와 워커를 실행하기 전에 운영 DB 백업과 `npm run db:migrate`를 진행합니다. 아래 명령은 기존 DB에 연결할 컨테이너를 시작합니다.

```powershell
docker compose --env-file deploy/production.env -f deploy/compose.yml up -d --build
```
