// 노션식 편집기. 화면에서는 블록으로 고치고, 저장은 지금까지처럼 마크다운으로 합니다.
// 고치지 않은 블록은 원래 글을 그대로 내보내므로, 한 줄을 고쳐도 나머지 글은 바뀌지 않습니다.
import { baseKeymap, chainCommands, createParagraphNear, exitCode, liftEmptyBlock, newlineInCode, setBlockType, splitBlock, toggleMark, wrapIn } from "prosemirror-commands";
import { dropCursor } from "prosemirror-dropcursor";
import { gapCursor } from "prosemirror-gapcursor";
import { history, redo, undo } from "prosemirror-history";
import { InputRule, inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import { defaultMarkdownSerializer, MarkdownSerializer } from "prosemirror-markdown";
import { DOMParser, Fragment, Schema, Slice } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { EditorState, Plugin, Selection, TextSelection } from "prosemirror-state";
import {
  addColumnAfter, addRowAfter, deleteColumn, deleteRow, deleteTable, goToNextCell, isInTable, tableEditing, tableNodes,
} from "prosemirror-tables";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import { marked } from "/vendor/marked.js";
import { clean } from "./common.js";

// ── 문서 구조 ──
const isTight = (list) => !list.querySelector(":scope > li > p");
const list = (tag, attrs = {}, read = () => ({})) => ({
  content: "list_item+",
  group: "block",
  attrs: { tight: { default: true }, ...attrs },
  parseDOM: [{ tag, getAttrs: (dom) => ({ tight: isTight(dom), ...read(dom) }) }],
  toDOM: ({ attrs: { tight, order } }) => [tag, { ...(tight && { "data-tight": "" }), ...(order > 1 && { start: order }) }, 0],
});
const mark = (tag, ...others) => ({ parseDOM: [tag, ...others].map((name) => ({ tag: name })), toDOM: () => [tag, 0] });

const schema = new Schema({
  nodes: {
    doc: { content: "(block | raw)+" },
    paragraph: { content: "inline*", group: "block", parseDOM: [{ tag: "p" }], toDOM: () => ["p", 0] },
    heading: {
      content: "inline*",
      group: "block",
      attrs: { level: { default: 1 } },
      defining: true,
      parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: `h${level}`, attrs: { level } })),
      toDOM: (node) => [`h${node.attrs.level}`, 0],
    },
    blockquote: { content: "block+", group: "block", defining: true, parseDOM: [{ tag: "blockquote" }], toDOM: () => ["blockquote", 0] },
    code_block: {
      content: "text*",
      marks: "",
      group: "block",
      code: true,
      defining: true,
      attrs: { params: { default: "" } },
      parseDOM: [{
        tag: "pre",
        preserveWhitespace: "full",
        getAttrs: (dom) => ({ params: dom.querySelector("code")?.className.match(/language-(\S+)/)?.[1] ?? "" }),
      }],
      toDOM: () => ["pre", ["code", 0]],
    },
    // 블록으로 바꾸면 내용이 달라지는 글(HTML 등)은 원문 그대로 보여주고 고치게 합니다.
    raw: { content: "text*", marks: "", code: true, defining: true, toDOM: () => ["pre", { class: "raw" }, 0] },
    horizontal_rule: { group: "block", parseDOM: [{ tag: "hr" }], toDOM: () => ["hr"] },
    bullet_list: list("ul"),
    ordered_list: list("ol", { order: { default: 1 } }, (dom) => ({ order: dom.hasAttribute("start") ? Number(dom.getAttribute("start")) : 1 })),
    // checked가 null이면 보통 목록, 아니면 할 일입니다.
    list_item: {
      content: "paragraph block*",
      defining: true,
      attrs: { checked: { default: null } },
      parseDOM: [{
        tag: "li",
        getAttrs: (dom) => ({ checked: dom.querySelector(":scope > input[type=checkbox], :scope > p > input[type=checkbox]")?.hasAttribute("checked") ?? null }),
      }],
      toDOM: () => ["li", 0],
    },
    ...tableNodes({
      tableGroup: "block",
      cellContent: "paragraph",
      cellAttributes: {
        align: {
          default: null,
          getFromDOM: (dom) => dom.getAttribute("align"),
          setDOMAttr: (value, attrs) => value && (attrs.align = value),
        },
      },
    }),
    text: { group: "inline" },
    hard_break: { inline: true, group: "inline", selectable: false, parseDOM: [{ tag: "br" }], toDOM: () => ["br"] },
    // 바깥 주소의 이미지는 미리보기와 똑같이 불러오지 않습니다.
    image: {
      inline: true,
      group: "inline",
      draggable: true,
      attrs: { src: {}, alt: { default: null }, title: { default: null } },
      parseDOM: [{
        tag: "img[src]",
        getAttrs: (dom) =>
          /^\/api\/images\/[\w-]+$/.test(dom.getAttribute("src")) && { src: dom.getAttribute("src"), alt: dom.getAttribute("alt"), title: dom.getAttribute("title") },
      }],
      toDOM: (node) => ["img", node.attrs],
    },
  },
  marks: {
    link: {
      attrs: { href: {}, title: { default: null } },
      inclusive: false,
      parseDOM: [{
        tag: "a[href]",
        getAttrs: (dom) => isSafe(dom.getAttribute("href")) && { href: dom.getAttribute("href"), title: dom.getAttribute("title") },
      }],
      toDOM: (node) => ["a", { ...node.attrs, rel: "noopener noreferrer" }, 0],
    },
    strong: mark("strong", "b"),
    em: mark("em", "i"),
    strike: mark("del", "s"),
    code: { ...mark("code"), code: true },
  },
});
const { nodes, marks } = schema;
const isSafe = (href) => !/^[a-z][a-z\d+.-]*:/i.test(href.trim()) || /^(https?|mailto):/i.test(href.trim());

