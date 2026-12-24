// 지금 보고 있는 파일이나 폴더에 대해 대화하고, 대화를 정리해 파일로 올리는 챗봇.
// 채팅은 파일마다, 폴더마다 따로 있고 데이터베이스에 저장됩니다.
import { $, api, apiJson, connectForm, readLines, render, retryText, setStatus } from "./common.js";

let place = null; // 지금 보여주는 채팅 { key, body, isFile }. null이면 아직 열지 않음
let busy = false; // 챗봇이 답하거나 정리하는 중인지
let unsaved = 0; // 아직 정리해 올리지 않은 말풍선 수
let onPublished = async () => {};

// 새 창으로 띄운 챗봇이면 주소가 /?chat=file:파일id 또는 /?chat=folder:폴더id 입니다.
const [windowKind, windowId] = new URLSearchParams(location.search).get("chat")?.split(":") ?? [];
export const chatWindow = windowKind && { kind: windowKind, id: windowId || null };

// 같은 브라우저의 다른 창에 대화나 노트가 바뀌었음을 알립니다.
const channel = new BroadcastChannel("algorithm-notes");
channel.addEventListener("message", ({ data }) => {
  if (data.type === "logout" && chatWindow) return window.close();
  if (data.type === "published" && !chatWindow) onPublished(data.folderId).catch(() => {});
  if (data.key && data.key === place?.key && !busy) load();
});
export const announceLogout = () => channel.postMessage({ type: "logout" });

const pathOf = ({ body }) =>
  body.fileId ? `chat?file=${body.fileId}` : `chat${body.folderId ? `?folder=${body.folderId}` : ""}`;

// ── 열고 닫기 ──
function setOpen(open, remember = true) {
  $("chat").hidden = !open;
  $("chat-toggle").setAttribute("aria-expanded", open);
  document.body.classList.toggle("chat-open", open);
  if (!remember) return;
  try {
    localStorage.setItem("chat-open", open ? "1" : "0");
  } catch {
    // 저장이 막힌 브라우저에서는 열어 둔 상태만 기억하지 못합니다.
  }
}
function wasOpen() {
  if (chatWindow) return true;
  if (innerWidth <= 800) return false; // 휴대폰에서는 챗봇이 화면을 다 덮으므로 눌렀을 때만 엽니다.
  try {
    return (localStorage.getItem("chat-open") ?? (innerWidth >= 1280 ? "1" : "0")) === "1";
  } catch {
    return innerWidth >= 1280;
  }
}

/** 폴더나 파일 화면이 열릴 때마다 불립니다. 보는 곳이 바뀌면 그곳의 채팅을 보여줍니다. */
export async function openChat({ fileId = null, folderId = null, name = "전체 폴더" }) {
  $("chat-title").textContent = `${name} 챗봇`;
  const key = fileId ?? folderId ?? "root";
  const changed = key !== place?.key;
  if (!place) setOpen(wasOpen(), false);
  if (changed) place = { key, body: fileId ? { fileId } : { folderId }, isFile: Boolean(fileId) };
  $("chat-question").placeholder = place.isFile ? "이 파일에 대해 물어보세요" : "이 폴더에 대해 물어보세요";
  if (changed || !busy) await load(changed);
}

export function clearChat() {
  place = null;
  $("chat-log").replaceChildren();
  $("chat-question").value = "";
  $("chat-offer").hidden = true;
  setStatus("chat-status", "");
  setOpen(false, false);
}

async function load(changed = true) {
  const here = place;
  try {
    const { messages, files, hasCode } = await apiJson(pathOf(here));
    if (here !== place) return;
    here.hasCode = hasCode;
    if (here.isFile) $("chat-info").textContent = "이 파일만의 채팅이에요";
    else $("chat-info").textContent = files ? `이 폴더의 파일 ${files}개를 알고 있어요` : "아직 파일이 없는 폴더예요";
    drawTools();
    if (!changed) return;
    $("chat-offer").hidden = true;
    setStatus("chat-status", busy ? "챗봇이 다른 채팅에서 답하고 있어요." : "");
    $("chat-log").replaceChildren();
    if (!messages.length) addBubble("hint").textContent = here.isFile
        ? "이 파일을 보다가 막힌 점을 물어보세요. 대화가 끝나면 다시 보기 쉽게 정리해서, 이 파일과 한 폴더로 묶어 드려요."
        : "이 폴더에 있는 내용이나 공부하다 막힌 점을 물어보세요. 대화가 끝나면 다시 보기 쉽게 정리해서 이 폴더에 올려 드려요.";
    for (const message of messages) addMessage(message);
    unsaved = messages.length - 1 - messages.findLastIndex((message) => message.role === "saved");
    drawTools();
    scrollDown();
  } catch (error) {
    if (here === place) setStatus("chat-status", error.message, true);
  }
}

