import { EditorSession } from "./editor.js";
import { parsePatch, applyPatch, buildSource, buildAIInstructions } from "./patch.js";

const CLIENT_ID = "REPLACE_WITH_YOUR_OAUTH_APP_CLIENT_ID"; 
const REPO = location.hostname.split(".")[0] + "/" + location.pathname.split("/")[1];
const OWNER = REPO.split("/")[0];
const NAME = REPO.split("/")[1];
const BRANCH = "main";
const PAGES_BASE = `https://${OWNER}.github.io/${NAME}`;

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "ico"]);
const isImagePath = (path) => IMAGE_EXTS.has(path.split(".").pop().toLowerCase());

const LK = "gh_token";
const LK_LOCK = "gh_locked";

const S = {
  token: localStorage.getItem(LK) || null,
  project: null,   
  manifest: null,
  manifestSha: null,
  session: null,   
};

const $ = (id) => document.getElementById(id);
const show = (el) => el.removeAttribute("hidden");
const hide = (el) => el.setAttribute("hidden", "");
const toast = (msg, type = "") => {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast " + type;
  show(t);
  clearTimeout(t._t);
  t._t = setTimeout(() => hide(t), 3000);
};
const showErr = (msg) => { const e = $("signin-error"); e.textContent = msg; show(e); };

function showDeployBanner() {
  const b = $("deploy-banner");
  if (b) { b.style.display = "block"; }
}
function hideDeployBanner() {
  const b = $("deploy-banner");
  if (b) { b.style.display = "none"; }
}

async function gh(path, opts = {}) {
  const res = await fetch(`[https://api.github.com](https://api.github.com)${path}`, {
    ...opts,
    headers: {
      "Accept": "application/vnd.github+json",
      "Authorization": `Bearer ${S.token}`,
      ...(opts.headers || {}),
    },
  });
  if (res.status === 401) { signOut(); throw new Error("Unauthorized — sign in again."); }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub ${res.status}: ${text.slice(0, 200)}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

async function getFile(path) {
  try {
    const d = await gh(`/repos/${REPO}/contents/${path}?ref=${BRANCH}`);
    const rawB64 = d.content.replace(/\n/g, "");
    if (isImagePath(path)) {
      return { path, sha: d.sha, content: rawB64, isBinary: true };
    }
    return {
      path,
      sha: d.sha,
      content: decodeURIComponent(escape(atob(rawB64))),
      isBinary: false,
    };
  } catch (e) {
    if (String(e.message).includes("404")) return null;
    throw e;
  }
}

async function deleteProject(id) {
  if (isLocked()) return toast("Locked", "err");
  const proj = S.manifest?.projects?.find(p => p.id === id);
  const label = proj?.name || id;
  if (!confirm(`Delete project "${label}" (${id}) and all of its files?`)) return;

  const folder = proj?.folder || `projects/${id}`;
  const changes = [];

  try {
    showDeployBanner();
    const metaFile = await getFile(`${folder}/meta.json`);
    if (metaFile) {
      changes.push({ path: `${folder}/meta.json`, content: null });
      changes.push({ path: `${folder}/source.txt`, content: null });
      try {
        const meta = JSON.parse(metaFile.content);
        for (const f of (meta.files || [])) {
          changes.push({ path: `${folder}/${f.path}`, content: null });
        }
      } catch {}
    }

    const dirListing = await gh(`/repos/${REPO}/contents/${folder}?ref=${BRANCH}`).catch(() => null);
    if (Array.isArray(dirListing)) {
      const collectPaths = async (items) => {
        for (const item of items) {
          if (item.type === "file") {
            changes.push({ path: item.path, content: null });
          } else if (item.type === "dir") {
            const sub = await gh(`/repos/${REPO}/contents/${item.path}?ref=${BRANCH}`).catch(() => null);
            if (Array.isArray(sub)) await collectPaths(sub);
          }
        }
      };
      await collectPaths(dirListing);
    }

    // Deduplicate paths
    const uniqueChanges = [...new Map(changes.map(c => [c.path, c])).values()];

    const newManifest = {
      ...(S.manifest || { version: 1 }),
      updatedAt: new Date().toISOString(),
      projects: (S.manifest?.projects || []).filter(p => p.id !== id),
    };
    uniqueChanges.push({
      path: "manifest.json",
      content: JSON.stringify(newManifest, null, 2),
      isBinary: false,
    });

    await commitFiles(uniqueChanges, `Delete project ${id}`);
    S.manifest = newManifest;
    if (S.project?.id === id) {
      closeEditor();
      location.hash = "";
    }
    toast("Project deleted. Deploying…", "ok");
    pollPages(id);
    await showProjects();
  } catch (e) {
    hideDeployBanner();
    toast("Delete failed: " + e.message, "err");
  }
}

async function commitFiles(changes, message) {
  if (!changes.length) return null;
  const refData = await gh(`/repos/${REPO}/git/ref/heads/${BRANCH}`);
  const parentSha = refData.object.sha;
  const parentCommit = await gh(`/repos/${REPO}/git/commits/${parentSha}`);

  const treeItems = [];
  for (const c of changes) {
    if (c.content === null) {
      treeItems.push({ path: c.path, mode: "100644", type: "blob", sha: null });
    } else {
      const blob = await gh(`/repos/${REPO}/git/blobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: c.content,
          encoding: c.isBinary ? "base64" : "utf-8",
        }),
      });
      treeItems.push({ path: c.path, mode: "100644", type: "blob", sha: blob.sha });
    }
  }
  const tree = await gh(`/repos/${REPO}/git/trees`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ base_tree: parentCommit.tree.sha, tree: treeItems }),
  });
  const commit = await gh(`/repos/${REPO}/git/commits`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, tree: tree.sha, parents: [parentSha] }),
  });
  await gh(`/repos/${REPO}/git/refs/heads/${BRANCH}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sha: commit.sha }),
  });
  return commit.sha;
}

