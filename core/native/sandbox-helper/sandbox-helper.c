// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

/*
 * sandbox-helper - the Linux cage of the AI assistant's tools (Landlock + namespaces).
 *
 * WHAT IT IS
 *   A tiny, dependency-free program that restricts ITSELF with Landlock (the
 *   Linux kernel's built-in sandbox), then execs the target command. Because a
 *   Landlock restriction is inherited across execve and by every child process,
 *   and is strictly one-way (it can only ever narrow), the target - and every dev
 *   tool it later spawns (prettier, eslint, npm...) - is confined to the paths we
 *   pass here and can never widen back out.
 *
 *   It is deliberately a SEPARATE binary rather than a Node addon: it has no
 *   coupling to Electron's Node ABI, and "restrict-self-then-exec" is exactly the
 *   shape the confined executor needs.
 *
 * WHERE IT IS USED
 *   The core starts it from src/sandbox.ts (spawnConfined / linuxConfinedArgv, the
 *   arguments from helperArgv): the agent's `run` tool, the terminal agents and the
 *   throwaway app copy all run through it. Static-musl prebuilts (x86_64 +
 *   aarch64) ship under native/sandbox-helper/prebuilt/; see
 *   native/sandbox-helper/BUILD.md.
 *
 * USAGE
 *   sandbox-helper --check
 *     print "landlock abi N" and exit 0 if Landlock is usable, else exit 3. The
 *     core uses this as the authoritative availability probe.
 *
 *   sandbox-helper [--ro DIR]... [--rw DIR]... [--allow-unix DIR]... [--deny-tcp]
 *                  [--allow-tcp-connect PORT]... [--allow-tcp-bind PORT]...
 *                  -- PROGRAM [ARG...]
 *     --ro DIR       grant read (+ execute) under DIR            (repeatable)
 *     --rw DIR       grant read + write + execute under DIR      (repeatable)
 *     --allow-unix DIR
 *                    allow connecting to unix sockets under DIR (or to the one
 *                    socket file DIR) that were created OUTSIDE the cage
 *                    (repeatable) - the core's own sockets (the egress
 *                    broker's, the terminal agent's hook socket). Every
 *                    other such socket is denied (Landlock ABI >= 9):
 *                    the user's session D-Bus, ssh-agent, X11 / Wayland, docker...
 *                    Sockets the caged tree creates itself stay reachable. Below
 *                    ABI 9 the kernel cannot restrict this: accepted and a no-op.
 *     --deny-tcp     also deny all TCP bind/connect (needs Landlock ABI >= 4)
 *     --allow-tcp-connect PORT
 *                    with --deny-tcp, punch a single hole: allow TCP connect to
 *                    this destination port only (repeatable). The core passes the
 *                    egress broker's loopback port here, so the confined tree can
 *                    reach the broker (its sole web path) but nothing else - direct
 *                    connect to :80/:443, cloud metadata, LAN services all stay
 *                    denied. Landlock net rules are port-granular (no address), so
 *                    this allows that one port on any host; the port is a random
 *                    per-session ephemeral one, so the residual surface is small,
 *                    and the empty network namespace the core uses wherever it
 *                    works removes it. Needs Landlock ABI >= 4.
 *     --allow-tcp-bind PORT
 *                    with --deny-tcp, allow TCP bind to this local port (repeatable).
 *                    PORT 0 = only "any free port the kernel picks" (an ephemeral
 *                    port; every fixed port stays denied). The terminal agent gets
 *                    0 so its sign-in can listen for the browser's OAuth callback.
 *                    Needs Landlock ABI >= 4.
 *     --netns        run in a NEW, EMPTY network namespace (own user namespace,
 *                    the caller's uid / gid mapped to themselves, loopback up): no
 *                    route to any host, no UDP. Exit 6 if it cannot be created.
 *     --netns-proxy PORT:SOCKET
 *                    with --netns: a forwarder (started BEFORE the cage applies,
 *                    so outside Landlock) listens on 127.0.0.1:PORT inside the
 *                    namespace and relays every connection to the unix SOCKET
 *                    (the egress broker's) - the confined tree's only way out.
 *     --netns-inbound SOCKET
 *                    with --netns: the forwarder also listens on the unix SOCKET
 *                    (created 0600) and relays each connection to 127.0.0.1:<port>
 *                    INSIDE the namespace, <port> being the first line the client
 *                    writes. The core uses it to let the user's browser reach the
 *                    agent's OAuth callback listener (src/callback-relay.ts).
 *     --pidns        run in a NEW PID namespace (own user namespace, like --netns):
 *                    the helper forks an init (pid 1 inside) that runs the program
 *                    as its child, reaps orphans, and exits with it - and the kernel
 *                    then kills EVERY process left in the namespace, also one that
 *                    left the process group (setsid). The helper itself stays
 *                    outside, waits, forwards SIGTERM / SIGHUP / SIGUSR1 / SIGUSR2
 *                    to the program, and exits the way the program did (its code,
 *                    or its signal re-raised). SIGKILL of the helper kills the whole
 *                    namespace. Exit 7 if it cannot be created.
 *     --private-proc with --pidns: also a new mount namespace with a FRESH /proc
 *                    (mounted before the cage applies): only the namespace's own
 *                    processes are visible - no other program's command line. Exit
 *                    7 if the kernel refuses it (e.g. a container's masked /proc).
 *     --             end of options; the rest is the command to run confined
 *
 *   sandbox-helper --probe-netns
 *     exit 0 ("netns ok") if --netns works here (unprivileged user namespaces),
 *     else 6.
 *
 *   sandbox-helper --probe-pidns
 *     exit 0 if --pidns works here, printing "pidns ok private-proc" when
 *     --private-proc works too, else "pidns ok shared-proc"; exit 7 if --pidns
 *     cannot work.
 *
 *   sandbox-helper [--ro DIR]... [--rw DIR]... --try-write PATH
 *     apply the cage, then try to write PATH and report - a built-in proof that
 *     the cage holds (a write OUTSIDE the scope must be DENIED). Prints
 *     "ALLOWED PATH" (exit 0) or "DENIED PATH: reason" (exit 5). Self-contained -
 *     needs no external binary, so it works with only the install dir in scope.
 *
 * EXIT CODES
 *   0   --check: Landlock usable / --try-write: write ALLOWED; else execs PROGRAM
 *   2   usage error
 *   3   Landlock unavailable on this kernel (the caller fails closed: it refuses
 *       the confined run, never runs it uncaged)
 *   4   failed to build or apply the ruleset
 *   5   --try-write: write DENIED (the expected result for an out-of-scope path)
 *   6   --netns / --probe-netns: the network namespace could not be set up
 *   7   --pidns / --private-proc / --probe-pidns: the PID namespace or its /proc
 *       could not be set up
 *   127 failed to exec PROGRAM
 *   With --pidns the helper otherwise ends the way PROGRAM did (above).
 *
 * ALWAYS ON (no flag): where the kernel supports it, pathname unix sockets created
 * outside the cage are denied except under --allow-unix (ABI >= 9), and so are
 * ABSTRACT unix sockets created outside it (Landlock scope, ABI >= 6) - e.g. X11's
 * "@/tmp/.X11-unix/X0". Neither file rules nor TCP rules cover these otherwise.
 *
 * The confined SCOPE is passed in by the core from the containment level
 * (src/containment.ts computeScope): Confined -> --ro <install dir>, plus --ro and
 * --rw on the app folder and the agent's scratch folder; Extended adds an --ro per
 * shared folder. The helper never decides policy; it only enforces the scope it is
 * handed.
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <arpa/inet.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#include <linux/landlock.h>

/* Some bits arrived in later kernel headers; define them if we build against an
 * older <linux/landlock.h> so the source stays portable. They are only USED when
 * the running kernel's ABI reports support (see abi masking below). */
