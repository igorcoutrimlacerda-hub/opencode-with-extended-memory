import * as ts from "typescript";

export interface TextChunk {
  heading: string;
  content: string;
  position: number;
}

export function chunkDocument(content: string, maxChars = 1200): TextChunk[] {
  const text = content.replace(/\r\n/g, "\n").trim();
  if (!text) return [];
  const lines = text.split("\n");
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let heading = "";
  let buffer: string[] = [];
  const flush = () => {
    if (buffer.length === 0) return;
    const body = buffer.join("\n").trim();
    if (body) sections.push({ heading, lines: [body] });
    buffer = [];
  };
  for (const line of lines) {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (match) {
      flush();
      heading = match[2]!.slice(0, 200);
    } else {
      buffer.push(line);
    }
  }
  flush();
  const out: TextChunk[] = [];
  for (const section of sections) {
    const body = section.lines.join("\n");
    if (body.length <= maxChars) {
      out.push({ heading: section.heading, content: body, position: out.length });
      continue;
    }
    let start = 0;
    while (start < body.length && out.length < 2000) {
      let end = Math.min(body.length, start + maxChars);
      if (end < body.length) {
        const cut = body.lastIndexOf("\n", end);
        if (cut > start + Math.floor(maxChars * 0.5)) end = cut;
      }
      out.push({ heading: section.heading, content: body.slice(start, end).trim(), position: out.length });
      if (end >= body.length) break;
      start = Math.max(start + 1, end - 120);
    }
  }
  return out.filter((chunk) => chunk.content.length > 0);
}

export interface CodeChunk {
  symbol: string;
  kind: string;
  startLine: number;
  endLine: number;
  content: string;
}

function lineOf(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function chunkTs(content: string, filePath: string, maxChars: number): CodeChunk[] {
  const kind = filePath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : filePath.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : filePath.endsWith(".js") || filePath.endsWith(".mjs") || filePath.endsWith(".cjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  let sourceFile: ts.SourceFile;
  try {
    sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, kind);
  } catch {
    return [];
  }
  const lines = content.split("\n");
  const out: CodeChunk[] = [];
  const slice = (startLine: number, endLine: number, symbol: string, nodeKind: string) => {
    const from = Math.max(0, startLine - 1);
    const to = Math.min(lines.length, endLine);
    const body = lines.slice(from, to).join("\n").trim();
    if (!body) return;
    out.push({
      symbol,
      kind: nodeKind,
      startLine: Math.max(1, startLine),
      endLine: Math.max(startLine, endLine),
      content: body.length > maxChars ? `${body.slice(0, maxChars - 1)}…` : body,
    });
  };
  for (const node of sourceFile.statements) {
    const startLine = lineOf(sourceFile, node.getStart(sourceFile));
    const endLine = lineOf(sourceFile, node.getEnd());
    if (ts.isFunctionDeclaration(node) && node.name) slice(startLine, endLine, node.name.text, "function");
    else if (ts.isClassDeclaration(node) && node.name) slice(startLine, endLine, node.name.text, "class");
    else if (ts.isInterfaceDeclaration(node)) slice(startLine, endLine, node.name.text, "interface");
    else if (ts.isTypeAliasDeclaration(node)) slice(startLine, endLine, node.name.text, "type");
    else if (ts.isEnumDeclaration(node)) slice(startLine, endLine, node.name.text, "enum");
    else if (ts.isVariableStatement(node)) {
      const names = node.declarationList.declarations.map((decl) => (ts.isIdentifier(decl.name) ? decl.name.text : "")).filter(Boolean);
      if (names.length) slice(startLine, endLine, names.join(", "), "const");
    }
  }
  if (out.length === 0) {
    const body = content.trim();
    if (body) out.push({ symbol: "(arquivo)", kind: "module", startLine: 1, endLine: lines.length, content: body.slice(0, maxChars) });
  }
  return out;
}

function chunkRegex(content: string, language: string, maxChars: number): CodeChunk[] {
  const lines = content.split("\n");
  const patterns: Record<string, RegExp> = {
    py: /^(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/,
    go: /^(?:func|type)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
    rs: /^\s*(?:pub\s+)?(?:async\s+)?(fn|struct|enum|trait)\s+([A-Za-z_]\w*)/,
    java: /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:class|interface|enum)\s+([A-Za-z_]\w*)/,
    kotlin: /^\s*(?:class|interface|object|fun)\s+([A-Za-z_]\w*)/,
    csharp: /^\s*(?:public|private|internal)?\s*(?:class|interface|struct|enum)\s+([A-Za-z_]\w*)/,
    ruby: /^\s*(?:def|class|module)\s+([A-Za-z_]\w*)/,
    php: /^\s*(?:function|class)\s+([A-Za-z_]\w*)/,
    c: /^(?:[\w*]+\s+)+([A-Za-z_]\w*)\s*\([^;]*$/,
    cpp: /^(?:[\w*:]+\s+)+([A-Za-z_]\w*)\s*\([^;]*$/,
  };
  const re = patterns[language];
  const marks: Array<{ line: number; symbol: string; kind: string }> = [];
  if (re) {
    lines.forEach((line, index) => {
      const match = re.exec(line);
      if (match) marks.push({ line: index, symbol: match[match.length - 1] ?? match[1] ?? "", kind: match[1] ?? language });
    });
  }
  if (marks.length === 0) {
    marks.push({ line: 0, symbol: "(arquivo)", kind: "module" });
  }
  const out: CodeChunk[] = [];
  for (let i = 0; i < marks.length; i++) {
    const start = marks[i]!.line;
    const end = i + 1 < marks.length ? marks[i + 1]!.line : lines.length;
    const body = lines.slice(start, end).join("\n").trim();
    if (!body) continue;
    out.push({
      symbol: marks[i]!.symbol || "(arquivo)",
      kind: marks[i]!.kind,
      startLine: start + 1,
      endLine: Math.max(start + 1, end),
      content: body.length > maxChars ? `${body.slice(0, maxChars - 1)}…` : body,
    });
  }
  return out;
}

export function chunkCodeFile(content: string, filePath: string, language: string, maxChars = 2400): CodeChunk[] {
  if (!content.trim()) return [];
  if (language === "ts" || language === "js") {
    const ast = chunkTs(content, filePath, maxChars);
    if (ast.length > 0) return ast;
  }
  return chunkRegex(content, language, maxChars);
}