function signOut() {
  S.token = null;
  localStorage.removeItem(LK);
  location.reload();
}

async function usePat(pat) {
  S.token = pat;
  const r = await fetch("[https://api.github.com/user](https://api.github.com/user)", {
    headers: { Authorization: `Bearer ${pat}`, Accept: "application/vnd.github+json" },
  });
  if (!r.ok) { showErr("Token rejected by GitHub."); S.token = null; return; }
  localStorage.setItem(LK, pat);
  location.reload();
}

async function startDeviceFlow() {
  if (!CLIENT_ID || CLIENT_ID.startsWith("REPLACE_")) {
    showErr("Device flow needs a CLIENT_ID constant in app.js. Use PAT paste instead.");
    return;
  }
  hide($("pat-form"));
  show($("device-box"));
  $("device-status").textContent = "Requesting code…";
  try {
    const r = await fetch("[https://cors.isomorphic-git.org/https://github.com/login/device/code](https://cors.isomorphic-git.org/https://github.com/login/device/code)", {
      method: "POST",
      headers: { "Accept": "application/json" },
      body: new URLSearchParams({ client_id: CLIENT_ID, scope: "repo" }),
    });
    const d = await r.json();
    if (!d.device_code) throw new Error(d.error_description || "No device code");
    $("device-code").textContent = d.user_code;
    $("device-status").textContent = "Waiting for approval…";
    const interval = (d.interval || 5) * 1000;
    const deadline = Date.now() + (d.expires_in || 900) * 1000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, interval));
      const tr = await fetch("[https://cors.isomorphic-git.org/https://github.com/login/oauth/access_token](https://cors.isomorphic-git.org/https://github.com/login/oauth/access_token)", {
        method: "POST",
        headers: { "Accept": "application/json" },
        body: new URLSearchParams({
          client_id: CLIENT_ID,
          device_code: d.device_code,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }),
      });
      const td = await tr.json();
      if (td.access_token) return usePat(td.access_token);
      if (td.error === "authorization_pending") continue;
      if (td.error === "slow_down") { await new Promise(r => setTimeout(r, 5000)); continue; }
      throw new Error(td.error_description || td.error);
    }
    throw new Error("Code expired");
  } catch (e) {
    showErr(e.message);
  }
}

