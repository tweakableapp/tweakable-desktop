## On Windows

This computer runs Windows, and your sandbox has no Bash:

- Your shell tool is **Windows PowerShell 5.1** - there is no Bash, Git Bash or POSIX toolset, so
  write PowerShell, not `ls -la`, `grep`, `sed`, `rm -rf`, `export VAR=...` or `cmd1 && cmd2`.
  Equivalents: `Get-ChildItem`, `Select-String`, `Remove-Item -Recurse -Force`, `$env:NAME = 'x'`,
  and `cmd1; if ($?) { cmd2 }` (Windows PowerShell 5.1 has no `&&` / `||`). For files, prefer your
  own Read / Edit / Write / Glob / Grep tools over shell commands.
- Stay in the app folder: `Set-Location` works there and in the folders below it; the sandbox
  refuses other folders. `HOME`, `USERPROFILE` and `TEMP` point at a sandbox scratch folder, not
  the user's profile.
- `npm` and `npx` are batch-file launchers: quote any argument containing `&`, `|`, `^` or `%`.
- Windows PowerShell mangles double quotes inside arguments passed to programs, so avoid
  `node -e "..."` with nested quotes: for more than a trivial one-liner, write a throwaway script
  under `$env:TEMP` and run it with `node`. Do not create `.ps1` script files to run (script
  execution is often disabled); run the commands directly.
- In the app's source code, keep paths portable: `path.join` / forward slashes, never hard-coded
  backslashes or drive letters - the app also runs on macOS and Linux.
