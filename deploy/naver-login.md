# 모일곳 네이버 로그인 운영 설정

1. 네이버 개발자 센터에서 웹 앱의 서비스 URL에 모일곳 웹 주소를 등록한다. Callback URL은 현재 Supabase 프로젝트의 `https://<project-ref>.supabase.co/auth/v1/callback`이다. 앱이 개발 중이면 로그인에 사용할 계정을 테스터로 추가한다. [네이버 로그인 개발 가이드](https://developers.naver.com/docs/login/devguide)
2. 기존 Google 로그인에 사용한 Supabase 프로젝트에 OIDC 공급자를 추가한다. 식별자는 `custom:naver`, Issuer는 `https://nid.naver.com`, Scope는 `openid`다. 네이버 앱의 Client ID와 Client Secret을 입력하고 Enabled, PKCE, Email optional을 켠다. Supabase Redirect URLs에는 모일곳 웹 주소 뒤에 `/auth/callback`을 붙인 URL이 허용되어 있어야 한다. [Supabase Custom OAuth/OIDC 설정](https://supabase.com/docs/guides/auth/custom-oauth-providers)
3. Render API와 Vercel 결과 처리 프로젝트에 이번 서버 코드가 모두 배포된 후, 서버 저장소에서 운영 DB를 대상으로 아래 명령을 실행한다. `DATABASE_URL`은 운영 Supabase Session Pooler 주소, `DB_SSL_MODE`는 `require`로 설정한다. 기존 배포에 CA 파일을 사용 중이면 `DB_SSL_CA_FILE`도 동일한 파일을 가리키도록 설정한다.

   ```powershell
   npm.cmd run db:migrate
   ```

   `Applied: 005_naver_auth.sql` 또는 이미 적용된 경우 `"version":"005_naver_auth.sql"`를 확인한다. 이 명령이 SQL을 실행하고 마이그레이션 이력을 함께 기록한다.
4. 클라이언트 배포 후 **내 모임 보기 → 네이버로 계속하기**로 로그인한다. 엄격 방을 만들거나 참여한 뒤 다시 로그인했을 때 같은 방과 닉네임이 표시되는지 확인한다. 기존 Google 계정의 기록도 사용하려면 **내 모임 보기 → 다른 로그인 연결**에서 네이버 계정을 연결한다.
