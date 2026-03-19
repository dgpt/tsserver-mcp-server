# tsserver-mcp-server

TypeScript language intelligence over MCP. Two tools that give AI agents the same powers as a TypeScript IDE — go-to-definition, find references, rename across a project, diagnostics with auto-fixes, and more.

## Why two tools?

Most MCP servers expose one tool per operation. That means the agent has to know which tool to reach for before it knows what it needs. We collapsed everything into **`query`** (read) and **`mutate`** (write):

| Tool | Operations | What it does |
|------|-----------|--------------|
| `query` | `navigate` | Go to definition + type definition + implementations in one call |
| | `references` | Find all usages of a symbol across the project |
| | `inspect` | Type info + signature help + completions at cursor |
| | `diagnose` | All errors/warnings for a file, each with available auto-fixes |
| `mutate` | `rename` | Rename a symbol across the entire project |
| | `refactor` | List or apply refactorings (extract function, etc.) |
| | `organize_imports` | Sort and remove unused imports |

**Grep finds text. This finds meaning.** `navigate` follows imports, re-exports, and type aliases to the actual source. `references` finds every usage of a specific symbol, not every file containing that word. `diagnose` catches type errors no text search can see.

## Install

```bash
bun install
```

## Run

```bash
bun run serve
```

Runs in stdio mode for MCP client connections.

## Configuration

### Claude Code

```json
{
  "mcpServers": {
    "ts": {
      "command": "bun",
      "args": ["run", "/path/to/tsserver-mcp-server/src/index.ts"]
    }
  }
}
```

### Cursor

```json
{
  "mcpServers": {
    "tsserver": {
      "command": "bun",
      "args": ["run", "/path/to/tsserver-mcp-server/src/index.ts"]
    }
  }
}
```

## Parameters

All operations share these base parameters:

- **filePath** (required): Absolute file path
- **projectPath** (optional): Project root with `tsconfig.json`. Defaults to filePath's directory.
- **fileContent** (optional): Override file content for unsaved changes.

Cursor-based operations (`navigate`, `references`, `inspect`, `rename`, `refactor`) also require:

- **line**: Cursor line (1-based)
- **offset**: Cursor column (1-based)

## Technical notes

- Uses TypeScript's `ts.createLanguageService` in-process — no separate tsserver process needed.
- Pass `projectPath` to enable cross-file features (imports, node_modules, find-references across files).
- Omit `projectPath` for single-file analysis.

## Credits

Originally forked from [Chia1104/tsserver-mcp-server](https://github.com/Chia1104/tsserver-mcp-server). Rewritten with a two-tool API design, added rename/refactor/organize-imports support, diagnostics with inline auto-fixes, and bundled navigate (definition + type definition + implementations).
