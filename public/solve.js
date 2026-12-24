// 문제 이미지와 내 코드를 올려 AI의 풀이를 받는 화면
import { $, api, setStatus } from "./common.js";

const MAX_IMAGES = 4;
const MAX_SIDE = 2400; // 이보다 큰 이미지는 줄여서 올립니다. 글자를 읽기에는 충분한 크기입니다.
let images = []; // { blob, url }
let uploading = false;

export const hasSolveDraft = () => images.length > 0 || Boolean($("solve-code").value.trim() || $("solve-note").value.trim());

export function clearSolve() {
  for (const { url } of images) URL.revokeObjectURL(url);
  images = [];
  $("solve-code").value = $("solve-note").value = "";
  setStatus("solve-status", "");
  drawImages();
}

/** 큰 이미지는 줄이고, 어떤 형식이든 서버가 받는 형식으로 바꿉니다. */
async function prepare(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`'${file.name}'은(는) 열 수 없는 이미지예요. PNG나 JPG로 올려 주세요.`);
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const known = ["image/png", "image/jpeg", "image/webp"].includes(file.type);
  if (scale === 1 && known && file.size < 4_000_000) return file;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
}

async function addImages(files) {
  setStatus("solve-status", "");
  for (const file of files) {
    if (images.length >= MAX_IMAGES) {
      setStatus("solve-status", `이미지는 ${MAX_IMAGES}장까지 올릴 수 있어요.`, true);
      break;
    }
    try {
      const blob = await prepare(file);
      images.push({ blob, url: URL.createObjectURL(blob) });
    } catch (error) {
      setStatus("solve-status", error.message, true);
    }
  }
  drawImages();
}

function drawImages() {
  $("solve-images").replaceChildren(
    ...images.map((image, index) => {
      const item = document.createElement("li");
      const picture = document.createElement("img");
      picture.src = image.url;
      picture.alt = `문제 이미지 ${index + 1}`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "빼기";
      remove.setAttribute("aria-label", `문제 이미지 ${index + 1} 빼기`);
      remove.addEventListener("click", () => {
        URL.revokeObjectURL(image.url);
        images.splice(index, 1);
        drawImages();
      });
      item.append(picture, remove);
      return item;
    }),
  );
  $("solve-pick").textContent = images.length ? "이미지 더 넣기" : "이미지 고르기";
}

const imagesIn = (transfer) => [...(transfer?.files ?? [])].filter((file) => file.type.startsWith("image/"));

/** submit(내용)은 AI에게 보내고, 결과가 저장되면 true를 반환합니다. */
export function setupSolve(submit) {
  $("solve-pick").addEventListener("click", () => $("solve-file").click());
  $("solve-file").addEventListener("change", async () => {
    await addImages([...$("solve-file").files]);
    $("solve-file").value = ""; // 같은 이미지를 뺐다가 다시 고를 수 있게 합니다.
  });

  const drop = $("solve-drop");
  const over = (on) => drop.classList.toggle("drop-here", on);
  drop.addEventListener("dragover", (event) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    over(true);
  });
  drop.addEventListener("dragleave", (event) => {
    if (!drop.contains(event.relatedTarget)) over(false);
  });
  drop.addEventListener("drop", (event) => {
    over(false);
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    const files = imagesIn(event.dataTransfer);
    if (files.length) addImages(files);
    else setStatus("solve-status", "이미지 파일만 올릴 수 있어요.", true);
  });
  // 화면을 캡처한 뒤 Ctrl+V로 바로 넣을 수 있습니다.
  document.addEventListener("paste", (event) => {
    if ($("solve").hidden || $("chat").contains(event.target)) return;
    const files = imagesIn(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    addImages(files);
  });

  // 코드 칸에서는 Tab으로 들여쓰고, Enter를 누르면 앞줄의 들여쓰기를 이어 갑니다. Esc를 누른 뒤의 Tab은 다음 칸으로 갑니다.
  let leaving = false;
  $("solve-code").addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const area = event.target;
    if (event.key === "Escape") return void (leaving = true);
    if (event.key === "Tab" && !event.shiftKey && !leaving) {
      event.preventDefault();
      document.execCommand("insertText", false, "    "); // execCommand를 쓰면 Ctrl+Z로 되돌릴 수 있습니다.
    } else if (event.key === "Enter" && !event.ctrlKey && !event.metaKey) {
      const line = area.value.slice(0, area.selectionStart).split("\n").pop();
      const indent = line.match(/^\s*/)[0] + (/[:{]\s*$/.test(line) ? "    " : "");
      if (indent) {
        event.preventDefault();
        document.execCommand("insertText", false, "\n" + indent);
      }
    }
    leaving = false;
  });

  try {
    $("solve-language").value = localStorage.getItem("language") || "python";
  } catch {
    // 저장이 막힌 브라우저에서는 고른 언어만 기억하지 못합니다.
  }
  $("solve-language").addEventListener("change", () => {
    try {
      localStorage.setItem("language", $("solve-language").value);
    } catch {
      // 위와 같습니다.
    }
  });

  $("solve-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (uploading) return;
    const code = $("solve-code").value, note = $("solve-note").value;
    if (!images.length && !note.trim()) return setStatus("solve-status", "문제 이미지를 올리거나 문제 설명을 적어 주세요.", true);
    if (!code.trim()) {
      $("solve-code").focus();
      return setStatus("solve-status", "내가 쓴 코드를 넣어 주세요.", true);
    }
    uploading = true;
    $("solve-submit").disabled = true;
    setStatus("solve-status", images.length ? "이미지를 올리고 있어요…" : "");
    try {
      const ids = [];
      for (const { blob } of images) ids.push((await (await api("images", "POST", blob)).json()).id);
      setStatus("solve-status", "");
      if ($("solve").hidden) return; // 올리는 동안 다른 화면으로 옮긴 경우
      if (await submit({ images: ids, note, code, language: $("solve-language").value })) clearSolve();
    } catch (error) {
      setStatus("solve-status", error.message, true);
    } finally {
      uploading = false;
      $("solve-submit").disabled = false;
    }
  });
}