// ── 마크다운으로 쓰기 ──
const { bullet_list, ordered_list, heading, blockquote, paragraph, image, text } = defaultMarkdownSerializer.nodes;
const { em, strong, link, code } = defaultMarkdownSerializer.marks;
const tag = (name) => ({ open: `<${name}>`, close: `</${name}>`, mixable: true });
const writer = (textMarks) =>
  new MarkdownSerializer(
    {
      bullet_list: (state, node) => state.renderList(node, "  ", () => "- "),
      ordered_list, heading, blockquote, paragraph, image, text,
      horizontal_rule: (state, node) => {
        state.write("---");
        state.closeBlock(node);
      },
      list_item(state, node) {
        if (node.attrs.checked !== null) state.write(node.attrs.checked ? "[x] " : "[ ] ");
        state.renderContent(node);
      },
      code_block(state, node) {
        // 코드 안에 ```가 있어도 깨지지 않게, 더 긴 울타리로 감쌉니다.
        const longest = Math.max(2, ...(node.textContent.match(/`{3,}/g) ?? []).map((ticks) => ticks.length));
        const fence = "`".repeat(longest + 1);
        state.write(`${fence}${node.attrs.params}\n`);
        state.text(node.textContent, false);
        state.write("\n");
        state.write(fence);
        state.closeBlock(node);
      },
      raw(state, node) {
        state.text(node.textContent, false);
        state.closeBlock(node);
      },
      hard_break(state, node, parent, index) {
        if (state.inCell) return state.write("<br>");
        for (let i = index + 1; i < parent.childCount; i++) if (parent.child(i).type !== node.type) return state.write("\\\n");
      },
      table(state, node) {
        node.forEach((row, _, index) => {
          if (index) state.ensureNewLine();
          state.write("|");
          row.forEach((cell) => {
            state.write(" ");
            const start = state.out.length;
            state.inCell = true;
            state.renderInline(cell.firstChild);
            state.inCell = false;
            state.out = `${state.out.slice(0, start)}${state.out.slice(start).replace(/\|/g, "\\|")} |`;
          });
          if (index) return;
          state.ensureNewLine();
          state.write("|");
          row.forEach(({ attrs: { align } }) =>
            state.write(` ${align === "left" || align === "center" ? ":" : ""}---${align === "right" || align === "center" ? ":" : ""} |`));
        });
        state.closeBlock(node);
      },
    },
    { em, strong, link, code, strike: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true }, ...textMarks },
    // vector<int>, &lt; 나 "1)"처럼 쓴 글자가 태그나 목록으로 바뀌지 않게 합니다.
    { escapeExtraCharacters: /<|&(?=#?\w+;)|(?<=^\s*\d{1,9})\)(?=\s|$)/g },
  );
const plainWriter = writer({});
// **O(n)**은 처럼 기호 뒤에 한글이 붙으면 마크다운에서는 굵게가 안 되고, 위의 방식은 빈칸을 끼워 넣습니다.
// 그런 블록에서만 태그로 써서 화면에서 본 그대로 저장합니다.
const tagWriter = writer({ strong: tag("strong"), em: tag("em"), strike: tag("del") });

const written = new WeakMap(); // 블록 → 마크다운. 고치지 않은 블록은 같은 객체라서 원문이 그대로 나옵니다.
function writeBlock(node) {
  if (written.has(node)) return written.get(node);
  const doc = nodes.doc.create(null, node);
  let markdown = plainWriter.serialize(doc);
  if (node.type !== nodes.raw && !same(markdown, node)) {
    const other = tagWriter.serialize(doc);
    if (same(other, node)) markdown = other;
  }
  written.set(node, markdown);
  return markdown;
}
const same = (markdown, node) => {
  const blocks = marked.lexer(markdown).filter((token) => token.type !== "space").flatMap(toNodes);
  return blocks.length === 1 && blocks[0].eq(node);
};
const write = (doc) => {
  const blocks = [];
  doc.forEach((node) => blocks.push(writeBlock(node)));
  return blocks.filter((block) => block.trim()).join("\n\n") + "\n";
};

// ── 마크다운 읽기 ──
const parser = DOMParser.fromSchema(schema);
function toNodes(token) {
  const page = document.createElement("template");
  page.innerHTML = clean(marked.parser([token]));
  for (const element of page.content.querySelectorAll("pre > code")) element.textContent = element.textContent.replace(/\n$/, "");
  const found = [];
  if (page.content.childNodes.length) parser.parse(page.content).forEach((node) => found.push(node));
  return found;
}
const BLOCK_TAG = / ?(<\/?(?:p|li|ul|ol|pre|table|thead|tbody|tr|th|td|blockquote|h[1-6]|hr|br)\b[^>]*>) ?/g;
const compact = (html) => html.replace(/\s+/g, " ").replace(BLOCK_TAG, "$1").trim();

function read(markdown) {
  const blocks = [];
  for (const token of marked.lexer(markdown)) {
    if (token.type === "space") continue;
    const source = token.raw.replace(/^\n+|\s+$/g, "");
    if (!source) continue;
    let [node, ...rest] = token.type === "html" || token.type === "def" ? [] : toNodes(token);
    // 블록으로 바꿨다가 다시 썼을 때 똑같이 보이는 글만 블록으로 엽니다.
    if (!node || rest.length || compact(marked.parse(writeBlock(node))) !== compact(marked.parser([token])))
      node = nodes.raw.create(null, schema.text(source));
    written.set(node, source);
    blocks.push(node);
  }
  return nodes.doc.create(null, blocks.length ? blocks : nodes.paragraph.create());
}

// ── 명령 ──
const isEmptyLine = ({ $from, empty }) => empty && $from.parent.isTextblock && !$from.parent.content.size;
const itemDepth = ($pos) => {
  for (let depth = $pos.depth; depth > 0; depth--) if ($pos.node(depth).type === nodes.list_item) return depth;
  return 0;
};
const lastLanguage = () => {
  try {
    return localStorage.getItem("language") ?? "";
  } catch {
    return "";
  }
};

const todo = (checked = false) => (state, dispatch) => {
  let tr = state.tr;
  if (!itemDepth(state.selection.$from) && !wrapInList(nodes.bullet_list)(state, (next) => (tr = next))) return false;
  const depth = itemDepth(tr.selection.$from);
  if (!depth) return false;
  dispatch?.(tr.setNodeMarkup(tr.selection.$from.before(depth), null, { checked }).scrollIntoView());
  return true;
};
/** 커서가 있는 문단을 다른 블록으로 바꾸고, 그 뒤에 이어 쓸 문단을 둡니다. */
const replaceLine = (make, inside) => (state, dispatch) => {
  const { $from } = state.selection;
  if ($from.parent.type !== nodes.paragraph) return false;
  const container = $from.node(-1), index = $from.index(-1), block = make();
  const insert = $from.parent.content.size ? [$from.parent, block] : [block];
  if (index === container.childCount - 1 || !inside) insert.push(nodes.paragraph.create());
  if (!container.canReplace(index, index + 1, Fragment.from(insert))) return false;
  if (!dispatch) return true;
  const start = $from.before();
  const tr = state.tr.replaceWith(start, $from.after(), insert);
  const at = start + ($from.parent.content.size ? $from.parent.nodeSize : 0);
  tr.setSelection(Selection.near(tr.doc.resolve(inside ? at + 1 : at + block.nodeSize)));
  dispatch(tr.scrollIntoView());
  return true;
};
const makeTable = () => {
  const row = (type) => nodes.table_row.create(null, [0, 1, 2].map(() => type.createAndFill()));
  return nodes.table.create(null, [row(nodes.table_header), row(nodes.table_cell), row(nodes.table_cell)]);
};
const rule = replaceLine(() => nodes.horizontal_rule.create());
const table = replaceLine(makeTable, true);

/** 표에서 Enter: 아래 칸으로 갑니다. 마지막 줄이면 표 다음으로 나갑니다. */
const enterInTable = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const { $from } = state.selection;
  let depth = $from.depth;
  while (depth && $from.node(depth).type !== nodes.table) depth--;
  if (!depth) return false;
  if (!dispatch) return true;
  const grid = $from.node(depth), row = $from.index(depth), column = $from.index(depth + 1), tr = state.tr;
  if (row + 1 < grid.childCount) {
    let position = $from.start(depth) + 1;
    for (let i = 0; i <= row; i++) position += grid.child(i).nodeSize;
    const next = grid.child(row + 1);
    for (let i = 0; i < Math.min(column, next.childCount - 1); i++) position += next.child(i).nodeSize;
    tr.setSelection(Selection.near(tr.doc.resolve(position + 1)));
  } else {
    const after = $from.after(depth);
    if (tr.doc.resolve(after).nodeAfter?.type !== nodes.paragraph) tr.insert(after, nodes.paragraph.create());
    tr.setSelection(Selection.near(tr.doc.resolve(after + 1)));
  }
  dispatch(tr.scrollIntoView());
  return true;
};
const tabInTable = (state, dispatch, view) => {
  if (!isInTable(state)) return false;
  if (goToNextCell(1)(state, dispatch)) return true;
  if (!dispatch) return true;
  addRowAfter(state, dispatch);
  return goToNextCell(1)(view.state, view.dispatch);
};

/** 코드에서 Enter: 윗줄의 들여쓰기를 이어갑니다. */
const enterInCode = (state, dispatch) => {
  const { $from, $to } = state.selection;
  if (!$from.parent.type.spec.code || !$from.sameParent($to)) return false;
  const line = $from.parent.textContent.slice(0, $from.parentOffset).split("\n").at(-1);
  dispatch?.(state.tr.insertText(`\n${line.match(/^[ \t]*/)[0]}`).scrollIntoView());
  return true;
};
/** 코드에서 Tab과 Shift+Tab: 고른 줄을 네 칸씩 들여 쓰거나 내어 씁니다. */
const indentCode = (outdent) => (state, dispatch) => {
  const { $from, $to, from, to, empty } = state.selection;
  if (!$from.parent.type.spec.code || !$from.sameParent($to)) return false;
  if (!dispatch) return true;
  if (empty && !outdent) return dispatch(state.tr.insertText("    ")), true;
  const source = $from.parent.textContent, base = $from.start(), tr = state.tr;
  const starts = [source.lastIndexOf("\n", from - base - 1) + 1];
  if (from === base) starts[0] = 0;
  for (let i = source.indexOf("\n", starts[0]); i >= 0 && i + 1 < to - base; i = source.indexOf("\n", i + 1)) starts.push(i + 1);
  for (const start of starts.reverse()) {
    if (!outdent) tr.insertText("    ", base + start);
    else {
      const spaces = source.slice(start).match(/^(\t| {1,4})?/)[0].length;
      if (spaces) tr.delete(base + start, base + start + spaces);
    }
  }
  dispatch(tr);
  return true;
};
/** 마지막 코드의 끝에서 아래 화살표: 코드 밖으로 나갑니다. */
const leaveCode = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.type.spec.code || $from.parentOffset < $from.parent.content.size) return false;
  if ($from.after() < state.doc.content.size) return false;
  return exitCode(state, dispatch);
};
/** 줄 맨 앞에서 Backspace: 할 일 → 목록 → 문단, 제목·빈 코드 → 문단 */
const resetBlock = (state, dispatch, view) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset || isInTable(state)) return false;
  const { type, content } = $from.parent;
  if (type === nodes.heading || (type.spec.code && !content.size)) return setBlockType(nodes.paragraph)(state, dispatch);
  if ($from.depth > 1 && $from.node(-1).type === nodes.list_item && !$from.index(-1)) {
    if ($from.node(-1).attrs.checked === null) return liftListItem(nodes.list_item)(state, dispatch, view);
    dispatch?.(state.tr.setNodeMarkup($from.before(-1), null, { checked: null }));
    return true;
  }
  return false;
};
const splitItem = (state, dispatch) => {
  const depth = itemDepth(state.selection.$from);
  if (!depth) return false;
  const { checked } = state.selection.$from.node(depth).attrs;
  if (checked !== null && isEmptyLine(state.selection) && state.selection.$from.node(depth).childCount === 1 && !itemDepth(state.doc.resolve(state.selection.$from.before(depth))))
    return liftListItem(nodes.list_item)(state, dispatch);
  return splitListItem(nodes.list_item, { checked: checked === null ? null : false })(state, dispatch);
};
const toggleTodo = (state, dispatch) => {
  const depth = itemDepth(state.selection.$from);
  const checked = depth ? state.selection.$from.node(depth).attrs.checked : null;
  return checked === null ? false : todo(!checked)(state, dispatch);
};
const lineBreak = (state, dispatch) => {
  dispatch?.(state.tr.replaceSelectionWith(nodes.hard_break.create()).scrollIntoView());
  return true;
};

