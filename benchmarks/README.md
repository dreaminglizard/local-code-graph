# What did the graph save?

[English overview](../README.md) · [한국어 요약](../README.ko.md#토큰-벤치마크) · [Raw navigation counts](public-results.json) · [Raw body counts](public-bodies.json)

These experiments use the JavaScript modules in this repository's [src directory](../src). They measure requests and responses for two jobs, finding whole functions and finding their locations. They require no model or hosted database.

## Reproduce the public experiments

Use [the v1.4.7 source](https://github.com/dreaminglizard/local-code-graph/tree/v1.4.7) with Node.js 24 or newer and ripgrep on PATH. The reference package has a separate lockfile and stays out of normal installs.

```sh
npm ci
npm run benchmark:check
npm ci --prefix benchmarks/reference --ignore-scripts
npm run benchmark:bodies -- --check
```

The first check reruns every location query and verifies the function totals, query list, source fingerprint and chart. The second checks the source grader against negative examples, builds temporary indexes with both tools and compares every function result with [the recorded output](public-bodies.json).

For a new measurement, run `node benchmarks/navigation.mjs --write`, then `node benchmarks/bodies.mjs --write` and `node benchmarks/check-public.mjs --write-chart`. Review the changes and update the summaries before publishing.

**Data and counting.** The input is all 35 `.mjs` files under [src](../src), with LF line endings. We take every column-zero named function declaration that matches the published expression and has a unique name among these declarations, sorted by name. This gives 202 queries. A method, nested declaration or variable can still share a name. Both scripts verify the source fingerprint. The body experiment also checks each target with the TypeScript parser.

Inputs are compact JSON argument objects. Outputs are the text returned to the caller, counted separately with `tiktoken` 1.0.22 and `o200k_base`. Both sides start with the project selected. Setup, indexing, schemas, transport envelopes, instructions, follow-up requests, model reasoning and generated answers are outside these counts. These percentages measure the size of tool exchanges. A model using the tools may have very different session costs.

The reference run used Node 24.15.0 on Windows and ripgrep 15.2.0. The scripts use temporary local indexes. The optional reference also installs upstream cloud client dependencies. The benchmark opens a new local graph and asserts that its backend is `node-sqlite`. It does not create a Cloud Spanner instance.

## 1. Find the whole function

Each tool receives the same `{"query":"symbolName"}` once per target. We compare [SpannerCG 0.1.19](https://www.npmjs.com/package/@google-cloud/spannercg/v/0.1.19) using `spannercg_explore` with Local Code Graph 1.4.7 using `graph_explore`. We call the respective default handlers, without tuning their budgets. The tools provide different amounts of surrounding context. A smaller payload can omit information useful for a different question.

| Default tool | Calls | Argument tokens | Response tokens | Total | Exact bodies |
|---|---:|---:|---:|---:|---:|
| SpannerCG, local SQLite | 202 | 1,200 | 847,923 | 849,123 | 172/202 |
| Local Code Graph | 202 | 1,200 | 185,453 | 186,653 | 182/202 |

Across 202 requests, Local Code Graph used 186,653 tokens compared with SpannerCG's 849,123, a **78.0% reduction**. On the 162 queries where both returned the entire function, the totals were 675,362 for SpannerCG and 143,508 for Local Code Graph, a **78.8% reduction**. This subset excludes every miss.

The [grader](body.mjs) requires the right relative file header, then a contiguous sequence of the correct line numbers and exact original text from declaration through closing line, including blank lines and indentation. A complete candidate counts as present even if disambiguation is still needed. No second page is requested. LCG alone matched 20, SpannerCG alone matched 10, and both missed 10. A body present in a result does not prove a model would select it or solve the task.

[Runner](bodies.mjs) · [Grader tests](body.test.mjs) · [All 202 paired rows](public-bodies.json)

## 2. Find the file and line

Here the request is smaller. We give both adapters the same `{"names":[...]}` input and charge the same argument tokens. The ripgrep adapter already knows the declaration syntax. A single expression with a capture and replacement emits only `file:line:name`, without the signature. We do not charge it for the expression or the command flags. LCG receives the names through its fixed-root MCP handler. We count each complete text result after normalizing line endings and trimming terminal whitespace.

| Batch | Adapter | Calls | Arguments | Responses | Total | Expected location present |
|---|---|---:|---:|---:|---:|---:|
| 1 | ripgrep | 202 | 1,402 | 1,740 | 3,142 | 202/202 |
| 1 | LCG | 202 | 1,402 | 1,409 | 2,811 | 202/202 |
| 16 | ripgrep | 13 | 646 | 1,929 | 2,575 | 202/202 |
| 16 | LCG | 13 | 646 | 1,765 | 2,411 | 202/202 |

Individual lookups used 3,142 tokens with ripgrep and 2,811 with LCG, a **10.5% reduction**. Batching reduced those totals to 2,575 and 2,411, a **6.4% reduction**. LCG returned additional candidates for 14 of 202 names in each configuration. We counted all returned candidates toward token usage and awarded a hit when the expected location was present.

[Runner](navigation.mjs) · [Per-batch counts, names and ambiguity](public-results.json)

## Interpreting these numbers

SpannerCG ran with its local SQLite backend. The benchmark measures tool output size and the presence of requested source. It cannot establish a change in whole-session model cost, task success or managed Cloud Spanner performance.