#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
#ifndef LANDLOCK_ACCESS_FS_IOCTL_DEV
#define LANDLOCK_ACCESS_FS_IOCTL_DEV (1ULL << 15)
#endif
#ifndef LANDLOCK_ACCESS_FS_RESOLVE_UNIX
#define LANDLOCK_ACCESS_FS_RESOLVE_UNIX (1ULL << 16)
#endif
#ifndef LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET
#define LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0)
#endif
#ifndef LANDLOCK_ACCESS_NET_BIND_TCP
#define LANDLOCK_ACCESS_NET_BIND_TCP (1ULL << 0)
#endif
#ifndef LANDLOCK_ACCESS_NET_CONNECT_TCP
#define LANDLOCK_ACCESS_NET_CONNECT_TCP (1ULL << 1)
#endif

/* The net-port rule (Landlock ABI >= 4). We use our OWN tag + constant rather than
 * the header's `LANDLOCK_RULE_NET_PORT` enum / `struct landlock_net_port_attr`, so
 * the source builds against headers that predate them WITHOUT clashing when they are
 * present (an enum is invisible to the preprocessor, so a name-matching #define would
 * corrupt the real enum). Both are ABI-stable, so hard-coding is safe. */
#define KIT_RULE_NET_PORT 2
struct kit_net_port_attr {
	__u64 allowed_access;
	__u64 port;
};

/* Our own ruleset attr so the source builds against OLDER <linux/landlock.h> that
 * predate the network / scope fields. Always 24 bytes: on a kernel too old for net
 * or scopes the trailing fields are 0, which copy_struct_from_user accepts (extra
 * zero bytes are forward-compatible); on a new kernel they are the real fields. */
struct kit_ruleset_attr {
	__u64 handled_access_fs;
	__u64 handled_access_net;
	__u64 scoped;
};

/* glibc has no wrappers for these syscalls; call them directly. */
static inline int ll_create_ruleset(const void *attr, size_t size, __u32 flags) {
	return (int)syscall(__NR_landlock_create_ruleset, attr, size, flags);
}
static inline int ll_add_rule(int ruleset_fd, enum landlock_rule_type type, const void *attr, __u32 flags) {
	return (int)syscall(__NR_landlock_add_rule, ruleset_fd, type, attr, flags);
}
static inline int ll_restrict_self(int ruleset_fd, __u32 flags) {
	return (int)syscall(__NR_landlock_restrict_self, ruleset_fd, flags);
}