const title = (level) => setBlockType(nodes.heading, { level });
const codeBlock = (state, dispatch) => setBlockType(nodes.code_block, { params: lastLanguage() })(state, dispatch);
const keys = {
  "Mod-z": undo, "Mod-y": redo, "Shift-Mod-z": redo,
  "Mod-b": toggleMark(marks.strong), "Mod-i": toggleMark(marks.em), "Mod-e": toggleMark(marks.code), "Shift-Mod-x": toggleMark(marks.strike),
  "Mod-Alt-0": setBlockType(nodes.paragraph), "Mod-Alt-1": title(1), "Mod-Alt-2": title(2), "Mod-Alt-3": title(3),
  Enter: chainCommands(enterInTable, enterInCode, splitItem, createParagraphNear, liftEmptyBlock, splitBlock),
  "Shift-Enter": chainCommands(newlineInCode, lineBreak),
  "Mod-Enter": chainCommands(exitCode, toggleTodo),
  Tab: chainCommands(tabInTable, indentCode(false), sinkListItem(nodes.list_item)),
  "Shift-Tab": chainCommands(goToNextCell(-1), indentCode(true), liftListItem(nodes.list_item)),
  Backspace: chainCommands(undoInputRule, resetBlock),
  ArrowDown: leaveCode,
};

