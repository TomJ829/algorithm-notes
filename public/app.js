import { announceLogout, chatWindow, clearChat, openChat, setupChat } from "./chat.js";
import { $, api, apiJson, connectForm, drawResult, onSignedOut, readLines, render, retryText, setStatus, waitingStatus } from "./common.js";
import { clearSolve, hasSolveDraft, setupSolve } from "./solve.js";
import { readCard } from "./summary.js";
import {
  canMove, childFiles, childFolders, countInside, drawTree, findFile, findFolder, folderChoices, icon, makeDraggable, pathOf,
  restoreOpened, reveal, setTree,
} from "./tree.js";

const VIEWS = ["loading", "login", "folder", "file", "solve"];

let username = null;
let folderId = null; // 지금 있는 폴더. null이면 맨 위
let file = null; // 지금 연 파일 { id, folderId, name, content, updatedAt }
let draft = null; // 편집 중인 내용. null이면 편집 중이 아님
let mode = "preview"; // 파일을 보는 방식: preview, edit(노션식), source(마크다운)
let running = false; // AI가 답을 쓰는 중인지
let visit = 0; // 화면을 옮길 때마다 증가. 늦게 도착한 응답이 새 화면을 덮어쓰지 않게 합니다.

onSignedOut(() => {
  username = null;
  clearChat();
  showLogin();
});

function show(view, title) {
  for (const id of VIEWS) $(id).hidden = id !== view;
  $("account").hidden = $("sidebar").hidden = $("rail").hidden = !username;
  document.body.classList.toggle("signed-in", Boolean(username));
  if (narrow.matches) openMenu(false);
  $("username").textContent = username ?? "";
  if (!username) $("chat").hidden = true;
  document.title = title ? `${title} · 알고리즘 노트` : "알고리즘 노트";
}

const formatDate = (time) =>
  new Date(time).toLocaleDateString("ko-KR", { year: "numeric", month: "2-digit", day: "2-digit" });

// ── 화면 이동 ── 주소: #/ 맨 위, #/folder/폴더, #/file/파일, #/solve/폴더 문제 풀이
const isDirty = () => draft !== null && draft !== file.content;
const linkTo = (id) => (id ? `#/folder/${id}` : "#/");

