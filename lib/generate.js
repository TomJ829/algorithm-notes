import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { explain, describeError, hasAI } from "../agent/explainer.js";

const jobs = new Map(); // 사용자 id → 진행 중인 작업 { stop, finished }. 한 사람이 한 번에 하나만 만들 수 있습니다.

const logFile = `${process.env.DATA_DIR || fileURLToPath(new URL("../data", import.meta.url))}/ai-log.txt`;

/** 느릴 때 원인을 찾을 수 있게 걸린 시간만 적습니다. 질문과 답의 내용은 적지 않습니다. */
function writeLog(kind, started, firstWord, length, { model, failures = 0, problems = [] }, { stopReason, error }) {
  const seconds = (time) => (time ? `${((time - started) / 1000).toFixed(1)}초` : "없음");
  const line = `${new Date(started).toLocaleString("ko-KR")} | ${kind} | ${model} | 첫 글자 ${seconds(firstWord)} | 전체 ${seconds(Date.now())} | ${length}자 | 실패 ${failures}번 | ${error ?? stopReason}${problems.length ? ` | ${problems.join(" / ").replace(/\s+/g, " ")}` : ""}\n`;
  try {
    if ((statSync(logFile, { throwIfNoEntry: false })?.size ?? 0) > 200_000) writeFileSync(logFile, "");
    appendFileSync(logFile, line);
  } catch (problem) {
    console.error("기록을 남기지 못했습니다:", problem.message);
  }
}

/** 진행 중인 작업을 멈추고, 저장까지 끝나기를 기다립니다. */
export async function stopJob(userId) {
  const job = jobs.get(userId);
  job?.stop();
  await job?.finished;
}

/**
 * AI의 답을 브라우저로 흘려보내고, 끝나거나 멈추면 save를 부릅니다.
 * 응답은 한 줄에 JSON 하나씩: {id}, 완성된 줄 {text}, 쓰고 있는 줄 {draft}, 다른 모델로 다시 시도한다는 {retry} 여러 번, 마지막에 {saved, stopReason 또는 error, ...}
 *
 * @param {object} options
 * @param {{role: string, content: string}[]} options.messages
 * @param {string} [options.kind] 기록에 남길 이름
 * @param {object} [options.ai] 지침, 모델 등 explain에 넘길 설정
 * @param {string} [options.id] 만들어질 파일의 id
 * @param {string} [options.header] 답보다 먼저 보여줄 글
 * @param {(line: string) => string} [options.filter] 답을 한 줄씩 다듬는 함수
 * @param {(line: string) => string} [options.filterDraft] 쓰고 있는 줄을 다듬는 함수
 * @param {(text: string, result: {stopReason?: string, error?: string}) => object} options.save
 *   받은 글을 저장하고, 마지막 줄에 담을 값({ saved, ... })을 반환합니다.
 */
export async function generate(req, res, {
  kind = "설명", messages, ai, id, header = "", filter = (line) => line, filterDraft = (line) => line, save,
}) {
  if (!(await hasAI()))
    return res.status(503).json({
      error: "연결된 AI가 없습니다. .env 파일에 GEMINI_API_KEY를 넣거나 CLAUDE=on 으로 바꾸고 서버를 다시 시작해 주세요. (README 참고)",
    });
  if (jobs.has(req.user.id))
    return res.status(409).json({ error: "AI가 다른 답을 쓰고 있습니다. 끝난 뒤에 다시 시도해 주세요." });

  const abort = new AbortController();
  const { promise: finished, resolve: finish } = Promise.withResolvers();
  jobs.set(req.user.id, { stop: () => abort.abort(), finished });
  res.on("close", () => abort.abort());

  const send = (data) => res.writable && res.write(JSON.stringify(data) + "\n");
  const result = {};
  let last = { saved: false };
  let text = "";
  const started = Date.now();
  let firstWord = 0;
  const stats = {};
  let draft = ""; // 아직 끝나지 않은 줄
  const onDraft = (line) => {
    draft = filterDraft(line);
    if (line) firstWord ||= Date.now();
    send({ draft });
  };

  try {
    res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
    res.flushHeaders();
    if (id) send({ id });
    if (header) send({ text: header });
    const lines = explain(messages, abort.signal, { ...ai, stats, onDraft, onRetry: (retry) => send({ retry }) });
    let step = await lines.next();
    while (!step.done) {
      firstWord ||= Date.now();
      const line = filter(step.value);
      text += line;
      if (line) send({ text: line });
      step = await lines.next();
    }
    result.stopReason = step.value;
  } catch (error) {
    if (abort.signal.aborted) {
      result.stopReason = "stopped";
      if (draft) send({ text: draft }); // 화면에 보이던 데까지 남깁니다.
      text += draft;
    } else {
      console.error(error);
      result.error = describeError(error);
    }
  }

  try {
    if (text.trim()) last = save(text, result);
  } catch (error) {
    console.error(error);
    result.error = "저장하지 못했습니다. 폴더가 지워졌는지 확인해 주세요.";
  }
  writeLog(kind, started, firstWord, text.length, stats, result);
  jobs.delete(req.user.id);
  finish();
  send({ ...last, ...result, by: stats.model === "claude" ? "Claude" : "Gemini" });
  res.end();
}
