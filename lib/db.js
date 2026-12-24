import { copyFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readCard } from "../public/summary.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
if (!sqlite) {
  console.error(`Node.js 22.13 이상이 필요합니다. (현재 ${process.version}) https://nodejs.org 에서 새로 설치해 주세요.`);
  process.exit(1);
}

/** 문서 끝에 질문을 덧붙일 때 쓰는 모양 */
export function quoteQuestion(question) {
  return `\n\n---\n\n> **질문:** ${question.replace(/\n/g, "\n> ")}\n\n`;
}

const folder = process.env.DATA_DIR || fileURLToPath(new URL("../data", import.meta.url));
mkdirSync(folder, { recursive: true });
const db = new sqlite.DatabaseSync(`${folder}/app.db`);

db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS folders (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS folders_by_user ON folders(user_id);
  CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS posts_by_user ON posts(user_id, created_at);
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'saved')),
    content TEXT NOT NULL,
    file_id TEXT
  );
  CREATE INDEX IF NOT EXISTS chats_by_folder ON chats(user_id, folder_id, id);
  CREATE INDEX IF NOT EXISTS messages_by_post ON messages(post_id, id);
`);

// 게시판이던 때의 데이터베이스를 파일 형식으로 바꿉니다. 질문과 답을 문서 하나로 합칩니다.
if (!db.prepare("PRAGMA table_info(posts)").all().some((column) => column.name === "content")) {
  const posts = db.prepare("SELECT id FROM posts").all();
  if (posts.length) copyFileSync(`${folder}/app.db`, `${folder}/app.before-folders.db`);
  db.exec(`BEGIN;
    ALTER TABLE posts ADD COLUMN content TEXT NOT NULL DEFAULT '';
    ALTER TABLE posts ADD COLUMN folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE;
    ALTER TABLE posts ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;`);
  for (const { id } of posts) {
    const messages = db.prepare("SELECT role, content FROM messages WHERE post_id = ? ORDER BY id").all(id);
    const content = messages
      .map((message, index) => (message.role === "assistant" ? message.content : index ? quoteQuestion(message.content) : ""))
      .join("");
    db.prepare("UPDATE posts SET content = ?, updated_at = created_at WHERE id = ?").run(content, id);
  }
  db.exec("COMMIT");
}

// 채팅을 파일별로 나누고, 정리 노트를 모으는 폴더를 원본과 연결합니다.
//   chats.about_file : 어느 파일에 대한 채팅인지. 비어 있으면 폴더 채팅
//   folders.notes_for: 원본 파일과 정리 노트를 묶은 폴더면 원본 파일의 id
if (!db.prepare("PRAGMA table_info(chats)").all().some((column) => column.name === "about_file")) {
  if (db.prepare("SELECT 1 FROM users LIMIT 1").get()) copyFileSync(`${folder}/app.db`, `${folder}/app.before-file-chats.db`);
  db.exec(`BEGIN;
    ALTER TABLE chats ADD COLUMN about_file TEXT REFERENCES posts(id) ON DELETE CASCADE;
    ALTER TABLE folders ADD COLUMN notes_for TEXT;
    CREATE INDEX chats_by_file ON chats(about_file, id);
    COMMIT;`);
}

// 원본 파일 옆에 따로 있던 "파일이름 정리" 폴더에 원본을 넣어 하나로 묶습니다. 한 번만 합니다.
if (db.prepare("PRAGMA user_version").get().user_version < 1) {
  const pairs = db
    .prepare(
      `SELECT folders.id AS folderId, folders.name AS folderName, folders.parent_id AS parentId, folders.user_id AS userId,
         posts.id AS fileId, posts.title AS fileName
       FROM folders JOIN posts ON posts.id = folders.notes_for WHERE posts.folder_id IS folders.parent_id`,
    )
    .all();
  if (pairs.length) copyFileSync(`${folder}/app.db`, `${folder}/app.before-grouping.db`);
  db.exec("BEGIN");
  for (const { folderId, folderName, parentId, userId, fileId, fileName } of pairs) {
    db.prepare("UPDATE posts SET folder_id = ? WHERE id = ?").run(folderId, fileId);
    const taken = db
      .prepare("SELECT 1 FROM folders WHERE user_id = ? AND parent_id IS ? AND name = ? COLLATE NOCASE")
      .get(userId, parentId, fileName);
    if (folderName === `${fileName.slice(0, 70).trim()} 정리` && !taken)
      db.prepare("UPDATE folders SET name = ? WHERE id = ?").run(fileName, folderId);
  }
  db.exec("PRAGMA user_version = 1; COMMIT;");
}

// 문제 풀이에 올린 이미지. 파일을 지우면 함께 지워집니다.
db.exec(`
  CREATE TABLE IF NOT EXISTS images (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    file_id TEXT REFERENCES posts(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    data BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS images_by_file ON images(file_id);
`);
// 올렸지만 풀이로 이어지지 않은 이미지는 하루 뒤에 정리합니다.
db.prepare("DELETE FROM images WHERE file_id IS NULL AND created_at < ?").run(Date.now() - 24 * 60 * 60 * 1000);

/** 폴더 목록에 보여줄 요약. 파일 내용의 "한눈에 정리"에서 뽑아 posts.summary에 적어 둡니다. */
function summaryOf(content) {
  const card = readCard(content);
  return card ? JSON.stringify({ result: card.result, line: card.line ?? card.key }) : "";
}
// 요약 칸이 없던 때 만든 파일도 한 번 채웁니다.
if (db.prepare("PRAGMA user_version").get().user_version < 2) {
  db.exec("BEGIN");
  for (const { id, content } of db.prepare("SELECT id, content FROM posts").all())
    db.prepare("UPDATE posts SET summary = ? WHERE id = ?").run(summaryOf(content), id);
  db.exec("PRAGMA user_version = 2; COMMIT;");
}

const run = (sql, ...values) => db.prepare(sql).run(...values);
const get = (sql, ...values) => db.prepare(sql).get(...values);
const all = (sql, ...values) => db.prepare(sql).all(...values);

// ── 계정과 로그인 상태 ──
export const findUser = (username) => get("SELECT * FROM users WHERE username = ?", username);

/** 이미 있는 아이디면 null을 반환합니다. */
export function createUser(username, passwordHash) {
  const result = run(
    "INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    username, passwordHash, Date.now(),
  );
  return result.changes ? { id: Number(result.lastInsertRowid), username } : null;
}

export function createSession(tokenHash, userId, expiresAt) {
  run("DELETE FROM sessions WHERE expires_at < ?", Date.now());
  run("INSERT INTO sessions VALUES (?, ?, ?)", tokenHash, userId, expiresAt);
}

export const findSessionUser = (tokenHash) =>
  get(
    `SELECT users.id, users.username FROM sessions JOIN users ON users.id = sessions.user_id
     WHERE token_hash = ? AND expires_at > ?`,
    tokenHash, Date.now(),
  );

export const deleteSession = (tokenHash) => run("DELETE FROM sessions WHERE token_hash = ?", tokenHash);

// ── 폴더와 파일 ── 모든 조회에 user_id를 함께 넣어 남의 것은 볼 수 없게 합니다.
export const listFolders = (userId) =>
  all("SELECT id, parent_id AS parentId, name, notes_for AS notesFor FROM folders WHERE user_id = ?", userId);

export const listFiles = (userId) =>
  all(
    "SELECT id, folder_id AS folderId, title AS name, summary, updated_at AS updatedAt FROM posts WHERE user_id = ?",
    userId,
  ).map((file) => ({ ...file, summary: file.summary ? JSON.parse(file.summary) : null }));

export const createFolder = (userId, { id, parentId, name, notesFor = null }) =>
  run(
    "INSERT INTO folders (id, user_id, parent_id, name, notes_for, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id, userId, parentId, name, notesFor, Date.now(),
  );

export const updateFolder = (userId, { id, parentId, name }) =>
  run("UPDATE folders SET parent_id = ?, name = ? WHERE id = ? AND user_id = ?", parentId, name, id, userId);

/** 안에 있는 폴더와 파일도 함께 지워집니다. */
export const deleteFolder = (userId, id) => run("DELETE FROM folders WHERE id = ? AND user_id = ?", id, userId);

export const findFile = (userId, id) =>
  get(
    `SELECT id, folder_id AS folderId, title AS name, content, updated_at AS updatedAt
     FROM posts WHERE id = ? AND user_id = ?`,
    id, userId,
  );

export const createFile = (userId, { id, folderId, name, content }) =>
  run(
    `INSERT INTO posts (id, user_id, folder_id, title, summary, content, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id, userId, folderId, name, summaryOf(content), content, Date.now(), Date.now(),
  );

export const updateFile = (userId, { id, folderId, name, content }) =>
  run(
    "UPDATE posts SET folder_id = ?, title = ?, summary = ?, content = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    folderId, name, summaryOf(content), content, Date.now(), id, userId,
  );

/** 위치만 옮깁니다. 내용을 고친 것이 아니므로 수정한 날짜는 그대로 둡니다. */
export const moveFile = (userId, id, folderId) =>
  run("UPDATE posts SET folder_id = ? WHERE id = ? AND user_id = ?", folderId, id, userId);

export const appendToFile = (userId, id, text) =>
  run("UPDATE posts SET content = content || ?, updated_at = ? WHERE id = ? AND user_id = ?", text, Date.now(), id, userId)
    .changes > 0;

export const deleteFile = (userId, id) => run("DELETE FROM posts WHERE id = ? AND user_id = ?", id, userId);

// ── 챗봇의 대화 ── place는 { folderId } 또는 { fileId }입니다. 파일마다, 폴더마다 채팅이 따로 있습니다.
// role이 saved인 줄은 "여기까지 정리해 올렸음"을 뜻합니다. (content: 만든 파일의 이름, file_id: 그 파일)
const HERE = "user_id = ? AND about_file IS ? AND folder_id IS ?";
const here = (userId, { folderId = null, fileId = null }) => [userId, fileId, fileId ? null : folderId];

export const listChat = (userId, place) =>
  all(`SELECT role, content, file_id AS fileId FROM chats WHERE ${HERE} ORDER BY id`, ...here(userId, place));

export function addChat(userId, place, messages) {
  for (const { role, content, fileId = null } of messages)
    run(
      "INSERT INTO chats (user_id, about_file, folder_id, role, content, file_id) VALUES (?, ?, ?, ?, ?, ?)",
      ...here(userId, place), role, content, fileId,
    );
}

export const clearChat = (userId, place) => run(`DELETE FROM chats WHERE ${HERE}`, ...here(userId, place));

/** 여러 작업을 묶어, 중간에 실패하면 모두 없던 일로 합니다. */
export function transaction(work) {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// ── 문제 이미지 ──
export const addImage = (userId, { id, type, data }) =>
  run("INSERT INTO images (id, user_id, type, data, created_at) VALUES (?, ?, ?, ?, ?)", id, userId, type, data, Date.now());

export const findImage = (userId, id) => get("SELECT id, type, data FROM images WHERE id = ? AND user_id = ?", id, userId);

export function attachImages(userId, ids, fileId) {
  for (const id of ids) run("UPDATE images SET file_id = ? WHERE id = ? AND user_id = ?", fileId, id, userId);
}
