// Claude Code가 연결되는지 점검합니다. 결과는 claude-check.txt에도 저장됩니다.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadEnv } from "./lib/env.js";

loadEnv();
const { checkClaude, claudeText } = await import("./agent/claude.js");
const lines = [];
const log = (text) => {
  console.log(text);
  lines.push(text);
};
const HELP = {
  off: "꺼져 있습니다. 쓰려면 .env에 CLAUDE=on 이라고 적어 주세요.",
  missing: "Claude Code가 설치되어 있지 않습니다. PowerShell에서 irm https://claude.ai/install.ps1 | iex 를 실행해 주세요.",
  "signed-out": "로그인이 필요합니다. 새 PowerShell 창에서 claude auth login 을 실행해 주세요.",
  "not-subscription": "Claude 구독이 아닌 방식(API 키 등)으로 로그인되어 있습니다. claude auth login 으로 Claude 계정에 로그인해 주세요.",
};

log(`점검 시각: ${new Date().toLocaleString("ko-KR")}`);
const { state, version } = await checkClaude(true);
if (version) log(`설치됨: ${version}`);
if (state !== "ready") log(`[안 됨] ${HELP[state]}`);
else {
  log("로그인됨. 짧은 질문을 보내 봅니다…");
  const started = Date.now();
  try {
    let text = "";
    for await (const part of claudeText({ system: "한 문장으로만 답하세요.", effort: "low" }, [{ role: "user", content: "이진 탐색이 뭐야?" }], AbortSignal.timeout(90_000)))
      text += part;
    log(`[성공] ${((Date.now() - started) / 1000).toFixed(1)}초: ${text.trim()}`);
  } catch (error) {
    log(`[실패] ${error.message.slice(0, 500)}`);
  }
}
writeFileSync(fileURLToPath(new URL("claude-check.txt", import.meta.url)), lines.join("\n") + "\n");
