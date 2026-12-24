import { randomUUID } from "node:crypto";
import express, { Router } from "express";
import { SOLVE_PROMPT } from "../agent/solve-prompt.js";
import { splitSummary } from "../public/summary.js";
import * as db from "./db.js";
import { freeName, nameFrom } from "./files.js";
import { generate } from "./generate.js";

const MAX_IMAGES = 4;
const MAX_CODE = 30_000;
const MAX_NOTE = 3000;
const LANGUAGES = { python: "Python", java: "Java", cpp: "C++", c: "C", javascript: "JavaScript" };

/** 파일 이름이나 헤더를 믿지 않고, 실제 내용의 첫 부분으로 이미지 형식을 확인합니다. */
function imageType(data) {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

export const imagesRouter = Router();

imagesRouter.post("/", express.raw({ type: "image/*", limit: "5mb" }), (req, res) => {
  const type = Buffer.isBuffer(req.body) && imageType(req.body);
  if (!type) return res.status(400).json({ error: "PNG, JPG, WEBP 이미지만 올릴 수 있습니다." });
  const id = randomUUID();
  db.addImage(req.user.id, { id, type, data: req.body });
  res.json({ id });
});

imagesRouter.get("/:id", (req, res) => {
  const image = db.findImage(req.user.id, req.params.id);
  if (!image) return res.status(404).json({ error: "이미지를 찾을 수 없습니다." });
  res.set({ "Content-Type": image.type, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=31536000, immutable" });
  res.end(image.data);
});

/** 코드 안에 ```가 있어도 깨지지 않게, 더 긴 울타리로 감쌉니다. */
function fence(code, language) {
  const longest = Math.max(2, ...[...code.matchAll(/`+/g)].map((match) => match[0].length));
  const mark = "`".repeat(longest + 1);
  return `${mark}${language}\n${code}\n${mark}`;
}

/** AI가 쓴 글에 문제 이미지와 학생의 코드를 끼워 넣습니다. 다시 볼 때 편하도록 정리를 맨 위로 올립니다. */
function compose(text, { images, note, code, language }) {
  const [, title = "# 문제 풀이", body] = text.match(/^\s*(# .+)?\n?([\s\S]*)$/);
  const [summary, rest] = splitSummary(body);
  const parts = [title];
  if (summary) parts.push(summary);
  if (images.length || note) parts.push("## 문제");
  images.forEach((image, index) => parts.push(`![문제 이미지 ${index + 1}](/api/images/${image.id})`));
  if (note) parts.push(note);
  parts.push("## 내가 쓴 코드", fence(code, language), rest.trim());
  return parts.join("\n\n") + "\n";
}

export const solveRouter = Router();

solveRouter.post("/", (req, res) => {
  const userId = req.user.id;
  const { images: imageIds = [], folderId = null } = req.body ?? {};
  const text = (value) => (typeof value === "string" ? value : "");
  const code = text(req.body?.code).replace(/\s+$/, "");
  const note = text(req.body?.note).trim();
  const language = Object.hasOwn(LANGUAGES, req.body?.language) ? req.body.language : "";
  const fail = (error) => res.status(400).json({ error });

  if (!Array.isArray(imageIds) || imageIds.length > MAX_IMAGES) return fail(`이미지는 ${MAX_IMAGES}장까지 올릴 수 있습니다.`);
  const images = imageIds.map((id) => db.findImage(userId, String(id)));
  if (images.includes(undefined)) return fail("이미지를 찾을 수 없습니다. 다시 올려 주세요.");
  if (!images.length && !note) return fail("문제 이미지를 올리거나 문제 설명을 적어 주세요.");
  if (!code.trim()) return fail("내가 쓴 코드를 넣어 주세요.");
  if (code.length > MAX_CODE) return fail(`코드는 ${MAX_CODE.toLocaleString("ko-KR")}자까지 쓸 수 있습니다.`);
  if (note.length > MAX_NOTE) return fail(`문제 설명은 ${MAX_NOTE.toLocaleString("ko-KR")}자까지 쓸 수 있습니다.`);

  const id = randomUUID();
  const content = [
    images.length ? `문제 이미지 ${images.length}장을 함께 보냅니다.` : "문제 이미지는 없습니다.",
    note && `<문제 설명>\n${note}\n</문제 설명>`,
    `<내 코드 언어="${LANGUAGES[language] ?? "알 수 없음"}">\n${code}\n</내 코드>`,
  ];
  return generate(req, res, {
    kind: "문제",
    id,
    // 코드가 맞는지 따지는 일이라 깊이 생각하게 합니다. 그만큼 첫 글자가 늦습니다.
    ai: { task: "solve", system: SOLVE_PROMPT, effort: "high", firstWordLimit: 60_000 },
    messages: [{ role: "user", content: content.filter(Boolean).join("\n\n"), images }],
    save(answer, { stopReason }) {
      // 제목 없이 끝난 답은 "문제를 읽을 수 없으니 다시 보내 달라"는 뜻입니다. 저장하지 않고 올리던 화면에 보여줍니다.
      if (stopReason === "end" && !/^\s*# /.test(answer)) return { saved: false, error: answer.trim().slice(0, 400) };
      return db.transaction(() => {
        const exists = db.listFolders(userId).some((folder) => folder.id === folderId);
        const parentId = exists ? folderId : null;
        const name = freeName(userId, parentId, nameFrom("문제 풀이", answer));
        db.createFile(userId, { id, folderId: parentId, name, content: compose(answer, { images, note, code, language }) });
        db.attachImages(userId, imageIds, id);
        return { saved: true };
      });
    },
  });
});
