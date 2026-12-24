// 내 컴퓨터에 설치된 Claude Code로 답을 받습니다. API 키가 아니라 내 Claude 구독의 사용량을 씁니다.
// .env에 CLAUDE=on 이라고 적은 사람만 씁니다. 구독은 본인만 쓸 수 있으므로, 다른 사람이 접속하는 서버에서는 켜면 안 됩니다.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const windows = process.platform === "win32";
let folder; // Claude Code를 실행할 빈 폴더. 프로젝트 파일이나 설정이 답에 섞이지 않게 합니다.
const workFolder = () => (folder ??= mkdtempSync(join(tmpdir(), "algorithm-notes-")));

/** Claude 쪽 문제. notice는 화면에 보여줄 이유, rest는 다시 써 볼 때까지 쉬는 시간입니다. */
class ClaudeError extends Error {
  constructor(message, { notice, rest = 60_000, status } = {}) {
    super(message);
    Object.assign(this, { claude: true, notice, rest, status });
  }
}

function childEnv() {
  const env = { ...process.env, CLAUDE_CODE_MAX_RETRIES: "2" };
  // 이 값들이 있으면 구독 대신 API 요금이 나가므로 넘기지 않습니다.
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "GEMINI_API_KEY"]) delete env[name];
  return env;
}

const run = (file, args) =>
  new Promise((resolve) =>
    execFile(file, args, { env: childEnv(), cwd: workFolder(), windowsHide: true, timeout: 20_000 }, (error, stdout) =>
      resolve({ ok: !error, stdout: String(stdout) }),
    ),
  );

function candidates() {
  if (process.env.CLAUDE_PATH) return [process.env.CLAUDE_PATH];
  const name = windows ? "claude.exe" : "claude";
  const list = [join(homedir(), ".local", "bin", name)];
  if (windows) {
    const { APPDATA = "", LOCALAPPDATA = "" } = process.env;
    list.push(join(APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", name));
    list.push(join(LOCALAPPDATA, "Microsoft", "WinGet", "Links", name));
  }
  // WindowsApps의 claude.exe는 Claude 데스크톱 앱이라 뺍니다.
  for (const path of (process.env.PATH ?? "").split(delimiter))
    if (path && !/WindowsApps|AnthropicClaude/i.test(path)) list.push(join(path, name));
  return [...new Set(list)].filter(existsSync);
}

let known = { until: 0, state: null };

/** 쓸 수 있는지 확인합니다. state: "ready" | "off" | "missing" | "signed-out" | "not-subscription" */
export async function checkClaude(fresh = false) {
  if (process.env.CLAUDE?.toLowerCase() !== "on") return { state: "off" };
  if (!fresh && known.until > Date.now()) return known;
  let result = { state: "missing" };
  for (const file of candidates()) {
    const version = await run(file, ["--version"]);
    if (!version.ok || !version.stdout.includes("Claude Code")) continue;
    result = { state: "signed-out", file, version: version.stdout.trim() };
    const status = await run(file, ["auth", "status"]);
    let info = {};
    try {
      info = JSON.parse(status.stdout);
    } catch {
      // 상태를 읽지 못하면 로그인하지 않은 것으로 봅니다.
    }
    if (info.loggedIn || status.ok)
      result.state = ["claude.ai", "oauth_token"].includes(info.authMethod) ? "ready" : "not-subscription";
    break;
  }
  known = { ...result, until: Date.now() + (result.state === "ready" ? 10 * 60_000 : 60_000) };
  return known;
}

function systemFile(system) {
  const file = join(workFolder(), `${createHash("sha256").update(system).digest("hex").slice(0, 16)}.txt`);
  if (!existsSync(file)) writeFileSync(file, system);
  return file;
}

/** 대화가 여러 번 오갔으면 하나의 글로 엮어 보냅니다. */
function toContent(messages) {
  const images = messages.flatMap((message) => message.images ?? []);
  const last = messages.at(-1).content;
  const before = messages.slice(0, -1).map(({ role, content }) => `[${role === "assistant" ? "나의 답" : "학생"}]\n${content}`);
  const text = before.length ? `<지금까지의 대화>\n${before.join("\n\n")}\n</지금까지의 대화>\n\n${last}` : last;
  return [
    ...images.map(({ type, data }) => ({
      type: "image",
      source: { type: "base64", media_type: type, data: Buffer.from(data).toString("base64") },
    })),
    { type: "text", text },
  ];
}

function toError(text, status) {
  if (status === 429 || /limit|한도/i.test(text))
    return new ClaudeError(text, { notice: "Claude 사용 한도가 차서 Gemini로 바꿨어요…", rest: 15 * 60_000, status });
  if (status === 401 || status === 403 || /log ?in|authenticat/i.test(text)) {
    known.until = 0; // 다음에 로그인 상태를 다시 확인합니다.
    return new ClaudeError(text, { notice: "Claude 로그인이 풀려서 Gemini로 바꿨어요…", status });
  }
  return new ClaudeError(text, { notice: "Claude가 답하지 못해서 Gemini로 바꿨어요…", status });
}

/** 글 조각을 흘려보내고, 끝나면 "end" | "max_tokens" | "refusal"을 반환합니다. 빈 조각은 아직 일하고 있다는 신호입니다. */
export async function* claudeText({ system, effort }, messages, signal) {
  const { state, file } = await checkClaude();
  if (state !== "ready") throw new ClaudeError(`Claude Code: ${state}`, { notice: "Claude를 쓸 수 없어 Gemini로 바꿨어요…" });
  signal.throwIfAborted();
  const child = spawn(
    file,
    [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--system-prompt-file", systemFile(system),
      "--model", process.env.CLAUDE_MODEL || "sonnet",
      "--effort", effort === "minimal" ? "low" : effort,
      // 답만 쓰게 합니다. 이미지나 코드에 이상한 지시가 적혀 있어도 파일을 읽거나 명령을 실행할 수 없습니다.
      "--tools", "", "--strict-mcp-config", "--safe-mode", "--permission-prompts", "none",
      "--no-session-persistence",
    ],
    { env: childEnv(), cwd: workFolder(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  const stop = () => child.kill();
  signal.addEventListener("abort", stop, { once: true });
  let problem = "";
  child.on("error", (error) => (problem ||= error.message));
  child.stderr.on("data", (data) => (problem = (problem + data).slice(-2000)));
  child.stdin.on("error", () => {}); // 먼저 끝나 버린 경우. 이유는 아래에서 알 수 있습니다.
  child.stdin.end(JSON.stringify({ type: "user", message: { role: "user", content: toContent(messages) } }) + "\n");

  try {
    let buffer = "", stopReason, result;
    child.stdout.setEncoding("utf8");
    for await (const data of child.stdout) {
      buffer += data;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === "stream_event") {
          const { delta } = event.event;
          if (delta?.type === "text_delta") yield delta.text;
          else yield "";
          stopReason = delta?.stop_reason ?? stopReason;
        } else if (event.type === "result") result = event;
      }
    }
    signal.throwIfAborted();
    if (!result) throw toError(problem || "Claude Code가 답하지 않고 끝났습니다.");
    if (result.is_error) throw toError(String(result.result ?? result.subtype), result.api_error_status);
    stopReason ??= result.stop_reason;
    return stopReason === "max_tokens" ? "max_tokens" : stopReason === "refusal" ? "refusal" : "end";
  } finally {
    signal.removeEventListener("abort", stop);
    if (child.exitCode === null) child.kill();
  }
}
