import { fileURLToPath } from "node:url";
import express from "express";
import { loadEnv } from "./lib/env.js";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
loadEnv();

// .env를 읽은 다음에 불러와야 설정값이 반영됩니다.
const { authRouter, requireUser } = await import("./lib/auth.js");
const { filesRouter, foldersRouter, treeHandler } = await import("./lib/files.js");
const { hasAI } = await import("./agent/explainer.js");
const { chatRouter } = await import("./lib/chat.js");
const { imagesRouter, solveRouter } = await import("./lib/solve.js");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path("public")));
app.use("/vendor/marked.js", express.static(path("node_modules/marked/lib/marked.esm.js")));
app.use("/vendor/purify.js", express.static(path("node_modules/dompurify/dist/purify.es.mjs")));
// 노션식 편집기(ProseMirror). 브라우저는 index.html의 importmap을 보고 찾습니다.
for (const name of ["model", "state", "view", "transform", "commands", "keymap", "inputrules", "history", "schema-list", "tables", "markdown", "dropcursor", "gapcursor"])
  app.use(`/vendor/prosemirror-${name}.js`, express.static(path(`node_modules/prosemirror-${name}/dist/index.js`)));
app.use("/vendor/orderedmap.js", express.static(path("node_modules/orderedmap/dist/index.js")));
app.use("/vendor/rope-sequence.js", express.static(path("node_modules/rope-sequence/dist/index.js")));
app.use("/vendor/w3c-keyname.js", express.static(path("node_modules/w3c-keyname/index.js")));

app.use("/api/auth", authRouter);
app.get("/api/tree", requireUser, treeHandler);
app.use("/api/folders", requireUser, foldersRouter);
app.use("/api/files", requireUser, filesRouter);
app.use("/api/chat", requireUser, chatRouter);
app.use("/api/images", requireUser, imagesRouter);
app.use("/api/solve", requireUser, solveRouter);

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.status ?? 500;
  if (status >= 500) console.error(error);
  res.status(status).json({ error: status >= 500 ? "서버에 문제가 생겼습니다." : status === 413 ? "너무 커서 올릴 수 없습니다." : "잘못된 요청입니다." });
});

const port = Number(process.env.PORT) || 3000;
// 내 컴퓨터에서만 접속됩니다. 공개하려면 가입 제한과 계정별 사용량 제한을 먼저 추가하세요.
app.listen(port, "127.0.0.1", (error) => {
  if (error?.code === "EADDRINUSE") {
    console.error(`이미 ${port}번 포트에서 실행 중입니다. 기존 창을 닫고 다시 실행해 주세요.`);
    process.exit(1);
  }
  if (error) throw error;
  console.log(`http://localhost:${port} 에서 실행 중입니다. 끄려면 이 창을 닫으세요.`);
  hasAI().then((ready) => {
    if (!ready) console.log("주의: 연결된 AI가 없어 설명은 만들 수 없습니다. README의 'AI 연결하기'를 참고해 주세요.");
  });
});
