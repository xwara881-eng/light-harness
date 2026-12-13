"""Build and smoke-test an application ZIP and a clean source export."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / 'dist'
PACKAGE = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
VERSION = PACKAGE['version']
NAME = f'light-harness-legacy-v{VERSION}'
RUNTIME = ['README.md', 'LICENSE', 'CHANGELOG.md', 'INSTALL.txt', 'SECURITY.md', 'package.json',
           'scripts/install.ps1', 'scripts/run.ps1', 'scripts/install.sh', 'scripts/run.sh',
           'scripts/uninstall.ps1', 'scripts/uninstall.sh', 'scripts/smoke.mjs']


def files(source):
    names = set(RUNTIME)
    names.update(p.relative_to(ROOT).as_posix() for p in (ROOT / 'src').rglob('*.ts'))
    if source:
        names.update(['.gitignore', '.gitattributes', 'tsconfig.json', 'RELEASING.md', 'SECURITY.md'])
        names.add('.github/workflows/release.yml')
        for folder in ['test', 'scripts', 'experimental', '.github/workflows']:
            for file in (ROOT / folder).iterdir():
                if file.suffix in {'.ts', '.mjs', '.ps1', '.sh', '.py', '.yml'}:
                    names.add(file.relative_to(ROOT).as_posix())
    for name in sorted(names):
        file = ROOT / name
        if file.is_symlink() or not file.resolve().is_relative_to(ROOT):
            raise ValueError(f'Unexpected link: {name}')
        data = file.read_bytes().replace(b'\r\n', b'\n')
        if name == 'package.json' and not source:
            package = dict(PACKAGE, scripts={'start': 'node src/cli.ts', 'test': 'node scripts/smoke.mjs'})
            data = (json.dumps(package, ensure_ascii=False, indent=2) + '\n').encode()
        yield name, data


def build(target, source):
    with ZipFile(target, 'x') as archive:
        for name, data in files(source):
            entry = ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = (0o100755 if name.endswith('.sh') or name == 'src/cli.ts' else 0o100644) << 16
            archive.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=9)
    with ZipFile(target) as archive:
        if archive.testzip() is not None or set(archive.namelist()) != set(dict(files(source))):
            raise ValueError('Archive integrity check failed')
        if not source:
            app = target.parent / 'Тест установки'
            archive.extractall(app)
            subprocess.run(['node', app / 'scripts/smoke.mjs'], cwd=target.parent, check=True, timeout=30)
    digest = hashlib.sha256(target.read_bytes()).hexdigest()
    target.with_suffix('.zip.sha256').write_bytes(f'{digest}  {target.name}\n'.encode())
    print(target.name, digest)


def main():
    tag = os.getenv('GITHUB_REF', '')
    if tag.startswith('refs/tags/') and tag != f'refs/tags/legacy-v{VERSION}':
        raise ValueError('Tag does not match package.json')
    DIST.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=DIST) as work:
        stage = Path(work)
        build(stage / (NAME + '.zip'), False)
        build(stage / (NAME + '-source.zip'), True)
        assets = sorted(stage.glob('*.zip*'))
        for file in assets:
            dest = DIST / file.name
            if dest.exists() and dest.read_bytes() != file.read_bytes():
                raise FileExistsError(f'Existing release differs: {dest}. Move it or bump the version.')
        for file in assets:
            if not (DIST / file.name).exists():
                file.rename(DIST / file.name)


if __name__ == '__main__':
    main()
