// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// fake-common.ts - what the agent fakes share: on Windows, the C# launcher an
// agent's .exe is (it runs the bundled node on the node fake beside it) and
// the compiler that builds it; and the slice of the Assistant page's bridge
// the terminal specs read.
//==============================================================================

import path from 'node:path';
import fs from 'node:fs';
import cp from 'node:child_process';

/**
 * Windows: an agent's .exe = this C# program, class `className`: it runs
 * `node` on `script` with its own command line's arguments passed on
 * verbatim (node then splits them as the agent's own runtime would), stdio
 * inherited, its exit code returned.
 */
export function fakeNodeLauncherCs(className: string, node: string, script: string): string {
  const cs = (s: string) => `@"${s.replace(/"/g, '""')}"`;
  return `using System;
using System.Diagnostics;
class ${className} {
  static int Main() {
    string cl = Environment.CommandLine;
    int i = cl.StartsWith("\\"") ? cl.IndexOf('"', 1) + 1 : cl.IndexOf(' ');
    if (i < 0) i = cl.Length;
    var psi = new ProcessStartInfo(${cs(node)}, "\\"" + ${cs(script)} + "\\"" + cl.Substring(i));
    psi.UseShellExecute = false;
    var p = Process.Start(psi);
    p.WaitForExit();
    return p.ExitCode;
  }
}
`;
}

/**
 * Windows: compile the C# program `source` into `out` with the .NET
 * Framework's own compiler.
 */
export function compileCs(source: string, out: string): void {
  const netfx = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const csc = ['Framework64', 'Framework']
    .map((d) => path.join(netfx, d, 'v4.0.30319', 'csc.exe'))
    .find((f) => fs.existsSync(f));
  if (!csc) throw new Error('no C# compiler (.NET Framework 4) on this Windows');
  const r = cp.spawnSync(csc, ['-nologo', `-out:${out}`, source], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`could not compile ${out}: ${r.stdout}${r.stderr}`);
}

/**
 * The Assistant page's bridge, as far as the terminal specs read it.
 */
export type Bridge = {
  assistant: {
    getConfig(): Promise<{ model: string; effort: string; provider: string; billing: string }>;
  };
};
