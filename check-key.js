// API 키가 동작하는지 점검합니다. 결과는 key-check.txt에도 저장되며, 키 자체는 기록하지 않습니다.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadEnv } from "./lib/env.js";

const overridden = loadEnv();
const key = process.env.GEMINI_API_KEY ?? "";
const API = process.env.GEMINI_API_URL || "https://generativelanguage.googleapis.com/v1beta/models";
const lines = [];
const log = (text) => {
  const safe = key ? text.replaceAll(key, "(키)") : text;
  console.log(safe);
  lines.push(safe);
};

async function test(label, url, body) {
  try {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (response.ok) {
      await response.body?.cancel();
      log(`[성공] ${label}`);
      return true;
    }
    const text = await response.text();
    let error;
    try { error = JSON.parse(text).error; } catch { /* JSON이 아닌 응답 */ }
    const reason = error?.details?.find((detail) => detail.reason)?.reason ?? error?.status ?? "";
    log(`[실패] ${label}: ${response.status} ${reason} - ${(error?.message ?? text).slice(0, 400)}`);
  } catch (error) {
    log(`[실패] ${label}: 연결 오류 - ${error.cause?.code ?? error.message}`);
  }
  return false;
}

log(`점검 시각: ${new Date().toLocaleString("ko-KR")}, Node ${process.version}`);
log(`키 형식: ${key.startsWith("AQ.") ? "AQ." : key.startsWith("AIza") ? "AIza" : key ? "알 수 없음" : "없음"}, ${key.length}자`);
if (overridden.length) log(`PC에 다른 값이 있던 환경 변수: ${overridden.join(", ")}`);

if (key) {
  await test("키 인증", API);
  const models = new Set([process.env.MODEL || "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite"]);
  for (const model of models) {
    await test(`${model} 사용`, `${API}/${model}:generateContent`, { contents: [{ role: "user", parts: [{ text: "안녕" }] }] });
  }
}
writeFileSync(fileURLToPath(new URL("key-check.txt", import.meta.url)), lines.join("\n") + "\n");
