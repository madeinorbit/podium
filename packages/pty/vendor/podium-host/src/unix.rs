//! POSIX launcher; unchanged fork/PTY and socket ownership semantics.
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileTypeExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process;

use args::{Command, CreateOpts};
use host::{Child, ChildIo, Host};
use ring::Ring;

use crate::{HOST_FEATURES, VERSION, args, die_raw, host, ring, sys, usage};
macro_rules! die {
    ($($t:tt)*) => { crate::die(format_args!($($t)*)) };
}

#[cfg(target_os = "linux")]
const SUN_PATH_LEN: usize = 108;
#[cfg(target_os = "macos")]
const SUN_PATH_LEN: usize = 104;

fn bind_socket(path: &Path) -> UnixListener {
    let shown = path.as_os_str().as_bytes();
    let err = |e: &io::Error| sys::strerror(e).into_bytes();
    let len = path.as_os_str().len();
    if len >= SUN_PATH_LEN {
        die!(
            "socket path is too long: {len} bytes, the limit is {}",
            SUN_PATH_LEN - 1
        );
    }
    match fs::symlink_metadata(path) {
        Ok(st) => {
            if !st.file_type().is_socket() {
                die_raw(&[shown, b" exists and is not a socket"]);
            }
            match sys::probe_socket(path) {
                sys::Probe::Listening => {
                    let msg = [b"podium-host: already running at ", shown, b"\n"].concat();
                    let _ = io::stderr().write_all(&msg);
                    std::process::exit(3);
                }
                sys::Probe::Stale => {}
                sys::Probe::Failed(e) => {
                    die_raw(&[shown, b": cannot probe the existing socket: ", &err(&e)])
                }
            }
            if let Err(e) = fs::remove_file(path)
                && e.kind() != io::ErrorKind::NotFound
            {
                die_raw(&[b"unlink ", shown, b": ", &err(&e)]);
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => die_raw(&[shown, b": ", &err(&e)]),
    }
    let old = rustix::process::umask(rustix::fs::Mode::from_raw_mode(0o077));
    let bound = UnixListener::bind(path);
    rustix::process::umask(old);
    let listener = bound.unwrap_or_else(|e| die_raw(&[b"bind ", shown, b": ", &err(&e)]));
    if let Err(e) = fs::set_permissions(path, fs::Permissions::from_mode(0o600)) {
        die_raw(&[b"chmod ", shown, b": ", &err(&e)]);
    }
    if let Err(e) = listener.set_nonblocking(true) {
        die_raw(&[shown, b": ", &err(&e)]);
    }
    listener
}

/// The most `--pipe-env` takes on stdin: well under any pipe buffer, so the
/// write into the child's pipe can never block.
const PIPE_ENV_MAX: usize = 16 * 1024;

/// The lowest descriptor the child's pipe takes: above the ones a shell
/// script names (0-9).
const PIPE_ENV_MIN_FD: rustix::fd::RawFd = 10;

/// What `--pipe-env` hands the child (POD-7378): the variable, and the bytes
/// read from stdin. Wiped when dropped.
struct PipeEnv {
    variable: Vec<u8>,
    contents: Vec<u8>,
}

impl PipeEnv {
    /// Read stdin to its end. Refuse nothing, or only whitespace: a program
    /// handed an empty credential may fall back to a login of its own (Claude
    /// Code reads an empty token as no token), so the start fails instead.
    fn from_stdin(variable: &[u8]) -> PipeEnv {
        let shown = String::from_utf8_lossy(variable).into_owned();
        // One allocation that never grows, so no copy is left behind unwiped.
        let mut contents = Vec::with_capacity(PIPE_ENV_MAX + 1);
        if let Err(e) = io::stdin()
            .lock()
            .take(PIPE_ENV_MAX as u64 + 1)
            .read_to_end(&mut contents)
        {
            die!("--pipe-env {shown}: reading stdin: {}", sys::strerror(&e));
        }
        let pipe = PipeEnv {
            variable: variable.to_vec(),
            contents,
        };
        if pipe.contents.len() > PIPE_ENV_MAX {
            die!("--pipe-env {shown}: more than {PIPE_ENV_MAX} bytes on stdin");
        }
        if pipe.contents.iter().all(u8::is_ascii_whitespace) {
            die!("--pipe-env {shown}: nothing on stdin to hand the child, so it was not started");
        }
        pipe
    }

    /// A new pipe holding the contents, its writer already closed, for `cmd`
    /// to inherit: VARIABLE names its descriptor in the child's environment.
    /// Returns the read end, which the host closes once the child has it.
    fn attach(self, cmd: &mut process::Command) -> io::Result<OwnedFd> {
        use std::os::fd::AsRawFd;
        use std::os::unix::process::CommandExt;
        let (r, mut w) = io::pipe()?; // CLOEXEC both ends
        w.write_all(&self.contents)?;
        drop(w); // the child reads to the end of the stream
        // At 10 or above: a shell script the child runs names 0-9 itself
        // (Podium's turn wrapper does `exec 4>&1`), and would overwrite a
        // pipe it never knew was there.
        let r = rustix::io::fcntl_dupfd_cloexec(OwnedFd::from(r), PIPE_ENV_MIN_FD)?;
        let fd = r.as_raw_fd();
        cmd.env(OsStr::from_bytes(&self.variable), fd.to_string());
        // SAFETY: runs between fork and exec; fcntl(F_SETFD) is
        // async-signal-safe and allocates nothing. The descriptor is open in
        // the host until after spawn, so no other file can take its number.
        unsafe {
            cmd.pre_exec(move || {
                // SAFETY: F_SETFD on an integer fd touches no memory.
                if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        Ok(r)
    }
}

impl Drop for PipeEnv {
    fn drop(&mut self) {
        for b in self.contents.iter_mut() {
            // SAFETY: a valid, aligned &mut u8. Volatile, so the wipe of a
            // buffer about to be freed is not optimized away.
            unsafe { std::ptr::write_volatile(b, 0) };
        }
    }
}

/// Spawn the child on a pty or on pipes. std's Command does the fork and exec
/// and reports an exec (or chdir) failure as an error from `spawn`, so
/// `create` fails instead of hosting a dead child.
/// Returns the child and the read end of the signal pipe: the handlers are
/// installed after the pty is set up (POSIX leaves grantpt unspecified once
/// SIGCHLD is caught) and before the child can exit.
fn spawn_child(opts: &CreateOpts, cwd: OwnedFd, pipe: Option<PipeEnv>) -> (Child, File) {
    let [program, args @ ..] = opts.command.as_slice() else {
        unreachable!("args::parse requires a command")
    };
    let mut cmd = process::Command::new(OsStr::from_bytes(program.as_bytes()));
    cmd.args(args.iter().map(|a| OsStr::from_bytes(a.as_bytes())));
    let ws = sys::Winsize {
        ws_col: opts.cols,
        ws_row: opts.rows,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let fail = |what: &str, e: io::Error| -> ! { die!("{what}: {}", sys::strerror(&e)) };

    let io = if opts.no_pty {
        // stdin from a pipe; stdout AND stderr into one pipe, merged in the ring.
        let (in_r, in_w) = io::pipe().unwrap_or_else(|e| fail("pipe", e));
        let (out_r, out_w) = io::pipe().unwrap_or_else(|e| fail("pipe", e));
        let out_w2 = out_w.try_clone().unwrap_or_else(|e| fail("dup", e));
        cmd.stdin(in_r).stdout(out_w).stderr(out_w2);
        ChildIo {
            output: File::from(OwnedFd::from(out_r)),
            input: Some(File::from(OwnedFd::from(in_w))),
        }
    } else {
        let (master, slave) = sys::openpty(ws).unwrap_or_else(|e| fail("openpty", e));
        let dup = || slave.try_clone().unwrap_or_else(|e| fail("dup", e));
        cmd.stdin(dup()).stdout(dup()).stderr(slave);
        ChildIo {
            output: File::from(master),
            input: None,
        }
    };
    // A session (and so a process group) of its own, so SIGNAL and KILL
    // reach the whole group.
    sys::prepare_child(&mut cmd, cwd, !opts.no_pty);
    // After prepare_child, so its closure has run when this one clears the
    // pipe's close-on-exec flag.
    let pipe_read = pipe.map(|p| p.attach(&mut cmd).unwrap_or_else(|e| fail("pipe", e)));
    let sig_fd = sys::install_signals().unwrap_or_else(|e| fail("signals", e));
    #[expect(
        clippy::zombie_processes,
        reason = "the host loop reaps it with waitpid(-1), as host.c does"
    )]
    let child = cmd.spawn().unwrap_or_else(|e| {
        die_raw(&[
            b"cannot run ",
            program.as_bytes(),
            b": ",
            sys::strerror(&e).as_bytes(),
        ])
    });
    drop(cmd); // closes the parent's copies of the child's ends
    drop(pipe_read); // only the child holds the pipe now
    let pid = sys::child_pid(&child);
    for f in [Some(&io.output), io.input.as_ref()].into_iter().flatten() {
        sys::set_nonblock(f).unwrap_or_else(|e| fail("nonblock", e));
    }
    let child = Child {
        pid,
        io,
        has_pty: !opts.no_pty,
        ws,
    };
    (child, sig_fd)
}

/// Double-fork into the background; the original process waits for the
/// daemonized host to report "started" (or an error) and exits accordingly.
fn daemonize_then_run(
    opts: CreateOpts,
    listener: UnixListener,
    cwd: OwnedFd,
    ring: Ring,
    pipe: Option<PipeEnv>,
) -> ! {
    // Identify the socket we bound, and name it absolutely: the host chdirs to
    // "/" and must not unlink someone else's socket at exit (POD-4842 C-4, C-6).
    let sock_id = sys::socket_id(Path::new(&opts.socket));
    let sock_path =
        std::path::absolute(&opts.socket).unwrap_or_else(|_| PathBuf::from(&opts.socket));
    // CLOEXEC on both ends: the child must not inherit the report pipe, or the
    // original process would wait for EOF until the whole session ended.
    let (report_r, report_w) = io::pipe().unwrap_or_else(|e| die!("pipe: {}", sys::strerror(&e)));
    match sys::fork().unwrap_or_else(|e| die!("fork: {}", sys::strerror(&e))) {
        sys::Forked::Parent(p1) => {
            drop(report_w);
            let mut msg = Vec::with_capacity(4096);
            let _ = (&report_r).take(4095).read_to_end(&mut msg);
            sys::wait_for(p1);
            if msg.starts_with(b"OK\n") {
                process::exit(0);
            }
            let mut err = io::stderr();
            let _ = if msg.is_empty() {
                err.write_all(b"podium-host: the host exited before reporting\n")
            } else {
                err.write_all(&msg)
            };
            sys::remove_own_socket(&sock_path, sock_id);
            process::exit(1);
        }
        sys::Forked::Child => {}
    }
    // First child: a new session, then fork again so the host is not its
    // leader and can never acquire a controlling terminal. Nothing is buffered
    // in this process, so exit() here flushes nothing twice.
    if rustix::process::setsid().is_err() {
        process::exit(1);
    }
    match sys::fork() {
        Ok(sys::Forked::Child) => {}
        Ok(sys::Forked::Parent(_)) => process::exit(0),
        Err(_) => process::exit(1),
    }
    // The host. stdin/stdout go to /dev/null now; stderr keeps going to the
    // report pipe until we are up, then to /dev/null too.
    drop(report_r);
    // From here every failure reaches the original process through the
    // report pipe on stderr, and it exits 1 with that message.
    if rustix::stdio::dup2_stderr(&report_w).is_err() {
        process::exit(1);
    }
    let devnull = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/null")
        .unwrap_or_else(|e| die!("/dev/null: {}", sys::strerror(&e)));
    if let Err(e) = rustix::stdio::dup2_stdin(&devnull).and(rustix::stdio::dup2_stdout(&devnull)) {
        die!("/dev/null: {}", sys::strerror(&e.into()));
    }
    let (child, sig_fd) = spawn_child(&opts, cwd, pipe); // dies (to the report pipe) on failure
    let _ = std::env::set_current_dir("/");
    let _ = (&report_w).write_all(b"OK\n");
    let _ = rustix::stdio::dup2_stderr(&devnull);
    drop((devnull, report_w));
    #[cfg_attr(not(feature = "screen"), allow(unused_mut))]
    let mut host = Host::new(
        sock_path,
        sock_id,
        listener,
        sig_fd,
        child,
        ring,
        opts.linger_secs,
    );
    // Only a pty is a terminal: a --no-pty child's output is not a screen.
    #[cfg(feature = "screen")]
    if !opts.no_pty {
        host.keep_screen(opts.screen_scrollback, opts.agent_status);
    }
    host.run()
}

pub fn run() {
    let argv: Vec<Vec<u8>> = std::env::args_os().map(|a| a.as_bytes().to_vec()).collect();
    match args::parse(&argv) {
        Ok(Command::Version) => {
            let _ = writeln!(
                io::stdout(),
                "podium-host {VERSION} features={HOST_FEATURES}"
            );
        }
        Ok(Command::Create(opts)) => {
            // Before the host opens anything of its own: nothing this process
            // inherited may reach the child (POD-4842 C-7).
            sys::cloexec_inherited_fds();
            let cwd_path = OsStr::from_bytes(opts.cwd.as_deref().unwrap_or(b"."));
            // Opened now and KEPT: the child fchdirs to this fd, so the
            // directory checked here is the one it starts in, whatever happens
            // to the path meanwhile (as host.c; POD-4843 RS-3).
            let cwd = fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY)
                .open(cwd_path)
                .unwrap_or_else(|e| {
                    die_raw(&[
                        b"cwd ",
                        cwd_path.as_bytes(),
                        b": ",
                        sys::strerror(&e).as_bytes(),
                    ])
                });
            // Read to its end before anything is bound or forked: whoever
            // started the host has written the bytes and closed its end.
            let pipe = opts.pipe_env.as_deref().map(PipeEnv::from_stdin);
            // Allocated before `create` reports success, as host.c does.
            let ring = Ring::new(opts.ring_bytes);
            let listener = bind_socket(Path::new(&opts.socket));
            daemonize_then_run(opts, listener, cwd.into(), ring, pipe)
        }
        Err(args::ArgError::Usage) => usage(),
        Err(args::ArgError::Die(msg)) => die_raw(&[&msg]),
    }
}
