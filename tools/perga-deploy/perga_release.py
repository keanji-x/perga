"""Submit managed web release requests from outside the Host namespaces."""
import ctypes
import json
from pathlib import Path
import re
import sys
from types import SimpleNamespace

from perga_ctl import Controller
from perga_platform import DeployError, identifier
from perga_systemd import LaunchFailed, LaunchUnconfirmed, launch_detached


def submit(ctl, repository, request):
    if not isinstance(request, dict) or set(request) != {'tag', 'sha256', 'restartTermBridge'}:
        raise ValueError('invalid release request')
    tag = identifier(request['tag'])
    digest = request['sha256']
    restart = request['restartTermBridge']
    if not isinstance(restart, bool) or not isinstance(digest, str) or not re.fullmatch('[0-9a-f]{64}', digest):
        raise ValueError('invalid release request')
    config = ctl.validate_config()
    if not config.overlayfs or config.release_repo != repository:
        raise DeployError('managed configuration changed')
    # No client-supplied paths, command line, environment, source URL or force flag.
    args = SimpleNamespace(command='upgrade', name=ctl.name, timeout=ctl.timeout,
                           from_release=config.github_release_prefix + tag + '/perga-release-linux-x64.tar.gz',
                           expected_sha256=digest, expected_release_id=tag, notify_track_id=None,
                           force=False, restart_term_bridge=restart)
    # The manifest inside the archive must honor the preview's terminal impact.
    return {'jobId': launch_detached(ctl, args, reload_only=not restart)['jobId']}


def main():
    if ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) != 0:  # PR_SET_DUMPABLE, protect the pipes
        raise SystemExit('Could not protect the release pipes.')
    ctl = Controller(Path(__file__).resolve().parents[1], sys.argv[1])
    while line := sys.stdin.buffer.readline(1024):
        if not line.endswith(b'\n'):
            return
        try:
            reply = submit(ctl, sys.argv[2], json.loads(line))
        except (LaunchFailed, LaunchUnconfirmed) as exc:
            reply = {'error': exc.message}
        except (DeployError, OSError, ValueError):
            reply = {'error': 'The deployment controller declined the update.'}
        print(json.dumps(reply), flush=True)


if __name__ == '__main__':
    main()