function isLocked() { return localStorage.getItem(LK_LOCK) === "1"; }
function setLocked(v) {
  localStorage.setItem(LK_LOCK, v ? "1" : "0");
  document.body.classList.toggle("locked", v);
  $("btn-lock").textContent = v ? "🔒" : "🔓";
  $("btn-lock-editor").textContent = v ? "🔒" : "🔓";
  if (S.session) S.session.setReadOnly(v || S.session.mode === "ro");
}

function route() {
  if (!S.token) { show($("view-signin")); hide($("view-projects")); hide($("view-editor")); return; }
  const hash = location.hash;
  if (hash.startsWith("#/p/")) {
    openProject(hash.slice(4));
  } else {
    closeEditor();
    showProjects();
  }
}
window.addEventListener("hashchange", route);

async function showProjects() {
  hide($("view-signin")); hide($("view-editor")); show($("view-projects"));
  $("project-list").innerHTML = "<p class='muted' style='padding:12px'>Loading…</p>";
  try {
    const m = await getFile("manifest.json");
    if (!m) {
      $("project-list").innerHTML = "<p class='muted' style='padding:12px'>No projects yet. Tap + New.</p>";
      S.manifest = { projects: [] };
      S.manifestSha = null;
      return;
    }
    S.manifest = JSON.parse(m.content);
    S.manifestSha = m.sha;
    renderProjects();
  } catch (e) {
    $("project-list").innerHTML = `<p class='error' style='padding:12px'>${e.message}</p>`;
  }
}

function renderProjects() {
  const list = $("project-list");
  if (!S.manifest.projects.length) {
    list.innerHTML = "<p class='muted' style='padding:12px'>No projects yet. Tap + New.</p>";
    return;
  }
  list.innerHTML = S.manifest.projects.map(p => `
    <div class="card" data-id="${p.id}">
      <h3>${escapeHtml(p.name)}</h3>
      <div class="muted small">${p.id}</div>
      <div class="actions">
        <button data-act="edit">Edit</button>
        <button data-act="preview">Preview</button>
        <button data-act="copy-src">Copy source URL</button>
        <button data-act="copy-ai">Copy AI instructions</button>
        <button data-act="delete" class="danger">Delete</button>
      </div>
    </div>
  `).join("");
  list.querySelectorAll(".card").forEach(card => {
    const id = card.dataset.id;
    card.querySelector('[data-act=edit]').onclick = () => location.hash = `#/p/${id}`;
    card.querySelector('[data-act=preview]').onclick = () => window.open(`${PAGES_BASE}/projects/${id}/?v=${Date.now()}`, "_blank");
    card.querySelector('[data-act=copy-src]').onclick = () => {
      navigator.clipboard.writeText(`${PAGES_BASE}/projects/${id}/source.txt`);
      toast("Source URL copied", "ok");
    };
    card.querySelector('[data-act=copy-ai]').onclick = async () => {
      const src = `${PAGES_BASE}/projects/${id}/source.txt`;
      const prev = `${PAGES_BASE}/projects/${id}/`;
      try {
        const generic = await (await fetch("ai-instructions.txt")).text();
        const filled = generic.replaceAll("{SOURCE_URL}", src).replaceAll("{PREVIEW_URL}", prev);
        await navigator.clipboard.writeText(filled);
        toast("AI instructions copied", "ok");
      } catch {
        await navigator.clipboard.writeText(`Read source: ${src}\nPreview: ${prev}`);
        toast("URLs copied", "ok");
      }
    };
    card.querySelector('[data-act=delete]').onclick = () => deleteProject(id);
  });
}

