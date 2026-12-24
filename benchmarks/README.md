# What did the graph save?

[English overview](../README.md) · [한국어 요약](../README.ko.md#토큰-벤치마크) · [Raw navigation counts](public-results.json) · [Raw body counts](public-bodies.json)

Both experiments run on the source in this repository. They measure tool arguments and responses for location and function queries. Neither requires a model or a hosted database.

## Reproduce the public experiments

Run these from a checkout of [v1.4.5](https://github.com/dreaminglizard/local-code-graph/tree/v1.4.5) with Node.js 24 and ripgrep on PATH. The reference package has its own lockfile and stays out of normal installs.

```sh
npm ci
npm run benchmark:check
npm ci --prefix benchmarks/reference --ignore-scripts
npm run benchmark:bodies -- --check
```

The first check recomputes the navigation rows. The second runs two negative-control tests for the source grader, indexes a temporary copy with both tools, and checks every row against [the recorded output](public-bodies.json). For a new measurement, omit `--check` on the bodies command or run `npm run benchmark` for navigation. The scripts only replace the tracked data with an explicit `--write`.

**Data and counting.** The input is all 34 `.mjs` files under [src](../src), with LF line endings. We take every column-zero named function declaration that matches the published expression and has a unique name among these declarations, sorted by name. This gives 192 queries. A method, nested declaration or variable can still share a name. Both scripts verify the source fingerprint. The body experiment also checks each target with the TypeScript parser.

Inputs are compact JSON argument objects. Outputs are the text returned to the caller, counted separately with `tiktoken` 1.0.22 and `o200k_base`. Both sides start with the project selected. Setup, indexing, schemas, transport envelopes, instructions, follow-up requests, model reasoning and generated answers are outside these counts. These percentages measure the size of tool exchanges. A model using the tools may have very different session costs.

The reference run used Node 24.15.0 on Windows and ripgrep 15.2.0. The scripts use temporary local indexes. The optional reference also installs upstream cloud client dependencies. The benchmark opens a new local graph and asserts that its backend is `node-sqlite`. It does not create a Cloud Spanner instance.

## 1. Find the whole function

Each tool receives the same `{"query":"symbolName"}` once per target. We compare [SpannerCG 0.1.19](https://www.npmjs.com/package/@google-cloud/spannercg/v/0.1.19) using `spannercg_explore` with Local Code Graph 1.4.5 using `graph_explore`. We call the respective default handlers, without tuning their budgets. The tools provide different amounts of surrounding context. A smaller payload can omit information useful for a different question.

| Default tool | Calls | Argument tokens | Response tokens | Total | Exact bodies |
|---|---:|---:|---:|---:|---:|
| SpannerCG, local SQLite | 192 | 1,137 | 815,628 | 816,765 | 164/192 |
| Local Code Graph | 192 | 1,137 | 175,316 | 176,453 | 172/192 |

**78.4% fewer tokens** across all 192 requests. On the 154 queries where both returned the entire function, the totals were 653,479 and 138,527, a **78.8% reduction**. This subset is a sensitivity check. It excludes every miss.

The [grader](body.mjs) requires the right relative file header, then a contiguous sequence of the correct line numbers and exact original text from declaration through closing line, including blank lines and indentation. A complete candidate counts as present even if disambiguation is still needed. No second page is requested. LCG alone matched 18, SpannerCG alone matched 10, and both missed 10. A body present in a result does not prove a model would select it or solve the task.

[Runner](bodies.mjs) · [Grader tests](body.test.mjs) · [All 192 paired rows](public-bodies.json)

## 2. Find the file and line

Here the request is smaller. We give both adapters the same `{"names":[...]}` input and charge the same argument tokens. The ripgrep adapter already knows the declaration syntax. A single expression with a capture and replacement emits only `file:line:name`, without the signature. We do not charge it for the expression or the command flags. LCG receives the names through its fixed-root MCP handler. We count each complete text result after normalizing line endings and trimming terminal whitespace.

| Batch | Adapter | Calls | Arguments | Responses | Total | Expected location present |
|---|---|---:|---:|---:|---:|---:|
| 1 | ripgrep | 192 | 1,329 | 1,652 | 2,981 | 192/192 |
| 1 | LCG | 192 | 1,329 | 1,352 | 2,681 | 192/192 |
| 16 | ripgrep | 12 | 609 | 1,832 | 2,441 | 192/192 |
| 16 | LCG | 12 | 609 | 1,690 | 2,299 | 192/192 |

This is a **10.1% reduction** for individual requests and **5.8%** for equally batched requests. Both tools can batch. LCG returned additional candidates for 14 of 192 names in each configuration. We count the correct location being present and retain all the extra candidates in the token count. Ripgrep is a strong choice for a known declaration pattern.

[Runner](navigation.mjs) · [Per-batch counts, names and ambiguity](public-results.json)