/* Rights that make sense on a non-directory (dir-only rights are stripped when a
 * path is not a directory, or the kernel rejects the rule with EINVAL). RESOLVE_UNIX
 * is one: --allow-unix may name a single socket file. */
#define ACCESS_FILE (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | \
					 LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_TRUNCATE |     \
					 LANDLOCK_ACCESS_FS_IOCTL_DEV | LANDLOCK_ACCESS_FS_RESOLVE_UNIX)

#define ACCESS_READ (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR | \
					 LANDLOCK_ACCESS_FS_EXECUTE)

#define ACCESS_WRITE (LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR |      \
					  LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR |     \
					  LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |         \
					  LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO |       \
					  LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM |       \
					  LANDLOCK_ACCESS_FS_REFER | LANDLOCK_ACCESS_FS_TRUNCATE)

/* Grant `allowed` (masked to what the kernel handles) under one path. */
static int add_path(int ruleset_fd, const char *path, __u64 allowed, __u64 handled) {
	struct landlock_path_beneath_attr pb = {0};
	struct stat st;
	int fd = open(path, O_PATH | O_CLOEXEC);
	if (fd < 0) {
		fprintf(stderr, "sandbox-helper: cannot open %s: %s\n", path, strerror(errno));
		return -1;
	}
	pb.allowed_access = allowed & handled;
	if (fstat(fd, &st) == 0 && !S_ISDIR(st.st_mode))
		pb.allowed_access &= ACCESS_FILE; /* files can't carry dir-only rights */
	pb.parent_fd = fd;
	int rc = ll_add_rule(ruleset_fd, LANDLOCK_RULE_PATH_BENEATH, &pb, 0);
	if (rc)
		fprintf(stderr, "sandbox-helper: add rule for %s failed: %s\n", path, strerror(errno));
	close(fd);
	return rc;
}

/* ---- The empty network namespace + its forwarder (--netns) ----------------------------
 * The helper creates the namespaces ITSELF (not an outer `unshare -n -r`) so the confined
 * program keeps the caller's real uid instead of appearing as root, and so the forwarder can
 * be started inside the namespace before the cage applies. */

static int write_file(const char *path, const char *text) {
	int fd = open(path, O_WRONLY | O_CLOEXEC);
	if (fd < 0) return -1;
	size_t len = strlen(text);
	ssize_t n = write(fd, text, len);
	close(fd);
	return n == (ssize_t)len ? 0 : -1;
}

/* A new user namespace (the caller's ids mapped to themselves) + the namespaces in `flags`
 * (CLONE_NEWNET: loopback brought up; CLONE_NEWPID: only the NEXT fork enters it, as its pid
 * 1; CLONE_NEWNS). The capabilities this needs (CAP_NET_ADMIN, CAP_SYS_ADMIN in the new
 * namespace) last only until execve. */
static int enter_namespaces(int flags) {
	uid_t uid = getuid();
	gid_t gid = getgid();
	char map[64];
	if (unshare(CLONE_NEWUSER | flags)) return -1;
	if (write_file("/proc/self/setgroups", "deny") && errno != ENOENT) return -1;
	snprintf(map, sizeof map, "%u %u 1", (unsigned)uid, (unsigned)uid);
	if (write_file("/proc/self/uid_map", map)) return -1;
	snprintf(map, sizeof map, "%u %u 1", (unsigned)gid, (unsigned)gid);
	if (write_file("/proc/self/gid_map", map)) return -1;
	if (!(flags & CLONE_NEWNET)) return 0;
	int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
	if (s < 0) return -1;
	struct ifreq ifr;
	memset(&ifr, 0, sizeof ifr);
	strncpy(ifr.ifr_name, "lo", IFNAMSIZ - 1);
	int rc = ioctl(s, SIOCGIFFLAGS, &ifr);
	if (!rc) {
		ifr.ifr_flags |= IFF_UP | IFF_RUNNING;
		rc = ioctl(s, SIOCSIFFLAGS, &ifr);
	}
	close(s);
	return rc;
}

/* ---- The PID namespace (--pidns) ------------------------------------------------------
 * After enter_namespaces(CLONE_NEWPID), the helper forks the namespace's init (pid 1) and
 * stays OUTSIDE as a waiter: it is the process the core spawned (and kills). The init sets
 * up the rest (the private /proc, the forwarder, the cage), then runs the program as its
 * child. When the program ends the init exits, and the kernel kills everything left in the
 * namespace. */

/* The process signals are forwarded to: in the waiter, the init; in the init, the program. */
static volatile sig_atomic_t forward_to = 0;

static void forward_signal(int sig) {
	if (forward_to > 0) kill(forward_to, sig);
}