// ── 입력하면 바로 바뀌는 글자 ──
const markRule = (pattern, size, type) =>
  new InputRule(pattern, (state, match, start, end) => {
    const from = start + match[0].length - match[1].length - size * 2;
    const inner = from + size;
    if (!state.doc.resolve(start).parent.type.allowsMarkType(type)) return null;
    return state.tr
      .delete(inner + match[1].length, end)
      .delete(from, inner)
      .addMark(from, from + match[1].length, type.create())
      .removeStoredMark(type);
  });
/** 명령을 입력 규칙으로 씁니다. 입력한 기호를 지운 다음 명령을 실행합니다. */
const commandRule = (pattern, command) =>
  new InputRule(pattern, (state, match, start, end) => {
    if (state.selection.$from.parent.type !== nodes.paragraph) return null;
    const cleared = state.tr.delete(start, end);
    let result = null;
    command(match)(state.apply(cleared), (tr) => (result = tr));
    if (!result) return null;
    for (const step of result.steps) cleared.step(step);
    return cleared.setSelection(Selection.fromJSON(cleared.doc, result.selection.toJSON()));
  });
const rules = inputRules({
  rules: [
    textblockTypeInputRule(/^(#{1,6})\s$/, nodes.heading, (match) => ({ level: match[1].length })),
    commandRule(/^```$/, () => codeBlock),
    commandRule(/^---$/, () => rule),
    commandRule(/^\[([ xX]?)\]\s$/, (match) => todo(/x/i.test(match[1]))),
    wrappingInputRule(/^\s*[-+*]\s$/, nodes.bullet_list),
    wrappingInputRule(/^(\d{1,3})\.\s$/, nodes.ordered_list, (match) => ({ order: Number(match[1]) }), (match, node) => node.childCount + node.attrs.order === Number(match[1])),
    wrappingInputRule(/^\s*>\s$/, nodes.blockquote),
    markRule(/(?:^|[^*])\*\*([^*\s](?:[^*]*[^*\s])?)\*\*$/, 2, marks.strong),
    markRule(/(?:^|[^*\w])\*([^*\s](?:[^*]*[^*\s])?)\*$/, 1, marks.em),
    markRule(/(?:^|[^~])~~([^~\s](?:[^~]*[^~\s])?)~~$/, 2, marks.strike),
    markRule(/(?:^|[^`])`([^`]+)`$/, 1, marks.code),
    new InputRule(/\[([^[\]]+)\]\(([^()\s]+)\)$/, (state, match, start, end) =>
      isSafe(match[2]) ? state.tr.replaceWith(start, end, schema.text(match[1], [marks.link.create({ href: match[2] })])) : null),
  ],
});

// ── "/" 메뉴 ──
const MENU = [
  ["대단원", "#", "제목 h1 heading", title(1)],
  ["중단원", "##", "제목 h2 heading", title(2)],
  ["소단원", "###", "제목 h3 heading", title(3)],
  ["목록", "-", "글머리 리스트 bullet list", wrapInList(nodes.bullet_list)],
  ["번호 목록", "1.", "숫자 순서 리스트 number list", wrapInList(nodes.ordered_list)],
  ["할 일", "[]", "할일 체크박스 todo check", todo()],
  ["코드", "```", "code", codeBlock],
  ["표", "", "테이블 table", table],
  ["인용", ">", "quote", wrapIn(nodes.blockquote)],
  ["구분선", "---", "줄 divider line", rule],
].map(([name, sign, words, command]) => ({ name, sign, words: `${name} ${name.replace(/\s/g, "")} ${words}`, command }));

function slashMenu() {
  const box = document.createElement("ul");
  box.id = "slash-menu";
  box.hidden = true;
  box.setAttribute("role", "listbox");
  box.setAttribute("aria-label", "블록 고르기");
  let items = [], chosen = 0, start = null, closedAt = null;

  const query = ({ selection: { $from, empty } }) => {
    if (!empty || $from.parent.type !== nodes.paragraph || isInTableCell($from)) return null;
    const before = $from.parent.textBetween(0, $from.parentOffset, null, "\ufffc");
    const found = before.match(/(?:^|\s)\/([^\s/]*)$/);
    return found && { from: $from.pos - found[1].length - 1, word: found[1].toLowerCase() };
  };
  const draw = (view) => {
    box.replaceChildren(...items.map((item, index) => {
      const row = document.createElement("li");
      row.id = `slash-${index}`;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", index === chosen);
      const sign = document.createElement("span");
      sign.textContent = item.sign;
      row.append(item.name, sign);
      row.addEventListener("mousedown", (event) => {
        event.preventDefault(); // 커서를 편집기에 그대로 둡니다.
        pick(view, item);
      });
      return row;
    }));
    view.dom.setAttribute("aria-activedescendant", `slash-${chosen}`);
    box.children[chosen].scrollIntoView({ block: "nearest" });
  };
  const place = (view) => {
    if (box.hidden || start === null || start > view.state.doc.content.size) return;
    const { left, top, bottom } = view.coordsAtPos(start);
    const above = bottom + box.offsetHeight + 12 > innerHeight && top > box.offsetHeight;
    box.style.left = `${Math.max(8, Math.min(left, innerWidth - box.offsetWidth - 8))}px`;
    box.style.top = `${above ? top - box.offsetHeight - 6 : bottom + 6}px`;
  };
  const hide = (view) => {
    box.hidden = true;
    view.dom.removeAttribute("aria-activedescendant");
  };
  const pick = (view, item) => {
    const found = query(view.state);
    if (!found) return;
    view.dispatch(view.state.tr.delete(found.from, view.state.selection.from));
    item.command(view.state, view.dispatch, view);
    view.focus();
  };

  return new Plugin({
    view(editor) {
      document.body.append(box);
      const move = () => place(editor);
      addEventListener("scroll", move, true);
      addEventListener("resize", move);
      const update = (view, before) => {
        if (before && before.doc.eq(view.state.doc) && before.selection.eq(view.state.selection)) return;
        const found = view.hasFocus() ? query(view.state) : null;
        if (!found) closedAt = null;
        if (!found || found.from === closedAt) return hide(view);
        const next = MENU.filter(({ words, command }) => words.toLowerCase().includes(found.word) && command(view.state));
        if (!next.length) return hide(view);
        if (box.hidden || next.length !== items.length || next.some((item, index) => item !== items[index])) chosen = 0;
        items = next;
        start = found.from;
        box.hidden = false;
        draw(view);
        place(view);
      };
      return {
        update,
        destroy() {
          removeEventListener("scroll", move, true);
          removeEventListener("resize", move);
          box.remove();
        },
      };
    },
    props: {
      handleKeyDown(view, event) {
        if (box.hidden) return false;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          chosen = (chosen + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
          draw(view);
        } else if (event.key === "Enter" || event.key === "Tab") pick(view, items[chosen]);
        else if (event.key === "Escape") {
          closedAt = start;
          hide(view);
        } else return false;
        return true;
      },
      handleDOMEvents: { blur: (view) => void hide(view) },
    },
  });
}
const isInTableCell = ($pos) => $pos.depth > 1 && Boolean($pos.node(-1).type.spec.tableRole);

// ── 안내 글, 표 도구 ──
const HINTS = { 1: "대단원", 2: "중단원", 3: "소단원" };
const placeholder = new Plugin({
  props: {
    decorations({ doc, selection }) {
      const { $from } = selection;
      if (!isEmptyLine(selection)) return null;
      const { type, attrs } = $from.parent;
      const hint = type === nodes.heading ? HINTS[attrs.level] ?? "제목" : type === nodes.paragraph && $from.depth === 1 ? "내용을 쓰거나 '/'로 블록을 골라 보세요" : null;
      return hint && DecorationSet.create(doc, [Decoration.node($from.before(), $from.after(), { "data-placeholder": hint })]);
    },
  },
});

function tableTools() {
  return new Plugin({
    view(editor) {
      const bar = document.createElement("div");
      bar.id = "table-tools";
      bar.setAttribute("role", "group");
      bar.setAttribute("aria-label", "표 편집");
      for (const [name, command] of [["+ 줄", addRowAfter], ["+ 칸", addColumnAfter], ["줄 삭제", deleteRow], ["칸 삭제", deleteColumn], ["표 삭제", deleteTable]]) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = name;
        button.addEventListener("mousedown", (event) => event.preventDefault());
        button.addEventListener("click", () => {
          command(editor.state, editor.dispatch);
          editor.focus();
        });
        bar.append(button);
      }
      editor.dom.before(bar);
      const update = (view) => (bar.hidden = !isInTable(view.state));
      update(editor);
      return { update, destroy: () => bar.remove() };
    },
  });
}

