// 서버를 실제로 켜서 기본 기능을 검사합니다. AI는 가짜 서버로 대신하므로 API 키가 필요 없습니다. 실행: npm test
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
// .env의 진짜 키나 data/의 노트를 쓰지 않도록, 필요한 파일만 임시 폴더에 복사해 실행합니다.
const folder = mkdtempSync(join(tmpdir(), "algorithm-notes-test-"));
const calls = []; // 가짜 AI가 요청받은 모델 이름
let failWith = 0; // 0이 아니면 첫 요청을 이 상태 코드로 거절합니다.
let fakeAI, server, base, cookie;
let log = "";

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  return port;
}

async function api(method, path, body) {
  const response = await fetch(`${base}/api/${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie && { cookie }) },
    body: body && JSON.stringify(body),
  });
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  return { status: response.status, text: await response.text() };
}

/** 질문하고 마지막 줄({ saved, stopReason, ... })을 반환합니다. */
async function ask(question) {
  calls.length = 0;
  const { status, text } = await api("POST", "files/ask", { question });
  assert.equal(status, 200, text);
  return JSON.parse(text.trim().split("\n").at(-1));
}

before(async () => {
  for (const name of ["server.js", "package.json", "lib", "agent", "public"])
    cpSync(join(root, name), join(folder, name), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(folder, "node_modules"), "junction");

  fakeAI = http.createServer((req, res) => {
    calls.push(req.url.match(/\/([^/:]+):/)?.[1]);
    req.resume();
    if (failWith && calls.length === 1) return res.writeHead(failWith).end("{}");
    const answer = { candidates: [{ content: { parts: [{ text: "# 버블 정렬\n설명입니다.\n" }] }, finishReason: "STOP" }] };
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(`data: ${JSON.stringify(answer)}\n\n`);
  });
  fakeAI.listen(0, "127.0.0.1");
  await once(fakeAI, "listening");

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server.js"], {
    cwd: folder,
    env: {
      ...process.env,
      PORT: port,
      DATA_DIR: join(folder, "data"),
      GEMINI_API_KEY: "test",
      GEMINI_API_URL: `http://127.0.0.1:${fakeAI.address().port}`,
      MODEL: "",
      CLAUDE: "off",
    },
  });
  server.stdout.on("data", (data) => (log += data));
  server.stderr.on("data", (data) => (log += data));
  for (let tries = 0; ; tries++) {
    try {
      await fetch(base);
      break;
    } catch {
      if (tries >= 75 || server.exitCode !== null) throw new Error(`서버가 켜지지 않았습니다.\n${log}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
});

after(async () => {
  if (server?.exitCode === null) {
    server.kill();
    await once(server, "exit");
  }
  fakeAI?.close();
  fakeAI?.closeAllConnections();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

test("화면과 필요한 파일이 열린다", async () => {
  for (const path of ["/", "/app.js", "/style.css", "/vendor/marked.js", "/vendor/purify.js"])
    assert.equal((await fetch(base + path)).status, 200, path);
});

test("로그인하지 않으면 노트를 볼 수 없다", async () => {
  assert.equal((await api("GET", "tree")).status, 401);
});

test("편집기가 쓰는 모듈을 모두 내려준다", async () => {
  const page = await (await fetch(base)).text();
  const { imports } = JSON.parse(page.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1]);
  for (const url of [...Object.values(imports), "/editor.js"]) {
    const response = await fetch(base + url);
    assert.equal(response.status, 200, url);
    assert.match(response.headers.get("content-type"), /javascript/, url);
    // 모듈이 다시 불러오는 이름도 모두 importmap에 있어야 합니다.
    for (const [, name] of (await response.text()).matchAll(/^import .*? from ["']([\w-]+)["'];?$/gm)) assert.ok(imports[name], `${url} → ${name}`);
  }
});

test("회원가입하고 다시 로그인한다", async () => {
  const user = { username: "tester", password: "password1" };
  assert.equal((await api("POST", "auth/signup", { ...user, password: "short" })).status, 400);
  assert.equal((await api("POST", "auth/signup", user)).status, 200);
  assert.equal((await api("POST", "auth/logout")).status, 200);
  assert.equal((await api("GET", "tree")).status, 401);
  assert.equal((await api("POST", "auth/login", { ...user, password: "wrong-password" })).status, 401);
  assert.equal((await api("POST", "auth/login", user)).status, 200);
});

test("같은 위치에 이름이 같은 폴더를 만들 수 없다", async () => {
  assert.equal((await api("POST", "folders", { name: "정렬" })).status, 200);
  assert.equal((await api("POST", "folders", { name: "정렬" })).status, 409);
});

test("AI의 답을 파일로 저장한다", async () => {
  failWith = 0;
  assert.equal((await ask("버블 정렬")).saved, true);
  const { files } = JSON.parse((await api("GET", "tree")).text);
  assert.equal(files[0].name, "버블 정렬");
  assert.match((await api("GET", `files/${files[0].id}`)).text, /설명입니다/);
});

for (const status of [404, 503])
  test(`모델이 ${status}이면 다른 모델로 답한다`, async () => {
    failWith = status;
    assert.equal((await ask("버블 정렬")).saved, true);
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0], calls[1]);
  });
