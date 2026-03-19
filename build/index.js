import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createTsService } from "./ts-service.js";
import { lineOffsetToPosition, resolveRootAndPath, toolError, positionToLineOffset, } from "./utils.js";
import ts from "typescript";
import fs from "node:fs";
const server = new McpServer({
    name: "tsserver-mcp-server",
    version: "3.0.0",
});
// --- Shared helpers ---
function readFileContent(absPath, override) {
    if (override !== undefined)
        return override;
    return fs.readFileSync(absPath, "utf-8");
}
function buildService(filePath, projectPath, fileContentOverride) {
    const { root, absPath } = resolveRootAndPath(filePath, projectPath);
    const files = new Map();
    if (fileContentOverride !== undefined) {
        files.set(absPath, fileContentOverride);
    }
    return createTsService({
        projectPath: root,
        files,
        allowProjectFiles: true,
        extraFileNames: [absPath],
    });
}
function resolveRequest(filePath, line, offset, projectPath, fileContentOverride) {
    const { root, absPath } = resolveRootAndPath(filePath, projectPath);
    const content = readFileContent(absPath, fileContentOverride);
    const position = lineOffsetToPosition(content, line, offset);
    const svc = buildService(filePath, projectPath, fileContentOverride);
    return { svc, absPath, position, content };
}
/** Resolve line/offset for any file by reading from disk */
function toEntry(fileName, textSpan) {
    try {
        const content = fs.readFileSync(fileName, "utf-8");
        const { line, offset } = positionToLineOffset(content, textSpan.start);
        return { fileName, line, offset };
    }
    catch {
        return { fileName, line: 0, offset: 0 };
    }
}
/** Format quick info into a compact string */
function formatQuickInfo(info) {
    if (!info)
        return undefined;
    const display = ts.displayPartsToString(info.displayParts);
    const doc = ts.displayPartsToString(info.documentation);
    return [display, doc].filter(Boolean).join("\n\n") || undefined;
}
/** Convert FileTextChanges to a serializable edit format */
function formatFileTextChanges(changes) {
    return changes.map(fc => ({
        fileName: fc.fileName,
        textChanges: fc.textChanges.map(tc => {
            // Resolve line/offset for the span
            let startLine = 0, startOffset = 0, endLine = 0, endOffset = 0;
            try {
                const content = fs.readFileSync(fc.fileName, "utf-8");
                const s = positionToLineOffset(content, tc.span.start);
                const e = positionToLineOffset(content, tc.span.start + tc.span.length);
                startLine = s.line;
                startOffset = s.offset;
                endLine = e.line;
                endOffset = e.offset;
            }
            catch { /* best effort */ }
            return {
                start: { line: startLine, offset: startOffset },
                end: { line: endLine, offset: endOffset },
                newText: tc.newText,
            };
        }),
    }));
}
// --- ts_query: read-only operations ---
server.registerTool("query", {
    description: `Query the TypeScript language service. Operations:
- navigate: Go to definition, type definition, AND implementations of the symbol at cursor. Returns locations with type info for each target. One call = full picture of where a symbol lives.
- references: Find all references to the symbol at cursor, with the symbol's type info.
- inspect: Get type info, signature help, and completions at cursor position. The "what is this / what goes here" bundle.
- diagnose: Get all errors/warnings for a file, each with available auto-fixes inlined. One call = what's wrong + how to fix it.

Grep finds text. This finds meaning. "navigate" follows imports, re-exports, and type aliases to the actual source. "references" finds every usage of a specific symbol, not every file containing that word. "diagnose" catches type errors that no text search can see.`,
    inputSchema: {
        operation: z.enum(["navigate", "references", "inspect", "diagnose"])
            .describe("What to query"),
        filePath: z.string().describe("Absolute file path"),
        line: z.number().int().min(1).optional()
            .describe("Cursor line (1-based). Required for all except diagnose."),
        offset: z.number().int().min(1).optional()
            .describe("Cursor column (1-based). Required for all except diagnose."),
        projectPath: z.string().optional()
            .describe("Project root (directory with tsconfig.json). Defaults to filePath's directory."),
        fileContent: z.string().optional()
            .describe("Optional override for file content (unsaved changes). If omitted, reads from disk."),
    },
}, async ({ operation, filePath, line, offset, projectPath, fileContent }) => {
    // --- navigate ---
    if (operation === "navigate") {
        if (!line || !offset)
            return toolError("navigate requires line and offset");
        const { svc, absPath, position } = resolveRequest(filePath, line, offset, projectPath, fileContent);
        const defResult = svc.getDefinitionAtPosition(absPath, position);
        const typeDefResult = svc.getTypeDefinitionAtPosition(absPath, position);
        const implResult = svc.getImplementationAtPosition(absPath, position);
        const quickResult = svc.getQuickInfoAtPosition(absPath, position);
        const result = {};
        // Symbol info at cursor
        if (quickResult.ok && quickResult.data) {
            result.symbol = formatQuickInfo(quickResult.data);
        }
        // Definitions with quick info of targets
        if (defResult.ok && defResult.data?.length) {
            result.definitions = defResult.data.map(d => {
                const entry = toEntry(d.fileName, d.textSpan);
                // Get quick info at the target if it's a different location
                let targetInfo;
                try {
                    const targetSvc = buildService(d.fileName, projectPath);
                    const qi = targetSvc.getQuickInfoAtPosition(d.fileName, d.textSpan.start);
                    if (qi.ok)
                        targetInfo = formatQuickInfo(qi.data);
                }
                catch { /* best effort */ }
                return { ...entry, info: targetInfo };
            });
        }
        // Type definitions
        if (typeDefResult.ok && typeDefResult.data?.length) {
            result.typeDefinitions = typeDefResult.data.map(d => {
                const entry = toEntry(d.fileName, d.textSpan);
                let targetInfo;
                try {
                    const targetSvc = buildService(d.fileName, projectPath);
                    const qi = targetSvc.getQuickInfoAtPosition(d.fileName, d.textSpan.start);
                    if (qi.ok)
                        targetInfo = formatQuickInfo(qi.data);
                }
                catch { /* best effort */ }
                return { ...entry, info: targetInfo };
            });
        }
        // Implementations
        if (implResult.ok && implResult.data?.length) {
            result.implementations = implResult.data.map(d => toEntry(d.fileName, d.textSpan));
        }
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    // --- references ---
    if (operation === "references") {
        if (!line || !offset)
            return toolError("references requires line and offset");
        const { svc, absPath, position } = resolveRequest(filePath, line, offset, projectPath, fileContent);
        const quickResult = svc.getQuickInfoAtPosition(absPath, position);
        const refsResult = svc.getReferencesAtPosition(absPath, position);
        const result = {};
        if (quickResult.ok && quickResult.data) {
            result.symbol = formatQuickInfo(quickResult.data);
        }
        if (!refsResult.ok)
            return toolError(refsResult.error);
        result.references = (refsResult.data ?? []).map(ref => ({
            ...toEntry(ref.fileName, ref.textSpan),
            isWriteAccess: ref.isWriteAccess,
        }));
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    // --- inspect ---
    if (operation === "inspect") {
        if (!line || !offset)
            return toolError("inspect requires line and offset");
        const { svc, absPath, position } = resolveRequest(filePath, line, offset, projectPath, fileContent);
        const result = {};
        // Quick info
        const qi = svc.getQuickInfoAtPosition(absPath, position);
        if (qi.ok && qi.data) {
            result.quickInfo = formatQuickInfo(qi.data);
        }
        // Signature help
        const sig = svc.getSignatureHelpItems(absPath, position);
        if (sig.ok && sig.data?.items?.length) {
            const current = sig.data.items[sig.data.selectedItemIndex ?? 0];
            const label = [
                ts.displayPartsToString(current.prefixDisplayParts),
                current.parameters
                    .map(p => ts.displayPartsToString(p.displayParts))
                    .join(ts.displayPartsToString(current.separatorDisplayParts)),
                ts.displayPartsToString(current.suffixDisplayParts),
            ].join("");
            const doc = ts.displayPartsToString(current.documentation);
            result.signatureHelp = [label, doc].filter(Boolean).join("\n\n");
        }
        // Completions (top 20 to avoid flooding)
        const comp = svc.getCompletionsAtPosition(absPath, position);
        if (comp.ok && comp.data?.entries?.length) {
            result.completions = comp.data.entries.slice(0, 20).map(e => ({
                name: e.name,
                kind: e.kind,
                insertText: e.insertText ?? e.name,
            }));
        }
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    // --- diagnose ---
    if (operation === "diagnose") {
        const { absPath } = resolveRootAndPath(filePath, projectPath);
        const svc = buildService(filePath, projectPath, fileContent);
        const syn = svc.getSyntacticDiagnostics(absPath);
        const sem = svc.getSemanticDiagnostics(absPath);
        if (!syn.ok || !sem.ok) {
            return toolError([syn.ok ? "" : syn.error, sem.ok ? "" : sem.error].filter(Boolean).join(" "));
        }
        const allDiags = [...syn.data, ...sem.data];
        if (!allDiags.length) {
            return { content: [{ type: "text", text: "No diagnostics." }] };
        }
        const diagnostics = allDiags.map(d => {
            const file = d.file?.fileName ?? "<unknown>";
            const start = d.file && d.start != null ? d.start : 0;
            const length = d.length ?? 0;
            const { line: dLine, offset: dOffset } = d.file && d.start != null
                ? positionToLineOffset(d.file.getFullText(), d.start)
                : { line: 0, offset: 0 };
            const msg = typeof d.messageText === "string"
                ? d.messageText
                : d.messageText.messageText;
            const code = d.code;
            // Get code fixes for this diagnostic
            let fixes = [];
            if (d.file && d.start != null && code) {
                const fixResult = svc.getCodeFixesAtPosition(d.file.fileName, start, start + length, [code]);
                if (fixResult.ok && fixResult.data.length) {
                    fixes = fixResult.data.map(fix => ({
                        description: fix.description,
                        fixName: fix.fixName,
                        edits: formatFileTextChanges(fix.changes),
                    }));
                }
            }
            return {
                file,
                line: dLine,
                offset: dOffset,
                message: msg,
                code,
                severity: d.category === ts.DiagnosticCategory.Error ? "error"
                    : d.category === ts.DiagnosticCategory.Warning ? "warning" : "info",
                ...(fixes.length ? { fixes } : {}),
            };
        });
        return { content: [{ type: "text", text: JSON.stringify(diagnostics, null, 2) }] };
    }
    return toolError(`Unknown operation: ${operation}`);
});
// --- ts_mutate: operations that produce edits ---
server.registerTool("mutate", {
    description: `Apply TypeScript-aware transformations. Returns file edits to apply. Operations:
- rename: Rename a symbol across the entire project. Provide newName.
- refactor: Without refactorName — lists available refactorings at cursor. With refactorName + actionName — returns edits for that refactoring.
- organize_imports: Sort and remove unused imports. No cursor needed.

Use this instead of find-and-replace for renaming. "rename" knows about re-exports, destructuring, shorthand properties, and string literal types — it won't miss the ones Grep can't see or break the ones that look the same but aren't.`,
    inputSchema: {
        operation: z.enum(["rename", "refactor", "organize_imports"])
            .describe("What transformation to apply"),
        filePath: z.string().describe("Absolute file path"),
        line: z.number().int().min(1).optional()
            .describe("Cursor line (1-based). Required for rename and refactor."),
        offset: z.number().int().min(1).optional()
            .describe("Cursor column (1-based). Required for rename and refactor."),
        projectPath: z.string().optional()
            .describe("Project root (directory with tsconfig.json). Defaults to filePath's directory."),
        fileContent: z.string().optional()
            .describe("Optional override for file content (unsaved changes). If omitted, reads from disk."),
        // rename
        newName: z.string().optional()
            .describe("New name for the symbol (rename operation)"),
        // refactor
        refactorName: z.string().optional()
            .describe("Refactor to apply. Omit to list available refactorings."),
        actionName: z.string().optional()
            .describe("Specific refactoring action within the named refactor."),
        endLine: z.number().int().min(1).optional()
            .describe("End line for range-based refactors (1-based)"),
        endOffset: z.number().int().min(1).optional()
            .describe("End column for range-based refactors (1-based)"),
    },
}, async ({ operation, filePath, line, offset, projectPath, fileContent, newName, refactorName, actionName, endLine, endOffset }) => {
    // --- rename ---
    if (operation === "rename") {
        if (!line || !offset)
            return toolError("rename requires line and offset");
        if (!newName)
            return toolError("rename requires newName");
        const { svc, absPath, position } = resolveRequest(filePath, line, offset, projectPath, fileContent);
        const info = svc.getRenameInfo(absPath, position);
        if (!info.ok)
            return toolError(info.error);
        if (!info.data.canRename) {
            return { content: [{ type: "text", text: JSON.stringify({ canRename: false, reason: info.data.localizedErrorMessage }, null, 2) }] };
        }
        const locs = svc.findRenameLocations(absPath, position);
        if (!locs.ok)
            return toolError(locs.error);
        if (!locs.data?.length) {
            return { content: [{ type: "text", text: JSON.stringify({ canRename: true, edits: [] }, null, 2) }] };
        }
        // Group rename locations by file and produce text edits
        const byFile = new Map();
        for (const loc of locs.data) {
            const arr = byFile.get(loc.fileName) ?? [];
            arr.push(loc);
            byFile.set(loc.fileName, arr);
        }
        const edits = Array.from(byFile.entries()).map(([fileName, fileLocs]) => {
            let content;
            try {
                content = fs.readFileSync(fileName, "utf-8");
            }
            catch {
                content = "";
            }
            return {
                fileName,
                textChanges: fileLocs.map(loc => {
                    const s = positionToLineOffset(content, loc.textSpan.start);
                    const e = positionToLineOffset(content, loc.textSpan.start + loc.textSpan.length);
                    const replacement = (loc.prefixText ?? "") + newName + (loc.suffixText ?? "");
                    return {
                        start: { line: s.line, offset: s.offset },
                        end: { line: e.line, offset: e.offset },
                        newText: replacement,
                    };
                }),
            };
        });
        return { content: [{ type: "text", text: JSON.stringify({ canRename: true, edits }, null, 2) }] };
    }
    // --- refactor ---
    if (operation === "refactor") {
        if (!line || !offset)
            return toolError("refactor requires line and offset");
        const { svc, absPath, position, content } = resolveRequest(filePath, line, offset, projectPath, fileContent);
        // Build range if endLine/endOffset provided
        const positionOrRange = (endLine && endOffset)
            ? { pos: position, end: lineOffsetToPosition(content, endLine, endOffset) }
            : position;
        // List mode: no refactorName
        if (!refactorName) {
            const result = svc.getApplicableRefactors(absPath, positionOrRange);
            if (!result.ok)
                return toolError(result.error);
            const refactors = result.data.map(r => ({
                name: r.name,
                description: r.description,
                actions: r.actions.map(a => ({
                    name: a.name,
                    description: a.description,
                })),
            }));
            return { content: [{ type: "text", text: JSON.stringify({ available: refactors }, null, 2) }] };
        }
        // Apply mode: refactorName + actionName
        if (!actionName)
            return toolError("refactor with refactorName also requires actionName");
        const result = svc.getEditsForRefactor(absPath, positionOrRange, refactorName, actionName);
        if (!result.ok)
            return toolError(result.error);
        if (!result.data)
            return toolError("Refactor returned no edits");
        const edits = formatFileTextChanges(result.data.edits);
        const response = { edits };
        if (result.data.renameLocation !== undefined) {
            response.renameLocation = result.data.renameLocation;
        }
        return { content: [{ type: "text", text: JSON.stringify(response, null, 2) }] };
    }
    // --- organize_imports ---
    if (operation === "organize_imports") {
        const { absPath } = resolveRootAndPath(filePath, projectPath);
        const svc = buildService(filePath, projectPath, fileContent);
        const result = svc.organizeImports(absPath);
        if (!result.ok)
            return toolError(result.error);
        if (!result.data.length) {
            return { content: [{ type: "text", text: "Imports already organized." }] };
        }
        const edits = formatFileTextChanges(result.data);
        return { content: [{ type: "text", text: JSON.stringify({ edits }, null, 2) }] };
    }
    return toolError(`Unknown operation: ${operation}`);
});
async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
}
main().catch((err) => {
    console.error(err);
    process.exit(1);
});
