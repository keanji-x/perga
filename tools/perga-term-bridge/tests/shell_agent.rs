#![cfg(unix)]
#![forbid(unsafe_code)]

use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

const BRIDGE: &str = env!("CARGO_BIN_EXE_perga-term-bridge");
const TEST_PATH: &str = "/usr/bin:/bin";

fn launch(home: &Path, worktree: &Path) -> Command {
    let mut command = Command::new(BRIDGE);
    command
        .current_dir(worktree)
        .env_clear()
        .env("HOME", home)
        .env("SHELL", "/bin/bash")
        .env("PATH", TEST_PATH)
        .env("TERM", "xterm-256color")
        .env("TMPDIR", std::env::temp_dir())
        .env("TEST_UNSET", "old")
        .env("PERGA_DB_PATH", "host-only")
        .arg("shell-env");
    command
}

fn startup(home: &Path, text: &str) {
    let rc = if cfg!(target_os = "linux") {
        ".bashrc"
    } else {
        ".bash_profile"
    };
    fs::write(home.join(rc), text).unwrap();
}

fn environment(output: Output) -> Value {
    assert!(output.status.success(), "{output:?}");
    assert!(output.stderr.is_empty(), "{output:?}");
    serde_json::from_slice::<Value>(&output.stdout).unwrap()["env"].clone()
}

fn failure(output: Output, diagnostic: &str) {
    assert!(!output.status.success(), "{output:?}");
    assert!(output.stdout.is_empty(), "{output:?}");
    assert!(
        String::from_utf8_lossy(&output.stderr).contains(diagnostic),
        "{output:?}"
    );
}

#[test]
fn bash_startup_and_first_prompt_report_environment_as_clean_json() {
    let fixture = tempfile::tempdir().unwrap();
    let worktree = fixture.path().join("workspace 'quoted'");
    fs::create_dir(&worktree).unwrap();
    fs::write(worktree.join("workspace-env"), "project").unwrap();
    startup(
        fixture.path(),
        r#"
printf 'startup text on the terminal\n'
perga_fixture_unavailable_tool
[ -z "${PERGA_DB_PATH+x}" ] || exit 2
export TEST_STARTUP="initialized"
export TEST_MULTILINE=$'hello\nworld=42'
export PERGA_DB_PATH="pretend-host-setting" DOTNET_ENVIRONMENT="pretend-host-setting"
export TTY="$(tty)" GPG_TTY="$TTY" SSH_TTY="$TTY"
unset TEST_UNSET
PROMPT_COMMAND='export TEST_WORKSPACE="$(cat workspace-env)"'
"#,
    );

    let env = environment(launch(fixture.path(), &worktree).output().unwrap());
    assert_eq!(env["TEST_STARTUP"], "initialized");
    assert_eq!(env["TEST_WORKSPACE"], "project");
    assert_eq!(env["TEST_MULTILINE"], "hello\nworld=42");
    for key in [
        "PERGA_DB_PATH",
        "DOTNET_ENVIRONMENT",
        "TEST_UNSET",
        "_",
        "SHLVL",
        "TTY",
        "GPG_TTY",
        "SSH_TTY",
    ] {
        assert!(env.get(key).is_none(), "{key}");
    }
}

fn find_tool(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|path| path.join(name))
        .find(|path| path.is_file())
}

