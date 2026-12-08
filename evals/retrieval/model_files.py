"""Fetch only the public model files used by the local embedding scripts."""
import hashlib
from pathlib import Path
import subprocess
import tempfile


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            result.update(block)
    return result.hexdigest()


def prepare(directory, repository, revision, pins, download):
    directory.mkdir(parents=True, exist_ok=True)
    for name, (remote, expected) in pins.items():
        target = directory / name
        if not target.is_file() and download:
            url = f'https://huggingface.co/{repository}/resolve/{revision}/{remote}'
            with tempfile.NamedTemporaryFile(dir=directory, delete=False) as tmp:
                staged = Path(tmp.name)
            try:
                subprocess.run(['curl', '-q', '--fail', '--location', '--silent', '--show-error',
                                '--retry', '2', '--output', str(staged), url], check=True)
                if digest(staged) != expected:
                    raise ValueError(f'Unexpected model digest for {name}')
                staged.replace(target)
            finally:
                staged.unlink(missing_ok=True)
        if not target.is_file() or digest(target) != expected:
            raise SystemExit(f'Missing or incorrect model file: {target}')
