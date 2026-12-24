import { checkClaude, claudeText } from "./claude.js";
import { SYSTEM_PROMPT } from "./prompt.js";

const API = "https://generativelanguage.googleapis.com/v1beta/models";
// .env의 MODEL이 바쁘거나 한도에 걸리면 차례로 대신 쓰는 모델. 모두 무료 등급이 있습니다.
const DEFAULT_MODEL = "gemini-4-hydrogen";
const BACKUP_MODELS = ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-helium", "gemini-3.6-flash", "gemini-3.5-flash-lite"];
const IDLE_LIMIT = 10_000; // 쓰다가 이 시간 동안 소식이 없으면 멈춘 것으로 보고 다른 모델로 이어 씁니다.
// 챗봇은 바로 답하는 것이 중요하므로, 가장 빠른 모델부터 쓰고 짧게 생각합니다.
const CHAT_MODELS = ["gemini-3.5-flash-lite", "gemini-helium", "gemini-3.6-flash", "gemini-3.8-flash", "gemini-4-hydrogen"];
export const chatSettings = () => ({
  task: "chat",
  models: [...new Set([process.env.CHAT_MODEL, ...CHAT_MODELS].filter(Boolean))],
  effort: process.env.CHAT_EFFORT || "minimal",
  firstWordLimit: 10_000,
});
// 대화 정리는 이미 있는 내용을 다시 엮는 일이라 짧게 생각해도 됩니다.
export const summarySettings = () => ({ task: "summary", models: BACKUP_MODELS, effort: "low", firstWordLimit: 20_000 });

// Claude는 설치와 로그인이 되어 있을 때만 씁니다. 처음 켜고 생각하는 시간이 있어 더 오래 기다려 줍니다.
const CLAUDE = "claude";
const CLAUDE_FIRST_WORD = 150_000;
const CLAUDE_IDLE = 45_000;
/** Gemini 키나 Claude Code 가운데 하나라도 쓸 수 있는지 */
export const hasAI = async () => Boolean(process.env.GEMINI_API_KEY) || (await checkClaude()).state === "ready";

/** 이 일에 쓸 모델의 순서. Claude에게 맡긴 일이면 맨 앞, 아니면 Gemini가 잇달아 붐빌 때를 대비해 뒤에 둡니다. */
async function withClaude(task, models) {
  if ((await checkClaude()).state !== "ready") return models;
  if (!models.length) return [CLAUDE]; // Gemini 키 없이 Claude만 쓰는 경우
  const first = (process.env.CLAUDE_FIRST ?? "solve").split(",").map((name) => name.trim());
  if (first.includes(task)) return [CLAUDE, ...models];
  if (/^(off|no|false|0)$/i.test(process.env.CLAUDE_BACKUP ?? "")) return models;
  return task === "chat" ? [...models, CLAUDE] : [...models.slice(0, 2), CLAUDE, ...models.slice(2)];
}
// 방금 붐벼서 거절했거나 답이 없던 모델은 잠시 뒤로 미룹니다. (모델 이름 → 다시 먼저 써도 되는 시각)
const REST_TIME = 60_000;
const restingUntil = new Map();
const MAX_FAILURES = 12; // 설명 하나를 만드는 동안 허용하는 실패 횟수
const CONTINUE =
  "연결이 끊겨 답변이 중간에 멈췄습니다. 위 답변의 마지막 줄 바로 다음 줄부터 이어서 끝까지 써 주세요. " +
  "이미 쓴 내용을 반복하거나 인사말, 안내 문구를 넣지 마세요. 코드 블록 안에서 끊겼다면 블록을 새로 열지 말고 코드부터 이어 쓰세요.";

class ApiError extends Error {
  constructor(status, body) {
    super(`Gemini API ${status}: ${body}`);
    this.status = status;
    this.invalidKey = /API_KEY_INVALID|API key not valid/i.test(body);
  }
}