async function newProject() {
  const name = prompt("Project name:");
  if (!name) return;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const id = `${slug}-${Math.random().toString(36).slice(2, 6)}`;
  const folder = `projects/${id}`;
  const meta = {
    version: 1, id, name, entry: "index.html",
    files: [
      { path: "index.html", type: "html" },
      { path: "css/style.css", type: "css" },
      { path: "js/app.js", type: "js" },
    ],
  };
  const html = `<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<link rel="stylesheet" href="css/style.css">\n</head>\n<body>\n<h1>${escapeHtml(name)}</h1>\n<script src="js/app.js"><\/script>\n</body>\n</html>\n`;
  const css = `body{font-family:system-ui;background:#111;color:#eee;padding:2rem}\n`;
  const js = `console.log("${escapeHtml(name)} ready");\n`;
  const source = buildSource({ name, id, entry: "index.html" }, meta.files.map(f => ({
    path: f.path,
    content: f.path === "index.html" ? html : f.path === "css/style.css" ? css : js,
    isBinary: false,
  })));
  const newManifest = {
    version: 1,
    updatedAt: new Date().toISOString(),
    projects: [...(S.manifest?.projects || []), { id, name, folder, entry: "index.html", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
  };
  try {
    showDeployBanner();
    await commitFiles([
      { path: `${folder}/meta.json`, content: JSON.stringify(meta, null, 2) },
      { path: `${folder}/index.html`, content: html },
      { path: `${folder}/css/style.css`, content: css },
      { path: `${folder}/js/app.js`, content: js },
      { path: `${folder}/source.txt`, content: source },
      { path: "manifest.json", content: JSON.stringify(newManifest, null, 2) },
    ], `Create project ${id}`);
    toast("Created. Deploying…", "ok");
    pollPages(id);
    await showProjects();
  } catch (e) {
    toast("Create failed: " + e.message, "err");
  }
}

async function openProject(id) {
  hide($("view-signin")); hide($("view-projects")); show($("view-editor"));
  $("editor-title").textContent = "Loading…";
  try {
    const metaFile = await getFile(`projects/${id}/meta.json`);
    if (!metaFile) throw new Error("Project not found");
    const meta = JSON.parse(metaFile.content);
    const files = [];
    for (const f of meta.files) {
      const file = await getFile(`projects/${id}/${f.path}`);
      if (file) files.push({ ...file, path: f.path, type: f.type });
    }
    S.project = { id, ...meta, files, metaSha: metaFile.sha };
    $("editor-title").textContent = meta.name;
    if (!S.session) S.session = new EditorSession({
      host: $("cm-host"),
      tree: $("file-tree"),
      toolbar: $("toolbar"),
      onSave: saveProject,
      onPlay: playProject,
      onQuickPreview: quickPreview,
      onPatch: openPatch,
      onUpload: () => $("file-upload-input").click(),
      onModeChange: (mode) => { $("btn-mode").textContent = mode === "ro" ? "Edit" : "Read"; },
      getLocked: isLocked,
    });
    S.session.load(S.project);
    setLocked(isLocked());
    $("btn-mode").textContent = "Edit";
  } catch (e) {
    $("editor-title").textContent = "Error";
    toast(e.message, "err");
  }
}

function closeEditor() {
  if (S.session) { S.session.destroy(); S.session = null; }
  S.project = null;
}

// Handle local file uploads (.txt, .json, .svg, images, html, css, js)
$("file-upload-input").onchange = async (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  if (!files.length || !S.session) return;

  const folder = prompt("Folder to upload into (leave blank for root, e.g. images or assets/icons):", "");
  if (folder === null) return;
  const prefix = folder.trim().replace(/^\/+|\/+$/g, "");

  for (const file of files) {
    const path = prefix ? `${prefix}/${file.name}` : file.name;
    if (isImagePath(path)) {
      const b64 = await readAsBase64(file);
      S.session.addUploadedFile(path, b64, true);
    } else {
      const text = await file.text();
      S.session.addUploadedFile(path, text, false);
    }
  }
  toast(`Added ${files.length} file(s). Hit Save to commit.`, "ok");
};

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result);
      resolve(res.slice(res.indexOf(",") + 1));
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function saveProject() {
  if (isLocked()) return toast("Locked", "err");
  if (!S.project || !S.session) return;
  const id = S.project.id;
  const folder = `projects/${id}`;
  const changed = S.session.getChangedFiles();
  const deleted = S.session.getDeletedFiles();
  if (!changed.length && !deleted.length) return toast("Nothing to save");

  const fileList = S.session.getFileList();
  const meta = {
    version: 1, id, name: S.project.name, entry: S.project.entry,
    files: fileList.map(f => ({ path: f.path, type: f.type })),
  };
  const source = buildSource(
    { name: S.project.name, id, entry: S.project.entry },
    fileList.map(f => ({
      path: f.path,
      content: S.session.getContent(f.path),
      isBinary: S.session.isBinary(f.path),
    }))
  );
  const newManifest = {
    ...S.manifest,
    updatedAt: new Date().toISOString(),
    projects: S.manifest.projects.map(p => p.id === id ? { ...p, updatedAt: new Date().toISOString() } : p),
  };

  const changes = changed.map(c => ({
    path: `${folder}/${c.path}`,
    content: c.content,
    isBinary: c.isBinary,
  }));
  for (const delPath of deleted) {
    changes.push({ path: `${folder}/${delPath}`, content: null });
  }
  changes.push({ path: `${folder}/source.txt`, content: source, isBinary: false });
  changes.push({ path: `${folder}/meta.json`, content: JSON.stringify(meta, null, 2), isBinary: false });
  changes.push({ path: "manifest.json", content: JSON.stringify(newManifest, null, 2), isBinary: false });
  
  const btns = document.querySelectorAll("button");
  btns.forEach(b => b.disabled = true);
  try {
    showDeployBanner();
    const summary = [...changed.map(c => c.path), ...deleted.map(d => `-${d}`)].join(", ");
    await commitFiles(changes, `Update ${id}: ${summary}`);
    S.session.markSaved();
    S.manifest = newManifest;
    toast("Saved.", "ok");
    pollPages(id);
  } catch (e) {
    toast("Save failed: " + e.message, "err");
    hideDeployBanner();
  } finally {
    btns.forEach(b => b.disabled = false);
  }
}

async function pollPages(id) {
  try {
    for (let i = 0; i < 20; i++) {
      const b = await gh(`/repos/${REPO}/pages/builds/latest`).catch(() => null);
      if (b?.status === "built") { 
        hideDeployBanner();
        toast("Deploy successful!", "ok"); 
        return; 
      }
      await new Promise(r => setTimeout(r, 5000));
    }
    hideDeployBanner();
  } catch {
    hideDeployBanner();
  }
}

function playProject() {
  if (!S.project) return;
  window.open(`${PAGES_BASE}/projects/${S.project.id}/?v=${Date.now()}`, "_blank");
}

function quickPreview() {
  if (!S.project || !S.session) return;
  const files = S.session.getFileList().map(f => ({
    path: f.path,
    content: S.session.getContent(f.path),
    isBinary: S.session.isBinary(f.path),
  }));
  const html = composeHtml(S.project.entry, files);
  const blob = new Blob([html], { type: "text/html" });
  window.open(URL.createObjectURL(blob), "_blank");
}

function composeHtml(entry, files) {
  const byPath = Object.fromEntries(files.map(f => [f.path, f]));
  let html = byPath[entry]?.content || "";
  html = html.replace(/<link[^>]*href=["']([^"']+\.css)["'][^>]*>/gi, (m, href) => {
    const f = byPath[href.replace(/^\.?\//, "")];
    return f ? `<style>\n${f.content}\n</style>` : m;
  });
  html = html.replace(/<script[^>]*src=["']([^"']+\.js)["'][^>]*><\/script>/gi, (m, src) => {
    const f = byPath[src.replace(/^\.?\//, "")];
    return f ? `<script>\n${f.content}\n</script>` : m;
  });
  // Inline local images as data URIs for quick preview
  html = html.replace(/src=["']([^"']+\.(png|jpg|jpeg|gif|webp|ico|svg))["']/gi, (m, src, ext) => {
    const clean = src.replace(/^\.?\//, "");
    const f = byPath[clean];
    if (!f) return m;
    if (ext.toLowerCase() === "svg") {
      return `src="data:image/svg+xml;utf8,${encodeURIComponent(f.content)}"`;
    }
    const mime = ext.toLowerCase() === "jpg" ? "jpeg" : ext.toLowerCase();
    return `src="data:image/${mime};base64,${f.content}"`;
  });
  return html;
}

let patchPreview = null;
function openPatch() {
  if (isLocked()) return toast("Locked", "err");
  $("patch-input").value = "";
  $("patch-diff").innerHTML = "";
  $("btn-patch-apply").disabled = true;
  patchPreview = null;
  show($("patch-drawer"));
}
function closePatch() { hide($("patch-drawer")); }

function parseAndPreviewPatch() {
  const text = $("patch-input").value;
  try {
    const blocks = parsePatch(text);
    const files = S.session.getFileList()
      .filter(f => !S.session.isBinary(f.path))
      .map(f => ({ path: f.path, content: S.session.getContent(f.path) }));
    const result = applyPatch(files, blocks, { dryRun: true });
    patchPreview = result;
    renderDiff(result.changes);
    $("btn-patch-apply").disabled = false;
  } catch (e) {
    $("patch-diff").innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
    $("btn-patch-apply").disabled = true;
    patchPreview = null;
  }
}

function renderDiff(changes) {
  const out = [];
  for (const c of changes) {
    out.push(`<div class="hdr">${escapeHtml(c.path)} — ${c.op}</div>`);
    if (c.op === "delete") { out.push(`<div class="del">(file deleted)</div>`); continue; }
    const newLines = (c.newContent ?? "").split("\n");
    if (c.op === "full") {
      out.push(`<div class="add">+ (whole file replaced, ${newLines.length} lines)</div>`);
    } else {
      for (const line of (c.search || "").split("\n")) out.push(`<div class="del">- ${escapeHtml(line)}</div>`);
      for (const line of (c.replace || "").split("\n")) out.push(`<div class="add">+ ${escapeHtml(line)}</div>`);
    }
  }
  $("patch-diff").innerHTML = out.join("");
}

async function applyPatchNow() {
  if (!patchPreview) return;
  try {
    for (const ch of patchPreview.changes) {
      if (ch.op === "delete") S.session.deleteFile(ch.path);
      else S.session.updateFile(ch.path, ch.newContent);
    }
    closePatch();
    await saveProject();
  } catch (e) {
    toast("Apply failed: " + e.message, "err");
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

$("btn-pat-signin").onclick = () => { show($("pat-form")); $("pat-input").focus(); };
$("btn-pat-save").onclick = () => usePat($("pat-input").value.trim());
$("btn-device-signin").onclick = startDeviceFlow;
$("btn-signout").onclick = signOut;
$("btn-new-project").onclick = newProject;
$("btn-back").onclick = () => { location.hash = ""; };
$("btn-toggle-tree").onclick = () => $("file-tree").classList.toggle("open");
$("btn-format-top").onclick = () => { if (S.session) S.session.formatDocument(); };
$("btn-save").onclick = saveProject;
$("btn-play").onclick = playProject;
$("btn-quick-preview").onclick = quickPreview;
$("btn-patch").onclick = openPatch;
$("btn-patch-close").onclick = closePatch;
$("btn-patch-parse").onclick = parseAndPreviewPatch;
$("btn-patch-apply").onclick = applyPatchNow;
$("btn-lock").onclick = () => setLocked(!isLocked());
$("btn-lock-editor").onclick = () => setLocked(!isLocked());
$("btn-mode").onclick = () => { if (S.session) S.session.toggleMode(); };

document.body.classList.toggle("locked", isLocked());
$("btn-lock").textContent = isLocked() ? "🔒" : "🔓";
$("btn-lock-editor").textContent = isLocked() ? "🔒" : "🔓";
if (S.token) route(); else show($("view-signin"));