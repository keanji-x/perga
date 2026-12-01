#!/usr/bin/env python3
"""Package a published Linux build for perga-ctl."""

import argparse
import hashlib
from pathlib import Path
import shutil
import tarfile
import tempfile

from perga_manifest import COMPONENTS, make_manifest, migration_schema_version, verify_release
from perga_platform import DeployError


def pack_release(source, output, release_id, repo):
    archive = output / 'perga-release-linux-x64.tar.gz'
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='perga-package-') as temp:
        release = Path(temp)
        host = release / 'host'
        shutil.copytree(source, host, symlinks=True)
        for component in ('web', 'templates'):
            (host / component).rename(release / component)
        (release / 'termBridge').mkdir()
        (host / 'perga-term-bridge').rename(release / 'termBridge/perga-term-bridge')
        make_manifest(release, release_id, migration_schema_version(repo))
        verify_release(release)
        with tarfile.open(archive, 'w:gz') as tar:
            for name in ('manifest.json', *COMPONENTS):
                tar.add(release / name, arcname=name)
        shutil.copyfile(release / 'manifest.json', output / 'perga-release-linux-x64.manifest.json')
    with archive.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    archive.with_suffix('.gz.sha256').write_text(f'{digest}  {archive.name}\n', encoding='ascii')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path, help='published perga/ directory')
    parser.add_argument('--release-id', required=True)
    parser.add_argument('--output-dir', type=Path, default=Path('.'))
    args = parser.parse_args()
    try:
        pack_release(args.source, args.output_dir, args.release_id, Path(__file__).resolve().parents[2])
    except (DeployError, OSError, ValueError) as exc:
        raise SystemExit(str(exc)) from None


if __name__ == '__main__':
    main()
