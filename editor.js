import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { searchKeymap } from "@codemirror/search";
import { foldGutter, codeFolding } from "@codemirror/language";
import { html } from "@codemirror/lang-html";
import { css as cssLang } from "@codemirror/lang-css";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { xml } from "@codemirror/lang-xml";
import { oneDark } from "@codemirror/theme-one-dark";

import * as prettier from "prettier/standalone";
import * as babelParser from "prettier/plugins/babel";
import * as estreeParser from "prettier/plugins/estree";
import * as htmlParser from "prettier/plugins/html";
import * as postcssParser from "prettier/plugins/postcss";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "ico"]);
const isImage = (path) => IMAGE_EXTS.has(path.split(".").pop().toLowerCase());

const langFor = (path) => {
  const ext = path.split(".").pop().toLowerCase();
  if (ext === "html" || ext === "htm") return html();
  if (ext === "css") return cssLang();
  if (ext === "js" || ext === "mjs") return javascript();
  if (ext === "json") return json();
  if (ext === "xml" || ext === "svg") return xml();
  return [];
};

const starterTemplate = (path) => {
  const ext = path.split(".").pop().toLowerCase();
  if (ext === "html" || ext === "htm") return "<!DOCTYPE html>\n<html>\n<head>\n    <meta charset=\"utf-8\">\n</head>\n<body>\n\n</body>\n</html>\n";
  if (ext === "css") return "/* styles */\n";
  if (ext === "js" || ext === "mjs") return "// script\n";
  if (ext === "json") return "{\n    \n}\n";
  if (ext === "svg") return "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 100 100\" width=\"100\" height=\"100\">\n    <circle cx=\"50\" cy=\"50\" r=\"40\" fill=\"#2f81f7\" />\n</svg>\n";
  return "";
};

export class EditorSession {
  constructor({ host, tree, toolbar, onSave, onPlay, onQuickPreview, onPatch, onUpload, onModeChange, getLocked }) {
    this.host = host;
    this.tree = tree;
    this.toolbar = toolbar;
    this.onSave = onSave;
    this.onPlay = onPlay;
    this.onQuickPreview = onQuickPreview;
    this.onPatch = onPatch;
    this.onUpload = onUpload;
    this.onModeChange = onModeChange;
    this.getLocked = getLocked;
    this.mode = "ro";
    this.readOnlyC = new Compartment();
    this.activeFile = null;
    this.states = new Map(); // path -> { content, original, sha, state, isBinary }
    this.deleted = new Set(); // paths deleted since last save
    this.view = null;
    this.modifier = null;
    this.searchState = null;
    this.buildToolbar();
  }

  load(project) {
    this.project = project;
    this.states.clear();
    this.deleted.clear();
    for (const f of project.files) {
      this.states.set(f.path, {
        content: f.content,
        original: f.content,
        sha: f.sha,
        isBinary: Boolean(f.isBinary || isImage(f.path)),
      });
    }
    const first = project.files.find(f => f.path === "index.html") || project.files[0];
    if (first) this.openFile(first.path);
    this.renderTree();
    this.setMode("ro");
  }

  setMode(mode) {
    this.mode = mode;
    this.onModeChange(mode);
    this.applyReadOnly();
  }
  toggleMode() {
    if (this.getLocked()) return;
    this.setMode(this.mode === "ro" ? "edit" : "ro");
  }
  setReadOnly(ro) {
    if (this.view) {
      this.view.dispatch({ effects: this.readOnlyC.reconfigure(EditorState.readOnly.of(ro)) });
    }
  }
  applyReadOnly() {
    const ro = this.mode === "ro" || this.getLocked();
    this.setReadOnly(ro);
  }

  ensureView() {
    if (this.view) return;
    this.host.innerHTML = "";
    this.view = new EditorView({
      parent: this.host,
      state: EditorState.create({
        doc: "",
        extensions: [
          lineNumbers(),
          foldGutter(),
          highlightActiveLine(),
          history(),
          codeFolding(),
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
          oneDark,
          this.readOnlyC.of(EditorState.readOnly.of(true)),
          EditorView.updateListener.of(u => { this.onUpdate(u); }),
          EditorView.theme({ "&": { height: "100%", fontSize: "14px" } }),
        ],
      }),
    });
  }

