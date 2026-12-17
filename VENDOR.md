# Vendor assets (not tracked in git)

EProject runs offline, but the large third-party runtime assets are intentionally not
committed. A fresh clone must restore these paths before `npm start`:

| Path | Required content | Current local version | Source / license |
| --- | --- | --- | --- |
| `vendor/ide/code-server/` | code-server offline host (`out/node/entry.js`) | **4.138.0** (`vendor/ide/code-server/package.json`) | [coder/code-server v4.138.0](https://github.com/coder/code-server/releases/tag/v4.138.0) · MIT（官方包自带 LICENSE / ThirdPartyNotices.txt） |
| `vendor/ide/langpack/` | zh-hans language pack | local bundle | MS-CEINTL.vscode-language-pack-zh-hans（Microsoft 语言包许可） |
| `vendor/vscodium/` | `product.json` + product resources | local bundle | [VSCodium](https://github.com/VSCodium/vscodium) · MIT（`product.json` 在仓库中，其余不跟踪） |
| `Mimo-Code/` | MiMoCode v0.1.18 complete source (uncompiled; includes upstream README/assets) | **v0.1.18**，commit `c76be68bc47877aa923f20953328c97db731623d` | [XiaomiMiMo/MiMo-Code](https://github.com/XiaomiMiMo/MiMo-Code/tree/v0.1.18) · MIT + Use Restrictions (`Mimo-Code/USE_RESTRICTIONS.md`)；完整上游源码，除 EProject 两处补丁外与上游同 commit 一致；内嵌技能许可见 `THIRD_PARTY_NOTICES.md` |
| `Mimo-Code/tools/` | portable bun 1.3.14 runtime (not tracked) | local tool | [oven-sh/bun](https://github.com/oven-sh/bun) · MIT |
| `Mimo-Code/node_modules/` | engine deps from `bun ci --ignore-scripts` (not tracked) | local deps | 由上游 `package.json`/lockfile 解析，许可证随各依赖包 |

`node_modules/` is restored by `npm install`; `electron` is pinned to **33.4.11** in
`package.json` and `package-lock.json` ([Electron 33.4.11](https://github.com/electron/electron/releases/tag/v33.4.11) · MIT).

Third-party links, versions, license files and font/privacy notes are consolidated in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); the project itself is MIT ([LICENSE](LICENSE)).

## Restore / verify

1. Restore `vendor/ide/code-server` (or let `start.bat` / `tools/get-code-server.ps1` download and
   extract the official code-server 4.138.0 archive; `node scripts/prepare-vscodium.js` only verifies
   the host and native modules, it does not download or patch), copy `vendor/ide/langpack` and
   `vendor/vscodium` from the release/handoff archive, and restore the portable bun to
   `Mimo-Code/tools/bun-windows-x64/bun.exe`.
2. Run `npm install` (the `postinstall` script runs `scripts/prepare-vscodium.js`
   and reports missing vendor pieces) and `cd Mimo-Code && bun ci --ignore-scripts`
   (do not build the engine).
3. Run `npm test` for the Node-only regression tests.
4. Start EProject and check that the software pane loads the workbench and the AI
   engine process starts.

If the vendor versions change, update this file and `package-lock.json` in the same
commit. Do not commit the vendor payloads themselves: the repository is intentionally
small and the payload is distributed with the application/handoff archive.
