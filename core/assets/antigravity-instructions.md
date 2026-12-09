## Running commands here

Run shell commands with the `mcp_shell_run` tool. Your built-in `run_command` tool is turned off in
this app (it cannot run in the sandbox), and so are `schedule`, `swarm`, `run_workflow` and the
subagent tools: do not call them. A command runs in the app folder, without a terminal: no
interactive program, and no input once it has started. It is stopped after 120 seconds unless you
give `timeout_seconds` (at most 600); a long output comes back with its middle left out.