async function route() {
  if (isDirty() && location.hash !== `#/file/${file.id}`) {
    if (!confirm("저장하지 않은 내용이 있어요. 저장하지 않고 나갈까요?"))
      return history.pushState(null, "", `#/file/${file.id}`);
  }
  const current = ++visit;
  if (running) await api("files/stop", "POST").catch(() => {}); // 멈춘 곳까지 저장된 뒤에 이동
  if (current !== visit) return;
  if (!username) return showLogin();
  if (chatWindow) return openChatWindow();
  const [, kind, id] = location.hash.match(/^#\/(folder|file|solve)(?:\/([\w-]+))?$/) ?? [];
  if (kind === "file" && id) openFile(id);
  else if (kind === "solve") openSolve(id ?? null);
  else openFolder(id ?? null);
}
addEventListener("hashchange", route);
addEventListener("beforeunload", (event) => {
  if (isDirty() || hasSolveDraft()) event.preventDefault();
});

/** 새 창으로 띄운 챗봇이면 폴더와 파일 없이 챗봇만 보여줍니다. */
async function openChatWindow() {
  show("chat-only");
  try {
    await loadTree();
  } catch {
    // 이름을 못 가져와도 채팅은 열 수 있습니다. 문제가 있으면 채팅에서 알려줍니다.
  }
  const { kind, id } = chatWindow;
  const name = (kind === "file" ? findFile(id) : findFolder(id))?.name;
  document.title = `${name ?? "전체 폴더"} 챗봇`;
  await openChat(kind === "file" ? { fileId: id, name: name ?? "파일" } : { folderId: id, name });
  $("chat-question").focus();
}
if (chatWindow) document.body.classList.add("chat-window");

// ── 왼쪽 트리 ──
// 넓은 화면에서는 접은 상태를 기억합니다. 좁은 화면에서는 본문 위에 겹쳐 펼치고, 다른 곳으로 옮기면 접습니다.
const narrow = matchMedia("(max-width: 800px)");

function openMenu(open) {
  document.body.classList.toggle("menu-open", narrow.matches && open);
  if (!narrow.matches) document.body.classList.toggle("tree-closed", !open);
  $("menu-toggle").setAttribute("aria-expanded", open);
}
// 창을 나란히 두고 한쪽만 접을 수 있게 창마다 기억하고, 새로 연 창은 마지막 상태를 따릅니다.
function wasTreeOpen() {
  try {
    return (sessionStorage.getItem("tree-open") ?? localStorage.getItem("tree-open")) !== "0";
  } catch {
    return true;
  }
}
const resetMenu = () => openMenu(!narrow.matches && !document.body.classList.contains("tree-closed"));

$("menu-toggle").addEventListener("click", () => {
  const open = $("menu-toggle").getAttribute("aria-expanded") !== "true";
  openMenu(open);
  if (narrow.matches) return;
  try {
    for (const storage of [sessionStorage, localStorage]) storage.setItem("tree-open", open ? "1" : "0");
  } catch {
    // 저장이 막힌 브라우저에서는 접은 상태만 기억하지 못합니다.
  }
});
document.querySelector("main").addEventListener("click", () => {
  if (narrow.matches) openMenu(false);
});
narrow.addEventListener("change", resetMenu);
document.body.classList.toggle("tree-closed", !wasTreeOpen());
resetMenu();

const redrawTree = () => drawTree($("tree"), file?.id ?? folderId, $("search").value);
$("search").addEventListener("input", redrawTree);

async function loadTree() {
  setTree(await apiJson("tree"));
}

/** 위치를 "아이디 / 폴더 / 파일"처럼 보여줍니다. */
function drawPath(element, id, last) {
  const parts = [[username, null], ...pathOf(id).map((folder) => [folder.name, folder.id])];
  element.replaceChildren();
  parts.forEach(([name, target], index) => {
    if (index) element.append(" / ");
    const isLast = last === undefined && index === parts.length - 1;
    const part = document.createElement(isLast ? "strong" : "a");
    part.textContent = name;
    if (!isLast) {
      part.href = linkTo(target);
      part.draggable = false;
      part.dataset.drop = target ?? "";
    }
    element.append(part);
  });
  if (last !== undefined) {
    const name = document.createElement("strong");
    name.textContent = last;
    element.append(" / ", name);
  }
}

// ── 로그인 ──
let signingUp = false;

function showLogin() {
  visit++;
  show("login", signingUp ? "회원가입" : "로그인");
  $("login-title").textContent = signingUp ? "회원가입" : "로그인";
  $("login-description").textContent = signingUp
    ? "아이디는 2~20자, 비밀번호는 8자 이상으로 정해 주세요."
    : "로그인하면 내 폴더와 파일을 볼 수 있어요.";
  $("login-submit").textContent = signingUp ? "가입하고 시작하기" : "로그인";
  $("login-switch").textContent = signingUp ? "이미 계정이 있어요" : "처음이라면 회원가입";
  $("login-password").autocomplete = signingUp ? "new-password" : "current-password";
  $("login-error").textContent = "";
  $("login-username").focus();
}

$("login-switch").addEventListener("click", () => {
  signingUp = !signingUp;
  showLogin();
});

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("login-submit").disabled = true;
  $("login-error").textContent = "";
  try {
    const result = await apiJson(signingUp ? "auth/signup" : "auth/login", "POST", {
      username: $("login-username").value,
      password: $("login-password").value,
    });
    username = result.username;
    restoreOpened(username);
    signingUp = false;
    $("login-form").reset();
    route();
  } catch (error) {
    $("login-error").textContent = error.message;
  }
  $("login-submit").disabled = false;
});

