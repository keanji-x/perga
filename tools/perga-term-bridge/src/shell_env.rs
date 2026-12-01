use crate::child_environment;
use anyhow::{Context, Result, anyhow, ensure};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use rustix::process::{Pid, Signal, geteuid, kill_process_group};
use std::collections::BTreeMap;
use std::fs::Permissions;
use std::io::{self, Read, Write};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::{oneshot, watch};
use tokio::time::{sleep, timeout};

const SHELL_TIMEOUT: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(10);
const TERMINAL_QUIET: Duration = Duration::from_millis(75);
const MAX_ENVIRONMENT_BYTES: usize = 1024 * 1024;
const PTY_VARIABLES: &[&str] = &["_", "SHLVL", "TTY", "GPG_TTY", "SSH_TTY"];

type Environment = BTreeMap<String, String>;

#[tokio::main(flavor = "current_thread")]
pub async fn run() -> Result<()> {
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    let mut hangup = signal(SignalKind::hangup())?;
    let env = tokio::select! {
        biased;
        _ = interrupt.recv() => return Err(anyhow!("shell environment capture interrupted")),
        _ = terminate.recv() => return Err(anyhow!("shell environment capture interrupted")),
        _ = hangup.recv() => return Err(anyhow!("shell environment capture interrupted")),
        result = timeout(SHELL_TIMEOUT, capture()) => result.context("shell environment capture timed out")??,
    };
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &serde_json::json!({ "env": env }))?;
    stdout.write_all(b"\n")?;
    Ok(())
}

fn trusted_temp_parent() -> Result<PathBuf> {
    let parent = std::env::temp_dir().canonicalize()?;
    // Directory modes constrain path replacement. Socket credentials verify
    // the peer even when a user namespace cannot map the directory owners.
    let ancestors: Vec<_> = parent.ancestors().collect();
    for path in ancestors.into_iter().rev() {
        let metadata = path.symlink_metadata()?;
        let mode = metadata.mode();
        ensure!(
            metadata.is_dir() && (mode & 0o022 == 0 || mode & 0o1000 != 0),
            "untrusted shell capture directory"
        );
    }
    Ok(parent)
}

async fn capture() -> Result<Environment> {
    let worktree = std::env::current_dir()?;
    let private_dir = tempfile::Builder::new()
        .prefix("perga-shell-")
        .permissions(Permissions::from_mode(0o700))
        .tempdir_in(trusted_temp_parent()?)?;
    let socket_path = private_dir.path().join("env");
    let socket = UnixListener::bind(&socket_path)?;

    let report_command = format!(
        " exec {} shell-env-report {}\n",
        shell_path(&std::env::current_exe()?)?,
        shell_path(&socket_path)?,
    );
    let mut shell = CommandBuilder::new_default_prog();
    if !shell
        .get_env("SHELL")
        .is_some_and(|shell| Path::new(shell).is_absolute())
    {
        shell.env_remove("SHELL");
    }
    let shell = shell.get_shell();
    let mut command = CommandBuilder::new(&shell);
    child_environment::apply(&mut command);
    if command.get_env("TERM").is_none() {
        command.env("TERM", "xterm-256color");
    }
    command.cwd(&worktree);
    command.arg("-i");
    // Linux Bash reads .bashrc on its ordinary non-login terminal startup.
    if !(cfg!(target_os = "linux")
        && Path::new(&shell)
            .file_name()
            .is_some_and(|name| name == "bash"))
    {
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
        let reader = self.master.try_clone_reader()?;
        let writer = Arc::new(Mutex::new(self.master.take_writer()?));
        let (activity, mut output) = watch::channel(());
        let reply_writer = Arc::clone(&writer);
        thread::Builder::new().spawn(move || terminal_replies(reader, reply_writer, activity))?;

        // Give startup queries a chance to complete before queuing the report
        // command. The login shell evaluates it through its normal prompt loop.
        while matches!(timeout(TERMINAL_QUIET, output.changed()).await, Ok(Ok(()))) {}
        // Keep PTY writes off the async thread so a full input buffer cannot
        // prevent the capture deadline or signal handlers from running.
        let (sent, written) = oneshot::channel();
        let command = command.as_bytes().to_vec();
        thread::Builder::new().spawn(move || {
            let _ = sent.send(writer.lock().unwrap().write_all(&command));
        })?;
        if let Err(err) = written.await? {
            // The PTY slave can close before the child's exit is observable.
            for attempt in 0..=2 {
                if attempt > 0 {
                    sleep(POLL_INTERVAL).await;
                }
                ensure!(
                    self.child.try_wait()?.is_none(),
                    "shell exited without reporting its environment"
                );
            }
            return Err(err.into());
        }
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

fn terminal_replies(
    mut reader: impl Read,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    activity: watch::Sender<()>,
) -> io::Result<()> {
    const QUERIES: &[(&[u8], &[u8])] = &[
        (b"\x1b[6n", b"\x1b[1;1R"),
        (b"\x1b[c", b"\x1b[?1;2c"),
        (b"\x1b[0c", b"\x1b[?1;2c"),
        (b"\x1b[>q", b"\x1bP>|xterm(390)\x1b\\"),
    ];

    let mut buffer = [0; 4096];
    let mut query = Vec::with_capacity(4);
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            return Ok(());
        }
        for &byte in &buffer[..count] {
            if byte == 0x1b {
                query.clear();
            } else if query.is_empty() {
                continue;
            }
            query.push(byte);
            if let Some((_, reply)) = QUERIES.iter().find(|(request, _)| *request == query) {
                writer.lock().unwrap().write_all(reply)?;
                query.clear();
            } else if !QUERIES
                .iter()
                .any(|(request, _)| request.starts_with(&query))
            {
                query.clear();
            }
        }
        activity.send_replace(());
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

#[tokio::main(flavor = "current_thread")]
pub async fn report(socket: &Path) -> Result<()> {
    let mut stream = UnixStream::connect(socket).await?;
    verify_peer(&stream)?;
    let mut payload = std::env::current_dir()?.into_os_string().into_vec();
    payload.push(0);
    for (name, value) in child_environment::capture() {
        if name
            .to_str()
            .is_some_and(|name| PTY_VARIABLES.contains(&name))
        {
            continue;
        }
        payload.extend_from_slice(name.as_bytes());
        payload.push(b'=');
        payload.extend_from_slice(value.as_bytes());
        payload.push(0);
    }
    ensure!(
        payload.len() <= MAX_ENVIRONMENT_BYTES,
        "shell environment is too large"
    );
    stream
        .write_all(&(payload.len() as u32).to_be_bytes())
        .await?;
    stream.write_all(&payload).await?;
    // Keep the peer connected until the receiver has checked its credentials
    // and consumed or rejected the length-prefixed report.
    let _ = stream.read(&mut [0; 1]).await;
    Ok(())
}

fn verify_peer(stream: &UnixStream) -> Result<()> {
    ensure!(
        stream.peer_cred()?.uid() == geteuid().as_raw(),
        "shell capture socket peer has an unexpected UID"
    );
    Ok(())
}

async fn receive(stream: &mut UnixStream, worktree: &Path) -> Result<Environment> {
    verify_peer(stream)?;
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
        let name =
            std::str::from_utf8(&entry[..separator]).context("non-UTF-8 shell environment name")?;
        let value = std::str::from_utf8(&entry[separator + 1..])
            .context("non-UTF-8 shell environment value")?;
        env.insert(name.to_owned(), value.to_owned());
    }
    Ok(env)
}
