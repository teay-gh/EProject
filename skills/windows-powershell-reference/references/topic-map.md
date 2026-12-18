# Topic lookup map

The following topics are available by name in both bundled versions unless noted otherwise. Map non-English questions to English topic names instead of translating an entire sentence into a search query.

| Question or concept | Start with |
| --- | --- |
| Single and double quotes, interpolation, here-strings | `about_Quoting_Rules` |
| Backtick escapes, newlines, special characters | `about_Special_Characters`, `about_Parsing` |
| Expression mode, argument mode, paths containing spaces | `about_Parsing` |
| Call operator `&`, dot-sourcing, `$()`, `@()` | `about_Operators` |
| Comparisons, case sensitivity, `-eq`, `-like`, `-match` | `about_Comparison_Operators` |
| Regular expressions, capture groups, replacements | `about_Regular_Expressions`, `about_Comparison_Operators` |
| Arrays, indexes, slices, comma operator | `about_Arrays` |
| Hash tables, dictionaries, `[ordered]` | `about_Hash_Tables` |
| Object properties, custom objects | `about_Objects`, `about_PSCustomObject`, `Get-Member` |
| Variables, scopes, environment variables | `about_Variables`, `about_Scopes`, `about_Environment_Variables` |
| `$_`, `$PSItem`, `$?`, `$LASTEXITCODE` | `about_Automatic_Variables` |
| Conditions and loops | `about_If`, `about_Switch`, `about_For`, `about_Foreach`, `about_While`, `about_Do` |
| Pipeline objects, filtering, iteration, property selection | `about_Pipelines`, `Where-Object`, `ForEach-Object`, `Select-Object` |
| Functions, `param`, `return`, script blocks | `about_Functions`, `about_Return`, `about_Script_Blocks` |
| Parameter validation, parameter sets, pipeline binding | `about_Functions_Advanced_Parameters`, `about_Parameter_Sets`, `about_Parameter_Binding` |
| Splatting, passing parameters through hash tables | `about_Splatting` |
| Error handling, `try/catch/finally` | `about_Try_Catch_Finally`, `about_CommonParameters`, `about_Preference_Variables` |
| Output streams, redirection | `about_Output_Streams`, `about_Redirection` |
| Garbled text, UTF-8, byte-order marks | `about_Character_Encoding`, `Get-Content`, `Set-Content`, `Out-File` |
| File paths, wildcards, literal paths | `about_Path_Syntax`, `about_Wildcards`, `Get-ChildItem`, `Get-Item` |
| JSON and CSV conversion | `ConvertTo-Json`, `ConvertFrom-Json`, `Import-Csv`, `Export-Csv` |
| HTTP requests, API calls | `Invoke-WebRequest`, `Invoke-RestMethod` |
| Execution policies, blocked `.ps1` files | `about_Execution_Policies`, `Get-ExecutionPolicy`, `Set-ExecutionPolicy` |
| `&&`, `\|\|` | `about_Pipeline_Chain_Operators` in 7.6; not supported in 5.1 |
| `??`, `??=`, ternary operator | `about_Operators`, `about_If` in 7.6; not supported in 5.1 |
| Parallel pipelines | `ForEach-Object` in 7.6; 5.1 has no `-Parallel` parameter |

Resolve common aliases to cmdlet names when searching: `gci/ls/dir` to `Get-ChildItem`, `gc/cat/type` to `Get-Content`, `%/foreach` to `ForEach-Object`, and `?/where` to `Where-Object`. Distinguish the `foreach (...) { ... }` language statement from `ForEach-Object` in a pipeline. Alias availability depends on the operating system and session configuration.
