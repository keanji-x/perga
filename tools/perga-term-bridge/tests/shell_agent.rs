#![cfg(unix)]
#![forbid(unsafe_code)]

use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const BRIDGE: &str = env!("CARGO_BIN_EXE_perga-term-bridge");

fn launch(home: &Path, worktree: &Path) -> Command {
    let mut command = Command::new(BRIDGE);
    command
        .current_dir(worktree)
        .env_clear()
        .env("HOME", home)
        .env("SHELL", "/bin/bash")
        .env("PATH", "/usr/bin:/bin")
        .env("TERM", "xterm-256color")
        .env("TMPDIR", std::env::temp_dir())
        .env("TEST_UNSET", "old")
        .env("TEST_PINNED", "configured")
        .env("PERGA_DB_PATH", "host-only")
        .args([
            "shell-agent",
            "--preserve-env",
            "TEST_PINNED",
            "--",
            "/bin/sh",
        ]);
    command
}

fn startup(home: &Path, text: &str) {
    fs::write(home.join(".bashrc"), text).unwrap();
    fs::write(home.join(".bash_profile"), text).unwrap();
}

#[test]
fn terminal_initialization_and_prompt_hooks_feed_agent_without_terminal_output() {
    let fixture = tempfile::tempdir().unwrap();
    let worktree = fixture.path().join("workspace 'quoted'");
    fs::create_dir(&worktree).unwrap();
    fs::write(worktree.join("workspace-env"), "project").unwrap();
    startup(
        fixture.path(),
        r#"
printf 'startup text on the terminal\n'
export TEST_STARTUP="initialized"
export TEST_SEEN_PINNED="${TEST_PINNED-absent}"
export TEST_PINNED="from-shell"
export PERGA_DB_PATH="pretend-host-setting"
unset TEST_UNSET
PROMPT_COMMAND='export TEST_WORKSPACE="$(cat workspace-env)"'
"#,
    );

    let mut child = launch(fixture.path(), &worktree)
        .args(["-c", r#"read -r request; printf '%s|%s|%s|%s|%s|%s|%s|%s\n' "$request" "$1" "$TEST_STARTUP" "$TEST_WORKSPACE" "${TEST_UNSET-absent}" "$TEST_SEEN_PINNED" "$TEST_PINNED" "${PERGA_DB_PATH-absent}"; pwd -P"#, "agent", "arg 'quoted'"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    writeln!(input, "protocol request").unwrap();
    let output = child.wait_with_output().unwrap();
    drop(input);
    assert!(output.status.success(), "{output:?}");
    assert!(output.stderr.is_empty(), "{output:?}");
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        format!(
            "protocol request|arg 'quoted'|initialized|project|absent|absent|configured|absent\n{}\n",
            worktree.canonicalize().unwrap().display()
        )
    );
}

#[test]
fn unavailable_terminal_environment_falls_back_without_restarting_the_agent() {
    let fixture = tempfile::tempdir().unwrap();
    startup(
        fixture.path(),
        "printf 'private shell diagnostic\n'; exit 23",
    );
    let output = launch(fixture.path(), fixture.path())
        .args(["-c", r#"echo "$TEST_PINNED" >> launches; exit 47"#])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(47), "{output:?}");
    assert!(output.stderr.is_empty(), "{output:?}");
    assert!(output.stdout.is_empty(), "{output:?}");
    assert_eq!(
        fs::read_to_string(fixture.path().join("launches")).unwrap(),
        "configured\n"
    );
}

#[test]
fn environment_reported_outside_agent_worktree_falls_back() {
    let fixture = tempfile::tempdir().unwrap();
    let worktree = fixture.path().join("project worktree");
    fs::create_dir(&worktree).unwrap();
    startup(
        fixture.path(),
        "PROMPT_COMMAND='cd ..; export TEST_WORKSPACE=wrong; touch shell-moved'",
    );
    let output = launch(fixture.path(), &worktree)
        .args(["-c", r#"echo "${TEST_WORKSPACE-unset}"; pwd -P"#])
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(fixture.path().join("shell-moved").is_file());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        format!("unset\n{}\n", worktree.canonicalize().unwrap().display())
    );
}

#[test]
fn environment_capture_requires_trusted_socket_directory_ancestors() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = tempfile::tempdir().unwrap();
    let temp = fixture.path().join("d");
    fs::create_dir(&temp).unwrap();
    startup(fixture.path(), "export TEST_WORKSPACE=initialized");

    for (mode, expected) in [(0o777, b"unset\n".as_slice()), (0o1777, b"initialized\n")] {
        fs::set_permissions(fixture.path(), fs::Permissions::from_mode(mode)).unwrap();
        let output = launch(fixture.path(), fixture.path())
            .env("TMPDIR", &temp)
            .args(["-c", r#"echo "${TEST_WORKSPACE-unset}""#])
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert_eq!(output.stdout, expected, "ancestor mode {mode:o}");
    }
}

#[test]
fn stalled_terminal_environment_falls_back_within_a_deadline() {
    let fixture = tempfile::tempdir().unwrap();
    startup(fixture.path(), "sleep 60");
    let start = Instant::now();
    let output = launch(fixture.path(), fixture.path())
        .args(["-c", "echo launched"])
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(output.stderr.is_empty(), "{output:?}");
    assert_eq!(output.stdout, b"launched\n");
    assert!(start.elapsed() < Duration::from_secs(10));
}

#[test]
fn cancellation_stops_terminal_initialization_without_launching_agent() {
    use rustix::process::{Pid, Signal, kill_process, test_kill_process};
    use std::os::unix::fs::PermissionsExt;
    use std::thread;

    let fixture = tempfile::tempdir().unwrap();
    startup(
        fixture.path(),
        r#"/bin/sh -c 'trap "" HUP; echo $$ > job-pid; while :; do sleep 1; done'"#,
    );
    let pid_path = fixture.path().join("job-pid");
    let mut child = launch(fixture.path(), fixture.path())
        .env("TMPDIR", fixture.path())
        .args(["-c", "touch launched"])
        .stdin(Stdio::null())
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
    assert!(!child.wait().unwrap().success());
    assert!(!fixture.path().join("launched").exists());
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
            // Clean up the controlled fixture even when the regression fails.
            if test_kill_process(job).is_ok() {
                let _ = kill_process(job, Signal::KILL);
            }
            panic!("terminal startup job survived launcher cancellation");
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(socket_directory_mode & 0o777, 0o700);
}

#[test]
fn closed_rpc_pipe_cancels_initialization_before_the_host_can_force_kill() {
    use rustix::process::{Pid, Signal, kill_process};
    use std::thread;

    let fixture = tempfile::tempdir().unwrap();
    startup(fixture.path(), "touch startup-ready; sleep 60");
    let mut child = launch(fixture.path(), fixture.path())
        .env("TMPDIR", fixture.path())
        .args(["-c", "touch launched"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    writeln!(input, "queued RPC request").unwrap();

    let deadline = Instant::now() + Duration::from_secs(2);
    while !fixture.path().join("startup-ready").exists() {
        assert!(Instant::now() < deadline, "shell startup did not run");
        thread::sleep(Duration::from_millis(10));
    }
    let private_directory = fs::read_dir(fixture.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.join("env").exists())
        .expect("private socket directory not found");
    drop(input);

    let deadline = Instant::now() + Duration::from_millis(250);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() > deadline {
            let _ = kill_process(Pid::from_child(&child), Signal::TERM);
            let _ = child.wait();
            panic!("launcher survived loss of the RPC pipe");
        }
        thread::sleep(Duration::from_millis(5));
    };
    assert!(!status.success());
    assert!(!fixture.path().join("launched").exists());
    assert!(
        !private_directory.exists(),
        "capture transport survived cancellation"
    );
}
