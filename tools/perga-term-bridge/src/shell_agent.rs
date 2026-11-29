use crate::child_environment::is_host_reserved;
use anyhow::{Context, Result, ensure};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use rustix::fs::{FileType, fstat};
use rustix::process::{Pid, Signal, geteuid, kill_process_group};
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::Permissions;
use std::io::{self, Write};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::io::unix::AsyncFd;
use tokio::net::{UnixListener, UnixStream};
use tokio::signal::unix::{SignalKind, signal};
use tokio::time::{sleep, timeout};

const SHELL_TIMEOUT: Duration = Duration::from_secs(3);
const POLL_INTERVAL: Duration = Duration::from_millis(10);
const MAX_ENVIRONMENT_BYTES: usize = 1024 * 1024;

type Environment = HashMap<OsString, OsString>;

pub fn launch(preserve_env: Vec<OsString>, program: Vec<OsString>) -> Result<()> {
    let (executable, args) = program.split_first().context("missing agent program")?;
    let baseline = clean_environment();
    let preserve_env: HashSet<_> = preserve_env.into_iter().collect();
    let environment = match initialize(&baseline, &preserve_env) {
        Ok(ShellInitialization::Captured(mut captured)) => {
            captured.retain(|name, _| !reserved(name) && !preserve_env.contains(name));
            for name in &preserve_env {
                if let Some(value) = baseline.get(name) {
                    captured.insert(name.clone(), value.clone());
                }
            }
            captured
        }
        Ok(ShellInitialization::Interrupted(signal)) => std::process::exit(128 + signal),
        Ok(ShellInitialization::Unavailable) | Err(_) => baseline,
    };
    let error = Command::new(executable)
        .args(args)
        .env_clear()
        .envs(environment)
        .exec();
    Err(error).context("could not start agent program")
}

fn clean_environment() -> Environment {
    std::env::vars_os()
        .filter(|(name, _)| !reserved(name))
        .collect()
}

fn reserved(name: &OsStr) -> bool {
    name.to_str().is_some_and(is_host_reserved)
}

enum ShellInitialization {
    Captured(Environment),
    Unavailable,
    Interrupted(i32),
}

#[tokio::main(flavor = "current_thread")]
async fn initialize(
    baseline: &Environment,
    preserve_env: &HashSet<OsString>,
) -> Result<ShellInitialization> {
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    let mut hangup = signal(SignalKind::hangup())?;
    Ok(tokio::select! {
        biased;
        _ = interrupt.recv() => ShellInitialization::Interrupted(SignalKind::interrupt().as_raw_value()),
        _ = terminate.recv() => ShellInitialization::Interrupted(SignalKind::terminate().as_raw_value()),
        _ = hangup.recv() => ShellInitialization::Interrupted(SignalKind::hangup().as_raw_value()),
        _ = closed_input_pipe() => ShellInitialization::Interrupted(SignalKind::hangup().as_raw_value()),
        result = timeout(SHELL_TIMEOUT, capture(baseline, preserve_env)) => match result {
            Ok(Ok(environment)) => ShellInitialization::Captured(environment),
            Ok(Err(_)) | Err(_) => ShellInitialization::Unavailable,
        },
    })
}

async fn closed_input_pipe() {
    // This is the caller's RPC pipe, not the temporary terminal. The launcher
    // must never read from it: an open pipe can already contain the Agent's
    // first RPC request, and /dev/null is valid when there is no caller pipe.
    let input = io::stdin();
    let is_channel = fstat(&input).is_ok_and(|stat| {
        matches!(
            FileType::from_raw_mode(stat.st_mode),
            FileType::Fifo | FileType::Socket
        )
    });
    if is_channel {
        #[expect(
            deprecated,
            reason = "Stdin's descriptor stays valid throughout registration and the watcher does not read it"
        )]
        let registration = AsyncFd::with_interest(input, tokio::io::Interest::READABLE);
        if let Ok(input) = registration {
            while let Ok(mut event) = input.readable().await {
                // On macOS the read filter reports EV_EOF even with queued bytes.
                if event.ready().is_read_closed() {
                    return;
                }
                event.clear_ready();
            }
        }
    }
    std::future::pending().await
}

fn trusted_temp_parent() -> Result<PathBuf> {
    let parent = std::env::temp_dir().canonicalize()?;
    let owner = geteuid().as_raw();
    // Check from the root down. When each parent is trusted, another user
    // cannot rename its already-validated child to replace the socket path.
    let ancestors: Vec<_> = parent.ancestors().collect();
    for path in ancestors.into_iter().rev() {
        let metadata = path.symlink_metadata()?;
        let mode = metadata.mode();
        ensure!(
            metadata.is_dir()
                && (metadata.uid() == owner || metadata.uid() == 0)
                && (mode & 0o022 == 0 || mode & 0o1000 != 0),
            "untrusted shell capture directory"
        );
    }
    Ok(parent)
}

