// patch.js — parse, apply, and generate source bundles

export function parsePatch(text) {
    const blocks = [];
    const re = /```patch\s*\n([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(text))) {
        const body = m[1];
        const fileMatch = /^FILE:\s*(.+)$/m.exec(body);
        if (!fileMatch) throw new Error("Patch block missing FILE: line");
        const path = fileMatch[1].trim();
        if (/^<<<<<<< SEARCH\b/m.test(body)) {
            const sr =
                /<<<<<<< SEARCH\n([\s\S]*?)\n?=======\n([\s\S]*?)\n?>>>>>>> REPLACE/.exec(
                    body,
                );
            if (!sr)
                throw new Error(`Malformed SEARCH/REPLACE block for ${path}`);
            blocks.push({ path, op: "search", search: sr[1], replace: sr[2] });
        } else if (/^<<<<<<< FULL\b/m.test(body)) {
            const fu = /<<<<<<< FULL\n([\s\S]*?)\n?>>>>>>> FULL/.exec(body);
            if (!fu) throw new Error(`Malformed FULL block for ${path}`);
            blocks.push({ path, op: "full", content: fu[1] });
        } else if (/^<<<<<<< DELETE\b/m.test(body)) {
            blocks.push({ path, op: "delete" });
        } else {
            throw new Error(`Unknown block type for ${path}`);
        }
    }
    if (!blocks.length) throw new Error("No patch blocks found");
    return blocks;
}

export function applyPatch(files, blocks, { dryRun = false } = {}) {
    const map = new Map(files.map((f) => [f.path, f.content]));
    const changes = [];
    for (const b of blocks) {
        if (b.op === "delete") {
            if (!map.has(b.path))
                throw new Error(`DELETE: file not found: ${b.path}`);
            changes.push({
                path: b.path,
                op: "delete",
                oldContent: map.get(b.path),
                newContent: "",
            });
            map.delete(b.path);
        } else if (b.op === "full") {
            changes.push({
                path: b.path,
                op: "full",
                oldContent: map.get(b.path) ?? "",
                newContent: b.content,
            });
            map.set(b.path, b.content);
        } else if (b.op === "search") {
            const cur = map.get(b.path);
            if (cur === undefined)
                throw new Error(`SEARCH: file not found: ${b.path}`);
            const idx = cur.indexOf(b.search);
            if (idx === -1)
                throw new Error(`SEARCH text not found in ${b.path}`);
            const second = cur.indexOf(b.search, idx + 1);
            if (second !== -1)
                throw new Error(
                    `SEARCH text appears more than once in ${b.path}`,
                );
            const next =
                cur.slice(0, idx) +
                b.replace +
                cur.slice(idx + b.search.length);
            changes.push({
                path: b.path,
                op: "search",
                oldContent: cur,
                newContent: next,
                search: b.search,
                replace: b.replace,
            });
            map.set(b.path, next);
        }
    }
    return {
        changes,
        files: [...map.entries()].map(([path, content]) => ({ path, content })),
    };
}

export function buildSource(project, files) {
    const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
    const lines = [
        "AI-CODE-BUNDLE v1",
        `project: ${project.name}`,
        `id: ${project.id}`,
        `entry: ${project.entry}`,
        `files: ${sorted.length}`,
        "",
    ];
    for (const f of sorted) {
        lines.push(`===== FILE: ${f.path} =====`);
        lines.push(f.content.trimEnd());
        lines.push("");
    }
    lines.push("===== END =====");
    return lines.join("\n") + "\n";
}

export function buildAIInstructions({ sourceUrl, previewUrl }) {
    return `You are working on a code project.

Complete source bundle: ${sourceUrl}
Live preview: ${previewUrl}

Read the source first. Files are separated by "===== FILE: path =====" lines.

To propose changes, reply ONLY with patch blocks below:

\`\`\`patch
FILE: path/to/file.ext
replacement text
\`\`\`

Replace/whole file:
\`\`\`patch
FILE: path/to/file.ext
<<<<<<< FULL
complete new content
>>>>>>> FULL
\`\`\`

Delete:
\`\`\`patch
FILE: path/to/file.ext
<<<<<<< DELETE
>>>>>>> DELETE
\`\`\`

Rules:
- SEARCH text must match byte-for-byte and appear exactly once.
- Multiple blocks apply atomically. If any fail, none apply.
- Paths are relative to project root, forward slashes.
- Do not nest code fences inside patch content.
`;
}
