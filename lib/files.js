import { randomUUID } from "node:crypto";
import { Router } from "express";
import { summarySettings } from "../agent/explainer.js";
import { CARD_PROMPT } from "../agent/summary-prompt.js";
import { putSummary, readCard, splitSummary } from "../public/summary.js";
import * as db from "./db.js";
import { generate, stopJob } from "./generate.js";

const MAX_NAME = 80; // 폴더·파일 이름 글자 수
const MAX_QUESTION = 2000; // 질문 한 개의 글자 수
const MAX_CONTENT = 200_000; // 파일 한 개의 글자 수

const fail = (res, status, error) => res.status(status).json({ error });

export const treeHandler = (req, res) =>
  res.json({ folders: db.listFolders(req.user.id), files: db.listFiles(req.user.id) });

/** 이름과 위치를 검사합니다. 문제가 있으면 안내 문장을 반환합니다. */
function checkPlace(folders, name, parentId) {
  if (typeof name !== "string" || !name.trim()) return "이름을 입력해 주세요.";
  if (name.trim().length > MAX_NAME) return `이름은 ${MAX_NAME}자까지 쓸 수 있습니다.`;
  if (/[/\\\n]/.test(name)) return "이름에 / 와 \\ 는 쓸 수 없습니다.";
  if (parentId !== null && !folders.some((folder) => folder.id === parentId)) return "폴더를 찾을 수 없습니다.";
  return null;
}

/** 비교할 때는 대소문자를 구분하지 않습니다. "Sort"와 "sort"는 같은 이름입니다. */
const nameKey = (name) => name.trim().normalize("NFC").toLowerCase();

const sameName = (item, place, { id, parentId, name }) =>
  item.id !== id && place === parentId && nameKey(item.name) === nameKey(name);

// 폴더는 폴더끼리, 파일은 파일끼리만 비교합니다. 폴더와 파일은 이름이 같아도 됩니다. id는 자기 자신입니다.
const hasSameFolder = (userId, target) =>
  db.listFolders(userId).some((folder) => sameName(folder, folder.parentId, target));
const hasSameFile = (userId, target) => db.listFiles(userId).some((file) => sameName(file, file.folderId, target));

const failSameName = (res, name, kind) =>
  res.status(409).json({ code: "same-name", error: `같은 위치에 '${name.trim()}' ${kind} 이미 있어요.` });

// ── 폴더 ──
export const foldersRouter = Router();

foldersRouter.post("/", (req, res) => {
  const { name, parentId = null } = req.body ?? {};
  const folders = db.listFolders(req.user.id);
  const problem = checkPlace(folders, name, parentId);
  if (problem) return fail(res, 400, problem);
  const folder = { id: randomUUID(), parentId, name: name.trim() };
  if (hasSameFolder(req.user.id, folder)) return failSameName(res, folder.name, "폴더가");
  db.createFolder(req.user.id, folder);
  res.json(folder);
});

foldersRouter.patch("/:id", (req, res) => {
  const folders = db.listFolders(req.user.id);
  const current = folders.find((folder) => folder.id === req.params.id);
  if (!current) return fail(res, 404, "폴더를 찾을 수 없습니다.");
  const { name = current.name, parentId = current.parentId } = req.body ?? {};
  const problem = checkPlace(folders, name, parentId);
  if (problem) return fail(res, 400, problem);
  // 옮길 곳에서 위로 올라가다 자기 자신을 만나면, 폴더를 자기 안으로 넣으려는 것입니다.
  for (let id = parentId; id; id = folders.find((folder) => folder.id === id).parentId)
    if (id === current.id) return fail(res, 400, "폴더를 자기 안으로 옮길 수 없습니다.");
  const folder = { id: current.id, parentId, name: name.trim() };
  if (hasSameFolder(req.user.id, folder)) return failSameName(res, folder.name, "폴더가");
  db.updateFolder(req.user.id, folder);
  res.json(folder);
});

foldersRouter.delete("/:id", (req, res) => {
  db.deleteFolder(req.user.id, req.params.id);
  res.json({});
});