async function request(model, { system, effort }, messages, signal) {
  // 3.8 Flash와 Hydrogen은 minimal을 지원하지 않습니다.
  const level = effort === "minimal" && /3\.8-flash|hydrogen/.test(model) ? "low" : effort;
  const response = await fetch(`${process.env.GEMINI_API_URL || API}/${model}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: messages.map(({ role, content, images = [] }) => ({
        role: role === "assistant" ? "model" : "user",
        parts: [
          ...images.map(({ type, data }) => ({ inlineData: { mimeType: type, data: Buffer.from(data).toString("base64") } })),
          { text: content },
        ],
      })),
      generationConfig: {
        maxOutputTokens: 30000, // 모델이 생각하는 데 쓰는 토큰도 포함됩니다.
        thinkingConfig: { thinkingLevel: level.toUpperCase() },
      },
    }),
    signal,
  });
  if (!response.ok) throw new ApiError(response.status, await response.text());
  return response;
}

/** 잠시 기다립니다. 사용자가 중단하면 바로 끝냅니다. */
const pause = (time, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, time);
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

/** "data: {...}" 형식으로 오는 응답을 한 덩어리씩 읽습니다. */
async function* readEvents(response) {
  let buffer = "";
  for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += text;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) if (line.startsWith("data:")) yield JSON.parse(line.slice(5));
  }
  if (buffer.startsWith("data:")) yield JSON.parse(buffer.slice(5));
}

/** Gemini의 글 조각을 흘려보내고, 끝나면 종료 이유를 반환합니다. 빈 조각은 아직 일하고 있다는 신호입니다. */
async function* geminiText(model, options, messages, signal) {
  let finishReason;
  for await (const event of readEvents(await request(model, options, messages, signal))) {
    if (event.error) throw new ApiError(event.error.code, JSON.stringify(event.error));
    if (event.promptFeedback?.blockReason) return "refusal";
    const candidate = event.candidates?.[0];
    yield (candidate?.content?.parts ?? []).filter((part) => part.text && !part.thought).map((part) => part.text).join("");
    finishReason = candidate?.finishReason ?? finishReason;
  }
  if (!finishReason) throw new Error("응답이 중간에 끊겼습니다.");
  if (finishReason === "STOP") return "end";
  if (finishReason === "MAX_TOKENS") return "max_tokens";
  console.error(`Gemini 종료 이유: ${finishReason}`);
  return "refusal";
}

/** 모델을 한 번 불러 완성된 줄 단위로 내보냅니다. 끊기면 쓰다 만 줄은 버려지므로 다음 줄부터 이어 쓸 수 있습니다. */
async function* generateLines(model, options, messages, signal) {
  const isClaude = model === CLAUDE;
  // 첫 글자가 너무 늦거나, 쓰다가 오래 멈추면 이 모델은 포기합니다.
  const slow = new AbortController();
  const stop = signal ? AbortSignal.any([slow.signal, signal]) : slow.signal;
  let timer;
  const waitFor = (limit, reason) => {
    clearTimeout(timer);
    timer = setTimeout(() => slow.abort(new Error(reason)), limit);
  };
  waitFor(isClaude ? CLAUDE_FIRST_WORD : options.firstWordLimit, "첫 글자가 너무 늦음");

  const source = isClaude ? claudeText(options, messages, stop) : geminiText(model, options, messages, stop);
  let line = "";
  let started = false;
  try {
    let step = await source.next();
    while (!step.done) {
      started ||= Boolean(step.value);
      if (started) waitFor(isClaude ? CLAUDE_IDLE : IDLE_LIMIT, "쓰다가 멈춤");
      if (step.value) {
        const lines = (line + step.value).split("\n");
        line = lines.pop();
        for (const complete of lines) yield complete + "\n";
        options.onDraft?.(line);
      }
      step = await source.next();
    }
    if (line) yield line;
    return step.value;
  } finally {
    clearTimeout(timer);
    source.return?.().catch(() => {});
  }
}

/** 이어 쓴 첫 부분에서, 앞 내용과 겹치는 줄이나 코드 블록을 다시 여는 줄을 뺍니다. */
export function trimOverlap(written, lines) {
  const before = written.trimEnd().split("\n");
  const insideCode = before.filter((line) => line.startsWith("```")).length % 2 === 1;
  let start = lines.findIndex((line) => line.trim());
  if (start < 0) return lines;
  const reopened = insideCode && /^```\w/.test(lines[start]);
  if (reopened) start++;
  const next = lines.slice(start).map((line) => line.trimEnd());
  for (let count = Math.min(before.length, next.length); count > 0; count--) {
    const repeated = next.slice(0, count);
    // "}"처럼 기호뿐인 줄만 우연히 같은 경우는 겹친 것으로 보지 않습니다.
    if (repeated.some((line) => /[\p{L}\d]{3}/u.test(line)) && repeated.join("\n") === before.slice(-count).join("\n"))
      return lines.slice(start + count);
  }
  return reopened ? lines.slice(start) : lines;
}

/** 이어 쓰기의 첫 15줄을 모아 겹치는 부분을 뺀 뒤 내보냅니다. */
async function* withoutOverlap(written, source) {
  const head = [];
  let step;
  let failure;
  try {
    do {
      step = await source.next();
      if (!step.done) head.push(step.value);
    } while (!step.done && head.length < 15);
  } catch (error) {
    failure = error; // 모으는 중에 또 끊겨도 받은 줄은 버리지 않습니다.
  }
  yield* trimOverlap(written, head);
  if (failure) throw failure;
  if (step.done) return step.value;
  return yield* source;
}

/**
 * 대화 내용을 받아 설명을 조각(문자열)으로 흘려보냅니다.
 * 중간에 끊기면 쓴 곳부터 이어서 쓰고, 모델이 바쁘면 다른 무료 모델로 바꿉니다.
 *
 * @param {{role: "user" | "assistant", content: string, images?: {type: string, data: Uint8Array}[]}[]} messages
 * @param {AbortSignal} [signal] 사용자가 중단하면 API 호출도 멈춥니다.
 * @param {object} [options]
 * @param {string} [options.system] AI에게 주는 지침. 기본값은 알고리즘 설명 지침입니다.
 * @param {"solve" | "explain" | "summary" | "chat"} [options.task] 하는 일. Claude에게 먼저 맡길지 정하는 데 씁니다.
 * @param {string[]} [options.models] 차례로 써 볼 Gemini 모델
 * @param {string} [options.effort] 생각하는 정도 (low, medium, high)
 * @param {number} [options.firstWordLimit] 첫 글자를 기다리는 최대 시간(밀리초)
 * @param {(line: string) => void} [options.onDraft] 아직 끝나지 않은 줄을 미리 보여줄 때 부르는 함수
 * @param {(info: {notice?: string, busy: boolean, tries: number, resumed: boolean}) => void} [options.onRetry]
 *   다른 모델로 다시 시도할 때 부르는 함수. busy: Google 서버가 붐빔, resumed: 쓰던 글을 이어 씀
 * @param {object} [options.stats] 쓴 모델과 실패 횟수를 적어 둘 객체
 * @returns {AsyncGenerator<string, "end" | "max_tokens" | "refusal">} 끝나면 종료 이유를 반환합니다.
 */
export async function* explain(messages, signal, given = {}) {
  const options = { system: SYSTEM_PROMPT, effort: process.env.EFFORT || "medium", firstWordLimit: 40_000, stats: {}, ...given };
  const gemini = !process.env.GEMINI_API_KEY
    ? []
    : options.models ?? [...new Set([process.env.MODEL || DEFAULT_MODEL, ...BACKUP_MODELS])];
  const wanted = await withClaude(options.task ?? "explain", gemini);
  const isResting = (model) => (restingUntil.get(model) ?? 0) > Date.now();
  let models = [...wanted.filter((model) => !isResting(model)), ...wanted.filter(isResting)];
  let written = "";
  let firstError;
  let turn = 0;
  let rounds = 0;

  for (let failures = 0; ; ) {
    const model = models[turn];
    Object.assign(options.stats, { model, failures });
    const started = Date.now();
    try {
      const lines = written
        ? withoutOverlap(written, generateLines(
            model,
            { ...options, onDraft: undefined }, // 겹치는 부분을 빼기 전이라 미리 보여주지 않습니다.
            [...messages, { role: "assistant", content: written }, { role: "user", content: CONTINUE }],
            signal,
          ))
        : generateLines(model, options, messages, signal);
      let step = await lines.next();
      while (!step.done) {
        written += step.value;
        yield step.value;
        step = await lines.next();
      }
      return step.value;
    } catch (error) {
      if (signal?.aborted) throw error;
      const isClaude = model === CLAUDE;
      if (!isClaude) firstError ??= error;
      options.onDraft?.("");
      (options.stats.problems ??= []).push(
        `${model} ${((Date.now() - started) / 1000).toFixed(1)}초: ${error.status ?? error.message.slice(0, 60)}`,
      );
      failures++;
      console.error(`${model} 실패 (${failures}/${MAX_FAILURES}): ${error.message.slice(0, 300)}`);
      restingUntil.set(model, Date.now() + (error.rest ?? REST_TIME));

      // Claude는 이번 답에서 한 번만 써 봅니다. Gemini의 키나 요청 자체가 문제면 Gemini는 더 시도하지 않습니다.
      const permanent = error.invalidKey || [400, 401, 403].includes(error.status);
      if (isClaude) models = models.filter((name) => name !== CLAUDE);
      else if (permanent && error === firstError) {
        models = models.slice(turn).filter((name) => name === CLAUDE);
        turn = 0;
      } else if (error.status === 404) models = models.filter((name) => name !== model); // 없어진 모델만 빼고 다음 모델을 씁니다.
      else turn++;
      if (failures >= MAX_FAILURES || !models.length) throw firstError ?? error;

      options.onRetry?.({
        notice: error.notice ?? (isClaude ? "Claude의 답이 늦어서 Gemini로 바꿨어요…" : undefined),
        busy: error.status === 429 || error.status >= 500,
        tries: failures + 1,
        resumed: Boolean(written.trim()),
      });
      // 모든 모델을 한 바퀴 돌았으면 잠시 기다립니다.
      if (turn >= models.length) {
        turn = 0;
        await pause(++rounds * 5000, signal);
      }
      signal?.throwIfAborted();
    }
  }
}

/** API 오류를 사용자가 이해할 수 있는 문장으로 바꿉니다. */
export function describeError(error) {
  if (error?.claude) return "Claude가 답하지 못했습니다. check-claude.bat으로 연결을 점검하거나, 사용 한도가 찼는지 확인해 주세요.";
  if (error?.invalidKey || error?.status === 401)
    return "API 키가 올바르지 않습니다. .env 파일의 GEMINI_API_KEY를 확인해 주세요.";
  switch (error?.status) {
    case 400:
    case 403:
      return "Google이 요청을 거절했습니다. 서버 창에 표시된 내용을 확인해 주세요.";
    case 404:
      return "모델을 찾을 수 없습니다. .env 파일의 MODEL 값을 확인해 주세요.";
    case 429:
      return "무료 사용 한도에 도달했습니다. 1분쯤 뒤에 다시 시도하고, 계속되면 내일 쓰거나 .env의 MODEL을 바꿔 주세요.";
    case 500:
    case 503:
    case 504:
      return "Google 서버가 바쁩니다. 잠시 뒤에 다시 시도해 주세요.";
    default:
      return "설명을 만드는 중 문제가 생겼습니다. 잠시 뒤에 다시 시도해 주세요.";
  }
}
