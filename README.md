# Local Code Graph

[![M8ven Score](https://m8ven.ai/badge/mcp/dreaminglizard-local-code-graph-fwaze3?v=25c63260c4d4fcbcd4bdc7be154f9485)](https://m8ven.ai/mcp/dreaminglizard-local-code-graph-fwaze3?s=readme)

**Trace a call from entry point to implementation, right down to the source line.** Local Code Graph is an offline CLI and MCP server for Codex, Antigravity and other coding agents. It builds an incremental SQLite index on your machine. No API key, database service or model is needed to search it.

[Quick start](#quick-start) · [Connect an agent](#connect-an-agent) · [Token benchmarks](benchmarks/README.md) · [한국어](README.ko.md) · [Releases](https://github.com/dreaminglizard/local-code-graph/releases)

![A TypeScript checkout resolves the alias delivery to shippingFee in shipping.ts](docs/checkout.svg)

Two files define `shippingFee`. Checkout calls neither by name. It calls `delivery`, an import alias. The [five-file example](examples/checkout) shows which implementation runs on this static path and which test covers the $50 boundary.

## Quick start

Install **Node.js 24+** and Git. Run these commands in a shell.

```sh
git clone https://github.com/dreaminglizard/local-code-graph.git
cd local-code-graph
npm ci
npm run demo
```

The demo checks the example itself and the CLI's results. This excerpt comes from its call-path output.

```text
submitOrder → orderTotal · checkout.ts:4 [compiler]
4 | return orderTotal(subtotalCents);
orderTotal → shippingFee · totals.ts:4 [compiler]
4 | return subtotalCents + delivery(subtotalCents);
```

To try a change without editing anything, ask which callers and tests depend on the shipping policy.

```sh
node bin/lcg.mjs impact shippingFee --file shipping.ts --root examples/checkout --strict --compact
```

```text
impact shippingFee shipping.ts:1 depth=3
1 orderTotal totals.ts:3 [TS:4]
2 submitOrder checkout.ts:3 [TS:4] via orderTotal
3 checkFreeShippingBoundary checkout.test.ts:3 [TS:4] via orderTotal → submitOrder
Tests checkout.test.ts
```

### Install the CLI globally

Download [local-code-graph-1.4.7.tgz](https://github.com/dreaminglizard/local-code-graph/releases/download/v1.4.7/local-code-graph-1.4.7.tgz) and [SHA256SUMS](https://github.com/dreaminglizard/local-code-graph/releases/download/v1.4.7/SHA256SUMS) from the [v1.4.7 release](https://github.com/dreaminglizard/local-code-graph/releases/tag/v1.4.7). Check the archive's SHA-256, then run these commands in the download directory. Installing from a local file works with npm configurations that block direct URL installs. The first install downloads runtime dependencies.

```sh
npm install -g ./local-code-graph-1.4.7.tgz --ignore-scripts --no-audit --no-fund
lcg doctor
```

To prepare a disconnected machine, run `npm ci` and `npm run pack:offline` in a checkout on a connected machine. Transfer the **locally bundled** file from `dist/` and install with `npm install -g --offline --ignore-scripts --no-audit --no-fund --no-update-notifier ./local-code-graph-1.4.7.tgz`. Optional compilers are separate. The CLI install leaves agent settings alone.

## Token benchmarks

**Local Code Graph used 78.0% fewer tool tokens** across 202 function lookups in this repository. The default response included the complete, line-numbered function for 182 queries with Local Code Graph and 172 with SpannerCG. Both ran on local SQLite.

[![202 function lookups. SpannerCG used 849,123 tokens and returned 172 whole functions. Local Code Graph used 186,653 tokens and returned 182.](docs/benchmark.svg)](benchmarks/README.md)

| Workload | Baseline tokens | Local Code Graph 1.4.7 | Reduction |
|---|---:|---:|---:|
| 202 default function lookups | SpannerCG 0.1.19 · 849,123 | 186,653 | **78.0%** |
| 162 lookups where both returned the entire function | SpannerCG · 675,362 | 143,508 | 78.8% |
| 202 individual file and line lookups | ripgrep · 3,142 | 2,811 | 10.5% |
| Same locations in 13 batches of up to 16 | ripgrep · 2,575 | 2,411 | 6.4% |

Both location tools found all 202 expected locations. Local Code Graph listed additional candidates for 14 names. The token counts cover JSON arguments and returned text, using `o200k_base`. The tools include different surrounding context. Setup, model reasoning, follow-up reads and generated answers are outside the measurement.

[Reproduce the comparison](benchmarks/README.md) · [Function results](benchmarks/public-bodies.json) · [Location results](benchmarks/public-results.json)

## Connect an agent

Both clients can run the same local process over standard input and output. After `npm ci`, run `node -p "require('node:path').resolve('bin/lcg.mjs')"` in the checkout to get the absolute script path. On Windows, use forward slashes or escaped backslashes in JSON and TOML. If your client cannot find `node`, use the path printed by `node -p "process.execPath"`.

### Codex

Merge [this TOML table](examples/codex/config.toml) into `~/.codex/config.toml`, replacing the script path. Restart the session to load it.

```toml
[mcp_servers.local_code_graph]
command = "node"
args = ["/absolute/path/to/local-code-graph/bin/lcg.mjs", "mcp"]
startup_timeout_sec = 30
tool_timeout_sec = 600
```

For an optional graph-first policy, see [managed Codex setup](docs/clients.md#managed-codex-setup). Use one setup method per server.

### Antigravity

Merge the `local_code_graph` entry from [the JSON example](examples/antigravity/mcp_config.json) into `~/.gemini/config/mcp_config.json`. Keep the three tools in the default loading mode so they share the same `call_mcp_tool` route. An optional [global rule](examples/antigravity/local-code-graph.md) prioritizes graph navigation and preserves source and test checks.

[Setup, sample requests, troubleshooting and removal →](docs/clients.md)

### Tool reference

| Question | MCP tool | CLI example |
|---|---|---|
| Where is it defined? | `graph_explore` with `names` | `lcg where checkout calculateTax` |
| What does it do? | `graph_explore` with `query` | `lcg evidence calculateTax` |
| How does A reach B? | `graph_explore` with `query` and `to` | `lcg path checkout calculateTax --strict` |
| Who depends on it? | `graph_trace` with `kind="impact"` | `lcg impact calculateTax --depth 3` |
| What should I retest? | `graph_trace` with `kind="tests"` | `lcg tests calculateTax` |
| Can I trust this index? | `graph_status` with `action="verify"` | `lcg status --verify` |

The default MCP server needs an absolute project `root` or an indexed `repo` on each project request. Use `lcg mcp --root /absolute/project` for a single-project connection. It can omit `root` and rejects requests for other roots. Independent targets can share one batch of up to 16.

## Coverage and limits

- **19 source formats.** TypeScript, TSX, JavaScript/JSX, Python, Java, Kotlin, C#, Go, Rust, C, C++, PHP, Ruby, Swift, Dart, Solidity, Elixir, Vue scripts and CSS. Coverage varies. CSS supports selector lookup.
- **Compiler evidence.** TypeScript and Pyright are pinned dependencies. Java, Kotlin K2, Roslyn, Go and Rust use optional local tools. Run `lcg doctor --json` to check availability and `lcg status --json` to check a project. Use `--strict` for verified edges. Static analysis can miss dynamic dispatch, generated code and dependencies absent from the local classpath.
- **Incremental updates.** A query synchronizes changed files. Long-lived MCP sessions can reuse compiler state. Numbered source is rechecked against the index. Treat ambiguous candidates and incomplete analysis as prompts to inspect more code.
- **Privacy.** The index respects ignore rules and stores paths, symbols, relationships, hashes and some diagnostics in a local, unencrypted cache. Set `LCG_HOME` to relocate it. `lcg forget --root /absolute/project` removes a project's local graph. A connected agent may send returned code to its model provider. Review your client's data policy and add private paths to `.lcgignore`.
- **More workflows.** Generate a local interactive report with `lcg report checkout --out graph.html`, export SCIP or split parsing across workers. Reports can contain filenames and project structure. [Operations reference in Korean](OPERATIONS.ko.md)

## Checking local operation

`lcg health` summarizes the last 30 UTC days of local MCP calls by client family and tool. `lcg health --json` also includes daily buckets. An error, a lookup miss, an ambiguous match and a missing compiler are separate flags. One request can set several flags. These counts include integration tests and say nothing about tasks that made no MCP request. Only coarse counters are stored in `health.sqlite` in the local cache. No requests, source, project identifiers, client strings, paths or error messages are recorded there. Set `LCG_METRICS=0` in the MCP server environment and restart that server to stop collection. This does not erase existing counters.

Version 1.4.7 stores compiler-checked and syntax-only graphs in separate files. It copies the last committed legacy snapshot on first access, including any validated SCIP import, and rechecks the project. Older sessions can continue to write to their original files without overwriting the new graph. Reconnect those sessions to pick up the new server. `lcg forget` clears both variants and the selected project’s legacy graph. The stdio server allows three independent projects to make progress concurrently, preserving request order per root. A missing provider is retried on verification or after one minute. A failed refresh cannot replace a previously checked revision with guesses.

Use `node scripts/pin-kotlin.mjs --from <absolute-local-directory>` to preserve verified Kotlin JARs outside the Gradle cache and `--check` to validate the store. The utility does not download packages. Run `lcg doctor --json` for the active toolchain. Android projects can pin an existing production classpath with `--base-profile` and add explicit test coordinates with repeated `--test-library` arguments to `scripts/android-classpath.py`. Keep the production and test profiles separate.

## Contributing

A small reproducible example of a missed call or a wrong target is particularly useful. See [CONTRIBUTING.md](CONTRIBUTING.md) for development and testing. Please keep private source out of issues.

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY.md)
