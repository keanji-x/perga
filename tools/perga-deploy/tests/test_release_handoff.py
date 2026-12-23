"""The managed entrypoint can submit only a verified release via its outer process."""
import json
import os
import subprocess
import unittest
from unittest.mock import patch

import test_perga_ctl as deploy


class ReleaseHandoffTests(unittest.TestCase):
    def setUp(self):
        self.harness = deploy.Harness()
        self.addCleanup(self.harness.doCleanups)
        self.harness.setUp()
        self.harness.create_db()
        self.root = self.harness.root
        self.ctl = self.harness.controller

    def test_managed_launcher_can_only_queue_the_configured_release(self):
        config = self.root / 'config/perga.toml'
        config.write_text(config.read_text() + 'overlayfs = true\nrelease_repo = "team/perga"\n')
        (self.root / 'current/host/overlay-release-v1').touch()
        deploy.ctl.make_manifest(self.root / 'current', 'r1', 1)
        # Stand in for unshare and the Host. The real entrypoint must create the pipes.
        (self.root / 'bin/perga-overlayfs-launch.py').write_text("""
import os, json, sys
from pathlib import Path
read, write = map(int, sys.argv[sys.argv.index('--host-pipes')+1:][:2])
with os.fdopen(read) as reader, os.fdopen(write, 'w') as writer:
    requests = json.load(sys.stdin)
    # A transient SQLite read failure must not break the next request.
    db = Path(__file__).parents[1] / 'data/perga.db'
    backup = db.rename(db.with_suffix('.saved'))
    db.write_bytes(b'invalid SQLite header')
    print(json.dumps(requests[-1]), file=writer, flush=True)
    assert json.loads(reader.readline()) == {'error': 'declined'}
    backup.replace(db)
    for request in requests:
        print(json.dumps(request), file=writer, flush=True)
        print(reader.readline().strip())
""")
        launcher = self.root / 'bin/systemd-run'
        launcher.write_text("#!/usr/bin/python3\nimport json,sys\n"
                            "with open(__file__+'.calls','a') as out: print(json.dumps(sys.argv),file=out)\n")
        launcher.chmod(0o755)
        release = dict(tag='r2', sha256='a' * 64, restartTermBridge=True)
        requests = [dict(release, force=True), dict(release, tag='../repo'), dict(release, sha256='bad'),
                    dict(release, restartTermBridge=1), release, release]
        result = subprocess.run(self.harness.host_entrypoint(), input=json.dumps(requests), timeout=12,
                                env=dict(os.environ, PATH=str(launcher.parent)+':'+os.environ['PATH']),
                                capture_output=True, text=True, check=True)
        replies = list(map(json.loads, result.stdout.splitlines()))
        for reply in replies[:4]:
            self.assertIn('error', reply)
        job = replies[4]['jobId']
        self.assertIn('error', replies[5])
        self.assertEqual(job, self.ctl.status()['upgrade-state']['jobId'])
        self.assertEqual('r2', self.ctl.status()['upgrade-state']['newReleaseId'])
        [command] = list(map(json.loads, launcher.with_suffix('.calls').read_text().splitlines()))
        self.assertEqual(command[command.index('apply'):], [
            'apply', '--job-id', job, '--from-release',
            'https://github.com/team/perga/releases/download/r2/perga-release-linux-x64.tar.gz',
            '--expected-sha256', release['sha256'], '--expected-release-id', 'r2', '--restart-term-bridge'])

    def test_failed_launch_never_discloses_command_or_admits_late_worker(self):
        args = deploy.ctl.parser().parse_args(['--name', 'demo', 'upgrade', '--from-tarball',
            str(self.harness.archive(self.harness.bundle('r2', web='web-v2')))])
        failure = subprocess.CalledProcessError(1, ['systemd-run', 'PATH=PRIVATE_MARKER'], stderr='PRIVATE_MARKER')
        with patch.object(deploy.systemd_module, 'run_command', side_effect=failure):
            with self.assertRaises(deploy.systemd_module.LaunchFailed):
                deploy.systemd_module.launch_detached(self.ctl, args)
        receipt = self.ctl.status()['upgrade-result']
        with self.subTest('claim'):
            with self.assertRaises(deploy.ctl.DeployError):
                self.ctl.apply(self.harness.args(args.from_tarball, job_id=receipt['jobId']))
            self.assertEqual(self.ctl.current()[1]['releaseId'], 'r1')
            self.assertEqual(self.harness.events, [])
        self.assertNotIn('PRIVATE_MARKER', json.dumps(receipt))

    def test_unconfirmed_submission_does_not_cancel_a_claimed_job(self):
        args = deploy.ctl.parser().parse_args(['upgrade', '--from-tarball', 'unused'])

        def started(*args, **kwargs):
            self.ctl.state(self.ctl.status()['upgrade-state'], 'staging')
            raise subprocess.TimeoutExpired('systemd-run', 15)

        with patch.object(deploy.systemd_module, 'run_command', side_effect=started):
            with self.assertRaises(deploy.systemd_module.LaunchUnconfirmed):
                deploy.systemd_module.launch_detached(self.ctl, args)
        self.assertEqual(self.ctl.status()['upgrade-state']['phase'], 'staging')
        self.assertIsNone(self.ctl.status()['upgrade-result'])

    def test_reload_only_request_cannot_restart_host_after_preview_drift(self):
        archive = self.harness.archive(self.harness.bundle('r2', host='host-v2'))
        args = deploy.ctl.parser().parse_args(['upgrade', '--from-tarball', str(archive)])
        with patch.object(deploy.systemd_module, 'run_command'):
            job = deploy.systemd_module.launch_detached(self.ctl, args, reload_only=True)
        with self.assertRaisesRegex(deploy.ctl.DeployError, 'restart'):
            self.ctl.apply(self.harness.args(archive, job_id=job['jobId']))
        self.assertEqual(self.ctl.current()[1]['releaseId'], 'r1')
        self.assertEqual(self.harness.events, [])

    def test_apply_needs_a_matching_unconsumed_upgrade_reservation(self):
        path = self.root / 'runtime/upgrade-state.json'
        job = dict(operation='upgrade', jobId='job', phase='queued')
        for state in [None, dict(job, jobId='other'), dict(job, operation='rollback'), dict(job, phase='succeeded'), job]:
            if state:
                deploy.ctl.atomic_json(path, state)
            if state == job:
                deploy.ctl.atomic_json(self.root / 'runtime/upgrade-result.json', dict(jobId='job', status='failed'))
            with self.subTest(state=state), self.assertRaisesRegex(deploy.ctl.DeployError, 'reservation'):
                self.ctl.apply(self.harness.args(job_id='job'))
            self.assertEqual(self.ctl.status()['upgrade-state'], state)

    def test_bad_previous_receipt_cannot_strand_a_new_reservation(self):
        args = deploy.ctl.parser().parse_args(['upgrade', '--from-tarball', 'unused'])
        result = self.root / 'runtime/upgrade-result.json'
        for malformed in ('{', '[]', 'null'):
            result.write_text(malformed)
            with self.subTest(receipt=malformed), patch.object(deploy.systemd_module, 'run_command') as run:
                with self.assertRaises(deploy.ctl.DeployError):
                    deploy.systemd_module.launch_detached(self.ctl, args)
                run.assert_not_called()
                self.assertFalse((self.root / 'runtime/upgrade-state.json').exists())
                self.assertEqual(result.read_text(), malformed)

    def test_interrupted_tool_refresh_does_not_enable_pipes_before_the_worker(self):
        entry = self.root / 'bin/perga_host.py'
        entry.write_text('# older launcher')
        replace = deploy.systemd_module.replace_file

        def interrupted(path, content, mode):
            if path.name == 'perga_ctl.py':
                raise OSError('interrupted refresh')
            replace(path, content, mode)

        with patch.object(deploy.systemd_module, 'replace_file', side_effect=interrupted):
            with self.assertRaisesRegex(OSError, 'interrupted refresh'):
                self.ctl.configure_services(self.harness.args())
        self.assertEqual(entry.read_text(), '# older launcher')