// ── 그리기 ──
function addBubble(kind) {
  const bubble = document.createElement("div");
  bubble.className = `bubble ${kind}`;
  $("chat-log").append(bubble);
  return bubble;
}
function addMessage({ role, content, fileId }) {
  const bubble = addBubble(role);
  if (role === "user") bubble.textContent = content;
  else if (role === "assistant") {
    bubble.classList.add("answer");
    render(bubble, content);
  } else {
    const link = document.createElement("a");
    link.href = `#/file/${fileId}`;
    link.textContent = content;
    bubble.append("대화를 정리해서 올렸어요: ", link);
  }
  return bubble;
}
const scrollDown = () => ($("chat-log").scrollTop = $("chat-log").scrollHeight);
const isAtBottom = () => $("chat-log").scrollHeight - $("chat-log").scrollTop - $("chat-log").clientHeight < 60;

function drawTools() {
  $("chat-submit").textContent = busy ? "중단" : "보내기";
  $("chat-publish").hidden = busy || !unsaved;
  $("chat-code").hidden = busy || !place?.hasCode;
  $("chat-clear").hidden = busy || !$("chat-log").querySelector(".user, .saved");
}

// ── 대화 ──
/** 서버의 답을 말풍선에 실시간으로 보여주고, 받은 글(text)과 마지막 줄의 결과를 반환합니다. */
async function receive(url, body, bubble) {
  let last, text = "", draft = "", frame = 0;
  try {
    const response = await api(url, "POST", body);
    for await (const line of readLines(response)) {
      if (line.retry) setStatus("chat-status", retryText(line.retry));
      if (line.text || "draft" in line) {
        text += line.text ?? "";
        draft = line.draft ?? ""; // 아직 끝나지 않은 줄
        frame ||= requestAnimationFrame(() => {
          frame = 0;
          const follow = isAtBottom(); // 위로 올려 읽는 중이면 화면을 끌어내리지 않습니다.
          bubble.hidden = !(text + draft).trim();
          render(bubble, text + draft);
          if (follow) scrollDown();
        });
      }
      if ("saved" in line) last = line;
    }
  } catch (error) {
    if (!(error instanceof TypeError)) last = { saved: false, error: error.message };
  }
  cancelAnimationFrame(frame);
  return { text, ...(last ?? { saved: false, error: "서버와 연결이 끊어졌습니다. 다시 시도해 주세요." }) };
}

async function send(question) {
  const here = place;
  busy = true;
  $("chat-offer").hidden = true;
  $("chat-log").querySelector(".hint")?.remove();
  const asked = addMessage({ role: "user", content: question });
  const reply = addBubble("assistant answer");
  reply.hidden = true;
  drawTools();
  setStatus("chat-status", "답을 생각하고 있어요…");
  scrollDown();

  const last = await receive("chat", { ...here.body, question }, reply);
  busy = false;
  if (last.saved) channel.postMessage({ type: "chat", key: here.key });
  if (here !== place) {
    if (place) {
      setStatus("chat-status", "");
      drawTools();
    }
    return;
  }

  if (last.saved) {
    unsaved += 2;
    reply.hidden = false;
    render(reply, last.text);
    setStatus("chat-status", last.error ?? (last.stopReason === "stopped" ? "답을 중단했어요." : ""), Boolean(last.error));
  } else {
    // 답을 받지 못했으면 질문을 입력창에 되돌려 다시 시도하기 쉽게 합니다.
    asked.remove();
    reply.remove();
    $("chat-question").value ||= question;
    const note = last.stopReason === "refusal" ? "이 질문에는 답할 수 없어요." : last.error ?? "답을 중단했어요.";
    setStatus("chat-status", note, last.stopReason !== "stopped");
  }
  drawTools();
  if (last.publish) return publish();
  if (last.suggest) {
    const follow = isAtBottom();
    $("chat-offer").hidden = false;
    if (follow) scrollDown();
  }
}

/** 대화를 정리한 노트를 만들어 폴더에 올립니다. */
async function publish() {
  if (busy) return;
  const here = place;
  busy = true;
  $("chat-offer").hidden = true;
  drawTools();
  setStatus("chat-status", "대화를 정리하고 있어요…");
  const preview = addBubble("answer preview"); // 써지는 노트를 미리 보여줍니다.
  preview.hidden = true;
  scrollDown();
  const last = await receive("chat/publish", here.body, preview);
  preview.remove();
  busy = false;
  if (last.saved) {
    channel.postMessage({ type: "published", key: here.key, folderId: last.folderId });
    await onPublished(last.folderId).catch(() => {});
  }
  if (here !== place) {
    if (place) {
      setStatus("chat-status", "");
      drawTools();
    }
    return;
  }
  if (last.saved) {
    unsaved = 0;
    addMessage({ role: "saved", content: last.name, fileId: last.fileId });
    setStatus("chat-status", last.grouped ? `이 파일과 정리 노트를 '${last.grouped}' 폴더로 묶었어요.` : "");
    scrollDown();
  } else {
    const note = last.stopReason === "stopped" ? "정리를 중단했어요. 올라간 파일은 없습니다." : last.error ?? "정리하지 못했어요. 다시 시도해 주세요.";
    setStatus("chat-status", note, last.stopReason !== "stopped");
  }
  drawTools();
}