/* The signals the core may send the helper itself to stop the program gracefully (node-pty
 * kill() = SIGHUP, child.kill() = SIGTERM). A pid 1 receives only the signals it handles. The
 * terminal's own signals (Ctrl+C, Ctrl+\, Ctrl+Z, resize) reach the program directly: it is in
 * the terminal's foreground process group. */
static const int FORWARDED[] = { SIGTERM, SIGHUP, SIGUSR1, SIGUSR2 };

static void install_forwarding(pid_t to) {
	struct sigaction sa;
	memset(&sa, 0, sizeof sa);
	sa.sa_handler = forward_signal;
	sigemptyset(&sa.sa_mask);
	forward_to = to;
	for (size_t k = 0; k < sizeof FORWARDED / sizeof FORWARDED[0]; k++)
		sigaction(FORWARDED[k], &sa, NULL);
}

/* A fresh procfs for the new PID namespace, on a mount namespace whose mounts do not propagate
 * back to the host's. The kernel refuses it where the current /proc is partly hidden (a
 * container's masked paths). Must run in the init (procfs shows the MOUNTER's PID namespace)
 * and before the cage (Landlock forbids mount). */
static int mount_private_proc(void) {
	if (mount(NULL, "/", NULL, MS_REC | MS_SLAVE, NULL)) return -1;
	return mount("proc", "/proc", "proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL);
}

/* The waiter (outside the namespace): forward the graceful signals to the init, wait for it,
 * then end the way the program did - its wait status comes through `status_fd` (none: the init
 * itself failed or was killed, so its own status stands). Never returns. */
static void wait_for_init(pid_t init, int status_fd) {
	/* Not inherited by the init (already forked): the terminal's own signals reach the program
	 * directly, so the waiter must neither die from them nor pass them on a second time. */
	signal(SIGINT, SIG_IGN);
	signal(SIGQUIT, SIG_IGN);
	signal(SIGTSTP, SIG_IGN);
	signal(SIGTTIN, SIG_IGN);
	signal(SIGTTOU, SIG_IGN);
	install_forwarding(init);
	int st = 0;
	while (waitpid(init, &st, 0) < 0) {
		if (errno != EINTR) _exit(7);
	}
	int program = 0;
	if (read(status_fd, &program, sizeof program) == (ssize_t)sizeof program) st = program;
	if (WIFEXITED(st)) _exit(WEXITSTATUS(st));
	if (WIFSIGNALED(st)) {
		int sig = WTERMSIG(st);
		struct rlimit none = { 0, 0 };
		setrlimit(RLIMIT_CORE, &none); /* the program's crash, not ours: no core file */
		signal(sig, SIG_DFL);
		sigset_t set;
		sigemptyset(&set);
		sigaddset(&set, sig);
		sigprocmask(SIG_UNBLOCK, &set, NULL);
		raise(sig);
		_exit(128 + sig);
	}
	_exit(7);
}

/* The init (pid 1): run the program as a child, reap every orphan, and exit when the program
 * ends, after passing its wait status to the waiter. Never returns. */
static void run_init(char **cmd, int status_fd) {
	pid_t pid = fork();
	if (pid < 0) {
		fprintf(stderr, "sandbox-helper: fork failed: %s\n", strerror(errno));
		_exit(7);
	}
	if (pid == 0) {
		execvp(cmd[0], cmd);
		fprintf(stderr, "sandbox-helper: cannot exec %s: %s\n", cmd[0], strerror(errno));
		_exit(127);
	}
	install_forwarding(pid);
	for (;;) {
		int st = 0;
		pid_t w = waitpid(-1, &st, 0);
		if (w < 0) {
			if (errno == EINTR) continue;
			_exit(7);
		}
		if (w == pid) {
			ssize_t n;
			do n = write(status_fd, &st, sizeof st);
			while (n < 0 && errno == EINTR);
			_exit(WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st));
		}
	}
}

static int unix_addr(const char *path, struct sockaddr_un *sa) {
	memset(sa, 0, sizeof *sa);
	sa->sun_family = AF_UNIX;
	if (strlen(path) >= sizeof sa->sun_path) return -1;
	strcpy(sa->sun_path, path);
	return 0;
}

static int connect_unix(const char *path) {
	struct sockaddr_un sa;
	if (unix_addr(path, &sa)) return -1;
	int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd >= 0 && connect(fd, (struct sockaddr *)&sa, sizeof sa)) { close(fd); fd = -1; }
	return fd;
}

static int connect_loopback(unsigned port) {
	struct sockaddr_in sa = { .sin_family = AF_INET, .sin_port = htons((uint16_t)port) };
	sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd >= 0 && connect(fd, (struct sockaddr *)&sa, sizeof sa)) { close(fd); fd = -1; }
	return fd;
}

static int listen_loopback(unsigned port) {
	struct sockaddr_in sa = { .sin_family = AF_INET, .sin_port = htons((uint16_t)port) };
	sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	int one = 1, fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd < 0) return -1;
	setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
	if (bind(fd, (struct sockaddr *)&sa, sizeof sa) || listen(fd, 64)) { close(fd); return -1; }
	return fd;
}

