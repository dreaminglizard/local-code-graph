# Contributing

The most useful report includes a tiny synthetic project, the exact command, the expected file and line, and the observed result. For a missing edge, include the language, the value of `--mode`, and whether the optional compiler is active. Remove local paths, account details, private source, indexes and logs before sharing.

## Development

Use Node.js 24+ with npm. Python 3.11+ is required for the Codex configuration test. Optional compiler tests run when their toolchains are available.

```sh
npm ci
npm run demo
npm run smoke
npm test
```

- Start with a failing regression test in `test/`. A focused run can use `node --test test/batch.test.mjs`.
- Keep uncertain relationships labeled. A same-name match alone does not justify a compiler-confirmed edge.
- Preserve project boundaries, ignore rules, source hash checks and the distinction between syntax and semantic analysis.
- Use generated examples or public code with compatible terms. Never attach an index or a project export to an issue without reviewing it.
- For changes to the Kotlin adapter, regenerate the JVM artifact with `npm run build:kotlin` using JDK 17 and the pinned compiler inputs. Record any intentional changes to third-party files in [THIRD_PARTY.md](THIRD_PARTY.md).
- Benchmark counts are tied to a specific revision of `src/`. For new measurements follow [the protocol](benchmarks/README.md) and explain changes in coverage, output and token counts separately.

Open a focused pull request with the scenario, how you tested it, and any remaining limitation. Contributions are under the project's [MIT license](LICENSE).
