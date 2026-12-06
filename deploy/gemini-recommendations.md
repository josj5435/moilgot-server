# Gemini 장소 추천 설정

1. [Google AI Studio](https://aistudio.google.com/api-keys)에서 Gemini API 키를 발급한다.
2. Render 대시보드에서 **moilgot-server → Environment → Add Environment Variable**을 열어 이름을 **GEMINI_API_KEY**, 값을 발급받은 키로 설정한다.
3. **Save, rebuild, and deploy**로 반영한다. 카카오맵 장소 확인에 기존 **KAKAO_REST_API_KEY**도 필요하다.
4. 다시 모임방을 열면 대시보드의 **JSON 등록** 옆에서 **AI로 추천받기**를 사용할 수 있다.

로컬 개발에서는 서버 저장소의 .env에 GEMINI_API_KEY를 넣고 API 서버를 재시작한다. 키는 서버 환경변수에만 저장한다.

기본 모델은 [Gemini 3.1 Flash-Lite](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite)다. 한 번에 최대 10개이며, 참여자의 남은 후보 등록 가능 수를 넘길 수 없다. 카카오맵에서 이름과 주소를 확인할 수 있고 방에 이미 등록되지 않은 후보를 보여준다. 참여자가 선택해 등록하면 방의 기존 승인 정책을 적용한다.

추천이 실패하면 Render의 **moilgot-server → Logs**에서 **Gemini place recommendation rejected**를 검색한다. Gemini의 HTTP 상태와 오류 코드를 확인할 수 있다. **FREE_TIER_VERIFICATION_REQUIRED**가 표시되면 [Google AI Studio의 프로젝트 인증](https://aistudio.google.com/docs/verification)을 완료한다.

**GEMINI_REGION_UNSUPPORTED**가 표시되면 [Gemini API의 지원 지역](https://aistudio.google.com/docs/available-regions)과 Render 서비스의 배포 지역을 확인한다. 지원 지역에 배포된 경우에는 Render의 **Connect → Outbound**에서 서비스의 외부 연결 IP 범위를 확인해 지역 판정 문제를 진단할 수 있다.