  openFile(path) {
    const entry = this.states.get(path);
    if (!entry) return;
    this.activeFile = path;

    if (entry.isBinary) {
      if (this.view) { this.view.destroy(); this.view = null; }
      const ext = path.split(".").pop().toLowerCase();
      const mime = ext === "jpg" ? "jpeg" : ext;
      const src = `data:image/${mime};base64,${entry.content}`;
      const canDel = path !== (this.project?.entry || "index.html");
      this.host.innerHTML = `
        <div class="img-preview-pane">
          <img src="${src}" alt="${path}">
          <code>&lt;img src="${path}" alt=""&gt;</code>
          <div class="img-preview-actions">
            <button id="btn-copy-img-tag">Copy &lt;img&gt; tag</button>
            ${canDel ? `<button id="btn-del-img" class="danger">Delete Image</button>` : ""}
          </div>
        </div>`;
      this.host.querySelector("#btn-copy-img-tag").onclick = () => {
        navigator.clipboard.writeText(`<img src="${path}" alt="">`);
      };
      const delBtn = this.host.querySelector("#btn-del-img");
      if (delBtn) {
        delBtn.onclick = () => {
          if (confirm(`Delete image ${path}?`)) this.deleteFile(path);
        };
      }
      this.renderTree();
      return;
    }

    this.ensureView();
    if (!entry.state) {
      entry.state = EditorState.create({
        doc: entry.content,
        extensions: [
          lineNumbers(),
          foldGutter(),
          highlightActiveLine(),
          history(),
          codeFolding(),
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
          oneDark,
          langFor(path),
          this.readOnlyC.of(EditorState.readOnly.of(this.mode === "ro" || this.getLocked())),
          EditorView.updateListener.of(u => this.onUpdate(u)),
          EditorView.theme({ "&": { height: "100%", fontSize: "14px" } }),
        ],
      });
    }
    this.view.setState(entry.state);
    this.applyReadOnly();
    this.renderTree();
  }

  onUpdate(u) {
    if (u.docChanged && this.activeFile) {
      const entry = this.states.get(this.activeFile);
      if (entry) {
        entry.content = u.state.doc.toString();
        entry.state = u.state;
      }
      this.updateDirty();
    }
  }

  createNewFile(defaultPrefix = "") {
    if (this.getLocked()) return;
    const raw = prompt("New file path (e.g. notes.txt, data.json, icons/logo.svg):", defaultPrefix);
    if (!raw) return;
    const path = raw.trim().replace(/^\/+|\/+$/g, "");
    if (!path) return;
    if (this.states.has(path)) {
      this.openFile(path);
      return;
    }
    if (isImage(path)) {
      alert("Use the Upload button to add binary images (.png, .jpg, etc.).");
      return;
    }
    this.deleted.delete(path);
    this.states.set(path, {
      content: starterTemplate(path),
      original: null,
      sha: null,
      isBinary: false,
    });
    this.openFile(path);
    this.setMode("edit");
  }

  createNewFolder() {
    if (this.getLocked()) return;
    const folder = prompt("New folder path (e.g. assets or components/nav):");
    if (!folder) return;
    const clean = folder.trim().replace(/^\/+|\/+$/g, "");
    if (!clean) return;
    this.createNewFile(`${clean}/`);
  }

  addUploadedFile(path, content, isBinary) {
    this.deleted.delete(path);
    this.states.set(path, {
      content,
      original: null,
      sha: null,
      isBinary,
    });
    this.openFile(path);
  }