static int listen_unix(const char *path) {
	struct sockaddr_un sa;
	if (unix_addr(path, &sa)) return -1;
	unlink(path);
	int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd < 0) return -1;
	if (bind(fd, (struct sockaddr *)&sa, sizeof sa) || chmod(path, 0600) || listen(fd, 16)) {
		close(fd);
		return -1;
	}
	return fd;
}

/* Copy one direction until EOF, then half-close the destination. */
static void pump(int from, int to) {
	char buf[16384];
	for (;;) {
		ssize_t n = read(from, buf, sizeof buf);
		if (n < 0 && errno == EINTR) continue;
		if (n <= 0) break;
		for (ssize_t off = 0; off < n;) {
			ssize_t w = write(to, buf + off, (size_t)(n - off));
			if (w < 0 && errno == EINTR) continue;
			if (w <= 0) return;
			off += w;
		}
	}
	shutdown(to, SHUT_WR);
}

/* Relay a <-> b: one process per direction, blocking copies (no deadlock possible). */
static void relay(int a, int b) {
	signal(SIGCHLD, SIG_DFL);
	pid_t pid = fork();
	if (pid == 0) {
		prctl(PR_SET_PDEATHSIG, SIGKILL);
		pump(a, b);
		_exit(0);
	}
	pump(b, a);
	if (pid > 0) waitpid(pid, NULL, 0);
}

/* The inbound header: the target port as decimal digits + "\n" (at most 6 bytes). */
static long read_port_line(int fd) {
	char line[8];
	size_t n = 0;
	while (n < sizeof line - 1) {
		ssize_t r = read(fd, line + n, 1);
		if (r < 0 && errno == EINTR) continue;
		if (r != 1) return -1;
		if (line[n] == '\n') {
			line[n] = 0;
			char *end = NULL;
			long port = strtol(line, &end, 10);
			return (n && !*end && port >= 1 && port <= 65535) ? port : -1;
		}
		n++;
	}
	return -1;
}

/* The forwarder process: accept on the in-namespace proxy port (-> the broker's unix socket)
 * and on the inbound unix socket (-> 127.0.0.1:<port> in the namespace); one child per
 * connection. Never returns. */
static void run_forwarder(int proxy_fd, const char *proxy_sock, int inbound_fd) {
	signal(SIGPIPE, SIG_IGN);
	signal(SIGCHLD, SIG_IGN); /* connection children reap themselves */
	struct pollfd pfd[2] = { { .fd = proxy_fd, .events = POLLIN }, { .fd = inbound_fd, .events = POLLIN } };
	for (;;) {
		if (poll(pfd, 2, -1) < 0) {
			if (errno == EINTR) continue;
			_exit(1);
		}
		for (int k = 0; k < 2; k++) {
			if (pfd[k].fd < 0 || !(pfd[k].revents & POLLIN)) continue;
			int c = accept4(pfd[k].fd, NULL, NULL, SOCK_CLOEXEC);
			if (c < 0) continue;
			if (fork() == 0) {
				prctl(PR_SET_PDEATHSIG, SIGKILL);
				int peer = -1;
				if (k == 0) peer = connect_unix(proxy_sock);
				else {
					long port = read_port_line(c);
					if (port > 0) peer = connect_loopback((unsigned)port);
				}
				if (peer >= 0) relay(c, peer);
				_exit(0);
			}
			close(c);
		}
	}
}

/* Start the forwarder (before the cage applies). It dies with the confined program. */
static int start_forwarder(unsigned proxy_port, const char *proxy_sock, const char *inbound_sock) {
	int proxy_fd = -1, inbound_fd = -1;
	if (proxy_sock && (proxy_fd = listen_loopback(proxy_port)) < 0) {
		fprintf(stderr, "sandbox-helper: netns proxy listen on 127.0.0.1:%u failed: %s\n",
				proxy_port, strerror(errno));
		return -1;
	}
	if (inbound_sock && (inbound_fd = listen_unix(inbound_sock)) < 0) {
		fprintf(stderr, "sandbox-helper: netns inbound socket %s failed: %s\n", inbound_sock,
				strerror(errno));
		return -1;
	}
	if (proxy_fd < 0 && inbound_fd < 0) return 0;
	pid_t parent = getpid();
	pid_t pid = fork();
	if (pid < 0) return -1;
	if (pid == 0) {
		prctl(PR_SET_PDEATHSIG, SIGKILL);
		if (getppid() != parent) _exit(0);
		/* Let go of the terminal / pipes so the agent's exit is seen at once. */
		int devnull = open("/dev/null", O_RDWR);
		if (devnull >= 0) {
			dup2(devnull, 0);
			dup2(devnull, 1);
			dup2(devnull, 2);
			if (devnull > 2) close(devnull);
		}
		run_forwarder(proxy_fd, proxy_sock, inbound_fd);
	}
	if (proxy_fd >= 0) close(proxy_fd);
	if (inbound_fd >= 0) close(inbound_fd);
	return 0;
}