async fn capture(baseline: &Environment, preserve_env: &HashSet<OsString>) -> Result<Environment> {
    let worktree = std::env::current_dir()?;
    let private_dir = tempfile::Builder::new()
        .prefix("perga-shell-")
        .permissions(Permissions::from_mode(0o700))
        .tempdir_in(trusted_temp_parent()?)?;
    let socket_path = private_dir.path().join("env");
    let socket = UnixListener::bind(&socket_path)?;

    let report_command = format!(
        " exec {} shell-agent-env {}\n",
        shell_path(&std::env::current_exe()?)?,
        shell_path(&socket_path)?,
    );
    let mut shell = CommandBuilder::new_default_prog();
    if preserve_env.contains(OsStr::new("SHELL"))
        || !baseline
            .get(OsStr::new("SHELL"))
            .is_some_and(|shell| Path::new(shell).is_absolute())
    {
        shell.env_remove("SHELL");
    }
    // macOS terminals conventionally open login shells. Elsewhere, preserve
    // the usual non-login startup so interactive hooks such as .bashrc run.
    let mut command = CommandBuilder::new(shell.get_shell());
    command.env_clear();
    for (name, value) in baseline {
        if !preserve_env.contains(name) {
            command.env(name, value);
        }
    }
    if !baseline.contains_key(OsStr::new("TERM")) && !preserve_env.contains(OsStr::new("TERM")) {
        command.env("TERM", "xterm-256color");
    }
    command.cwd(&worktree);
    command.arg("-i");
    if cfg!(target_os = "macos") {
        command.arg("-l");
    }

    let pty = native_pty_system().openpty(PtySize::default())?;
    let child = pty.slave.spawn_command(command)?;
    drop(pty.slave);
    let mut terminal = ShellTerminal {
        child,
        master: pty.master,
    };
    terminal
        .run_reporter(&socket, &report_command, &worktree)
        .await
}

fn shell_path(path: &Path) -> Result<String> {
    let path = path.to_str().context("shell path is not Unicode")?;
    Ok(format!("'{}'", path.replace('\'', "'\\''")))
}

struct ShellTerminal {
    child: Box<dyn Child + Send + Sync>,
    master: Box<dyn MasterPty + Send>,
}

impl ShellTerminal {
    async fn run_reporter(
        &mut self,
        listener: &UnixListener,
        command: &str,
        worktree: &Path,
    ) -> Result<Environment> {
        let mut reader = self.master.try_clone_reader()?;
        // Startup can write arbitrary terminal output. Drain it on the private PTY;
        // only the separate socket ever carries the captured environment.
        thread::Builder::new().spawn(move || io::copy(&mut reader, &mut io::sink()))?;
        let mut writer = self.master.take_writer()?;
        // The shell processes queued input through its ordinary first prompt.
        writer.write_all(command.as_bytes())?;
        writer.flush()?;
        let mut exited = false;
        let (mut stream, _) = loop {
            tokio::select! {
                biased;
                result = listener.accept() => break result?,
                _ = sleep(POLL_INTERVAL) => {
                    ensure!(!exited, "shell exited without reporting its environment");
                    exited = self.child.try_wait()?.is_some();
                }
            }
        };
        receive(&mut stream, worktree).await
    }
}

impl Drop for ShellTerminal {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_some() {
            return;
        }
        // A prompt hook waiting on a foreground job can have a different
        // process group from the shell. Both belong to this temporary PTY.
        if let Some(group) = self.master.process_group_leader().and_then(Pid::from_raw) {
            let _ = kill_process_group(group, Signal::KILL);
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn report(socket: &Path) -> Result<()> {
    let mut payload = std::env::current_dir()?.into_os_string().into_vec();
    payload.push(0);
    for (name, value) in clean_environment() {
        payload.extend_from_slice(name.as_bytes());
        payload.push(b'=');
        payload.extend_from_slice(value.as_bytes());
        payload.push(0);
    }
    ensure!(
        payload.len() <= MAX_ENVIRONMENT_BYTES,
        "shell environment is too large"
    );
    let mut stream = std::os::unix::net::UnixStream::connect(socket)?;
    stream.write_all(&(payload.len() as u32).to_be_bytes())?;
    stream.write_all(&payload)?;
    Ok(())
}

async fn receive(stream: &mut UnixStream, worktree: &Path) -> Result<Environment> {
    let mut length = [0; 4];
    stream.read_exact(&mut length).await?;
    let length = u32::from_be_bytes(length) as usize;
    ensure!(
        length <= MAX_ENVIRONMENT_BYTES,
        "shell environment is too large"
    );
    let mut payload = vec![0; length];
    stream.read_exact(&mut payload).await?;
    let payload = payload
        .strip_suffix(&[0])
        .context("invalid shell environment")?;
    let mut entries = payload.split(|byte| *byte == 0);
    ensure!(
        entries.next() == Some(worktree.as_os_str().as_bytes()),
        "shell initialized outside the agent worktree"
    );
    let mut env = Environment::new();
    for entry in entries {
        let separator = entry
            .iter()
            .position(|byte| *byte == b'=')
            .context("invalid shell environment")?;
        ensure!(separator != 0, "invalid shell environment");
        env.insert(
            OsString::from_vec(entry[..separator].to_vec()),
            OsString::from_vec(entry[separator + 1..].to_vec()),
        );
    }
    Ok(env)
}
