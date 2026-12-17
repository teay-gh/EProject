# Sources, coverage, and updates

- Upstream: [MicrosoftDocs/PowerShell-Docs](https://github.com/MicrosoftDocs/PowerShell-Docs), by Microsoft and its contributors. This skill is a reference tool built from official documentation, not a skill published by Microsoft.
- Pinned snapshot: `manifest.json` records the commit, commit date, and SHA-256. Inspect it with `psdocs.py info`. Network access does not automatically update the snapshot.
- Offline coverage: `Microsoft.PowerShell.Core/About/about_*.md` for 5.1 and 7.6, 44 common cmdlets per version, and `differences-from-windows-powershell.md`. The bundle excludes the full repository, images, other historical or preview versions, upstream build tools, and complete manuals for other modules.
- `corpus.json.gz` is standard gzip-compressed UTF-8 JSON. Original English Markdown is preserved; only search titles, headings, and source metadata are added. The query tool prints only the requested content.
- Documentation is licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); upstream code examples use the MIT License. Full upstream licenses and notices are retained as `LICENSE.md`, `LICENSE-CODE.md`, and `ThirdPartyNotices.md` in the skill root.
- The builder limits the compressed corpus to **1 MiB**. Review both size and necessity before expanding coverage.

## Update the snapshot

These steps are for snapshot maintenance, not ordinary queries. Clone the official repository into a temporary workspace or use an existing official checkout. The builder reads a commit through `git archive`, excluding uncommitted working-tree changes.

```sh
git clone --depth 1 https://github.com/MicrosoftDocs/PowerShell-Docs.git PowerShell-Docs
python3 /path/to/windows-powershell-reference/scripts/build_corpus.py PowerShell-Docs
python3 /path/to/windows-powershell-reference/scripts/psdocs.py info
```

The default output directory is the skill containing `build_corpus.py`. Use `--ref` to select a commit or `--output` to build into another skill directory. If rebuilding fails, inspect the source checkout, selection rules, and size before changing the size limit. Supporting different versions also requires updating the builder's selection, `SKILL.md`, and version notes.

After each refresh, check that the 5.1 quoting topic is readable, the 7.6 `ForEach-Object` SYNTAX includes `-Parallel`, the 5.1 SYNTAX does not, and unbundled versions or missing topics produce explicit errors. Without a Windows execution environment, these checks verify retrieval and documentation content, not script execution compatibility.