// ── 블록 모양 ──
const LANGUAGES = [["", "언어"], ["python", "Python"], ["java", "Java"], ["cpp", "C++"], ["c", "C"], ["javascript", "JavaScript"], ["sql", "SQL"], ["text", "글"]];
function codeView(node, view, getPos) {
  const dom = document.createElement("div"), select = document.createElement("select"), pre = document.createElement("pre"), contentDOM = document.createElement("code");
  dom.className = "code-block";
  select.contentEditable = "false";
  select.setAttribute("aria-label", "코드 언어");
  const fill = ({ attrs: { params } }) => {
    const known = LANGUAGES.some(([value]) => value === params);
    select.replaceChildren(...[...LANGUAGES, ...(known ? [] : [[params, params]])].map(([value, name]) => new Option(name, value, false, value === params)));
  };
  select.addEventListener("change", () => {
    view.dispatch(view.state.tr.setNodeMarkup(getPos(), null, { params: select.value }));
    view.focus();
  });
  fill(node);
  contentDOM.spellcheck = false;
  pre.append(contentDOM);
  dom.append(select, pre);
  return {
    dom,
    contentDOM,
    update(next) {
      if (next.type !== node.type) return false;
      if (next.attrs.params !== node.attrs.params) fill(next);
      node = next;
      return true;
    },
    stopEvent: (event) => event.target === select,
    ignoreMutation: (mutation) => mutation.type !== "selection" && !contentDOM.contains(mutation.target),
  };
}
function itemView(node, view, getPos) {
  const dom = document.createElement("li");
  if (node.attrs.checked === null) return { dom, contentDOM: dom, update: (next) => next.type === node.type && next.attrs.checked === null };
  const box = document.createElement("input"), contentDOM = document.createElement("div");
  box.type = "checkbox";
  box.contentEditable = "false";
  box.setAttribute("aria-label", "끝낸 일");
  const draw = ({ attrs: { checked } }) => {
    box.checked = checked;
    dom.className = checked ? "todo done" : "todo";
  };
  box.addEventListener("change", () => view.dispatch(view.state.tr.setNodeMarkup(getPos(), null, { checked: box.checked })));
  draw(node);
  dom.append(box, contentDOM);
  return {
    dom,
    contentDOM,
    update(next) {
      if (next.type !== node.type || next.attrs.checked === null) return false;
      draw(next);
      return true;
    },
    stopEvent: (event) => event.target === box,
    ignoreMutation: (mutation) => mutation.type !== "selection" && !contentDOM.contains(mutation.target),
  };
}

