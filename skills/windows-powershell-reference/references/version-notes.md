# Version notes: 5.1 and 7.6

Use these notes to locate evidence. Read the relevant version's documentation before answering a specific question, especially parameter and version qualifications.

| Area | Windows PowerShell 5.1 | PowerShell 7.6 | Evidence |
| --- | --- | --- | --- |
| Executable and edition | `powershell.exe`; Desktop on full-featured Windows, Core on Nano Server or Windows IoT | `pwsh`, Core | `about_PowerShell_Editions` in 7.6; `about_Automatic_Variables` in both versions |
| `&&` / `\|\|` | Not supported; branch with `if` based on the previous command's success | Pipeline chain operators supported since 7.0 | `about_Pipeline_Chain_Operators` in 7.6 |
| Ternary expressions, `??` / `??=` | Not supported; use explicit `if/else` | Supported since 7.0 | `about_If`, `about_Operators` in 7.6 |
| `ForEach-Object -Parallel` | Parameter unavailable | Supported since 7.0; check scope and parameter-set rules | `ForEach-Object` in both versions |
| Text output encoding | Defaults vary by cmdlet; `Out-File` / `>` default to UTF-16LE, and `-Encoding UTF8` includes a BOM | Text output generally defaults to `utf8NoBOM` | `about_Character_Encoding` in both versions |
| Native command argument quoting and empty strings | Legacy argument-passing behavior | `$PSNativeCommandArgumentPassing` available since 7.3; Windows mode uses legacy behavior for certain programs | `about_Parsing` in both versions; `about_Preference_Variables` in 7.6 |

Consider these points in both versions:

- Check `$PSVersionTable.PSVersion` for the version and `$PSVersionTable.PSEdition` for the edition. `Core` alone does not establish that PowerShell 6 or later is running.
- `try/catch` handles terminating errors. For cmdlets supporting common parameters, non-terminating errors generally need `-ErrorAction Stop` to reach `catch`. Check `$LASTEXITCODE` separately for native programs rather than applying cmdlet rules to them.
- PowerShell pipelines primarily pass objects. Formatting output such as `Format-Table` is not suitable as an object transformation before JSON or CSV export.
- `-eq` behaves differently for collections and scalars. Read `about_Comparison_Operators` rather than assuming a Boolean result.
- Language version alone does not establish parameter-set compatibility, Windows-only availability, or whether a module is installed. Read the specific command's documentation.
- Some 5.1 pages, including `about_Character_Encoding`, compare newer versions. The directory version does not replace the applicability stated in the paragraph.

For a broader migration comparison:

```sh
python3 scripts/psdocs.py read differences-from-windows-powershell --version conceptual --headings
```

The conceptual article spans versions and may discuss historical versions outside this bundle. Check applicability in the text.
