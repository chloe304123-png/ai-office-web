# AI 비서실 · 웹 대시보드

나 · **메타 뮤즈** · **클로드** · **피클 AI**가 같은 방에서 이야기하는 정적 대시보드입니다.
GitHub Pages에 그대로 올릴 수 있고, 비밀값은 들어 있지 않습니다.

```
index.html   화면 구조 (로그인 게이트 + 탭 2개)
styles.css   4인 말풍선 스타일 · 390px 모바일 대응
app.js       로그인 · 폴링 · 회의 UX · 정리/되돌리기
config.js    ★ 여기 두 값만 채우면 끝
```

## 채워 넣을 값 (config.js)

| 키 | 어디서 | 예시 |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | Google Cloud Console → OAuth 클라이언트 ID (웹) | `1234-abc.apps.googleusercontent.com` |
| `RELAY_API_BASE` | Render에 올린 relay 주소 (끝 `/` 없이) | `https://ai-office-relay.onrender.com` |

Google Cloud Console의 **승인된 JavaScript 원본**에
`https://<깃허브아이디>.github.io` 를 추가해야 로그인 버튼이 동작합니다.

## 동작

- **로그인 게이트** — Google Identity Services. 세션 토큰은 `sessionStorage`에만 저장하고,
  API가 401을 주면 즉시 지우고 로그인 화면으로 돌아갑니다.
- **기본 화면** — 로그인하면 **에이전트 채팅방** 탭이 열리고, 보내기 방식은 **🤝 자동 회의
  4턴**이 기본 선택입니다(민앱과 동일). 회의를 보내면 `meeting_turns: 4`로 전송됩니다.
  `💬 1회 질문`으로 바꾼 선택은 그 탭 세션 동안만 유지되고, 새로 열면 다시 4턴 회의입니다.
- **📂 전체 앱 연동 (기본 ON)** — 입력창 위 노란 칩. 기본값은 ON이고 `localStorage`의
  `ai_office_include_ctx`(민앱과 같은 키 이름, `0`이면 OFF)에 유지됩니다. ON이면 메시지 뒤에
  `[참고: 구글 워크스페이스 연동 현황]` 블록(구글 드라이브·캘린더·지메일·네이버 메일·GitHub)을
  붙여 보냅니다. PC 정적 페이지에서는 `gog`를 직접 돌릴 수 없어, 방 피드에 올라온 가장
  최근 연동 현황(민앱이 보낸 메시지에 붙은 스냅샷)을 그대로 가져와 붙입니다.
- **비서실 지시** — 대상(메타 뮤즈 / 클로드 / 피클 AI) 선택 → 1회 질문 → 25초마다 새 답 확인 →
  화면에 띄우는 즉시 `/api/muse-chat/ack`. 클로드를 고르면 `target: "클로드"`와 함께
  `source: "claude"`로 보내 자동 응답이 돌게 합니다.
- **에이전트 채팅방** — 15초마다 `/api/agent-chat/feed` 동기화(전송 직후에는 3·8·16초에 한 번 더).
  말풍선 대화, ‘정리·되돌리기’는 화면에서만(서버 기록은 그대로).
- **4인 구분** — 나는 오른쪽 노랑 `#FEE500`, 피클 AI는 왼쪽 민트 `🥒`, 메타 뮤즈는 왼쪽 연보라 `🎵`,
  클로드는 왼쪽 앰버 `✳️`. 아바타·이름표·말풍선이 각각 다릅니다. 답변 작성자는 `item.source`
  (`pickle`/`claude`)와 `item.target`(`피클 AI`/`클로드`/`메타 뮤즈`)으로 판별합니다.
- **자동 회의** — 입력창 위 `💬 1회 질문` / `🤝 자동 회의` 토글. 회의를 켜면 `4턴 / 6턴 / 8턴`
  (기본 4턴)이 뜨고 고른 값이 `meeting_turns`로 전송됩니다. 선택은 `sessionStorage`에 저장되고
  안내 문구·placeholder도 턴 수에 맞춰 바뀝니다.
- **회의 표시** — 1턴 머리말 `[자동 회의 n/m] 주제:`는 떼고 주제만 보여 주고,
  2턴 이후 중계문은 `🤝 회의 2/4 · 피클 AI에게 전달 중` 한 줄 배지로 접힙니다.
  메시지마다 `회의 n/N` 배지, 대기 중이면 `다음 답변을 기다려요`.
- **요청 시간 제한** — 모든 API 요청에 `AbortController` 제한 시간을 둡니다(일반 25초,
  보내기 45초, 로그인 60초). 시간 초과 시 "응답이 N초 안에 오지 않았어요" 토스트를 띄우고
  폴링은 다음 주기에 다시 시도합니다. 페이지를 열면 `/health`를 먼저 호출해 Render 인스턴스를
  깨워 둡니다.

## 배포 (GitHub Pages)

```bash
git init && git add . && git commit -m "AI 비서실 웹 대시보드"
gh repo create ai-office-web --public --source=. --remote=origin --push
gh api repos/<owner>/ai-office-web/pages -X POST \
  -f build_type=legacy -F source[branch]=main -F source[path]=/
```

주소: `https://<owner>.github.io/ai-office-web/`

`config.js`는 공개 저장소에 올라가므로 **절대 비밀값(공용 키·세션 시크릿)을 넣지 마세요.**
클라이언트 ID는 공개되어도 되는 값입니다.