// ── 붙여넣기 ──
function handlePaste(view, event) {
  const { state } = view, { $from, empty } = state.selection, data = event.clipboardData;
  if (!data || $from.parent.type.spec.code) return false;
  const pasted = data.getData("text/plain");
  // VS Code에서 복사한 여러 줄은 코드로 넣습니다.
  const vscode = data.getData("vscode-editor-data");
  if (vscode && pasted.trim().includes("\n") && !isInTable(state)) {
    let mode = "";
    try {
      mode = JSON.parse(vscode).mode ?? "";
    } catch {
      // 언어를 모르면 비워 둡니다.
    }
    if (mode !== "markdown") {
      const params = mode === "plaintext" ? "" : mode;
      const block = nodes.code_block.create({ params }, schema.text(pasted.replace(/\r\n?/g, "\n").replace(/\n+$/, "")));
      view.dispatch(state.tr.replaceSelectionWith(block).scrollIntoView());
      return true;
    }
  }
  // 글을 고른 채 주소를 붙여넣으면 링크를 겁니다.
  if (!empty && /^https?:\/\/\S+$/.test(pasted.trim())) return toggleMark(marks.link, { href: pasted.trim() })(state, view.dispatch);
  return false;
}

/** element 안에 편집기를 만듭니다. 내용이 바뀔 때마다 onChange(마크다운)를 부릅니다. */
export function createEditor(element, onChange) {
  let original = "", untouched = "";
  const plugins = [
    slashMenu(), rules, keymap(keys), keymap(baseKeymap), history(), dropCursor(), gapCursor(), tableEditing(), placeholder, tableTools(),
  ];
  const stateOf = (markdown) => EditorState.create({ doc: read(markdown), plugins });
  const view = new EditorView(element, {
    state: stateOf(""),
    attributes: { class: "answer", role: "textbox", "aria-multiline": "true", "aria-label": "파일 내용", spellcheck: "false" },
    nodeViews: { code_block: codeView, list_item: itemView },
    handlePaste,
    clipboardTextParser: (pasted, $context, plain) => {
      if (!plain) return Slice.maxOpen(read(pasted.replace(/\r\n?/g, "\n")).content);
      const lines = pasted.split(/(?:\r\n?|\n)+/).map((line) => nodes.paragraph.create(null, line ? schema.text(line) : null));
      return Slice.maxOpen(Fragment.from(lines));
    },
    clipboardTextSerializer: (slice) => {
      const { $from, $to } = view.state.selection;
      if ($from.sameParent($to)) return slice.content.textBetween(0, slice.content.size, "\n", "\n");
      try {
        return write(nodes.doc.create(null, slice.content)).trimEnd();
      } catch {
        return slice.content.textBetween(0, slice.content.size, "\n\n", "\n");
      }
    },
    handleClick(_, position, event) {
      const href = (event.ctrlKey || event.metaKey) && event.target.closest?.("a[href]")?.getAttribute("href");
      if (href) open(href, "_blank", "noopener");
      return Boolean(href);
    },
    dispatchTransaction(tr) {
      view.updateState(view.state.apply(tr));
      if (!tr.docChanged) return;
      const markdown = write(view.state.doc);
      onChange(markdown === untouched ? original : markdown);
    },
  });
  // 마지막 블록 아래의 빈 곳을 누르면 새 문단에서 이어 씁니다.
  view.dom.addEventListener("mousedown", (event) => {
    if (event.target !== view.dom || event.clientY < view.dom.lastElementChild.getBoundingClientRect().bottom) return;
    event.preventDefault();
    const { doc, tr } = view.state;
    if (doc.lastChild.type !== nodes.paragraph || doc.lastChild.content.size) tr.insert(doc.content.size, nodes.paragraph.create());
    view.dispatch(tr.setSelection(TextSelection.atEnd(tr.doc)).scrollIntoView());
    view.focus();
  });
  return {
    open(markdown) {
      original = markdown;
      view.updateState(stateOf(markdown));
      untouched = write(view.state.doc);
    },
    focus: () => view.focus(),
  };
}
