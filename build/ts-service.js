import ts from "typescript";
import path from "node:path";
import fs from "node:fs";
/**
 * Discover project source files from tsconfig.json.
 * Returns file list + parsed compilerOptions. Falls back to empty if no tsconfig found.
 */
function loadProjectFiles(projectPath) {
    const configPath = ts.findConfigFile(projectPath, ts.sys.fileExists, "tsconfig.json");
    if (!configPath)
        return { fileNames: [], options: {} };
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    if (configFile.error)
        return { fileNames: [], options: {} };
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, path.dirname(configPath));
    return { fileNames: parsed.fileNames, options: parsed.options };
}
function getTypescriptLibPath() {
    try {
        const tsPath = import.meta.resolve("typescript");
        let libPath = tsPath.replace(/\/typescript\.(mjs|js|cjs)$/, "/lib");
        if (libPath.startsWith("file:"))
            libPath = new URL(libPath).pathname;
        return libPath;
    }
    catch {
        const { createRequire } = require("module");
        const resolved = createRequire(import.meta.url).resolve("typescript");
        return path.join(path.dirname(resolved), "lib");
    }
}
function isLibPath(fileName, libPath) {
    return fileName.startsWith(libPath) || fileName.includes("/lib.") || /^lib\.[\w.]+\.d\.ts$/.test(path.basename(fileName));
}
function resolveLibPath(fileName, libPath) {
    return fileName.startsWith(libPath) ? fileName : path.join(libPath, path.basename(fileName));
}
/**
 * Creates a TypeScript Language Service host (supports in-memory files + project path).
 */
export function createLanguageServiceHost(options) {
    const { projectPath, files, compilerOptions = {}, allowProjectFiles = true, extraFileNames = [] } = options;
    const libPath = getTypescriptLibPath();
    // Load project files from tsconfig so the language service sees the whole project
    const project = allowProjectFiles ? loadProjectFiles(projectPath) : { fileNames: [], options: {} };
    const mergedOptions = { ...project.options, ...compilerOptions };
    function readFromDisk(filePath) {
        try {
            const full = path.isAbsolute(filePath) ? filePath : path.join(projectPath, filePath);
            if (!fs.existsSync(full))
                return undefined;
            return fs.readFileSync(full, "utf-8");
        }
        catch {
            return undefined;
        }
    }
    // Combine in-memory files with project files (in-memory wins on overlap)
    const allFileNames = new Set([...files.keys(), ...project.fileNames, ...extraFileNames]);
    return {
        getCompilationSettings() {
            return {
                ...mergedOptions,
                allowJs: mergedOptions.allowJs ?? true,
                noEmit: true,
            };
        },
        getScriptFileNames() {
            return Array.from(allFileNames);
        },
        getScriptVersion(fileName) {
            return "0";
        },
        getScriptSnapshot(fileName) {
            const content = files.get(fileName);
            if (content !== undefined)
                return ts.ScriptSnapshot.fromString(content);
            if (isLibPath(fileName, libPath)) {
                try {
                    const text = fs.readFileSync(resolveLibPath(fileName, libPath), "utf-8");
                    return ts.ScriptSnapshot.fromString(text);
                }
                catch {
                    return undefined;
                }
            }
            if (allowProjectFiles) {
                const text = readFromDisk(fileName);
                if (text !== undefined)
                    return ts.ScriptSnapshot.fromString(text);
            }
            return undefined;
        },
        getCurrentDirectory() {
            return projectPath;
        },
        getDefaultLibFileName(options) {
            return ts.getDefaultLibFilePath(options);
        },
        readFile(filePath, encoding) {
            const c = files.get(filePath);
            if (c !== undefined)
                return c;
            if (isLibPath(filePath, libPath)) {
                try {
                    return fs.readFileSync(resolveLibPath(filePath, libPath), (encoding ?? "utf-8"));
                }
                catch {
                    return undefined;
                }
            }
            if (allowProjectFiles) {
                const text = readFromDisk(filePath);
                if (text !== undefined)
                    return text;
            }
            return undefined;
        },
        fileExists(filePath) {
            if (files.has(filePath))
                return true;
            if (isLibPath(filePath, libPath)) {
                return fs.existsSync(resolveLibPath(filePath, libPath));
            }
            if (allowProjectFiles) {
                const full = path.isAbsolute(filePath) ? filePath : path.join(projectPath, filePath);
                return fs.existsSync(full);
            }
            return false;
        },
    };
}
export { lineOffsetToPosition, positionToLineOffset } from "./utils.js";
/**
 * Creates a Language Service and a simple wrapper for running queries.
 */
