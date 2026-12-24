// 여러 화면이 함께 쓰는 기능
import { marked } from "/vendor/marked.js";
import DOMPurify from "/vendor/purify.js";

import { HEADING, readCard } from "./summary.js";

export const $ = (id) => document.getElementById(id);

let signedOut = () => {};
/** 로그인이 풀렸을 때 할 일을 정합니다. */
export const onSignedOut = (action) => (signedOut = action);

export async function api(path, method = "GET", body) {
  let response;
  try {
    response = await fetch(`/api/${path}`, {
      method,
      headers: body && { "Content-Type": body instanceof Blob ? body.type : "application/json" },
      body: body instanceof Blob ? body : body && JSON.stringify(body),
    });
  } catch {
    throw new Error("서버에 연결할 수 없습니다. 서버가 켜져 있는지 확인해 주세요.");
  }
  if (response.ok) return response;
  const { error, code } = await response.json().catch(() => ({}));
  if (response.status === 401 && !path.startsWith("auth/")) {
    signedOut();
  }
  throw Object.assign(new Error(error || "요청을 처리하지 못했습니다."), { code });
}
export const apiJson = async (...args) => (await api(...args)).json();

export function setStatus(id, text, isError = false) {
  $(id).textContent = text;
  $(id).className = isError ? "error" : "muted";
}

// AI나 사용자가 쓴 마크다운은 반드시 정화한 뒤 화면에 넣습니다.
// 이미지는 내가 올린 것만 보여줍니다. 바깥 주소의 이미지는 불러오지 않습니다.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.nodeName !== "IMG") return;
  node.removeAttribute("srcset");
  if (!/^\/api\/images\/[\w-]+$/.test(node.getAttribute("src") ?? "")) node.remove();
});
const CLEAN = { FORBID_TAGS: ["style", "form", "picture", "source", "svg", "video", "audio"], FORBID_ATTR: ["style"] };
export const clean = (html) => DOMPurify.sanitize(html, CLEAN);
export function render(element, markdown) {
  element.innerHTML = clean(marked.parse(markdown));
  const card = readCard(markdown);
  if (!card) return;
  const heading = [...element.querySelectorAll("h2")].find((item) => `## ${item.textContent.trim()}` === HEADING);
  if (heading?.nextElementSibling?.tagName !== "UL") return;
  heading.nextElementSibling.replaceWith(drawCard(card));
  heading.remove();
}

/** "한눈에 정리"의 목록을 요약 카드로 그립니다. */
function drawCard({ result, tags = [], line, key, steps = [], mistake, signal, cost }) {
  const make = (tag, className, markdown) => {
    const item = document.createElement(tag);
    item.className = className;
    if (markdown) item.innerHTML = DOMPurify.sanitize(marked.parseInline(markdown), CLEAN);
    return item;
  };
  const card = make("section", "card");
  card.setAttribute("aria-label", "한눈에 정리");

  const top = make("div", "card-top");
  if (result) top.append(drawResult(result));
  for (const tag of tags) top.append(make("span", "tag", tag));
  if (cost) top.append(make("span", "cost", cost));
  if (top.children.length) card.append(top);

  if (line) card.append(make("p", "card-line", line));
  if (steps.length) {
    const list = make("ol", "card-steps");
    list.append(...steps.map((step) => make("li", "", step)));
    card.append(list);
  }
  const rows = make("dl", "card-rows");
  for (const [name, value] of [["핵심", key], ["고칠 점", mistake], ["이럴 때 떠올리기", signal]])
    if (value) rows.append(make("dt", "", name), make("dd", "", value));
  if (rows.children.length) card.append(rows);
  return card;
}

/** 맞음은 초록, 나머지는 주황으로 보여주는 결과 표시. 색만으로 구분하지 않게 기호도 붙입니다. */
export function drawResult(result) {
  const good = /^맞/.test(result);
  const badge = document.createElement("span");
  badge.className = `result ${good ? "good" : "bad"}`;
  badge.textContent = `${good ? "✓" : "!"} ${result.replace(/[*`]/g, "")}`;
  return badge;
}

/** 서버가 보내는 한 줄짜리 JSON들을 차례로 읽습니다. */
export async function* readLines(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) if (line) yield JSON.parse(line);
  }
}

/** 입력창의 Enter와 버튼을 연결합니다. 답을 쓰는 중(isRunning)에 누르면 중단합니다. */
export function connectForm(formId, inputId, isRunning, statusId, onQuestion) {
  const form = $(formId), input = $(inputId);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (isRunning()) return void api("files/stop", "POST").catch((error) => setStatus(statusId, error.message, true));
    const question = input.value.trim();
    if (!question) return input.focus();
    input.value = "";
    onQuestion(question);
  });
  input.addEventListener("keydown", (event) => {
    // isComposing: 한글을 조합하는 중에 누른 Enter는 전송으로 보지 않습니다.
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!isRunning()) form.requestSubmit(); // 답을 쓰는 중에는 Enter로 실수로 중단되지 않게 합니다.
    }
  });
}

/** 다른 모델로 다시 시도할 때 보여줄 안내 */
export function retryText({ notice, busy, tries, resumed }) {
  if (notice) return notice;
  if (resumed) return "답이 멈춰서 다른 모델로 이어 쓰고 있어요…";
  return `${busy ? "Google 서버가 붐벼서" : "응답이 없어서"} 다른 모델로 다시 시도하고 있어요… (${tries}번째)`;
}

/** 기다리는 동안 몇 초가 지났는지 함께 보여줍니다. set(글)로 안내를 바꾸고 stop()으로 끝냅니다. */
export function waitingStatus(id, text) {
  const started = Date.now();
  let message = text;
  const draw = () => {
    const seconds = Math.floor((Date.now() - started) / 1000);
    setStatus(id, seconds < 5 ? message : `${message} ${seconds}초째`);
  };
  const timer = setInterval(draw, 1000);
  draw();
  return {
    set: (next) => {
      message = next;
      draw();
    },
    stop: () => clearInterval(timer),
  };
}
