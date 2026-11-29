
---

### 2. `patch.js`
Replace the entire file. (Added the regex parsers for sections, the `AI-RULES.md` parser, and the index/section file generators).

```javascript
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
      const sr = /<<<<<<< SEARCH\n([\s\S]*?)\n?=======\n([\s\S]*?)\n?>>>>>>> REPLACE/.exec(body);
      if (!sr) throw new Error(`Malformed SEARCH/REPLACE block for ${path}`);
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
  const map = new Map(files.map(f => [f.path, f.content]));
  const changes = [];
  for (const b of blocks) {
    if (b.op === "delete") {
      if (!map.has(b.path)) throw new Error(`DELETE: file not found: ${b.path}`);
      changes.push({ path: b.path, op: "delete", oldContent: map.get(b.path), newContent: "" });
      map.delete(b.path);
    } else if (b.op === "full") {
      changes.push({ path: b.path, op: "full", oldContent: map.get(b.path) ?? "", newContent: b.content });
      map.set(b.path, b.content);
    } else if (b.op === "search") {
      const cur = map.get(b.path);
      if (cur === undefined) throw new Error(`SEARCH: file not found: ${b.path}`);
      const idx = cur.indexOf(b.search);
      if (idx === -1) throw new Error(`SEARCH text not found in ${b.path}`);
      const second = cur.indexOf(b.search, idx + 1);
      if (second !== -1) throw new Error(`SEARCH text appears more than once in ${b.path}`);
      const next = cur.slice(0, idx) + b.replace + cur.slice(idx + b.search.length);
      changes.push({ path: b.path, op: "search", oldContent: cur, newContent: next, search: b.search, replace: b.replace });
      map.set(b.path, next);
    }
  }
  return { changes, files: [...map.entries()].map(([path, content]) => ({ path, content })) };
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

// --- NEW SECTION INDEXING SYSTEM ---

export function parseSectionRules(rulesMarkdown) {
  const rules = {};
  if (!rulesMarkdown) return rules;
  
  const lines = rulesMarkdown.split('\n');
  let currentId = null;
  let buffer = [];

  const saveBuffer = () => {
    if (currentId && buffer.length) {
      rules[currentId] = buffer.join('\n').trim();
    }
  };

  for (const line of lines) {
    const match = /^#{2,4}\s*\[SECTION:\s*([^\]]+)\]/i.exec(line);
    if (match) {
      saveBuffer();
      currentId = match[1].trim();
      buffer = [];
    } else if (currentId) {
      buffer.push(line);
    }
  }
  saveBuffer();
  return rules;
}

export function extractSections(project, files) {
  const rulesFile = files.find(f => f.path.endsWith("AI-RULES.md"));
  const sectionRules = rulesFile ? parseSectionRules(rulesFile.content) : {};
  
  const sections = [];
  const counts = {};

  for (const file of files) {
    if (file.path === "source.txt" || file.path.endsWith(".png") || file.path.endsWith(".jpg") || file.path.endsWith(".jpeg") || file.path.endsWith(".gif") || file.path.endsWith("AI-RULES.md")) continue;
    
    const lines = file.content.split('\n');
    let currentSection = null;
    let startLine = 0;
    let codeBuffer = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const startMatch = /(?:<!--|\/\*)\s*\[SECTION:\s*([^\]|]+)(?:\s*\|\s*Summary:\s*([^\]]+))?\]\s*(?:-->|\*\/)/i.exec(line);
      
      if (startMatch) {
        if (currentSection) {
          // Unclosed previous section fallback
          currentSection.endLine = i;
          currentSection.code = codeBuffer.join('\n');
          sections.push(currentSection);
        }
        
        let secId = startMatch[1].trim();
        let summary = startMatch[2] ? startMatch[2].trim() : "No summary provided";
        
        currentSection = {
          id: secId,
          file: file.path,
          summary: summary,
          startLine: i + 1,
          endLine: 0,
          chars: 0,
          rules: sectionRules[secId] || "",
          code: ""
        };
        codeBuffer = [];
      } else if (/(?:<!--|\/\*)\s*\[\/SECTION:\s*([^\]]+)\]\s*(?:-->|\*\/)/i.test(line) && currentSection) {
        currentSection.endLine = i + 1;
        currentSection.code = codeBuffer.join('\n');
        currentSection.chars = currentSection.code.length;
        sections.push(currentSection);
        currentSection = null;
      } else if (currentSection) {
        codeBuffer.push(line);
      }
    }
    
    if (currentSection) {
      currentSection.endLine = lines.length;
      currentSection.code = codeBuffer.join('\n');
      currentSection.chars = currentSection.code.length;
      sections.push(currentSection);
    }
  }

  // Handle duplicate section IDs safely
  const finalSections = [];
  for (const sec of sections) {
    counts[sec.id] = (counts[sec.id] || 0) + 1;
    const safeId = counts[sec.id] > 1 ? `${sec.id}-${counts[sec.id]}` : sec.id;
    finalSections.push({ ...sec, safeId });
  }
  return finalSections;
}

export function buildAiIndexAndSections(project, files, pagesBase) {
  const sections = extractSections(project, files);
  const rulesFile = files.find(f => f.path.endsWith("AI-RULES.md"));
  
  const indexLines = [
    "AI-SECTION-INDEX v1",
    `project: ${project.name}`,
    `id: ${project.id}`,
    `entry: ${project.entry}`,
    `source_bundle: ${pagesBase}/projects/${project.id}/source.txt`,
    `total_files: ${files.length}`,
    `total_sections: ${sections.length}`,
    "",
    "To modify a section, read its specific .txt file, then reply with a `patch` block targeting the original file path.",
    "Always adhere to the specific section rules listed below.",
    ""
  ];

  if (rulesFile) {
    indexLines.push("=== GLOBAL PROJECT RULES ===");
    indexLines.push(rulesFile.content.trim());
    indexLines.push("============================");
    indexLines.push("");
  }

  const sectionFiles = [];

  for (const sec of sections) {
    const sectionUrl = `${pagesBase}/projects/${project.id}/ai/sections/${sec.safeId}.txt`;
    indexLines.push(`[SECTION: ${sec.id}]`);
    indexLines.push(`File: ${sec.file}`);
    indexLines.push(`Lines: ${sec.startLine}-${sec.endLine} (${sec.chars} chars)`);
    indexLines.push(`Summary: ${sec.summary}`);
    indexLines.push(`Direct URL: ${sectionUrl}`);
    if (sec.rules) {
      indexLines.push(`Rules:\n${sec.rules.split('\n').map(l => '  ' + l).join('\n')}`);
    }
    indexLines.push("");

    const sectionContent = [
      "AI-SECTION v1",
      `project: ${project.name}`,
      `id: ${project.id}`,
      `section_id: ${sec.id}`,
      `file: ${sec.file}`,
      `lines: ${sec.startLine}-${sec.endLine}`,
      `summary: ${sec.summary}`,
      "",
      "=== KEEP IN MIND / RULES FOR THIS SECTION ===",
      sec.rules ? sec.rules : "No specific rules provided for this section.",
      "",
      "=== SECTION CODE ===",
      sec.code.trimEnd(),
      ""
    ].join("\n");

    sectionFiles.push({
      path: `projects/${project.id}/ai/sections/${sec.safeId}.txt`,
      content: sectionContent
    });
  }

  return {
    indexContent: indexLines.join("\n"),
    sectionFiles: sectionFiles
  };
}

export function buildAIInstructions({ sourceUrl, previewUrl, indexUrl }) {
  return `You are working on a code project.

Complete source bundle: ${sourceUrl}
Live preview: ${previewUrl}
AI Section Index: ${indexUrl}

Read the Section Index first. It contains a catalog of every function, component, and block in this project, along with specific rules ("Keep in Mind / Do Not Touch") for each section. 
The Index also provides direct links to standalone section \`.txt\` files so you can read only the specific code you need without hitting token limits.

To propose changes, reply ONLY with patch blocks below:

\`\`\`patch
FILE: path/to/file.ext
<<<<<<< SEARCH
exact existing text
=======
replacement text
>>>>>>> REPLACE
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