#[test]
fn zsh_direnv_and_first_prompt_match_an_ordinary_terminal() {
    let (Some(zsh), Some(direnv)) = (find_tool("zsh"), find_tool("direnv")) else {
        eprintln!("zsh and direnv are required for terminal parity");
        return;
    };
    let fixture = tempfile::tempdir().unwrap();
    let home = fixture.path();
    let tools = home.join("bin");
    fs::create_dir(&tools).unwrap();
    std::os::unix::fs::symlink(direnv, tools.join("direnv")).unwrap();
    let path = format!("{}:{TEST_PATH}", tools.display());
    fs::write(home.join(".zprofile"), "export TEST_LOGIN=login\n").unwrap();
    fs::write(
        home.join(".zshrc"),
        r#"
PS1='__PERGA_READY__ '
eval "$(direnv hook zsh)"
_perga_test_precmd() { export TEST_HOOK="$(cat workspace-env)"; }
precmd_functions+=(_perga_test_precmd)
"#,
    )
    .unwrap();

    let worktree = home.join("worktree");
    let project_bin = worktree.join("project-bin");
    fs::create_dir_all(&project_bin).unwrap();
    fs::write(worktree.join("workspace-env"), "first-prompt").unwrap();
    fs::write(
        worktree.join(".envrc"),
        "export TEST_DIRENV=direnv\nPATH_add project-bin\n",
    )
    .unwrap();
    assert!(
        Command::new(tools.join("direnv"))
            .arg("allow")
            .current_dir(&worktree)
            .env_clear()
            .env("HOME", home)
            .env("PATH", &path)
            .status()
            .unwrap()
            .success()
    );

    let mut command = CommandBuilder::new(&zsh);
    command.env_clear();
    command.args(["-i", "-l"]);
    command.cwd(&worktree);
    for (key, value) in [
        ("HOME", home.as_os_str()),
        ("ZDOTDIR", home.as_os_str()),
        ("PATH", path.as_ref()),
        ("TERM", "xterm-256color".as_ref()),
    ] {
        command.env(key, value);
    }
    let pty = native_pty_system().openpty(PtySize::default()).unwrap();
    let mut shell = pty.slave.spawn_command(command).unwrap();
    drop(pty.slave);
    let mut terminal_input = pty.master.take_writer().unwrap();
    let mut terminal_output = pty.master.try_clone_reader().unwrap();
    let (ready, prompt) = mpsc::channel();
    thread::spawn(move || {
        let mut output = Vec::new();
        let mut chunk = [0; 1024];
        let mut initial = true;
        while let Ok(count @ 1..) = terminal_output.read(&mut chunk) {
            if initial {
                output.extend_from_slice(&chunk[..count]);
                if output
                    .windows(b"__PERGA_READY__ ".len())
                    .any(|bytes| bytes == b"__PERGA_READY__ ")
                {
                    let _ = ready.send(());
                    initial = false;
                }
            }
        }
    });
    if prompt.recv_timeout(Duration::from_secs(5)).is_err() {
        let _ = shell.kill();
        let _ = shell.wait();
        panic!("ordinary terminal did not reach its first prompt");
    }
    terminal_input.write_all(
        b"print -rl -- \"$TEST_LOGIN\" \"$TEST_DIRENV\" \"$TEST_HOOK\" \"$PATH\" > ordinary-env; exit\n"
    ).unwrap();
    assert!(shell.wait().unwrap().success());
    let ordinary = fs::read_to_string(worktree.join("ordinary-env")).unwrap();
    let env = environment(
        launch(home, &worktree)
            .env("SHELL", zsh)
            .env("ZDOTDIR", home)
            .env("PATH", &path)
            .output()
            .unwrap(),
    );
    assert_eq!(env["TEST_LOGIN"], "login");
    assert_eq!(env["TEST_DIRENV"], "direnv");
    assert_eq!(env["TEST_HOOK"], "first-prompt");
    assert_eq!(
        env["PATH"],
        format!("{}:{path}", project_bin.canonicalize().unwrap().display())
    );
    assert_eq!(
        ordinary.lines().map(|line| json!(line)).collect::<Vec<_>>(),
        ["TEST_LOGIN", "TEST_DIRENV", "TEST_HOOK", "PATH"].map(|key| env[key].clone())
    );
}

#[test]
fn answers_terminal_cursor_position_and_device_queries_during_startup() {
    let fixture = tempfile::tempdir().unwrap();
    startup(
        fixture.path(),
        r#"
saved_tty=$(stty -g)
stty -icanon -echo
printf '\033['
sleep 0.01
printf '6n'
IFS= read -rsn 6 -t 2 reply && [ "$reply" = $'\e[1;1R' ] || exit 81
printf '\033[c'
IFS= read -rsn 7 -t 2 reply && [ "$reply" = $'\e[?1;2c' ] || exit 82
printf '\033[0c'
IFS= read -rsn 7 -t 2 reply && [ "$reply" = $'\e[?1;2c' ] || exit 83
printf '\033[>q'
IFS= read -rsn 16 -t 2 reply && [ "$reply" = $'\eP>|xterm(390)\e\\' ] || exit 84
stty "$saved_tty"
export TEST_TERMINAL_QUERIES=answered
"#,
    );
    let env = environment(launch(fixture.path(), fixture.path()).output().unwrap());
    assert_eq!(env["TEST_TERMINAL_QUERIES"], "answered");
}

