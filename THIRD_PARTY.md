# Runtime dependencies

Local Code Graph is licensed under MIT. The following dependencies and borrowed files retain their upstream licenses. The regular release downloads dependencies from npm at install time. A locally generated offline bundle includes the pinned runtime packages.

| Package | Version | Notice in the package |
|---|---|---|
| [web-tree-sitter](https://github.com/tree-sitter/tree-sitter) | 0.25.10 | MIT · `node_modules/web-tree-sitter/LICENSE` |
| [@repomix/tree-sitter-wasms](https://github.com/repomix/tree-sitter-wasms) | 0.1.18 | Unlicense for the packaging project · `node_modules/@repomix/tree-sitter-wasms/LICENSE` |
| [TypeScript](https://github.com/microsoft/TypeScript) | 5.9.3 | Apache-2.0 · `node_modules/typescript/LICENSE.txt` and `ThirdPartyNoticeText.txt` |
| [Pyright](https://github.com/microsoft/pyright) | 1.1.414 | MIT · `node_modules/pyright/LICENSE.txt`. The bundled distribution retains its own notices, including typeshed. |
| [SCIP](https://github.com/sourcegraph/scip) | 0.10.0 | Apache-2.0 · `node_modules/@scip-code/scip/LICENSE` |
| [Protobuf-ES](https://github.com/bufbuild/protobuf-es/tree/v2.17.0) | 2.17.0 | Apache-2.0 · `src/providers/bufbuild-LICENSE.txt`. Preserve additional copyright and BSD notices in the upstream modules. |
| [ignore](https://github.com/kaelzhang/node-ignore) | 7.0.18 | MIT · `node_modules/ignore/LICENSE-MIT` |
| [@tree-sitter-grammars/tree-sitter-kotlin](https://github.com/tree-sitter-grammars/tree-sitter-kotlin) | 1.1.0 | MIT · `src/grammars/KOTLIN-LICENSE.txt` |

The Kotlin WASM is the unmodified `package/tree-sitter-kotlin.wasm` from [the 1.1.0 npm archive](https://registry.npmjs.org/@tree-sitter-grammars/tree-sitter-kotlin/-/tree-sitter-kotlin-1.1.0.tgz). Its SHA-256 is `7009d69453bc8735e438b2818a633efb21c88f99782769abba60dffedfab73f7`. Syntax parsing uses this file offline.

The compiled language grammars have their own upstream projects and licenses. The grammar build inputs are identified in the [package manifest](https://github.com/repomix/tree-sitter-wasms/blob/main/package.json). Review the upstream grammar terms before redistributing the bundle.

Optional semantic analyzers use local toolchains. These include a JDK, JetBrains Kotlin K2 and its compiler plugins, Android SDK and classpath metadata, Microsoft Roslyn, a helper built from the supplied Go source using go/types, and rust-analyzer with a Rust toolchain. The toolchains and host-specific profiles are external to this npm archive. See `OPERATIONS.ko.md` for discovery and verification.

`src/providers/k2-session.jar` contains the application's own compiled Java adapters and a service descriptor. `npm run build:kotlin` regenerates it offline from the supplied Java sources with a local JDK 17+ and the pinned Kotlin compiler jars. The Pyright adapter loads the pinned distribution's own Program and CallHierarchyProvider from its JavaScript bundles. Bundle digests are checked before use. The standalone language server remains available for full analysis.

`src/providers/python-stdlib.deflate` is an unmodified, compressed collection of the 752 standard-library stub files in the pinned Pyright package. `node scripts/build-stubs.mjs` regenerates it locally. See [the typeshed license](licenses/typeshed-LICENSE.txt). The original files, commit identifier and upstream license are also provided under `node_modules/pyright/dist/typeshed-fallback/`. The installer can prepare a HotSpot class data archive using the local JDK and compiler only. This machine-specific file stays outside the distributed package.

The benchmark uses the tiktoken npm package 1.0.22 (MIT) as a development dependency. The optional SpannerCG 0.1.19 comparator (MIT) installs into a separate folder. Neither package ships in the runtime archive. Their dependencies carry their own licenses.
