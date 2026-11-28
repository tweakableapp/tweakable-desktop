/**
 * Parent-death watchdog for the app's backend child process.
 *
 * The app's Electron main process spawns this backend and kills it on a clean
 * shutdown (before-quit -> killBackend, SIGTERM). But when the main process
 * dies WITHOUT running that cleanup - a hard crash, or an external SIGKILL
 * (e.g. the core's recovery path force-kills a wedged app) - the OS reparents
 * this backend to init / a subreaper and it keeps running, orphaned, holding
 * its loopback port. Over several crashes those orphans pile up.
 *
 * So the backend watches its own parent: it knows the parent PID and, if the
 * actual parent PID ever differs (reparenting = the original parent has
 * exited), exits. A backend never outlives the app that spawned it. This is
 * loaded via node's `--require` before the server entry, so it needs no change
 * to the server itself (built or dev). Standalone (no core / run directly) it
 * is harmless: the parent only "changes" when it dies, which is exactly when we
 * want to stop.
 *
 * WHICH parent PID: the spawner PASSES its own PID in
 * TWEAKABLE_BACKEND_PARENT_PID (main.cjs spawnBackend). Observing
 * `process.ppid` at load time instead has a hole: node takes tens of
 * milliseconds to boot before this file runs, and a parent that dies INSIDE
 * that window (a crash right after the spawn, or a saturated machine that
 * schedules the child late) has already been replaced by init/a subreaper - the
 * observed ppid IS the new parent, no change is ever seen, and the backend
 * leaks forever. With the expected PID handed over, the very first check below
 * fires immediately in that case. Without the env (the guard run standalone) it
 * falls back to the observed ppid.
 */
const envParent = Number(process.env.TWEAKABLE_BACKEND_PARENT_PID);
const originalParent = Number.isInteger(envParent) && envParent > 0 ? envParent : process.ppid;
/**
 * How often to re-check the parent PID. 2s by default; overridable via
 * TWEAKABLE_BACKEND_GUARD_POLL_MS (a tuning knob). A smaller interval lets the
 * watchdog notice a dead parent on the child's very NEXT scheduling slice
 * rather than up to a full poll later - which matters under heavy load (e.g. a
 * fully parallel test run) where this otherwise-idle process is scheduled
 * infrequently. A non-positive or unparsable value falls back to the 2s default
 * (production sets nothing).
 */
const envPollMs = Number(process.env.TWEAKABLE_BACKEND_GUARD_POLL_MS);
const POLL_MS = Number.isFinite(envPollMs) && envPollMs > 0 ? envPollMs : 2000;
const check = () => {
  if (process.ppid !== originalParent) process.exit(0);
};
// Check NOW (closes the boot window described above), then keep polling.
check();
const timer = setInterval(check, POLL_MS);
// Don't let the watchdog itself keep the process alive.
timer.unref();
