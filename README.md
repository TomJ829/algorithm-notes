# 알고리즘 노트

폴더를 만들어 알고리즘 공부를 기록하는 웹페이지입니다. **내 컴퓨터에서 실행하고, 내 AI 계정을 연결해서** 씁니다.

- **설명 듣기**: 알고리즘 이름을 물으면 원리, 단계별 추적, 복잡도, Python·Java·C++ 코드를 파일로 저장합니다.
- **문제 풀이**: 문제 이미지와 내 코드를 올리면 문제를 해석하고, 코드를 평가하고, 다른 코드를 제안합니다.
- **챗봇**: 지금 보는 파일이나 폴더에 대해 묻고, 대화를 정리한 노트를 올립니다. 새 창으로 띄울 수도 있습니다.
- **요약 카드**: 유형, 핵심, 풀이 순서를 한눈에 보여줍니다.
- **노션식 편집**: `# `은 대단원, `- `는 목록, ` ``` `은 코드로 바로 바뀌고, `/`를 누르면 표·할 일 등을 고를 수 있습니다. 저장은 마크다운으로 합니다.
- 폴더와 파일 끌어서 옮기기, PDF로 저장

## 시작하기

1. [Node.js](https://nodejs.org) LTS 버전(22.13 이상)을 설치합니다.
2. 이 저장소를 내려받습니다. (**Code → Download ZIP** 또는 `git clone`)
3. 실행합니다.
   - Windows: `start.bat`을 더블클릭합니다.
   - macOS·Linux: `npm install`을 한 번 실행하고, `.env.example`을 `.env`로 복사한 뒤 `npm start`를 실행합니다.
4. http://localhost:3000 에서 회원가입합니다. 계정은 내 컴퓨터에만 저장됩니다.

`public/index.html`을 직접 열면 동작하지 않습니다.

## AI 연결하기

둘 중 하나만 연결해도 되고, 둘 다 연결하면 한쪽이 붐빌 때 다른 쪽이 대신 답합니다.
`.env` 파일을 메모장 같은 편집기로 고친 뒤 서버를 다시 켜세요.

### Gemini (무료 등급 있음)

1. [Google AI Studio](https://aistudio.google.com/apikey)에서 API 키를 만듭니다.
2. `.env`의 `GEMINI_API_KEY=` 뒤에 붙여넣습니다.
3. Windows에서는 `check-key.bat`, 그 밖에는 `node check-key.js`로 점검합니다.

무료 등급에서는 질문과 이미지가 Google 제품 개선에 쓰일 수 있으니 개인정보를 넣지 마세요.

### Claude Code (유료 Claude 플랜 필요)

내 컴퓨터에 설치된 Claude Code로 답을 받으며, 내 Claude 플랜의 사용량을 씁니다.

1. [Claude Code](https://code.claude.com/docs/en/setup)를 설치합니다.
2. 터미널에서 `claude auth login`을 실행해 내 Claude 계정으로 로그인합니다.
3. `.env`의 `CLAUDE=off`를 `CLAUDE=on`으로 바꿉니다.
4. Windows에서는 `check-claude.bat`, 그 밖에는 `node check-claude.js`로 점검합니다.

처음에는 문제 풀이를 Claude가 먼저 맡습니다. `.env`의 `CLAUDE_FIRST`로 바꿀 수 있습니다.

## 알아둘 점

- **혼자 쓰는 프로그램입니다.** 내 컴퓨터에서만 접속됩니다. 인터넷에 서버로 공개하려면 가입 제한, 사용량 제한, HTTPS를 먼저 갖춰야 합니다. 이때 `CLAUDE`는 반드시 `off`로 두세요. 내 Claude 플랜으로 다른 사람의 요청을 처리하는 것은 [허용되지 않습니다](https://code.claude.com/docs/en/legal-and-compliance).
- **AI는 코드를 실행하지 않습니다.** 설명과 평가가 틀릴 수 있으니 직접 확인하세요.
- `.env`(API 키)와 `data/`(계정, 노트)를 다른 사람에게 보내거나 GitHub에 올리지 마세요. 두 가지 모두 `.gitignore`에 들어 있습니다.
- 비밀번호 찾기 기능은 없습니다.

## 파일 구성

| 파일 | 역할 |
| --- | --- |
| `agent/prompt.js` | 설명 듣기의 말투와 순서, 예제 언어 |
| `agent/solve-prompt.js` | 문제 풀이를 봐 주는 방식 |
| `agent/chat-prompt.js` | 챗봇의 대화 방식, 정리 노트 형식 |
| `agent/summary-prompt.js` | 요약 카드의 항목과 길이 |
| `agent/explainer.js` | AI 호출, 붐비거나 멈추면 다른 모델로 바꾸기 |
| `agent/claude.js` | Claude Code 연결 |
| `lib/` | 로그인, 폴더·파일, 챗봇, 문제 풀이, 데이터베이스 |
| `public/` | 화면 |
| `server.js` | 웹 서버 |
| `data/app.db` | 계정, 폴더, 파일, 채팅, 이미지가 저장되는 곳 (자동 생성) |

## 라이선스

[MIT](LICENSE)