int main(int argc, char *argv[]) {
	/* `--check`: authoritative "can this kernel cage us?" probe. Prints the
	 * Landlock ABI and exits 0 if usable, 3 if not. The core calls this to decide
	 * availability, instead of guessing from /sys (which can be absent/misleading
	 * even when the syscalls work). */
	if (argc >= 2 && !strcmp(argv[1], "--check")) {
		int v = ll_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
		if (v < 1) {
			fprintf(stderr, "landlock unavailable (abi=%d, %s)\n", v, strerror(errno));
			return 3;
		}
		printf("landlock abi %d\n", v);
		return 0;
	}
	/* `--probe-netns`: can --netns work here? (Unprivileged user namespaces may be off.) */
	if (argc >= 2 && !strcmp(argv[1], "--probe-netns")) {
		pid_t pid = fork();
		if (pid == 0) _exit(enter_namespaces(CLONE_NEWNET) ? 6 : 0);
		int st = 0;
		if (pid < 0 || waitpid(pid, &st, 0) < 0 || !WIFEXITED(st) || WEXITSTATUS(st)) {
			fprintf(stderr, "netns unavailable\n");
			return 6;
		}
		printf("netns ok\n");
		return 0;
	}
	/* `--probe-pidns`: can --pidns work here, and --private-proc too? The real path: the
	 * namespaces, an init, then the fresh /proc (checked: /proc/self is the init's pid 1). */
	if (argc >= 2 && !strcmp(argv[1], "--probe-pidns")) {
		pid_t pid = fork();
		if (pid == 0) {
			if (enter_namespaces(CLONE_NEWPID | CLONE_NEWNS)) _exit(7);
			pid_t init = fork();
			if (init == 0) {
				char self[16] = {0};
				if (getpid() != 1) _exit(7);
				if (mount_private_proc() || readlink("/proc/self", self, sizeof self - 1) < 0 ||
					strcmp(self, "1"))
					_exit(1);
				_exit(0);
			}
			int st = 0;
			if (init < 0 || waitpid(init, &st, 0) < 0 || !WIFEXITED(st)) _exit(7);
			_exit(WEXITSTATUS(st));
		}
		int st = 0;
		int code = (pid < 0 || waitpid(pid, &st, 0) < 0 || !WIFEXITED(st)) ? 7 : WEXITSTATUS(st);
		if (code == 0 || code == 1) {
			printf("pidns ok %s\n", code == 0 ? "private-proc" : "shared-proc");
			return 0;
		}
		fprintf(stderr, "pidns unavailable\n");
		return 7;
	}

	const char *ro[64];
	const char *rw[64];
	const char *unix_dirs[16];
	const char *try_write = NULL;
	unsigned allow_ports[16];
	unsigned bind_ports[16];
	int n_ro = 0, n_rw = 0, n_unix = 0, deny_tcp = 0, n_ports = 0, n_bind = 0, netns = 0;
	int pidns = 0, private_proc = 0;
	unsigned netns_proxy_port = 0;
	const char *netns_proxy_sock = NULL, *netns_inbound_sock = NULL;
	int i = 1;
	for (; i < argc; i++) {
		if (!strcmp(argv[i], "--")) { i++; break; }
		else if (!strcmp(argv[i], "--ro") && i + 1 < argc && n_ro < 64) ro[n_ro++] = argv[++i];
		else if (!strcmp(argv[i], "--rw") && i + 1 < argc && n_rw < 64) rw[n_rw++] = argv[++i];
		else if (!strcmp(argv[i], "--allow-unix") && i + 1 < argc && n_unix < 16) unix_dirs[n_unix++] = argv[++i];
		else if (!strcmp(argv[i], "--try-write") && i + 1 < argc) try_write = argv[++i];
		else if (!strcmp(argv[i], "--deny-tcp")) deny_tcp = 1;
		else if (!strcmp(argv[i], "--allow-tcp-connect") && i + 1 < argc && n_ports < 16) {
			long p = strtol(argv[++i], NULL, 10);
			if (p < 1 || p > 65535) {
				fprintf(stderr, "sandbox-helper: bad --allow-tcp-connect port: %s\n", argv[i]);
				return 2;
			}
			allow_ports[n_ports++] = (unsigned)p;
		}
		else if (!strcmp(argv[i], "--netns")) netns = 1;
		else if (!strcmp(argv[i], "--pidns")) pidns = 1;
		else if (!strcmp(argv[i], "--private-proc")) private_proc = 1;
		else if (!strcmp(argv[i], "--netns-proxy") && i + 1 < argc) {
			char *spec = argv[++i], *colon = strchr(spec, ':'), *end = NULL;
			long p = colon ? strtol(spec, &end, 10) : 0;
			if (!colon || end != colon || p < 1 || p > 65535 || !colon[1]) {
				fprintf(stderr, "sandbox-helper: bad --netns-proxy (PORT:SOCKET): %s\n", spec);
				return 2;
			}
			netns_proxy_port = (unsigned)p;
			netns_proxy_sock = colon + 1;
		}
		else if (!strcmp(argv[i], "--netns-inbound") && i + 1 < argc) netns_inbound_sock = argv[++i];
		else if (!strcmp(argv[i], "--allow-tcp-bind") && i + 1 < argc && n_bind < 16) {
			char *end = NULL;
			long p = strtol(argv[++i], &end, 10);
			if (!*argv[i] || *end || p < 0 || p > 65535) {
				fprintf(stderr, "sandbox-helper: bad --allow-tcp-bind port: %s\n", argv[i]);
				return 2;
			}
			bind_ports[n_bind++] = (unsigned)p;
		}
		else { fprintf(stderr, "sandbox-helper: bad argument: %s\n", argv[i]); return 2; }
	}
	/* A connect / bind hole only makes sense when TCP is otherwise denied. */
	if ((n_ports || n_bind) && !deny_tcp) {
		fprintf(stderr, "sandbox-helper: --allow-tcp-connect / --allow-tcp-bind need --deny-tcp\n");
		return 2;
	}
	if ((netns_proxy_sock || netns_inbound_sock) && !netns) {
		fprintf(stderr, "sandbox-helper: --netns-proxy / --netns-inbound need --netns\n");
		return 2;
	}
	if (private_proc && !pidns) {
		fprintf(stderr, "sandbox-helper: --private-proc needs --pidns\n");
		return 2;
	}
	char **cmd = NULL;
	if (!try_write) {
		if (i >= argc) { fprintf(stderr, "sandbox-helper: no command after --\n"); return 2; }
		cmd = &argv[i];
	}

	/* Authoritative ABI probe: the real answer to "can this kernel cage us?". */
	int abi = ll_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
	if (abi < 1) {
		fprintf(stderr, "sandbox-helper: Landlock unavailable on this kernel (abi=%d, %s)\n",
				abi, strerror(errno));
		return 3; /* the caller fails closed (see EXIT CODES) */
	}

	/* The namespaces + forwarder come BEFORE the cage: the uid_map write, the /proc mount and
	 * the forwarder's unix connect must not be subject to it. */
	int status_fd = -1;
	if (netns || pidns) {
		int flags = (netns ? CLONE_NEWNET : 0) | (pidns ? CLONE_NEWPID : 0) |
					(private_proc ? CLONE_NEWNS : 0);
		if (enter_namespaces(flags)) {
			fprintf(stderr, "sandbox-helper: cannot create the %s namespace: %s\n",
					pidns ? "PID" : "network", strerror(errno));
			return pidns ? 7 : 6;
		}
	}
	if (pidns) {
		/* status[]: the program's wait status, init -> waiter. alive[]: the waiter's end closes
		 * when it dies, so an init forked just before that death sees it (PDEATHSIG is armed
		 * only after the fork). */
		int status[2], alive[2];
		if (pipe2(status, O_CLOEXEC) || pipe2(alive, O_CLOEXEC)) {
			fprintf(stderr, "sandbox-helper: pipe failed: %s\n", strerror(errno));
			return 7;
		}
		pid_t init = fork();
		if (init < 0) {
			fprintf(stderr, "sandbox-helper: cannot start the PID namespace: %s\n", strerror(errno));
			return 7;
		}
		if (init > 0) {
			close(status[1]);
			close(alive[0]);
			fcntl(status[0], F_SETFL, O_NONBLOCK);
			wait_for_init(init, status[0]);
		}
		close(status[0]);
		close(alive[1]);
		prctl(PR_SET_PDEATHSIG, SIGKILL);
		struct pollfd w = { .fd = alive[0], .events = POLLIN };
		if (poll(&w, 1, 0) > 0) _exit(7); /* the waiter already exited */
		close(alive[0]);
		status_fd = status[1];
		if (private_proc && mount_private_proc()) {
			fprintf(stderr, "sandbox-helper: cannot mount a private /proc: %s\n", strerror(errno));
			return 7;
		}
	}
	if (netns && start_forwarder(netns_proxy_port, netns_proxy_sock, netns_inbound_sock)) return 6;

	struct kit_ruleset_attr attr = {0};
	attr.handled_access_fs =
		ACCESS_READ | ACCESS_WRITE | LANDLOCK_ACCESS_FS_REFER |
		LANDLOCK_ACCESS_FS_TRUNCATE | LANDLOCK_ACCESS_FS_IOCTL_DEV |
		LANDLOCK_ACCESS_FS_RESOLVE_UNIX;
	attr.scoped = LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET;
	if (deny_tcp)
		attr.handled_access_net = LANDLOCK_ACCESS_NET_BIND_TCP | LANDLOCK_ACCESS_NET_CONNECT_TCP;

	/* Drop access-right bits the running kernel's ABI does not know, else
	 * landlock_create_ruleset() returns EINVAL. (Canonical Landlock masking.) */
	switch (abi) {
	case 1:
		attr.handled_access_fs &= ~LANDLOCK_ACCESS_FS_REFER;
		__attribute__((fallthrough));
	case 2:
		attr.handled_access_fs &= ~LANDLOCK_ACCESS_FS_TRUNCATE;
		__attribute__((fallthrough));
	case 3:
		attr.handled_access_net &= ~(LANDLOCK_ACCESS_NET_BIND_TCP | LANDLOCK_ACCESS_NET_CONNECT_TCP);
		__attribute__((fallthrough));
	case 4:
		attr.handled_access_fs &= ~LANDLOCK_ACCESS_FS_IOCTL_DEV;
		__attribute__((fallthrough));
	case 5:
		attr.scoped &= ~LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET;
		__attribute__((fallthrough));
	case 6:
	case 7:
	case 8:
		attr.handled_access_fs &= ~LANDLOCK_ACCESS_FS_RESOLVE_UNIX;
		__attribute__((fallthrough));
	default:
		break;
	}

	int ruleset_fd = ll_create_ruleset(&attr, sizeof(attr), 0);
	if (ruleset_fd < 0) {
		fprintf(stderr, "sandbox-helper: create ruleset failed: %s\n", strerror(errno));
		return 4;
	}

	for (int k = 0; k < n_ro; k++)
		if (add_path(ruleset_fd, ro[k], ACCESS_READ, attr.handled_access_fs)) return 4;
	for (int k = 0; k < n_rw; k++)
		if (add_path(ruleset_fd, rw[k], ACCESS_READ | ACCESS_WRITE, attr.handled_access_fs)) return 4;
	/* The unix-socket holes (the core's own sockets). Only when the kernel handles the
	 * right (ABI >= 9); below that a rule with no handled bit would EINVAL, and there is
	 * nothing to restrict anyway (the caller reports that residual). */
	if (attr.handled_access_fs & LANDLOCK_ACCESS_FS_RESOLVE_UNIX)
		for (int k = 0; k < n_unix; k++)
			if (add_path(ruleset_fd, unix_dirs[k], LANDLOCK_ACCESS_FS_RESOLVE_UNIX, attr.handled_access_fs)) return 4;

	/* Punch the connect-allow holes (the egress broker's port). Only when the kernel
	 * actually handles TCP connect (ABI >= 4 AND --deny-tcp): otherwise the net bits
	 * were masked off above and a net-port rule would EINVAL. On an ABI < 4 kernel we
	 * cannot restrict TCP at all, so there is no hole to punch and nothing to allow -
	 * the core never relies on --deny-tcp there (it picks another network mode, see
	 * src/sandbox.ts resolveRunNetMode). */
	if (attr.handled_access_net & LANDLOCK_ACCESS_NET_CONNECT_TCP) {
		for (int k = 0; k < n_ports; k++) {
			struct kit_net_port_attr np = {
				.allowed_access = LANDLOCK_ACCESS_NET_CONNECT_TCP,
				.port = allow_ports[k],
			};
			if (ll_add_rule(ruleset_fd, KIT_RULE_NET_PORT, &np, 0)) {
				fprintf(stderr, "sandbox-helper: allow tcp connect port %u failed: %s\n",
						allow_ports[k], strerror(errno));
				return 4;
			}
		}
	}
	if (attr.handled_access_net & LANDLOCK_ACCESS_NET_BIND_TCP) {
		for (int k = 0; k < n_bind; k++) {
			struct kit_net_port_attr np = {
				.allowed_access = LANDLOCK_ACCESS_NET_BIND_TCP,
				.port = bind_ports[k],
			};
			if (ll_add_rule(ruleset_fd, KIT_RULE_NET_PORT, &np, 0)) {
				fprintf(stderr, "sandbox-helper: allow tcp bind port %u failed: %s\n",
						bind_ports[k], strerror(errno));
				return 4;
			}
		}
	}

	/* NO_NEW_PRIVS is mandatory before restrict_self, and it also stops the
	 * confined tree from ever gaining privileges via setuid binaries. */
	if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) {
		fprintf(stderr, "sandbox-helper: prctl(NO_NEW_PRIVS) failed: %s\n", strerror(errno));
		return 4;
	}
	if (ll_restrict_self(ruleset_fd, 0)) {
		fprintf(stderr, "sandbox-helper: restrict_self failed: %s\n", strerror(errno));
		return 4;
	}
	close(ruleset_fd);

	/* Built-in self-test: with the cage now applied, try to write PATH and report
	 * whether the kernel allowed it. This PROVES the cage (a write outside the scope
	 * must be DENIED). Self-contained - no external binary. */
	if (try_write) {
		int fd = open(try_write, O_WRONLY | O_CREAT | O_APPEND, 0644);
		if (fd < 0) {
			printf("DENIED %s: %s\n", try_write, strerror(errno));
			return 5;
		}
		static const char msg[] = "tweakable sandbox self-test\n";
		ssize_t n = write(fd, msg, sizeof(msg) - 1);
		close(fd);
		if (n < 0) {
			printf("DENIED %s: %s\n", try_write, strerror(errno));
			return 5;
		}
		printf("ALLOWED %s\n", try_write);
		return 0;
	}

	if (pidns) run_init(cmd, status_fd);
	execvp(cmd[0], cmd);
	fprintf(stderr, "sandbox-helper: cannot exec %s: %s\n", cmd[0], strerror(errno));
	return 127;
}