  renderTree() {
    const paths = [...this.states.keys()].sort((a, b) => a.localeCompare(b));
    const groups = {};

    for (const p of paths) {
      const lower = p.toLowerCase();
      let group;
      if (p.includes("/")) {
        const dir = p.slice(0, p.lastIndexOf("/")) + "/";
        if (dir.toLowerCase() === "css/") group = "CSS/";
        else if (dir.toLowerCase() === "js/") group = "JS/";
        else if (dir.toLowerCase() === "html/") group = "HTML/";
        else group = dir;
      } else if (lower.endsWith(".html") || lower.endsWith(".htm")) {
        group = "HTML/";
      } else if (lower.endsWith(".css")) {
        group = "CSS/";
      } else if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
        group = "JS/";
      } else {
        group = "ROOT/";
      }
      (groups[group] ||= []).push(p);
    }

    const html = [
      `<div class="tree-actions">
        <button id="tree-new-file" title="New File">+ File</button>
        <button id="tree-new-folder" title="New Folder">+ Folder</button>
        <button id="tree-upload" title="Upload Files or Images">Upload</button>
      </div>`
    ];

    const renderFile = (f) => {
      const active = f === this.activeFile ? " active" : "";
      const dirty = this.states.get(f)?.content !== this.states.get(f)?.original ? " ●" : "";
      const name = f.includes("/") ? f.slice(f.lastIndexOf("/") + 1) : f;
      const canDel = f !== (this.project?.entry || "index.html");
      const delBtn = canDel ? `<button class="del-file" data-del="${f}" title="Delete">×</button>` : "";
      return `<div class="file${active}" data-path="${f}"><span class="fname">${name}${dirty}</span>${delBtn}</div>`;
    };

    const priority = ["HTML/", "CSS/", "JS/", "ROOT/"];
    const orderedGroups = Object.keys(groups).sort((a, b) => {
      const ia = priority.indexOf(a);
      const ib = priority.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });

    for (const dir of orderedGroups) {
      const isCategory = dir === "HTML/" || dir === "CSS/" || dir === "JS/" || dir === "ROOT/";
      const folderDelBtn = !isCategory
        ? `<button class="del-folder" data-del-folder="${dir}" title="Delete folder and its files">×</button>`
        : "";
      html.push(`<div class="group"><span>${dir}</span>${folderDelBtn}</div>`);
      for (const f of groups[dir]) {
        html.push(renderFile(f));
      }
    }

    this.tree.innerHTML = html.join("");
    this.tree.querySelector("#tree-new-file").onclick = () => this.createNewFile();
    this.tree.querySelector("#tree-new-folder").onclick = () => this.createNewFolder();
    this.tree.querySelector("#tree-upload").onclick = () => this.onUpload?.();

