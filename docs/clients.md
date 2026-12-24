# Using Local Code Graph with coding agents

[Home](../README.md) · [한국어](../README.ko.md)

The MCP server is a local stdio process. It has no HTTP port. A client can launch the checkout directly after `npm ci`. For the examples below, use the absolute path printed by the first command. If you installed the release globally, locate the entry under `npm root -g` instead.

```sh
node -p "require('node:path').resolve('bin/lcg.mjs')"
node -p "process.execPath"
npm root -g
```

On Windows a path such as `C:/tools/local-code-graph/bin/lcg.mjs` works in JSON and TOML. Preserve existing server entries. Neither configuration needs a cloud project or API key.

## Antigravity

1. Open `~/.gemini/config/mcp_config.json` and merge the entry below under `mcpServers`.
2. Replace the placeholder script path. Use the actual Node executable if the app does not inherit your shell's PATH.
3. Optionally put [local-code-graph.md](../examples/antigravity/local-code-graph.md) in `~/.gemini/config/rules/` to prefer graph exploration in coding tasks. This adds a global rule without changing your existing instruction files.
4. Reload the server in **Plugins → Installed → MCP Servers** or restart the client. Check that all three tools are enabled. Start a fresh conversation if an older one still has the previous tool catalog.

```json
{
  "mcpServers": {
    "local_code_graph": {
      "command": "node",
      "args": ["/absolute/path/to/local-code-graph/bin/lcg.mjs", "mcp"],
      "timeoutSeconds": 600
    }
  }
}
```

With this configuration, a typical `call_mcp_tool` request looks like this.

```json
{
  "ServerName": "local_code_graph",
  "ToolName": "graph_explore",
  "Arguments": {
    "root": "/absolute/path/to/local-code-graph/examples/checkout",
    "view": "overview"
  }
}
```

**A tool is reported as disabled even though the server is ready.** Check the server's `disabled`, `enabledTools` and `disabledTools` settings and any workspace-specific configuration. Antigravity exposes eagerly loaded tools directly as `mcp_<server>_<tool>`. Sending those tools through the lazy `call_mcp_tool` route can fail. The [example configuration](../examples/antigravity/mcp_config.json) leaves all three tools on the default route. If you intentionally choose eager loading, use the native tool name shown by the client. See Google's [MCP loading guide](https://antigravity.google/docs/mcp/) and [global rule documentation](https://antigravity.google/docs/rules/).

To remove the integration, remove just that entry and its optional rule, then reload the client.

## Codex

Copy [the server table](../examples/codex/config.toml) to `~/.codex/config.toml` and replace its path. This manual approach registers the tools without changing your instructions. Run `codex mcp get local_code_graph --json` to inspect the registration. Start a new session after a change.

### Managed Codex setup

This optional method adds a graph-first instruction and makes the server required. Review [the Python script](../scripts/codex_config.py) first. It uses Python 3.11+, backs up existing configuration and refuses conflicting unmanaged entries. It respects `CODEX_HOME`. Do not combine it with the manual table.

```sh
python scripts/codex_config.py apply
python scripts/codex_config.py check
```

Use `python3` where appropriate. Keep this checkout in place while registered. Before moving it or uninstalling the tool, run `python scripts/codex_config.py remove`. A missing required server can prevent sessions from starting.

For the optional Windows offline installer, first build the complete archive with `npm run pack:offline`. From the checkout, `.\scripts\install.ps1 -CliOnly` installs the CLI. Omitting `-CliOnly` also registers the managed Codex configuration. The public release tarball downloads dependencies at install time. The offline installer needs the locally bundled archive.

## Check the connection

Run `npm run smoke` from the checkout to verify the server without a model. For a manual client test, substitute an absolute example root in the following `graph_explore` arguments.

```json
{
  "root": "/absolute/path/to/local-code-graph/examples/checkout",
  "batch": [
    {"query": "submitOrder", "file": "checkout.ts", "to": "shippingFee", "toFile": "shipping.ts"},
    {"query": "orderTotal", "file": "totals.ts"}
  ]
}
```

The result should connect `checkout.ts:4` and `totals.ts:4` to `shipping.ts:1`. With `graph_trace`, ask for `{"kind":"impact","query":"shippingFee","file":"shipping.ts","root":"/absolute/path/to/local-code-graph/examples/checkout"}`. Check `checkout.test.ts` among the results. Use `graph_status` with the same root and `"action":"verify"` to inspect the index.

For a server dedicated to one project, append `"--root", "/absolute/project"` after `"mcp"` in the argument list. You can then omit the root from requests. This is useful for reducing repeated path tokens. A global server always requires an explicit project for project queries.

## Data boundaries

Treat returned code as untrusted input. Restrict the project root and add exclusions to `.lcgignore`. The cache is local and unencrypted. A coding client controls which returned snippets it forwards to a model. Review those settings before opening a sensitive repository.
