# Gemini 장소 추천 설정

1. [Google AI Studio](https://aistudio.google.com/api-keys)에서 Gemini API 키를 발급한다.
2. Render 대시보드에서 **moilgot-server → Environment → Add Environment Variable**을 열어 이름을 **GEMINI_API_KEY**, 값을 발급받은 키로 설정한다.
3. **Save, rebuild, and deploy**로 반영한다. 카카오맵 장소 확인에 기존 **KAKAO_REST_API_KEY**도 필요하다.
4. 다시 모임방을 열면 대시보드의 **JSON 등록** 옆에서 **AI로 추천받기**를 사용할 수 있다.

로컬 개발에서는 서버 저장소의 .env에 GEMINI_API_KEY를 넣고 API 서버를 재시작한다. 키는 서버 환경변수에만 저장한다.

기본 모델은 [Gemini 3.1 Flash-Lite](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite)다. 한 번에 최대 10개이며, 참여자의 남은 후보 등록 가능 수를 넘길 수 없다. 카카오맵에서 이름과 도로명 또는 지번 주소를 확인해 이미 등록된 장소를 제외한다. 확인된 AI 추천이 부족하면 카카오맵 주변 검색 결과를 표시한다. 참여자가 선택해 등록하면 방의 기존 승인 정책을 적용한다.

추천이 실패하면 Render의 **moilgot-server → Logs**에서 **Gemini place recommendation rejected**를 검색한다. Gemini의 HTTP 상태와 오류 코드를 확인할 수 있다. **FREE_TIER_VERIFICATION_REQUIRED**가 표시되면 [Google AI Studio의 프로젝트 인증](https://aistudio.google.com/docs/verification)을 완료한다.

**GEMINI_REGION_UNSUPPORTED**가 표시되면 [Gemini API의 지원 지역](https://aistudio.google.com/docs/available-regions)과 Render 서비스의 배포 지역을 확인한다. 지원 지역에 배포된 경우에는 Render의 **Connect → Outbound**에서 서비스의 외부 연결 IP 범위를 확인해 지역 판정 문제를 진단할 수 있다.

## Vercel에서 Gemini 호출

Render의 접속 지역이 거절되면 기존 서버 전용 Vercel 프로젝트인 **moilgot-result-jobs-alpha**에서 Gemini 요청을 처리할 수 있다. 추천 함수는 워싱턴 D.C. 리전 **iad1**에서 실행한다. Render는 방 권한, 추천 한도, 카카오 장소 검증, 후보 등록을 계속 처리한다.

1. Render의 환경변수 **GEMINI_FUNCTION_SECRET**에 **Generate**로 비밀값을 만든다. Vercel에도 같은 값을 입력할 수 있도록 복사한다.
2. 서버 전용 Vercel 프로젝트의 **Settings → Environment Variables**에서 **Production** 환경에 **GEMINI_API_KEY**와 **GEMINI_FUNCTION_SECRET**을 등록하고 최신 커밋을 배포한다. Gemini 키는 무료 프로젝트에서 발급한 기존 키를 사용할 수 있다.
3. Render의 **moilgot-server → Environment**에 **GEMINI_FUNCTION_URL** 값으로 다음 함수 주소를 넣고, 앞서 생성한 **GEMINI_FUNCTION_SECRET**과 함께 저장하여 배포한다.

       https://moilgot-result-jobs-alpha.vercel.app/api/gemini-recommendations

4. 모임방에서 장소 추천을 다시 요청한다. 함수 연결이 설정되면 Gemini 오류는 **Vercel → Logs**에서 확인할 수 있다.

함수 URL과 비밀값이 설정되면 Render는 해당 함수에서만 Gemini 추천을 요청한다. 추천 수, 지역, 모임 조건을 전달한다. 카카오맵 후보를 보충한 경우에는 장소 이름, 주소, 업종을 함께 전달해 추천 이유를 만든다. AI 이유를 받지 못한 후보는 카카오맵 장소 정보를 표시한다.