$("logout").addEventListener("click", async () => {
  if (isDirty() && !confirm("저장하지 않은 내용이 있어요. 저장하지 않고 로그아웃할까요?")) return;
  try {
    if (running) await api("files/stop", "POST");
    await api("auth/logout", "POST");
  } catch (error) {
    return alert(error.message);
  }
  announceLogout(); // 새 창으로 띄운 챗봇도 닫습니다.
  // 다음 사람이 같은 브라우저를 써도 이전 내용이 남지 않게 비웁니다.
  username = folderId = file = draft = null;
  setTree({ folders: [], files: [] });
  clearChat();
  clearSolve();
  blockEditor?.then((editor) => editor.open(""), () => {});
  for (const id of ["tree", "entries", "preview", "folder-path", "file-path"]) $(id).replaceChildren();
  for (const id of ["new-question", "follow-question", "editor", "search"]) $(id).value = "";
  history.replaceState(null, "", "#/");
  showLogin();
});

// ── 폴더 화면 ──
async function openFolder(id) {
  const current = visit;
  file = draft = null;
  try {
    await loadTree();
  } catch (error) {
    if (current !== visit) return;
    show("folder");
    return setStatus("folder-status", error.message, true);
  }
  if (current !== visit) return;
  const folder = findFolder(id);
  folderId = folder?.id ?? null;
  reveal(folderId);
  show("folder", folder?.name);
  scrollTo(0, 0);
  redrawTree();
  drawPath($("folder-path"), folderId);
  $("entry-box").dataset.drop = folderId ?? "";
  openChat({ folderId, name: folder?.name });
  setStatus("folder-status", id && !folder ? "폴더를 찾을 수 없어 맨 위를 열었어요." : "");
  $("folder-edit").hidden = $("folder-delete").hidden = !folder;

  const rows = [
    ...childFolders(folderId).map((item) => entryRow("folder", item)),
    ...childFiles(folderId).map((item) => entryRow("file", item)),
  ];
  if (folder) rows.unshift(entryRow("folder", { id: folder.parentId, name: ".." }));
  $("entries").replaceChildren(...rows);
  $("empty").hidden = rows.length > (folder ? 1 : 0);
  $("empty").textContent = folder
    ? "아직 비어 있어요. 위에서 AI에게 물어보거나 '새 파일'로 직접 기록해 보세요."
    : "먼저 '새 폴더'로 폴더를 만들어 보세요. 예: 정렬, 자료구조, 3주차 수업";
}

