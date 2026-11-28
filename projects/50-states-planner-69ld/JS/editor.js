import { EditorState, Compartment } from "@codemirror/state";
import {
    EditorView,
    keymap,
    lineNumbers,
    highlightActiveLine,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { searchKeymap } from "@codemirror/search";
import { foldGutter, codeFolding } from "@codemirror/language";
import { html } from "@codemirror/lang-html";
import { css as cssLang } from "@codemirror/lang-css";
import { javascript } from "@codemirror/lang-javascript";
import { xml } from "@codemirror/lang-xml";
import { oneDark } from "@codemirror/theme-one-dark";

import * as prettier from "prettier/standalone";
import * as babelParser from "prettier/plugins/babel";
import * as estreeParser from "prettier/plugins/estree";
import * as htmlParser from "prettier/plugins/html";
import * as postcssParser from "prettier/plugins/postcss";

const langFor = (path) => {
    const ext = path.split(".").pop().toLowerCase();
    if (ext === "html" || ext === "htm") return html();
    if (ext === "css") return cssLang();
    if (ext === "js" || ext === "mjs") return javascript();
    if (ext === "xml" || ext === "svg") return xml();
    return [];
};

export class EditorSession {
    constructor({
        host,
        tree,
        toolbar,
        onSave,
        onPlay,
        onQuickPreview,
        onPatch,
        onModeChange,
        getLocked,
    }) {
        this.host = host;
        this.tree = tree;
        this.toolbar = toolbar;
        this.onSave = onSave;
        this.onPlay = onPlay;
        this.onQuickPreview = onQuickPreview;
        this.onPatch = onPatch;
        this.onModeChange = onModeChange;
        this.getLocked = getLocked;
        this.mode = "ro";
        this.readOnlyC = new Compartment();
        this.activeFile = null;
        this.states = new Map();
        this.view = null;
        this.modifier = null;
        this.searchState = null;

        if (!this.host.querySelector("#read-watermark")) {
            const wm = document.createElement("div");
            wm.id = "read-watermark";
            wm.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/></svg>`;
            this.host.appendChild(wm);
        }

        this.buildToolbar();
    }

    load(project, lastFile = null) {
        this.project = project;
        this.states.clear();
        for (const f of project.files) {
            this.states.set(f.path, {
                content: f.content,
                original: f.content,
                sha: f.sha,
                deleted: false,
            });
        }

        // Choose the file to open (last file if it exists, otherwise the first file)
        const first = project.files[0];
        const fileToOpen =
            lastFile && this.states.has(lastFile)
                ? lastFile
                : first
                  ? first.path
                  : null;

        if (fileToOpen) this.openFile(fileToOpen);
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
            this.view.dispatch({
                effects: this.readOnlyC.reconfigure(
                    EditorState.readOnly.of(ro),
                ),
            });
        }
    }
    applyReadOnly() {
        const ro = this.mode === "ro" || this.getLocked();
        this.setReadOnly(ro);
    }

    ensureView() {
        if (this.view) return;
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
                    keymap.of([
                        ...defaultKeymap,
                        ...historyKeymap,
                        ...searchKeymap,
                    ]),
                    oneDark,
                    this.readOnlyC.of(EditorState.readOnly.of(true)),
                    EditorView.updateListener.of((u) => {
                        this.onUpdate(u);
                    }),
                    EditorView.theme({
                        "&": { height: "100%", fontSize: "14px" },
                    }),
                ],
            }),
        });
    }

    openFile(path) {
        this.ensureView();
        const entry = this.states.get(path);
        if (!entry) return;
        if (!entry.state) {
            entry.state = EditorState.create({
                doc: entry.content,
                extensions: [
                    lineNumbers(),
                    foldGutter(),
                    highlightActiveLine(),
                    history(),
                    codeFolding(),
                    keymap.of([
                        ...defaultKeymap,
                        ...historyKeymap,
                        ...searchKeymap,
                    ]),
                    oneDark,
                    langFor(path),
                    this.readOnlyC.of(
                        EditorState.readOnly.of(
                            this.mode === "ro" || this.getLocked(),
                        ),
                    ),
                    EditorView.updateListener.of((u) => this.onUpdate(u)),
                    EditorView.theme({
                        "&": { height: "100%", fontSize: "14px" },
                    }),
                ],
            });
        }
        this.view.setState(entry.state);
        this.activeFile = path;

        // Remember this file for the next time the project is opened
        if (this.project)
            localStorage.setItem(`lastFile_${this.project.id}`, path);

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

    renderTree() {
        const paths = [...this.states.entries()]
            .filter(([p, e]) => !e.deleted)
            .map(([p]) => p)
            .sort();
        const rootFiles = [];
        const folders = {};

        for (const p of paths) {
            if (p.includes("/")) {
                let dir = p.slice(0, p.lastIndexOf("/"));

                // FIX: Merge any case-insensitive folder duplicates (like js/ and JS/)
                const lowerDir = dir.toLowerCase();
                if (
                    lowerDir === "html" ||
                    lowerDir === "css" ||
                    lowerDir === "js"
                ) {
                    dir = dir.toUpperCase();
                }

                (folders[dir] ||= []).push(p);
            } else {
                rootFiles.push(p);
            }
        }

        const html = [];
        const renderFile = (f) => {
            const active = f === this.activeFile ? " active" : "";
            const dirty =
                this.states.get(f)?.content !== this.states.get(f)?.original
                    ? " ●"
                    : "";
            const name = f.includes("/") ? f.slice(f.lastIndexOf("/") + 1) : f;
            return `<div class="file${active}" data-path="${f}">${name}${dirty}</div>`;
        };

        for (const f of rootFiles) html.push(renderFile(f));
        for (const [dir, files] of Object.entries(folders)) {
            html.push(`<div class="group">${dir}/</div>`);
            for (const f of files) {
                html.push(renderFile(f));
            }
        }

        this.tree.innerHTML = html.join("");
        this.tree.querySelectorAll(".file").forEach((el) => {
            el.onclick = () => {
                this.openFile(el.dataset.path);

                const wrap = document.getElementById("file-tree-wrap");
                if (wrap) wrap.classList.remove("open");
                const btn = document.getElementById("btn-toggle-files");
                if (btn) btn.textContent = "[>]";
            };
        });
    }

    updateDirty() {
        this.renderTree();
    }

    buildToolbar() {
        const tb = this.toolbar;
        tb.innerHTML = "";
        const add = (label, act, editOnly = false) => {
            const b = document.createElement("button");
            b.textContent = label;
            if (editOnly) b.className = "edit-only";
            b.onclick = () => {
                this.press(label, act);
            };
            tb.appendChild(b);
            return b;
        };
        const sep = () => {
            const s = document.createElement("div");
            s.className = "sep";
            tb.appendChild(s);
        };

        add("Ctrl", () => this.toggleModifier("ctrl"));
        add("Shift", () => this.toggleModifier("shift"), true);
        add("Tab", () => this.applyTab(), true);
        sep();
        add("←", () => this.arrow("left"));
        add("↑", () => this.arrow("up"));
        add("→", () => this.arrow("right"));
        add("↓", () => this.arrow("down"));
        sep();
        add("Search", () => this.toggleSearch());
        add("Undo", () => this.cmd("undo"), true);
        add("Redo", () => this.cmd("redo"), true);
        sep();
        add("Copy", () => this.cmd("copy"));
        add("Cut", () => this.cmd("cut"), true);
        add("Paste", () => this.paste(), true);
        add("All", () => this.cmd("selectAll"));
        sep();
        add("Format", () => this.formatDocument(), true);
        add("Save", () => this.onSave(), true);
        add("▶", () => this.onPlay());
        add("👁", () => this.onQuickPreview());
        add("Patch", () => this.onPatch(), true);
        add("A-", () => this.fontDelta(-1));
        add("A+", () => this.fontDelta(+1));
    }

    async formatDocument() {
        if (!this.activeFile) return;
        const content = this.states.get(this.activeFile).content;
        const ext = this.activeFile.split(".").pop().toLowerCase();

        let parser = "babel";
        if (ext === "html") parser = "html";
        if (ext === "css") parser = "css";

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
        btns.forEach((b) => {
            const t = b.textContent.trim();
            if (t === "Ctrl")
                b.classList.toggle("on", this.modifier === "ctrl");
            if (t === "Shift")
                b.classList.toggle("on", this.modifier === "shift");
        });
    }

    handleCtrlCombo(label) {
        const combos = { All: "a", Copy: "c", Cut: "x", Paste: "v" };
        const letter = combos[label];
        if (!letter) return;
        this.simulateKey(letter, { ctrlKey: true });
    }

    handleShift(label) {
        if (label.length === 1)
            this.simulateKey(label.toLowerCase(), { shiftKey: true });
        else if (label === "Tab") this.applyTab(true);
        else if (label === "←" || label === "→")
            this.selectArrow(label === "←" ? "left" : "right");
    }

    simulateKey(key, mods) {
        if (!this.view) return;
        const ev = new KeyboardEvent("keydown", {
            key,
            bubbles: true,
            cancelable: true,
            ...mods,
        });
        this.view.contentDOM.dispatchEvent(ev);
    }

    arrow(dir) {
        if (!this.view) return;
        const map = {
            left: "ArrowLeft",
            right: "ArrowRight",
            up: "ArrowUp",
            down: "ArrowDown",
        };
        this.view.contentDOM.dispatchEvent(
            new KeyboardEvent("keydown", { key: map[dir], bubbles: true }),
        );
    }

    selectArrow(dir) {
        if (!this.view) return;
        const key = dir === "left" ? "ArrowLeft" : "ArrowRight";
        this.view.contentDOM.dispatchEvent(
            new KeyboardEvent("keydown", {
                key,
                shiftKey: true,
                bubbles: true,
            }),
        );
    }

    applyTab(outdent = false) {
        if (!this.view) return;
        const { from, to } = this.view.state.selection.main;
        const doc = this.view.state.doc;
        const fromLine = doc.lineAt(from),
            toLine = doc.lineAt(to);
        const multiLine = fromLine.number !== toLine.number;
        if (!multiLine && !outdent) {
            this.view.dispatch(this.view.state.replaceSelection("    "));
            return;
        }
        const changes = [];
        for (let n = fromLine.number; n <= toLine.number; n++) {
            const line = doc.line(n);
            if (outdent) {
                if (line.text.startsWith("    "))
                    changes.push({
                        from: line.from,
                        to: line.from + 4,
                        insert: "",
                    });
                else if (line.text.startsWith("\t"))
                    changes.push({
                        from: line.from,
                        to: line.from + 1,
                        insert: "",
                    });
            } else {
                changes.push({
                    from: line.from,
                    to: line.from,
                    insert: "    ",
                });
            }
        }
        this.view.dispatch({ changes });
    }

    cmd(name) {
        const mod = {
            copy: "c",
            cut: "x",
            paste: "v",
            selectAll: "a",
            undo: "z",
            redo: "y",
        }[name];
        if (!mod) return;
        const evt = new KeyboardEvent("keydown", {
            key: mod,
            ctrlKey: true,
            metaKey: false,
            bubbles: true,
            cancelable: true,
        });
        this.view.contentDOM.dispatchEvent(evt);
    }

    async paste() {
        try {
            const text = await navigator.clipboard.readText();
            if (text && this.view)
                this.view.dispatch(this.view.state.replaceSelection(text));
        } catch {}
    }

    toggleSearch() {
        if (this.searchState) {
            this.closeSearch();
            return;
        }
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
        overlay.querySelector("#sr-replace-one").onclick = () =>
            this.replaceOne(f.value, r.value);
        overlay.querySelector("#sr-replace-all").onclick = () =>
            this.replaceAll(f.value, r.value);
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
            while ((i = doc.indexOf(q, i)) !== -1) {
                matches.push(i);
                i += q.length;
            }
        }
        this.searchState.matches = matches;
        this.searchState.index = 0;
        this.searchState.overlay.querySelector("#sr-count").textContent =
            matches.length ? `1/${matches.length}` : "0/0";
        if (matches.length) this.jumpTo(matches[0], q.length);
    }

    navMatch(dir) {
        const s = this.searchState;
        if (!s || !s.matches.length) return;
        s.index = (s.index + dir + s.matches.length) % s.matches.length;
        const q = s.overlay.querySelector("#sr-find").value;
        this.jumpTo(s.matches[s.index], q.length);
        s.overlay.querySelector("#sr-count").textContent =
            `${s.index + 1}/${s.matches.length}`;
    }

    jumpTo(pos, len) {
        this.view.dispatch({
            selection: { anchor: pos, head: pos + len },
            scrollIntoView: true,
        });
    }

    replaceOne(q, repl) {
        const s = this.searchState;
        if (!s || !q || !this.view) return;
        const doc = this.view.state.doc.toString();
        const i = doc.indexOf(q);
        if (i === -1) return;
        this.view.dispatch({
            changes: { from: i, to: i + q.length, insert: repl },
        });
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
        return [...this.states.entries()]
            .filter(([p, e]) => !e.deleted)
            .map(([path]) => ({
                path,
                type: path.endsWith(".html")
                    ? "html"
                    : path.endsWith(".css")
                      ? "css"
                      : path.endsWith(".js")
                        ? "js"
                        : path.endsWith(".svg")
                          ? "svg"
                          : "text",
            }));
    }

    getContent(path) {
        return this.states.get(path)?.content ?? "";
    }

    getChangedFiles() {
        const out = [];
        for (const [path, e] of this.states) {
            if (e.deleted || e.content !== e.original) {
                out.push({
                    path,
                    content: e.deleted ? null : e.content,
                    originalContent: e.original,
                });
            }
        }
        return out;
    }

    markSaved() {
        for (const e of this.states.values()) e.original = e.content;
        this.renderTree();
    }

    updateFile(path, content) {
        const e = this.states.get(path);
        if (e) {
            e.content = content;
            e.deleted = false;
            if (e.state) {
                e.state = e.state.update({
                    changes: {
                        from: 0,
                        to: e.state.doc.length,
                        insert: content,
                    },
                }).state;
            }
        } else
            this.states.set(path, {
                content,
                original: null,
                sha: null,
                deleted: false,
            });
        if (this.activeFile === path) this.openFile(path);
    }

    addFile(path, content) {
        if (this.states.has(path)) return false;
        this.states.set(path, {
            content,
            original: null,
            sha: null,
            deleted: false,
        });
        this.openFile(path);
        return true;
    }

    deleteFile(path) {
        const e = this.states.get(path);
        if (e) {
            e.deleted = true;
            e.content = null;
        }
        if (this.activeFile === path) {
            this.activeFile = null;
            const first = this.getFileList()[0];
            if (first) this.openFile(first.path);
        }
        this.renderTree();
    }

    destroy() {
        if (this.view) {
            this.view.destroy();
            this.view = null;
        }
        this.toolbar.innerHTML = "";
        this.tree.innerHTML = "";
    }
}
