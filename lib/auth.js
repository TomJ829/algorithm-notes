import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Router } from "express";
import { createSession, createUser, deleteSession, findSessionUser, findUser } from "./db.js";

const COOKIE = "session";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000; // 로그인 유지 기간: 30일
const MAX_FAILURES = 10; // 15분 동안 허용하는 로그인 실패 횟수
const LOCK_MS = 15 * 60 * 1000;

const scryptAsync = promisify(scrypt);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// 비밀번호 원문은 저장하지 않고, 되돌릴 수 없는 해시만 저장합니다.
async function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  const key = await scryptAsync(password.normalize("NFKC"), salt, 64);
  return `${salt}:${key.toString("hex")}`;
}
async function checkPassword(password, stored) {
  const actual = await hashPassword(password, stored.split(":")[0]);
  return timingSafeEqual(Buffer.from(actual), Buffer.from(stored));
}
// 없는 아이디일 때도 같은 시간이 걸리게 하여 가입 여부를 추측하지 못하게 합니다.
const dummyHash = await hashPassword(randomBytes(16).toString("hex"));

const readToken = (req) => req.headers.cookie?.match(/(?:^|;\s*)session=([\w-]+)/)?.[1];
const cookieOptions = {
  httpOnly: true,
  sameSite: "strict",
  secure: process.env.NODE_ENV === "production", // 배포할 때는 HTTPS에서만 전송
};

function logIn(res, user) {
  const token = randomBytes(32).toString("base64url");
  createSession(sha256(token), user.id, Date.now() + SESSION_MS);
  res.cookie(COOKIE, token, { ...cookieOptions, maxAge: SESSION_MS });
  res.json({ username: user.username });
}

/** 로그인한 사용자만 통과시키고 req.user에 사용자를 담습니다. */
export function requireUser(req, res, next) {
  const token = readToken(req);
  req.user = token && findSessionUser(sha256(token));
  if (!req.user) return res.status(401).json({ error: "로그인이 필요합니다." });
  next();
}

const failures = new Map(); // 아이디 → { count, until }

export const authRouter = Router();

function readCredentials(req, res, next) {
  const { username, password } = req.body ?? {};
  if (typeof username !== "string" || typeof password !== "string" || password.length > 200)
    return res.status(400).json({ error: "아이디와 비밀번호를 입력해 주세요." });
  req.credentials = { username: username.trim().normalize("NFC"), password };
  next();
}

authRouter.post("/signup", readCredentials, async (req, res) => {
  const { username, password } = req.credentials;
  if (!/^[\p{L}\p{N}_-]{2,20}$/u.test(username))
    return res.status(400).json({ error: "아이디는 한글, 영문, 숫자, _, - 로 2~20자까지 쓸 수 있습니다." });
  if (password.length < 8) return res.status(400).json({ error: "비밀번호는 8자 이상이어야 합니다." });
  const user = createUser(username, await hashPassword(password));
  if (!user) return res.status(409).json({ error: "이미 사용 중인 아이디입니다." });
  logIn(res, user);
});

authRouter.post("/login", readCredentials, async (req, res) => {
  const { username, password } = req.credentials;
  const key = username.toLowerCase();
  const now = Date.now();
  for (const [name, entry] of failures) if (entry.until < now) failures.delete(name);
  const entry = failures.get(key) ?? { count: 0, until: now + LOCK_MS };
  if (entry.count >= MAX_FAILURES)
    return res.status(429).json({ error: "로그인에 여러 번 실패했습니다. 15분 뒤에 다시 시도해 주세요." });
  entry.count++; // 확인하기 전에 먼저 세어 두고, 성공하면 지웁니다.
  failures.set(key, entry);

  const user = findUser(username);
  const correct = await checkPassword(password, user?.password_hash ?? dummyHash);
  if (!user || !correct) return res.status(401).json({ error: "아이디 또는 비밀번호가 맞지 않습니다." });
  failures.delete(key);
  logIn(res, user);
});

authRouter.post("/logout", (req, res) => {
  const token = readToken(req);
  if (token) deleteSession(sha256(token));
  res.clearCookie(COOKIE, cookieOptions);
  res.json({});
});

authRouter.get("/me", requireUser, (req, res) => res.json({ username: req.user.username }));