// ── AI에게 묻기 ──
/** 답변의 제목(# ...)을 파일 이름으로 씁니다. 제목이 없으면 fallback을 씁니다. */
export function nameFrom(fallback, answer) {
  const heading = answer.match(/^\s*# (.+)/)?.[1] ?? fallback;
  return heading.replace(/[*`]/g, "").replace(/[/\\]/g, "·").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
}

/** AI가 만든 글은 버릴 수 없으므로, 이름이 겹치면 막는 대신 뒤에 (2), (3)을 붙입니다. */
export function freeName(userId, parentId, name) {
  const base = name.slice(0, MAX_NAME - 6);
  let result = base;
  for (let number = 2; hasSameFile(userId, { parentId, name: result }); number++) result = `${base} (${number})`;
  return result;
}

/** 같은 위치에 이름이 같은 폴더가 있으면 뒤에 (2), (3)을 붙인 이름을 반환합니다. */
export function freeFolderName(userId, parentId, name) {
  let result = name;
  for (let number = 2; hasSameFolder(userId, { parentId, name: result }); number++) result = `${name.slice(0, MAX_NAME - 6)} (${number})`;
  return result;
}

/** file이 있으면 답을 그 파일 끝에 덧붙이고, 없으면 folderId 폴더에 새 파일을 만듭니다. */
function answer(req, res, file) {
  const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
  const folderId = req.body?.folderId ?? null;
  if (!question) return fail(res, 400, "질문을 입력해 주세요.");
  if (question.length > MAX_QUESTION) return fail(res, 400, `질문은 ${MAX_QUESTION}자까지 쓸 수 있습니다.`);
  if (file && file.content.length > MAX_CONTENT / 2)
    return fail(res, 400, "파일이 너무 길어 질문할 수 없습니다. 새 파일로 나눠 주세요.");

  const userId = req.user.id;
  const id = file?.id ?? randomUUID();
  const header = file ? db.quoteQuestion(question) : "";
  const content = file ? `<문서>\n${file.content}\n</문서>\n\n이 문서에 대한 질문: ${question}` : question;
  return generate(req, res, {
    id,
    header,
    messages: [{ role: "user", content }],
    save(text) {
      if (file) return { saved: db.appendToFile(userId, id, header + text) };
      const exists = db.listFolders(userId).some((folder) => folder.id === folderId);
      const parentId = exists ? folderId : null;
      db.createFile(userId, { id, folderId: parentId, name: freeName(userId, parentId, nameFrom(question, text)), content: text });
      return { saved: true };
    },
  });
}

// ── 파일 ──
export const filesRouter = Router();

filesRouter.post("/", (req, res) => {
  const { name, folderId = null } = req.body ?? {};
  const problem = checkPlace(db.listFolders(req.user.id), name, folderId);
  if (problem) return fail(res, 400, problem);
  const file = { id: randomUUID(), folderId, name: name.trim(), content: "" };
  if (hasSameFile(req.user.id, { ...file, parentId: folderId })) return failSameName(res, file.name, "파일이");
  db.createFile(req.user.id, file);
  res.json(file);
});

filesRouter.post("/ask", (req, res) => answer(req, res, null));

filesRouter.post("/stop", async (req, res) => {
  await stopJob(req.user.id);
  res.json({});
});

filesRouter.param("id", (req, res, next, id) => {
  req.file = db.findFile(req.user.id, id);
  if (!req.file) return fail(res, 404, "파일을 찾을 수 없습니다.");
  next();
});

filesRouter.get("/:id", (req, res) => res.json(req.file));

filesRouter.post("/:id/ask", (req, res) => answer(req, res, req.file));

/** 파일을 요약해 맨 위에 넣습니다. 이미 요약이 있으면 새것으로 바꿉니다. */
filesRouter.post("/:id/summary", (req, res) => {
  const { id, content } = req.file;
  const source = splitSummary(content)[1].trim();
  if (source.length < 100) return fail(res, 400, "내용이 너무 짧아 요약할 것이 없습니다.");
  return generate(req, res, {
    kind: "요약",
    ai: { system: CARD_PROMPT, ...summarySettings() },
    messages: [{ role: "user", content: `<문서>\n${source.slice(0, 60_000)}\n</문서>\n\n이 문서의 요약 카드를 만들어 주세요.` }],
    save(text, { stopReason, error }) {
      if (error || stopReason !== "end") return { saved: false };
      const [summary] = splitSummary(text);
      if (!readCard(summary)) return { saved: false, error: "요약을 만들지 못했습니다. 다시 시도해 주세요." };
      const latest = db.findFile(req.user.id, id); // 요약하는 동안 고친 내용이 있어도 지우지 않습니다.
      if (!latest) return { saved: false, error: "파일이 삭제되었습니다." };
      db.updateFile(req.user.id, { ...latest, content: putSummary(latest.content, summary) });
      return { saved: true };
    },
  });
});

filesRouter.patch("/:id", (req, res) => {
  const { name = req.file.name, folderId = req.file.folderId, content = req.file.content } = req.body ?? {};
  const problem = checkPlace(db.listFolders(req.user.id), name, folderId);
  if (problem) return fail(res, 400, problem);
  // 내용만 저장할 때는 이름을 검사하지 않습니다.
  const renamed = name.trim() !== req.file.name || folderId !== req.file.folderId;
  if (renamed && hasSameFile(req.user.id, { id: req.file.id, parentId: folderId, name }))
    return failSameName(res, name, "파일이");
  if (typeof content !== "string" || content.length > MAX_CONTENT)
    return fail(res, 400, `내용은 ${MAX_CONTENT.toLocaleString("ko-KR")}자까지 쓸 수 있습니다.`);
  db.updateFile(req.user.id, { id: req.file.id, folderId, name: name.trim(), content });
  res.json(db.findFile(req.user.id, req.file.id));
});

filesRouter.delete("/:id", (req, res) => {
  db.deleteFile(req.user.id, req.file.id);
  res.json({});
});
