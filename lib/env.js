import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const file = fileURLToPath(new URL("../.env", import.meta.url));

/** .env를 읽습니다. PC에 같은 이름의 환경 변수가 있어도 .env의 값을 우선합니다. */
export function loadEnv() {
  const values = existsSync(file) ? parseEnv(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : {};
  const overridden = [];
  for (const [name, value] of Object.entries(values)) {
    if (!value.trim()) continue;
    if (process.env[name] && process.env[name] !== value.trim()) overridden.push(name);
    process.env[name] = value.trim();
  }
  return overridden;
}