function entryRow(kind, item) {
  const link = document.createElement("a");
  link.href = kind === "folder" ? linkTo(item.id) : `#/file/${item.id}`;
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = item.name;
  link.append(icon(kind), name);
  if (kind === "folder" && item.name === "..") {
    name.setAttribute("aria-label", "상위 폴더");
    link.draggable = false;
    link.dataset.drop = item.id ?? "";
  } else makeDraggable(link, kind, item);
  const info = document.createElement("span");
  info.className = "info";
  if (item.updatedAt) info.textContent = formatDate(item.updatedAt);
  else if (item.name !== "..") info.textContent = `파일 ${countInside(item.id).files}개`;
  link.append(info);
  if (item.summary) {
    const glance = document.createElement("span");
    glance.className = "glance";
    if (item.summary.result) glance.append(drawResult(item.summary.result));
    glance.append((item.summary.line ?? "").replace(/[*`]/g, ""));
    link.append(glance);
  }
  const row = document.createElement("li");
  row.append(link);
  return row;
}

// ── 문제 풀이 화면 ── 쓰던 내용은 다른 화면에 다녀와도 남아 있습니다.
async function openSolve(id) {
  const current = visit;
  file = draft = null;
  await loadTree().catch(() => {}); // 문제가 있으면 보낼 때 알려줍니다.
  if (current !== visit) return;
  const folder = findFolder(id);
  folderId = folder?.id ?? null;
  reveal(folderId);
  show("solve", "문제 풀이");
  scrollTo(0, 0);
  redrawTree();
  drawPath($("solve-path"), folderId, "문제 풀이");
  openChat({ folderId, name: folder?.name });
}
$("new-solve").addEventListener("click", () => (location.hash = `#/solve${folderId ? `/${folderId}` : ""}`));
$("solve-cancel").addEventListener("click", () => {
  if (hasSolveDraft() && !confirm("쓰던 내용을 지우고 나갈까요?")) return;
  clearSolve();
  location.hash = linkTo(folderId);
});

// ── 파일 화면 ──
async function openFile(id, { edit = false, note = "", failed = false, keepScroll = false } = {}) {
  const current = visit;
  try {
    const [opened] = await Promise.all([apiJson(`files/${id}`), loadTree()]);
    if (current !== visit) return;
    file = opened;
  } catch (error) {
    if (current !== visit) return;
    file = null;
    await openFolder(null);
    return setStatus("folder-status", error.message, true);
  }
  draft = null;
  folderId = file.folderId;
  reveal(folderId);
  show("file", file.name);
  if (!keepScroll) scrollTo(0, 0);
  redrawTree();
  drawPath($("file-path"), folderId, file.name);
  openChat({ fileId: file.id, name: file.name });
  $("file-date").textContent = `${formatDate(file.updatedAt)} 수정`;
  $("file-bar").hidden = false;
  $("summarize").textContent = readCard(file.content) ? "다시 요약" : "요약";
  $("follow-question").disabled = false;
  $("follow-submit").textContent = "질문하기";
  setMode(edit ? "edit" : "preview");
  setStatus("status", note, failed);
}

// 편집기는 처음 쓸 때 불러옵니다. 못 불러와도 나머지 기능과 마크다운 편집은 그대로 쓸 수 있습니다.
let blockEditor;
const loadBlockEditor = () =>
  (blockEditor ??= import("./editor.js").then(({ createEditor }) => createEditor($("blocks"), (markdown) => (draft = markdown))));

async function openBlocks() {
  const current = visit;
  const waiting = () => current === visit && mode === "edit";
  try {
    const editor = await loadBlockEditor();
    if (!waiting()) return;
    editor.open(draft);
    $("blocks").hidden = false;
    editor.focus();
  } catch (error) {
    console.error(error);
    if (!waiting()) return;
    setMode("source");
    setStatus("status", "편집기를 불러오지 못해 마크다운으로 열었어요. start.bat을 다시 실행해 주세요.", true);
  }
}

/** 미리보기, 편집, 마크다운을 오갑니다. 저장하기 전에도 미리보기로 확인할 수 있습니다. */
function setMode(next) {
  mode = next;
  const editing = mode !== "preview";
  if (editing) draft ??= file.content;
  for (const name of ["preview", "edit", "source"]) $(`tab-${name}`).setAttribute("aria-pressed", name === mode);
  $("editor").hidden = mode !== "source";
  $("preview").hidden = editing;
  $("blocks").hidden = true; // 내용을 다 채운 뒤 openBlocks에서 보여줍니다.
  if (mode === "edit") openBlocks();
  else if (mode === "source") {
    $("editor").value = draft;
    $("editor").focus();
  } else if (!isDirty()) draft = null;
  if (!editing) {
    const content = draft ?? file.content;
    if (content.trim()) render($("preview"), content);
    else $("preview").innerHTML = '<p class="muted">빈 파일이에요. 편집을 눌러 기록하거나 아래에서 AI에게 물어보세요.</p>';
  }
  $("edit-tools").hidden = draft === null;
  $("follow-form").hidden = $("view-tools").hidden = draft !== null;
}
$("tab-preview").addEventListener("click", () => setMode("preview"));
$("tab-edit").addEventListener("click", () => mode !== "edit" && setMode("edit"));
$("tab-source").addEventListener("click", () => mode !== "source" && setMode("source"));
$("editor").addEventListener("input", () => (draft = $("editor").value));

$("cancel").addEventListener("click", () => {
  if (isDirty() && !confirm("고친 내용을 버릴까요?")) return;
  draft = null;
  setStatus("status", "");
  setMode("preview");
});

async function save() {
  const current = visit;
  $("save").disabled = true;
  try {
    file = await apiJson(`files/${file.id}`, "PATCH", { content: draft });
    if (current === visit) {
      draft = null;
      $("file-date").textContent = `${formatDate(file.updatedAt)} 수정`;
      setMode("preview");
      setStatus("status", "저장했어요.");
    }
  } catch (error) {
    setStatus("status", error.message, true);
  }
  $("save").disabled = false;
}
$("save").addEventListener("click", save);
addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && draft !== null) {
    event.preventDefault();
    if (!$("save").disabled) save();
  }
});

// 브라우저의 인쇄 창을 엽니다. 문서 모양은 style.css의 @media print에서 정합니다.
$("save-pdf").addEventListener("click", () => {
  const title = document.title;
  document.title = file.name; // PDF의 기본 파일 이름
  addEventListener("afterprint", () => (document.title = title), { once: true });
  window.print();
});

// ── 만들기, 이름·위치 바꾸기 ──
let submitName = null; // 창에서 확인을 눌렀을 때 할 일

function askName({ title, button, name = "", place, except, submit }) {
  $("name-title").textContent = title;
  $("name-submit").textContent = button;
  $("name-input").value = name;
  $("name-place").replaceChildren(...folderChoices(except).map(([id, label]) => new Option(label, id)));
  $("name-place").value = place ?? "";
  $("name-error").textContent = "";
  submitName = submit;
  $("name-dialog").showModal();
  $("name-input").select();
}
$("name-cancel").addEventListener("click", () => $("name-dialog").close());
$("name-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("name-submit").disabled = true;
  try {
    await submitName($("name-input").value, $("name-place").value || null);
    $("name-dialog").close();
  } catch (error) {
    if (error.code === "same-name") showSameName(`${error.message} 다른 이름을 써 주세요.`);
    else $("name-error").textContent = error.message;
  }
  $("name-submit").disabled = false;
});

/** 이름이 겹친다고 알리는 창. 닫으면 이름을 바로 고칠 수 있게 입력창으로 돌아갑니다. */
function showSameName(text) {
  $("same-text").textContent = text;
  $("same-dialog").showModal();
}
$("same-dialog").addEventListener("close", () => {
  if ($("name-dialog").open) $("name-input").select();
});

const leavingDraft = () => isDirty() && !confirm("저장하지 않은 내용이 있어요. 저장하지 않고 계속할까요?");

function newFolder() {
  if (leavingDraft()) return;
  askName({
    title: "새 폴더", button: "만들기", place: folderId,
    submit: async (name, parentId) => {
      const folder = await apiJson("folders", "POST", { name, parentId });
      draft = null;
      location.hash = linkTo(folder.id);
    },
  });
}
function newFile() {
  if (leavingDraft()) return;
  askName({
    title: "새 파일", button: "만들기", place: folderId,
    submit: async (name, place) => {
      const created = await apiJson("files", "POST", { name, folderId: place });
      if (running) await api("files/stop", "POST");
      draft = null;
      visit++;
      history.pushState(null, "", `#/file/${created.id}`);
      await openFile(created.id, { edit: true });
    },
  });
}
for (const id of ["new-folder", "tree-new-folder"]) $(id).addEventListener("click", newFolder);
for (const id of ["new-file", "tree-new-file"]) $(id).addEventListener("click", newFile);

$("folder-edit").addEventListener("click", () => {
  const { id, name, parentId } = findFolder(folderId);
  askName({
    title: "폴더 이름·위치 바꾸기", button: "바꾸기", name, place: parentId, except: id,
    submit: async (newName, newParent) => {
      await api(`folders/${id}`, "PATCH", { name: newName, parentId: newParent });
      await openFolder(id);
    },
  });
});
$("file-edit").addEventListener("click", () => {
  const { id, name } = file;
  askName({
    title: "파일 이름·위치 바꾸기", button: "바꾸기", name, place: file.folderId,
    submit: async (newName, newFolder) => {
      await api(`files/${id}`, "PATCH", { name: newName, folderId: newFolder });
      await openFile(id);
    },
  });
});

// ── 끌어서 옮기기 ── data-drop이 있는 곳에 놓을 수 있습니다. 값은 폴더 id이고, 비어 있으면 맨 위입니다.
let dragged = null; // 끌고 있는 항목 { kind, id }

function dropTarget(event) {
  const place = event.target.closest?.("[data-drop]");
  if (!dragged || !place) return undefined;
  const id = place.dataset.drop || null;
  return canMove(dragged, id) ? { id, place } : undefined;
}

/** 놓으면 들어갈 폴더를 표시합니다. 파일 위에 있어도 그 파일이 든 폴더가 표시됩니다. */
function markTarget(target) {
  for (const element of document.querySelectorAll(".drop-here")) element.classList.remove("drop-here");
  if (!target) return;
  const rows = target.id ? document.querySelectorAll(`a[data-kind="folder"][data-id="${target.id}"]`) : [$("tree")];
  for (const row of rows) row.classList.add("drop-here");
  if (target.place.dataset.kind !== "file") target.place.classList.add("drop-here");
}

document.addEventListener("dragstart", (event) => {
  const item = event.target.closest?.("a[data-kind]");
  dragged = item ? { kind: item.dataset.kind, id: item.dataset.id } : null;
  if (!item) return;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", item.querySelector(".name").textContent);
});
document.addEventListener("dragover", (event) => {
  if (!dragged) return;
  const target = dropTarget(event);
  if (target) {
    event.preventDefault(); // 놓을 수 있는 곳임을 브라우저에 알립니다.
    event.dataTransfer.dropEffect = "move";
  }
  markTarget(target);
});
document.addEventListener("drop", (event) => {
  const target = dropTarget(event);
  if (!target) return;
  event.preventDefault();
  const item = dragged;
  dragged = null;
  markTarget(null);
  move(item, target.id);
});
document.addEventListener("dragend", () => {
  dragged = null;
  markTarget(null);
});

/** 열어 둔 파일이 옮겨졌을 때, 편집 중인 내용은 건드리지 않고 위치 표시만 바꿉니다. */
function updatePlace() {
  folderId = file.folderId = findFile(file.id)?.folderId ?? null;
  drawPath($("file-path"), folderId, file.name);
}

async function move({ kind, id }, target, canUndo = true) {
  const item = kind === "folder" ? findFolder(id) : findFile(id);
  const from = (kind === "folder" ? item.parentId : item.folderId) ?? null;
  const statusId = () => ($("folder").hidden ? "status" : "folder-status");
  const current = visit;
  try {
    await api(`${kind}s/${id}`, "PATCH", kind === "folder" ? { parentId: target } : { folderId: target });
    await loadTree();
  } catch (error) {
    if (error.code === "same-name") return showSameName(`${error.message} 이름을 바꾼 뒤 옮겨 주세요.`);
    return setStatus(statusId(), error.message, true);
  }
  reveal(target);
  redrawTree();
  if (current !== visit) return;
  if (!$("folder").hidden) await openFolder(folderId);
  else if (file) {
    updatePlace();
  }
  if (current !== visit || running) return;
  const place = target ? `'${findFolder(target)?.name}' 폴더` : "맨 위";
  setStatus(statusId(), canUndo ? `'${item.name}'을(를) ${place}로 옮겼어요. ` : `'${item.name}'을(를) 원래 자리로 되돌렸어요.`);
  if (!canUndo) return;
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "link";
  undo.textContent = "되돌리기";
  undo.addEventListener("click", () => move({ kind, id }, from, false));
  $(statusId()).append(undo);
}

// ── 삭제 ──
let confirmDelete = null;

function askDelete(title, text, action) {
  $("delete-title").textContent = title;
  $("delete-text").textContent = text;
  confirmDelete = action;
  $("delete-dialog").returnValue = "";
  $("delete-dialog").showModal();
}
$("delete-dialog").addEventListener("close", async () => {
  if ($("delete-dialog").returnValue !== "delete") return;
  try {
    await confirmDelete();
  } catch (error) {
    setStatus(file ? "status" : "folder-status", error.message, true);
  }
});
$("file-delete").addEventListener("click", () => {
  const { id, name, folderId: parent } = file;
  askDelete(`'${name}' 파일을 삭제할까요?`, "되돌릴 수 없어요.", async () => {
    await api(`files/${id}`, "DELETE");
    location.replace(linkTo(parent));
  });
});
$("folder-delete").addEventListener("click", () => {
  const { id, name, parentId } = findFolder(folderId);
  const inside = countInside(id);
  const text = inside.folders || inside.files
    ? `안에 있는 폴더 ${inside.folders}개와 파일 ${inside.files}개도 함께 지워지고, 되돌릴 수 없어요.`
    : "빈 폴더예요.";
  askDelete(`'${name}' 폴더를 삭제할까요?`, text, async () => {
    await api(`folders/${id}`, "DELETE");
    location.replace(linkTo(parentId));
  });
});

// ── AI에게 묻기 ──
const NOTES = {
  max_tokens: "답이 길어 중간에 끊겼어요. '끊긴 곳부터 이어서 써 주세요'라고 물어보세요.",
  refusal: "이 질문에는 답할 수 없어요. 다르게 물어봐 주세요.",
  stopped: "중단했어요. 여기까지의 내용은 저장했습니다.",
};

/** 파일을 요약해 맨 위에 카드로 넣습니다. */
$("summarize").addEventListener("click", async () => {
  if (running) return;
  const current = visit;
  const { id } = file;
  running = true;
  $("file-bar").hidden = true;
  $("follow-question").disabled = true;
  $("follow-submit").textContent = "중단";
  scrollTo(0, 0);
  const waiting = waitingStatus("status", "한눈에 볼 수 있게 요약하고 있어요…");
  $("status").scrollIntoView({ block: "nearest" });
  let last, problem = "";
  try {
    for await (const line of readLines(await api(`files/${id}/summary`, "POST", {}))) {
      if (line.retry) waiting.set(retryText(line.retry));
      if ("saved" in line) last = line;
    }
    if (!last) problem = "서버와 연결이 끊어졌습니다. 다시 시도해 주세요.";
  } catch (error) {
    problem = error instanceof TypeError ? "서버와 연결이 끊어졌습니다. 다시 시도해 주세요." : error.message;
  }
  waiting.stop();
  running = false;
  if (current !== visit) return;
  problem ||= last.error ?? "";
  const note = problem || (last.saved ? "" : last.stopReason === "stopped" ? "요약을 중단했어요." : "요약하지 못했어요. 다시 시도해 주세요.");
  await openFile(id, { note, failed: Boolean(problem) });
});

/**
 * 답을 실시간으로 보여줍니다. 파일을 보는 중이면 그 파일 끝에, 아니면 지금 폴더에 새 파일로 저장됩니다.
 * solve가 있으면 질문 대신 문제 풀이를 보냅니다. 저장되면 true를 반환합니다.
 */
async function ask(question, solve) {
  const current = visit;
  const target = file;
  running = true;
  if (!target) {
    show("file", question);
    scrollTo(0, 0);
    drawPath($("file-path"), folderId, question);
    $("file-date").textContent = "";
    $("preview").replaceChildren();
    $("preview").hidden = false;
    $("editor").hidden = $("blocks").hidden = true;
  }
  $("file-bar").hidden = true;
  $("follow-form").hidden = false;
  $("follow-question").disabled = true;
  $("follow-submit").textContent = "중단";
  const waiting = waitingStatus("status", solve ? "문제와 코드를 꼼꼼히 살펴보고 있어요…" : "설명을 준비하고 있어요…");

  const live = document.createElement("div");
  $("preview").append(live);
  let id, text = "", draft = "", last, frame = 0, connection = "";
  try {
    const response = solve
      ? await api("solve", "POST", { ...solve, folderId })
      : await api(target ? `files/${target.id}/ask` : "files/ask", "POST", { question, folderId });
    for await (const line of readLines(response)) {
      if (line.id) id = line.id;
      if (current !== visit) waiting.stop();
      else if (line.retry) waiting.set(retryText(line.retry));
      if (line.text) {
        if (!text && target) requestAnimationFrame(() => live.scrollIntoView({ block: "start" }));
        else if (current === visit) waiting.set("설명을 쓰고 있어요…");
        text += line.text;
      }
      if (line.text || "draft" in line) {
        draft = line.draft ?? ""; // 아직 끝나지 않은 줄
        frame ||= requestAnimationFrame(() => { frame = 0; render(live, text + draft); });
      }
      if ("saved" in line) last = line;
    }
    if (!last) connection = "서버와 연결이 끊어졌습니다. 폴더에서 다시 확인해 주세요.";
  } catch (error) {
    connection = error instanceof TypeError ? "서버와 연결이 끊어졌습니다. 폴더에서 다시 확인해 주세요." : error.message;
  }
  waiting.stop();
  cancelAnimationFrame(frame);
  running = false;
  if (current !== visit) return Boolean(last?.saved); // 이미 다른 화면으로 옮긴 경우

  const failed = Boolean(connection || last?.error);
  let note = connection || last.error || (NOTES[last.stopReason] ?? "");
  if (last?.saved) {
    if (solve) note ||= `${last.by}가 봐 준 풀이예요.`;
    if (last.error) note += " 여기까지는 저장했으니 '끊긴 곳부터 이어서 써 주세요'라고 물어보세요.";
    if (!target) history.pushState(null, "", `#/file/${id}`);
    await openFile(id, { note, failed, keepScroll: true });
    return true;
  }
  // 답을 받지 못했으면 질문을 입력창에 되돌려 다시 시도하기 쉽게 합니다.
  if (last?.stopReason === "stopped") note = "중단했어요.";
  if (solve) {
    await openSolve(folderId); // 올린 이미지와 코드는 그대로 남아 있습니다.
    setStatus("solve-status", note, failed);
  } else if (target) {
    await openFile(target.id, { note, failed, keepScroll: true });
    $("follow-question").value = question;
  } else {
    await openFolder(folderId);
    $("new-question").value = question;
    setStatus("folder-status", note, failed);
  }
}

connectForm("new-form", "new-question", () => running, "folder-status", ask);
connectForm("follow-form", "follow-question", () => running, "status", ask);

setupSolve((solve) => ask("문제 풀이", solve));

// ── 챗봇 ── 정리한 노트가 올라오면 목록과 트리를 새로 그립니다.
setupChat(async (noteFolderId) => {
  if (chatWindow || !username) return;
  await loadTree();
  reveal(noteFolderId); // 정리 노트가 들어간 폴더를 트리에서 펼칩니다.
  if (!$("folder").hidden) return openFolder(folderId);
  if (file) updatePlace(); // 원본이 새 폴더로 묶이면서 위치가 바뀌었을 수 있습니다.
  redrawTree();
});

// ── 시작 ── 이미 로그인되어 있으면 바로 폴더나 파일을 엽니다.
try {
  username = (await apiJson("auth/me")).username;
  restoreOpened(username);
} catch {
  // 로그인 전이면 로그인 화면으로 갑니다.
}
route();