#[test]
fn failed_shell_reports_failure_without_exposing_terminal_output() {
    let fixture = tempfile::tempdir().unwrap();
    startup(
        fixture.path(),
        "printf 'private shell diagnostic\\n'; exit 23",
    );
    let output = launch(fixture.path(), fixture.path()).output().unwrap();
    assert!(!String::from_utf8_lossy(&output.stderr).contains("private shell diagnostic"));
    failure(output, "shell exited without reporting");
}

#[test]
fn environment_reported_outside_agent_worktree_is_rejected() {
    let fixture = tempfile::tempdir().unwrap();
    let worktree = fixture.path().join("project worktree");
    fs::create_dir(&worktree).unwrap();
    startup(
        fixture.path(),
        "PROMPT_COMMAND='cd ..; export TEST_WORKSPACE=wrong; touch shell-moved'",
    );
    failure(
        launch(fixture.path(), &worktree).output().unwrap(),
        "shell initialized outside the agent worktree",
    );
    assert!(fixture.path().join("shell-moved").is_file());
}

#[test]
fn environment_capture_requires_trusted_socket_directory_ancestors() {
    let fixture = tempfile::tempdir().unwrap();
    let temp = fixture.path().join("d");
    fs::create_dir(&temp).unwrap();
    startup(fixture.path(), "export TEST_WORKSPACE=initialized");
    fs::set_permissions(fixture.path(), fs::Permissions::from_mode(0o777)).unwrap();
    failure(
        launch(fixture.path(), fixture.path())
            .env("TMPDIR", &temp)
            .output()
            .unwrap(),
        "untrusted shell capture directory",
    );

    fs::set_permissions(fixture.path(), fs::Permissions::from_mode(0o1777)).unwrap();
    let env = environment(
        launch(fixture.path(), fixture.path())
            .env("TMPDIR", &temp)
            .output()
            .unwrap(),
    );
    assert_eq!(env["TEST_WORKSPACE"], "initialized");
}

#[test]
fn stalled_shell_returns_failure_within_a_deadline() {
    let fixture = tempfile::tempdir().unwrap();
    startup(fixture.path(), "sleep 60");
    let start = Instant::now();
    failure(
        launch(fixture.path(), fixture.path()).output().unwrap(),
        "shell environment capture timed out",
    );
    assert!((Duration::from_secs(5)..Duration::from_secs(10)).contains(&start.elapsed()));
}

#[test]
fn cancellation_removes_private_socket_and_stops_the_startup_job() {
    use rustix::process::{Pid, Signal, kill_process, test_kill_process};

    let fixture = tempfile::tempdir().unwrap();
    startup(
        fixture.path(),
        r#"/bin/sh -c 'trap "" HUP; echo $$ > job-pid; while :; do sleep 1; done'"#,
    );
    let pid_path = fixture.path().join("job-pid");
    let child = launch(fixture.path(), fixture.path())
        .env("TMPDIR", fixture.path())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    let job = loop {
        let pid = fs::read_to_string(&pid_path)
            .ok()
            .and_then(|text| text.trim().parse().ok())
            .and_then(Pid::from_raw);
        if let Some(pid) = pid {
            break pid;
        }
        assert!(Instant::now() < deadline, "shell startup did not run");
        thread::sleep(Duration::from_millis(10));
    };

    let private_directory = fs::read_dir(fixture.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.join("env").exists())
        .expect("private socket directory not found");
    let socket_directory_mode = fs::metadata(&private_directory)
        .unwrap()
        .permissions()
        .mode();
    kill_process(Pid::from_child(&child), Signal::TERM).unwrap();
    failure(child.wait_with_output().unwrap(), "capture interrupted");
    assert!(
        !private_directory.exists(),
        "capture transport survived cancellation"
    );

    let deadline = Instant::now() + Duration::from_millis(500);
    loop {
        let status = Command::new("/bin/ps")
            .args(["-o", "stat=", "-p", &job.as_raw_pid().to_string()])
            .output()
            .unwrap();
        if !status.status.success()
            || String::from_utf8_lossy(&status.stdout)
                .trim()
                .starts_with('Z')
        {
            break;
        }
        if Instant::now() > deadline {
            if test_kill_process(job).is_ok() {
                let _ = kill_process(job, Signal::KILL);
            }
            panic!("terminal startup job survived capture cancellation");
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(socket_directory_mode & 0o777, 0o700);
}