    this.tree.querySelectorAll(".file").forEach(el => {
      el.onclick = (e) => {
        if (e.target.closest(".del-file")) return;
        this.openFile(el.dataset.path);
        this.tree.classList.remove("open");
      };
    });
    this.tree.querySelectorAll(".del-file").forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const p = btn.dataset.del;
        if (confirm(`Delete ${p}?`)) this.deleteFile(p);
      };
    });
    this.tree.querySelectorAll(".del-folder").forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        this.deleteFolder(btn.dataset.delFolder);
      };
    });
  }

  updateDirty() {
    this.renderTree();
  }

  buildToolbar() {
    const tb = this.toolbar;
    tb.innerHTML = "";
    const add = (label, act, cls = "") => {
      const b = document.createElement("button");
      b.textContent = label;
      if (cls) b.className = cls;
      b.onclick = () => { this.press(label, act); };
      tb.appendChild(b);
      return b;
    };
    const sep = () => { const s = document.createElement("div"); s.className = "sep"; tb.appendChild(s); };
    add("Ctrl", () => this.toggleModifier("ctrl"));
    add("Shift", () => this.toggleModifier("shift"));
    add("Tab", () => this.applyTab());
    sep();
    add("←", () => this.arrow("left"));
    add("↑", () => this.arrow("up"));
    add("→", () => this.arrow("right"));
    add("↓", () => this.arrow("down"));
    sep();
    add("Search", () => this.toggleSearch());
    add("Undo", () => this.cmd("undo"));
    add("Redo", () => this.cmd("redo"));
    sep();
    add("Copy", () => this.cmd("copy"));
    add("Cut", () => this.cmd("cut"));
    add("Paste", () => this.paste());
    add("All", () => this.cmd("selectAll"));
    sep();
    add("Format", () => this.formatDocument());
    add("Save", () => this.onSave());
    add("▶", () => this.onPlay());
    add("👁", () => this.onQuickPreview());
    add("Patch", () => this.onPatch());
    add("A-", () => this.fontDelta(-1));
    add("A+", () => this.fontDelta(+1));
  }

  async formatDocument() {
    if (!this.activeFile) return;
    const entry = this.states.get(this.activeFile);
    if (!entry || entry.isBinary) return;

    const content = entry.content;
    const ext = this.activeFile.split(".").pop().toLowerCase();

    if (ext === "json") {
      try {
        const formatted = JSON.stringify(JSON.parse(content), null, 4) + "\n";
        this.updateFile(this.activeFile, formatted);
        this.openFile(this.activeFile);
      } catch (e) {
        alert("Invalid JSON: " + e.message);
      }
      return;
    }

    let parser = "babel";
    if (ext === "html" || ext === "htm" || ext === "svg" || ext === "xml") parser = "html";
    else if (ext === "css") parser = "css";
    else if (ext !== "js" && ext !== "mjs") return;

    try {
      const formatted = await prettier.format(content, {
        parser,
        plugins: [babelParser, estreeParser, htmlParser, postcssParser],
        printWidth: 80,
        tabWidth: 4,
      });
      this.updateFile(this.activeFile, formatted);
      this.openFile(this.activeFile);
    } catch (e) {
      alert("Format failed: " + e.message);
    }
  }

  press(label, act) {
    const mod = this.modifier;
    if (mod === "ctrl") {
      this.modifier = null;
      this.updateModUI();
      if (act) act();
      else this.handleCtrlCombo(label);
      return;
    }
    if (mod === "shift") {
      this.modifier = null;
      this.updateModUI();
      this.handleShift(label);
      return;
    }
    act();
  }

  toggleModifier(which) {
    this.modifier = this.modifier === which ? null : which;
    this.updateModUI();
  }

  updateModUI() {
    const btns = this.toolbar.querySelectorAll("button");
    btns.forEach(b => {
      const t = b.textContent.trim();
      if (t === "Ctrl") b.classList.toggle("on", this.modifier === "ctrl");
      if (t === "Shift") b.classList.toggle("on", this.modifier === "shift");
    });
  }

  handleCtrlCombo(label) {
    const combos = { All: "a", Copy: "c", Cut: "x", Paste: "v" };
    const letter = combos[label];
    if (!letter) return;
    this.simulateKey(letter, { ctrlKey: true });
  }

  handleShift(label) {
    if (label.length === 1) this.simulateKey(label.toLowerCase(), { shiftKey: true });
    else if (label === "Tab") this.applyTab(true);
    else if (label === "←" || label === "→") this.selectArrow(label === "←" ? "left" : "right");
  }

  simulateKey(key, mods) {
    if (!this.view) return;
    const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods });
    this.view.contentDOM.dispatchEvent(ev);
  }

  arrow(dir) {
    if (!this.view) return;
    const map = { left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown" };
    this.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: map[dir], bubbles: true }));
  }

  selectArrow(dir) {
    if (!this.view) return;
    const key = dir === "left" ? "ArrowLeft" : "ArrowRight";
    this.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey: true, bubbles: true }));
  }

  applyTab(outdent = false) {
    if (!this.view) return;
    const { from, to } = this.view.state.selection.main;
    const doc = this.view.state.doc;
    const fromLine = doc.lineAt(from), toLine = doc.lineAt(to);
    const multiLine = fromLine.number !== toLine.number;
    if (!multiLine && !outdent) {
      this.view.dispatch(this.view.state.replaceSelection("    "));
      return;
    }
    const changes = [];
    for (let n = fromLine.number; n <= toLine.number; n++) {
      const line = doc.line(n);
      if (outdent) {
        if (line.text.startsWith("    ")) changes.push({ from: line.from, to: line.from + 4, insert: "" });
        else if (line.text.startsWith("\t")) changes.push({ from: line.from, to: line.from + 1, insert: "" });
      } else {
        changes.push({ from: line.from, to: line.from, insert: "    " });
      }
    }
    this.view.dispatch({ changes });
  }

  cmd(name) {
    if (!this.view) return;
    const mod = { copy: "c", cut: "x", paste: "v", selectAll: "a", undo: "z", redo: "y" }[name];
    if (!mod) return;
    const evt = new KeyboardEvent("keydown", {
      key: mod, ctrlKey: true, metaKey: false, bubbles: true, cancelable: true,
    });
    this.view.contentDOM.dispatchEvent(evt);
  }

  async paste() {
    try {
      const text = await navigator.clipboard.readText();
      if (text && this.view) this.view.dispatch(this.view.state.replaceSelection(text));
    } catch {}
  }

  toggleSearch() {
    if (!this.view) return;
    if (this.searchState) { this.closeSearch(); return; }
    const overlay = document.createElement("div");
    overlay.className = "search-overlay";
    overlay.innerHTML = `
      <div class="search-panel">
        <div class="search-row">
          <input id="sr-find" placeholder="Find" autocomplete="off">
          <span class="search-count" id="sr-count">0/0</span>
          <button id="sr-prev">↑</button>
          <button id="sr-next">↓</button>
          <button id="sr-close">×</button>
        </div>
        <div class="search-row">
          <input id="sr-replace" placeholder="Replace" autocomplete="off">
          <button id="sr-replace-one">Replace</button>
          <button id="sr-replace-all">All</button>
        </div>
      </div>`;
    this.host.appendChild(overlay);
    this.searchState = { overlay, matches: [], index: 0 };
    const f = overlay.querySelector("#sr-find");
    const r = overlay.querySelector("#sr-replace");
    f.oninput = () => this.runSearch(f.value);
    overlay.querySelector("#sr-next").onclick = () => this.navMatch(1);
    overlay.querySelector("#sr-prev").onclick = () => this.navMatch(-1);
    overlay.querySelector("#sr-close").onclick = () => this.closeSearch();
    overlay.querySelector("#sr-replace-one").onclick = () => this.replaceOne(f.value, r.value);
    overlay.querySelector("#sr-replace-all").onclick = () => this.replaceAll(f.value, r.value);
    f.focus();
  }

  closeSearch() {
    if (!this.searchState) return;
    this.searchState.overlay.remove();
    this.searchState = null;
  }

  runSearch(q) {
    if (!this.view || !this.searchState) return;
    const doc = this.view.state.doc.toString();
    const matches = [];
    if (q) {
      let i = 0;
      while ((i = doc.indexOf(q, i)) !== -1) { matches.push(i); i += q.length; }
    }
    this.searchState.matches = matches;
    this.searchState.index = 0;
    this.searchState.overlay.querySelector("#sr-count").textContent = matches.length ? `1/${matches.length}` : "0/0";
    if (matches.length) this.jumpTo(matches[0], q.length);
  }

  navMatch(dir) {
    const s = this.searchState;
    if (!s || !s.matches.length) return;
    s.index = (s.index + dir + s.matches.length) % s.matches.length;
    const q = s.overlay.querySelector("#sr-find").value;
    this.jumpTo(s.matches[s.index], q.length);
    s.overlay.querySelector("#sr-count").textContent = `${s.index + 1}/${s.matches.length}`;
  }

  jumpTo(pos, len) {
    this.view.dispatch({ selection: { anchor: pos, head: pos + len }, scrollIntoView: true });
  }

  replaceOne(q, repl) {
    const s = this.searchState;
    if (!s || !q || !this.view) return;
    const doc = this.view.state.doc.toString();
    const i = doc.indexOf(q);
    if (i === -1) return;
    this.view.dispatch({ changes: { from: i, to: i + q.length, insert: repl } });
    this.runSearch(q);
  }

  replaceAll(q, repl) {
    const s = this.searchState;
    if (!s || !q || !this.view) return;
    const doc = this.view.state.doc.toString();
    const changes = [];
    let i = 0;
    while ((i = doc.indexOf(q, i)) !== -1) {
      changes.push({ from: i, to: i + q.length, insert: repl });
      i += q.length;
    }
    if (changes.length) this.view.dispatch({ changes });
    this.runSearch(q);
  }

  fontDelta(d) {
    if (!this.view) return;
    const cur = parseInt(this.view.dom.style.fontSize) || 14;
    const next = Math.max(9, Math.min(28, cur + d));
    this.view.dom.style.fontSize = next + "px";
  }

  getFileList() {
    return [...this.states.entries()].map(([path, e]) => {
      const ext = path.split(".").pop().toLowerCase();
      let type = "text";
      if (e.isBinary) type = "image";
      else if (ext === "html" || ext === "htm") type = "html";
      else if (ext === "css") type = "css";
      else if (ext === "js" || ext === "mjs") type = "js";
      else if (ext === "json") type = "json";
      else if (ext === "svg" || ext === "xml") type = "svg";
      return { path, type };
    });
  }

  isBinary(path) { return Boolean(this.states.get(path)?.isBinary); }
  getContent(path) { return this.states.get(path)?.content ?? ""; }
  getDeletedFiles() { return [...this.deleted]; }

  getChangedFiles() {
    const out = [];
    for (const [path, e] of this.states) {
      if (e.content !== e.original) {
        out.push({ path, content: e.content, originalContent: e.original, isBinary: e.isBinary });
      }
    }
    return out;
  }

  markSaved() {
    for (const e of this.states.values()) e.original = e.content;
    this.deleted.clear();
    this.renderTree();
  }

  updateFile(path, content) {
    this.deleted.delete(path);
    const e = this.states.get(path);
    if (e) {
      e.content = content;
      if (e.state) {
        e.state = e.state.update({ changes: { from: 0, to: e.state.doc.length, insert: content } }).state;
      }
    } else {
      this.states.set(path, { content, original: null, sha: null, isBinary: false });
    }
    if (this.activeFile === path) this.openFile(path);
    this.renderTree();
  }

  deleteFile(path) {
    if (path === (this.project?.entry || "index.html")) return;
    const entry = this.states.get(path);
    if (entry && entry.original !== null) {
      this.deleted.add(path);
    }
    this.states.delete(path);
    if (this.activeFile === path) {
      this.activeFile = null;
      const first = this.states.keys().next().value;
      if (first) this.openFile(first);
      else this.host.innerHTML = "";
    }
    this.renderTree();
  }

  deleteFolder(folderGroup) {
    if (this.getLocked()) return;
    const prefix = folderGroup.endsWith("/") ? folderGroup : `${folderGroup}/`;
    const entry = this.project?.entry || "index.html";
    const targets = [...this.states.keys()].filter(p => p.startsWith(prefix) && p !== entry);
    if (!targets.length) return;
    if (!confirm(`Delete ${prefix} and its ${targets.length} file(s)?`)) return;

    for (const p of targets) {
      const entryObj = this.states.get(p);
      if (entryObj && entryObj.original !== null) {
        this.deleted.add(p);
      }
      this.states.delete(p);
    }

    if (this.activeFile && !this.states.has(this.activeFile)) {
      this.activeFile = null;
      const first = this.states.keys().next().value;
      if (first) this.openFile(first);
      else this.host.innerHTML = "";
    }
    this.renderTree();
  }

  destroy() {
    if (this.view) { this.view.destroy(); this.view = null; }
    this.toolbar.innerHTML = "";
    this.tree.innerHTML = "";
  }
}