export function setupChat(afterPublish) {
  onPublished = afterPublish;
  connectForm("chat-form", "chat-question", () => busy, "chat-status", send);
  $("chat-toggle").addEventListener("click", () => {
    setOpen($("chat").hidden);
    if (!$("chat").hidden) {
      scrollDown();
      $("chat-question").focus();
    }
  });
  $("chat-close").addEventListener("click", () => {
    if (chatWindow) return window.close();
    setOpen(false);
    $("chat-toggle").focus();
  });
  $("chat-log").addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (!link) return;
    if (!link.closest(".saved")) {
      link.target = "_blank"; // 답에 있는 링크는 새 탭에서 엽니다.
      link.rel = "noopener";
    } else if (chatWindow) {
      // 새 창의 챗봇은 그대로 두고, 노트는 원래 창에서 엽니다.
      event.preventDefault();
      if (opener && !opener.closed) {
        opener.location.hash = link.hash;
        opener.focus();
      } else window.open(`/${link.hash}`);
    } else if (innerWidth <= 800) setOpen(false); // 휴대폰에서는 챗봇이 화면을 가리지 않게 닫습니다.
  });
  $("chat-popout").addEventListener("click", popOut);
  setupResize();
  $("offer-yes").addEventListener("click", publish);
  $("chat-publish").addEventListener("click", publish);
  $("chat-code").addEventListener("click", () => send("이 파일의 코드를 부분별로 설명해 줘"));
  $("offer-no").addEventListener("click", () => {
    $("chat-offer").hidden = true;
    $("chat-question").focus();
  });
  $("chat-clear").addEventListener("click", async () => {
    if (!confirm("이 채팅의 대화를 지울까요? 올린 파일은 그대로 남습니다.")) return;
    try {
      await api(pathOf(place), "DELETE");
      channel.postMessage({ type: "chat", key: place.key });
      await load();
    } catch (error) {
      setStatus("chat-status", error.message, true);
    }
  });
}

// ── 크기 ──
/** 지금 채팅을 새 창으로 띄웁니다. 같은 채팅을 또 띄우면 이미 열린 창을 보여줍니다. */
function popOut() {
  if (busy) return setStatus("chat-status", "답이 끝난 뒤에 새 창으로 띄워 주세요.");
  const target = place.isFile ? `file:${place.body.fileId}` : `folder:${place.body.folderId ?? ""}`;
  const width = Math.min(760, screen.availWidth), height = Math.min(900, screen.availHeight);
  const left = screen.availWidth - width;
  const opened = window.open(`/?chat=${target}`, `chat-${place.key}`, `popup,width=${width},height=${height},left=${left},top=0`);
  if (!opened) return setStatus("chat-status", "브라우저가 새 창을 막았어요. 주소창 옆의 팝업 차단을 풀어 주세요.", true);
  opened.focus();
  setOpen(false);
}

/** 챗봇 왼쪽 경계를 끌거나 화살표 키로 너비를 조절합니다. 두 번 누르면 처음 크기로 돌아갑니다. */
function setupResize() {
  const handle = $("chat-resize");
  const apply = (width) => {
    if (width) $("chat").style.setProperty("--chat-width", `${width}px`);
    else $("chat").style.removeProperty("--chat-width");
  };
  const save = () => {
    try {
      localStorage.setItem("chat-width", $("chat").style.getPropertyValue("--chat-width").replace("px", ""));
    } catch {
      // 저장이 막힌 브라우저에서는 너비만 기억하지 못합니다.
    }
  };
  try {
    apply(Number(localStorage.getItem("chat-width")));
  } catch {
    apply(0);
  }
  handle.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener("pointermove", (event) => {
    if (handle.hasPointerCapture(event.pointerId)) apply(Math.max(320, $("chat").getBoundingClientRect().right - event.clientX));
  });
  handle.addEventListener("pointerup", () => {
    apply($("chat").offsetWidth); // 화면에 실제로 적용된 너비를 저장합니다.
    save();
  });
  handle.addEventListener("dblclick", () => {
    apply(0);
    save();
  });
  handle.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: 40, ArrowRight: -40 }[event.key];
    if (!step) return;
    event.preventDefault();
    apply(Math.max(320, $("chat").offsetWidth + step));
    save();
  });
}