export function createTsService(options) {
    const host = createLanguageServiceHost(options);
    const languageService = ts.createLanguageService(host);
    return {
        getCompletionsAtPosition(fileName, position) {
            try {
                const info = languageService.getCompletionsAtPosition(fileName, position, undefined);
                return { ok: true, data: info ?? undefined };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getCompletionEntryDetails(fileName, position, entryName) {
            try {
                const info = languageService.getCompletionsAtPosition(fileName, position, undefined);
                const details = info
                    ? languageService.getCompletionEntryDetails(fileName, position, entryName, undefined, undefined, undefined, undefined)
                    : undefined;
                return { ok: true, data: details ?? undefined };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getDefinitionAtPosition(fileName, position) {
            try {
                const defs = languageService.getDefinitionAtPosition(fileName, position);
                return { ok: true, data: defs ? [...defs] : undefined };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getTypeDefinitionAtPosition(fileName, position) {
            try {
                const defs = languageService.getTypeDefinitionAtPosition(fileName, position);
                return { ok: true, data: defs ? [...defs] : undefined };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getQuickInfoAtPosition(fileName, position) {
            try {
                const info = languageService.getQuickInfoAtPosition(fileName, position);
                return { ok: true, data: info ?? undefined };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getSignatureHelpItems(fileName, position) {
            try {
                const items = languageService.getSignatureHelpItems(fileName, position, undefined);
                return { ok: true, data: items ?? undefined };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getReferencesAtPosition(fileName, position) {
            try {
                const refs = languageService.getReferencesAtPosition(fileName, position);
                return { ok: true, data: refs ? [...refs] : undefined };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getSemanticDiagnostics(fileName) {
            try {
                const diag = languageService.getSemanticDiagnostics(fileName);
                return { ok: true, data: [...diag] };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getSyntacticDiagnostics(fileName) {
            try {
                const diag = languageService.getSyntacticDiagnostics(fileName);
                return { ok: true, data: [...diag] };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getImplementationAtPosition(fileName, position) {
            try {
                const impls = languageService.getImplementationAtPosition(fileName, position);
                return { ok: true, data: impls ?? undefined };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getRenameInfo(fileName, position) {
            try {
                const info = languageService.getRenameInfo(fileName, position, { allowRenameOfImportPath: false });
                return { ok: true, data: info };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        findRenameLocations(fileName, position) {
            try {
                const locs = languageService.findRenameLocations(fileName, position, false, false, { providePrefixAndSuffixTextForRename: true });
                return { ok: true, data: locs ?? undefined };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getCodeFixesAtPosition(fileName, start, end, errorCodes) {
            try {
                const fixes = languageService.getCodeFixesAtPosition(fileName, start, end, errorCodes, {}, {});
                return { ok: true, data: [...fixes] };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getApplicableRefactors(fileName, positionOrRange) {
            try {
                const refactors = languageService.getApplicableRefactors(fileName, positionOrRange, undefined);
                return { ok: true, data: refactors };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        getEditsForRefactor(fileName, positionOrRange, refactorName, actionName) {
            try {
                const edits = languageService.getEditsForRefactor(fileName, {}, positionOrRange, refactorName, actionName, undefined);
                return { ok: true, data: edits ?? undefined };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
        organizeImports(fileName) {
            try {
                const changes = languageService.organizeImports({ type: "file", fileName }, {}, undefined);
                return { ok: true, data: [...changes] };
            }
            catch (e) {
                return { ok: false, error: e instanceof Error ? e.message : String(e) };
            }
        },
    };
}
