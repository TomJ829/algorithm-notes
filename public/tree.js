// 왼쪽 폴더 트리와 폴더·파일 목록 데이터를 맡습니다.
const ICONS = {
  chevron: '<path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.5"/>',
  folder: '<path d="M1.5 3.5a1 1 0 0 1 1-1h3.6l1.5 1.8h5.9a1 1 0 0 1 1 1v7.2a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" fill="currentColor"/>',
  file: '<path d="M3.5 1.8h6l3 3v9.4h-9zM9.3 2v3h3" fill="none" stroke="currentColor" stroke-width="1.2"/>',
};

export function icon(name) {
  const span = document.createElement("span");
  span.className = `icon ${name}`;
  span.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">${ICONS[name]}</svg>`;
  return span;
}

let folders = [];
let files = [];
let opened = new Set(); // 펼쳐 둔 폴더의 id
let storageKey = "";

const byName = (a, b) => a.name.localeCompare(b.name, "ko", { numeric: true });

export function setTree(data) {
  folders = data.folders.sort(byName);
  files = data.files.sort(byName);
}

export const findFolder = (id) => folders.find((folder) => folder.id === id);
export const findFile = (id) => files.find((file) => file.id === id);
export const childFolders = (id) => folders.filter((folder) => folder.parentId === id);
export const childFiles = (id) => files.filter((file) => file.folderId === id);

/** 맨 위 폴더부터 이 폴더까지의 목록 */
export function pathOf(id) {
  const path = [];
  for (let folder = findFolder(id); folder; folder = findFolder(folder.parentId)) path.unshift(folder);
  return path;
}

/** 폴더 안에 있는 모든 하위 폴더와 파일의 수 */
export function countInside(id) {
  const total = { folders: 0, files: childFiles(id).length };
  for (const folder of childFolders(id)) {
    const inner = countInside(folder.id);
    total.folders += 1 + inner.folders;
    total.files += inner.files;
  }
  return total;
}

/** 위치 고르기에 쓸 [id, "자료구조 / 트리"] 목록. except 폴더와 그 안쪽은 뺍니다. */
export function folderChoices(except) {
  const choices = [["", "/ (맨 위)"]];
  const visit = (parentId, prefix) => {
    for (const folder of childFolders(parentId)) {
      if (folder.id === except) continue;
      const label = `${prefix}${folder.name}`;
      choices.push([folder.id, label]);
      visit(folder.id, `${label} / `);
    }
  };
  visit(null, "");
  return choices;
}

/** 끌어온 항목을 이 폴더(null이면 맨 위)로 옮길 수 있는지 */
export function canMove({ kind, id }, targetId) {
  const item = kind === "folder" ? findFolder(id) : findFile(id);
  if (!item || (item.parentId ?? item.folderId ?? null) === targetId) return false; // 이미 그 폴더에 있음
  return kind === "file" || !pathOf(targetId).some((folder) => folder.id === id); // 자기 안으로는 옮길 수 없음
}

/** 끌 수 있는 항목으로 만듭니다. 폴더에 놓으면 그 폴더로, 파일에 놓으면 그 파일이 있는 폴더로 들어갑니다. */
export function makeDraggable(link, kind, item) {
  link.draggable = true;
  link.dataset.kind = kind;
  link.dataset.id = item.id;
  link.dataset.drop = (kind === "folder" ? item.id : item.folderId) ?? "";
}

// ── 펼친 상태 기억 ──
export function restoreOpened(username) {
  storageKey = `opened:${username}`;
  try {
    opened = new Set(JSON.parse(localStorage.getItem(storageKey) ?? "[]"));
  } catch {
    opened = new Set();
  }
}
function saveOpened() {
  try {
    localStorage.setItem(storageKey, JSON.stringify([...opened].filter(findFolder)));
  } catch {
    // 저장이 막힌 브라우저에서는 펼친 상태만 기억하지 못합니다.
  }
}
/** 이 폴더가 트리에서 보이도록 위쪽 폴더까지 펼칩니다. */
export function reveal(folderId) {
  for (const folder of pathOf(folderId)) opened.add(folder.id);
  saveOpened();
}

// ── 그리기 ──
function row(item, kind, current) {
  const link = document.createElement("a");
  link.href = `#/${kind}/${item.id}`;
  link.title = item.name;
  if (item.id === current) link.setAttribute("aria-current", "page");
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = item.name;
  link.append(icon(kind), name);
  makeDraggable(link, kind, item);
  return link;
}

/** current: 지금 보고 있는 폴더나 파일의 id, query: 파일 찾기에 입력한 글자 */
export function drawTree(container, current, query) {
  const keyword = query.trim().toLowerCase();
  if (keyword) {
    const list = document.createElement("ul");
    for (const [kind, items] of [["folder", folders], ["file", files]])
      for (const item of items) {
        if (!item.name.toLowerCase().includes(keyword)) continue;
        const entry = document.createElement("li");
        entry.append(row(item, kind, current));
        list.append(entry);
      }
    if (!list.children.length) list.innerHTML = '<li class="muted none">찾는 이름이 없어요.</li>';
    return container.replaceChildren(list);
  }

  const branch = (parentId) => {
    const list = document.createElement("ul");
    for (const folder of childFolders(parentId)) {
      const isOpen = opened.has(folder.id);
      const entry = document.createElement("li");
      const line = document.createElement("div");
      line.className = "line";
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "toggle";
      toggle.setAttribute("aria-expanded", isOpen);
      toggle.setAttribute("aria-label", `${folder.name} 펼치기`);
      toggle.dataset.folder = folder.id;
      toggle.append(icon("chevron"));
      toggle.addEventListener("click", () => {
        if (!opened.delete(folder.id)) opened.add(folder.id);
        saveOpened();
        drawTree(container, current, query);
        container.querySelector(`[data-folder="${folder.id}"]`)?.focus();
      });
      line.append(toggle, row(folder, "folder", current));
      entry.append(line);
      if (isOpen) entry.append(branch(folder.id));
      list.append(entry);
    }
    for (const file of childFiles(parentId)) {
      const entry = document.createElement("li");
      const line = document.createElement("div");
      line.className = "line leaf";
      line.append(row(file, "file", current));
      entry.append(line);
      list.append(entry);
    }
    return list;
  };
  container.replaceChildren(branch(null));
}
