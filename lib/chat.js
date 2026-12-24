import { randomUUID } from "node:crypto";
import { Router } from "express";
import { chatSettings, summarySettings } from "../agent/explainer.js";
import { CHAT_PROMPT, SUMMARY_PROMPT } from "../agent/chat-prompt.js";
import * as db from "./db.js";
import { freeFolderName, freeName, nameFrom } from "./files.js";
import { generate } from "./generate.js";

const MAX_QUESTION = 2000; // 질문 한 개의 글자 수
const MAX_HISTORY = 30; // 챗봇이 기억하는 최근 말풍선 수
const MAX_TEXT = 60_000; // 챗봇에게 보여주는 폴더나 파일 내용의 글자 수
const SUGGEST_EVERY = 3; // 챗봇이 먼저 권하지 않아도, 질문이 이만큼 쌓일 때마다 정리를 권합니다.

/** 폴더와 그 안쪽 폴더의 파일을 최근에 고친 순서로 모읍니다. folderId가 null이면 전체입니다. */
function filesInside(userId, folderId) {
  const folders = db.listFolders(userId);
  const pathOf = (id) => {
    const path = [];
    for (let folder = folders.find((item) => item.id === id); folder; folder = folders.find((item) => item.id === folder.parentId))
      path.unshift(folder);
    return path;
  };
  return db
    .listFiles(userId)
    .map((file) => ({ ...file, path: pathOf(file.folderId) }))
    .filter((file) => folderId === null || file.path.some((folder) => folder.id === folderId))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 챗봇에게 보여줄 폴더 내용. 너무 길면 최근 파일부터 담고, 나머지는 이름만 알려줍니다. */
function describeFolder(userId, folderId) {
  const name = db.listFolders(userId).find((folder) => folder.id === folderId)?.name ?? "맨 위 (전체 폴더)";
  const parts = [];
  const omitted = [];
  let left = MAX_TEXT;
  for (const file of filesInside(userId, folderId)) {
    const label = [...file.path.map((folder) => folder.name), file.name].join(" / ");
    const { content } = db.findFile(userId, file.id);
    if (left < 500) omitted.push(label);
    else {
      const cut = content.length > left;
      parts.push(`<파일 이름="${label.replaceAll('"', "'")}">\n${content.slice(0, left)}${cut ? "\n(길어서 뒷부분 생략)" : ""}\n</파일>`);
      left -= content.length;
    }
  }
  if (omitted.length) parts.push(`(내용을 싣지 못한 파일: ${omitted.join(", ")})`);
  return `<폴더 이름="${name.replaceAll('"', "'")}">\n${parts.join("\n\n") || "(아직 파일이 없음)"}\n</폴더>`;
}

/** 파일 채팅에서 챗봇에게 보여줄 파일 내용 */
function describeFile({ name, content }) {
  const cut = content.length > MAX_TEXT ? "\n(길어서 뒷부분 생략)" : "";
  return `<파일 이름="${name.replaceAll('"', "'")}">\n${content.slice(0, MAX_TEXT) || "(빈 파일)"}${cut}\n</파일>`;
}

/** 마지막으로 정리해 올린 뒤에 나눈 대화 */
function openMessages(userId, place) {
  const messages = db.listChat(userId, place);
  return messages.slice(messages.findLastIndex((message) => message.role === "saved") + 1);
}

/**
 * 정리 노트를 넣을 폴더의 id를 정합니다.
 * 폴더 채팅이면 그 폴더에 바로 넣습니다. 파일 채팅이면 원본과 노트를 한 폴더로 묶습니다.
 * 처음 정리할 때 원본이 있던 자리에 같은 이름의 폴더를 만들고, 원본을 그 안으로 옮깁니다.
 */
function placeForNote(userId, { folderId, file }) {
  if (!file) return { folderId };
  const folders = db.listFolders(userId);
  if (folders.find((folder) => folder.id === file.folderId)?.notesFor) return { folderId: file.folderId }; // 이미 묶여 있음
  const linked = folders.find((folder) => folder.notesFor === file.id);
  if (linked) return { folderId: linked.id }; // 묶은 뒤에 원본만 밖으로 꺼낸 경우, 원본은 그대로 둡니다.

  const group = {
    id: randomUUID(),
    parentId: file.folderId,
    name: freeFolderName(userId, file.folderId, file.name),
    notesFor: file.id,
  };
  db.createFolder(userId, group);
  db.moveFile(userId, file.id, group.id);
  return { folderId: group.id, grouped: group.name };
}

export const chatRouter = Router();

// 모든 요청은 어느 채팅인지 함께 보냅니다. 파일(file)이 있으면 파일 채팅, 없으면 폴더 채팅이고, 둘 다 없으면 맨 위 폴더입니다.
chatRouter.use((req, res, next) => {
  const fileId = req.query.file || req.body?.fileId || null;
  const folderId = req.query.folder || req.body?.folderId || null;
  const file = fileId && db.findFile(req.user.id, fileId);
  if (fileId && !file) return res.status(404).json({ error: "파일을 찾을 수 없습니다." });
  if (folderId && !db.listFolders(req.user.id).some((folder) => folder.id === folderId))
    return res.status(404).json({ error: "폴더를 찾을 수 없습니다." });
  req.place = file ? { fileId, file } : { folderId };
  next();
});

chatRouter.get("/", (req, res) => {
  const { file, folderId } = req.place;
  res.json({
    messages: db.listChat(req.user.id, req.place),
    files: file ? 1 : filesInside(req.user.id, folderId).length,
    hasCode: file ? /^\s*```/m.test(file.content) : false,
  });
});

chatRouter.delete("/", (req, res) => {
  db.clearChat(req.user.id, req.place);
  res.json({});
});

chatRouter.post("/", (req, res) => {
  const { user, place } = req;
  const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
  if (!question) return res.status(400).json({ error: "질문을 입력해 주세요." });
  if (question.length > MAX_QUESTION)
    return res.status(400).json({ error: `질문은 ${MAX_QUESTION}자까지 쓸 수 있습니다.` });

  const open = openMessages(user.id, place);
  const messages = [...open.slice(-MAX_HISTORY), { role: "user", content: question }]
    .map(({ role, content }) => ({ role, content }));
  messages[0].content = `${place.file ? describeFile(place.file) : describeFolder(user.id, place.folderId)}\n\n${messages[0].content}`;

  // 챗봇은 정리할 때가 되면 답 끝에 [[정리]], 올려 달라는 말을 들으면 [[올리기]]를 붙입니다. 화면에는 보이지 않습니다.
  let mark = null;
  const filter = (line) =>
    line.replace(/\s*\[\[(정리|올리기)\]\]\s*$/, (_, word) => {
      mark = word;
      return "\n";
    });

  return generate(req, res, {
    kind: "챗봇",
    ai: { system: CHAT_PROMPT, ...chatSettings() },
    messages,
    filter,
    filterDraft: (line) => line.replace(/\s*\[(\[[가-힣]*\]{0,2})?$/, ""), // 쓰다 만 표시도 숨깁니다.
    save(text, { stopReason }) {
      db.addChat(user.id, place, [
        { role: "user", content: question },
        { role: "assistant", content: text.trim() },
      ]);
      const asked = open.filter((message) => message.role === "user").length + 1;
      const done = stopReason === "end";
      return {
        saved: true,
        publish: done && mark === "올리기" && open.length > 0,
        suggest: done && (mark === "정리" || asked % SUGGEST_EVERY === 0),
      };
    },
  });
});

/** 대화를 정리한 파일을 만들어 올립니다. */
chatRouter.post("/publish", (req, res) => {
  const { user, place } = req;
  const open = openMessages(user.id, place);
  if (!open.length) return res.status(400).json({ error: "정리할 대화가 없습니다. 먼저 질문해 주세요." });
  const talk = open
    .map(({ role, content }) => (role === "user" ? `[학생]\n${content}` : `[챗봇]\n${content}`))
    .join("\n\n");
  const source = place.file ? `<원본>\n${describeFile(place.file)}\n</원본>\n\n` : "";
  return generate(req, res, {
    kind: "정리",
    ai: { system: SUMMARY_PROMPT, ...summarySettings() },
    messages: [{ role: "user", content: `${source}<대화>\n${talk}\n</대화>\n\n이 대화를 정리 노트로 만들어 주세요.` }],
    save(text, { stopReason, error }) {
      if (error || stopReason !== "end") return { saved: false }; // 반쪽짜리 정리는 올리지 않습니다.
      return db.transaction(() => {
        const id = randomUUID();
        const { folderId, grouped } = placeForNote(user.id, place);
        const name = freeName(user.id, folderId, nameFrom("대화 정리", text));
        db.createFile(user.id, { id, folderId, name, content: text });
        db.addChat(user.id, place, [{ role: "saved", content: name, fileId: id }]);
        return { saved: true, fileId: id, name, folderId, grouped };
      });
    },
  });
});
