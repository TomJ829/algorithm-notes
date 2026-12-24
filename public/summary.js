// 파일 맨 위의 "한눈에 정리"를 읽고 고치는 기능. 서버와 화면이 함께 씁니다.
export const HEADING = "## 한눈에 정리";

// 화면에서 쓰는 이름 ← 글에 적힌 항목 이름 (뒤쪽은 예전에 쓰던 이름)
const LABELS = {
  result: ["결과"],
  tags: ["유형"],
  line: ["한 줄 요약", "문제"],
  key: ["핵심", "핵심 생각"],
  steps: ["순서", "풀이 순서"],
  mistake: ["고칠 점", "내 코드"],
  signal: ["신호", "다음에 떠올릴 신호"],
  cost: ["복잡도"],
};

/** 글에서 "한눈에 정리" 부분을 떼어 [정리, 나머지]로 나눕니다. 없으면 정리는 빈 글입니다. */
export function splitSummary(content) {
  const lines = content.split("\n");
  let fence = null, start = -1, end = lines.length;
  for (const [index, line] of lines.entries()) {
    const mark = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (mark && !fence) fence = mark;
    else if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null;
    if (fence || mark) continue; // 코드 안의 #은 제목이 아닙니다.
    if (start < 0) {
      if (line.trim() === HEADING) start = index;
    } else if (/^#{1,2} /.test(line)) {
      end = index;
      break;
    }
  }
  if (start < 0) return ["", content];
  return [lines.slice(start, end).join("\n").trim(), [...lines.slice(0, start), ...lines.slice(end)].join("\n")];
}

/** 정리를 큰 제목 바로 아래에 넣습니다. 이미 있으면 새것으로 바꿉니다. */
export function putSummary(content, summary) {
  const rest = splitSummary(content)[1].trim();
  const [, title = "", body] = rest.match(/^(# .+)?\n*([\s\S]*)$/);
  return [title, summary, body].filter(Boolean).join("\n\n") + "\n";
}

/** 정리의 항목을 { result, tags, line, key, steps, mistake, signal, cost }로 읽습니다. 없으면 null입니다. */
export function readCard(content) {
  const [summary] = splitSummary(content);
  const card = {};
  for (const [, label, value] of summary.matchAll(/^\s*[-*] \*\*(.+?):?\*\*:?\s*(.+)$/gm)) {
    const name = Object.keys(LABELS).find((key) => LABELS[key].includes(label.trim()));
    if (name && !card[name]) card[name] = value.trim();
  }
  if (!card.line && !card.key) return null;
  if (card.tags) card.tags = card.tags.split(/[,·]\s*/).map((tag) => tag.replace(/[*`#]/g, "").trim()).filter(Boolean);
  if (card.steps) card.steps = card.steps.split(/\s*(?:→|->)\s*/).filter(Boolean);
  return card;
}
