"""Build, test, and deploy the current worktree to the existing server."""

import argparse
from datetime import datetime, timezone
import hashlib
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

import paramiko


ROOT = Path(__file__).resolve().parents[1]
BUILD_TEMP = ROOT / ".tmp-build"
PY_CACHE = ROOT / "deploy" / "__pycache__"


def credentials(path):
    lines = path.read_text(encoding="utf-8-sig").splitlines()
    entries = [re.split(r"[:：=]", line, maxsplit=1) for line in lines if line.strip()]
    if len(entries) != 3 or any(len(entry) != 2 or not entry[1].strip() for entry in entries):
        raise ValueError("Expected three entries in the credentials file: address, username, password.")
    return tuple(entry[1].strip() for entry in entries)


def build_env(args):
    # Vite 和 esbuild 的临时文件集中放在仓库内，发布结束后整目录删除。
    BUILD_TEMP.mkdir(parents=True, exist_ok=True)
    return {
        **os.environ,
        "BUILDER_TEST_CHROMIUM": str(args.chromium.resolve()),
        "TEMP": str(BUILD_TEMP),
        "TMP": str(BUILD_TEMP),
    }


def release_process_temp():
    # 当前进程的临时目录如果就在 .tmp-build 里，先挪走，否则目录被占用删不掉。
    current = Path(tempfile.gettempdir()).resolve()
    build = BUILD_TEMP.resolve()
    if current != build and build not in current.parents:
        return
    fallback = Path(os.environ.get("LOCALAPPDATA", "")) / "Temp"
    if not fallback.is_dir():
        fallback = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "Temp"
    os.environ["TEMP"] = os.environ["TMP"] = str(fallback)
    tempfile.tempdir = None


def remove_tree(path):
    def unlock(function, target, _exc_info):
        os.chmod(target, stat.S_IWRITE)
        function(target)

    if not path.exists():
        return
    for attempt in range(5):
        try:
            shutil.rmtree(path, onerror=unlock)
            print(f"Removed {path}", flush=True)
            return
        except OSError as error:
            sharing_violation = getattr(error, "winerror", None) in {5, 32}
            if attempt == 4 or not sharing_violation:
                raise
            time.sleep(0.2 * (attempt + 1))


def remove_build_temp():
    release_process_temp()
    remove_tree(BUILD_TEMP)


def remove_python_cache():
    # 运行本脚本会改写 deploy/__pycache__，用完即删，避免字节码留在工作区。
    remove_tree(PY_CACHE)


def build_and_test(args):
    npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    if not npm:
        raise ValueError("npm is required.")
    env = build_env(args)
    subprocess.run(["git", "status", "--short"], cwd=ROOT, check=True)
    if not args.reuse_dependencies:
        subprocess.run([npm, "ci"], cwd=ROOT, env=env, check=True)
    subprocess.run([npm, "run", "build"], cwd=ROOT, env=env, check=True)
    if args.skip_tests:
        return
    # Browser fixtures have short action deadlines, so avoid contention between test files.
    subprocess.run([npm, "test", "--", "--test-concurrency=1"], cwd=ROOT, env=env, check=True)


def package(archive):
    output = subprocess.check_output(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "server", "src", "test"],
        cwd=ROOT,
    )
    paths = sorted(set(output.decode("utf-8").split("\0")) - {""})
    with tarfile.open(archive, "w:gz") as bundle:
        for name in paths:
            path = ROOT / name
            if path.is_file() and not path.is_symlink():
                bundle.add(path, arcname=name, recursive=False)
        for name in ("package.json", "package-lock.json", "dist"):
            bundle.add(ROOT / name, arcname=name)
    with archive.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def publish(login, bind_address, archive, release, digest):
    host, username, password = login
    source = (bind_address, 0) if bind_address else None
    with socket.create_connection((host, 22), timeout=20, source_address=source) as connection:
        with paramiko.SSHClient() as client:
            client.load_system_host_keys()
            client.connect(
                host, username=username, password=password, sock=connection,
                allow_agent=False, look_for_keys=False, banner_timeout=20, auth_timeout=20,
            )
            with client.open_sftp() as sftp:
                sftp.get_channel().settimeout(60)
                pending = archive.name + ".part"
                sftp.put(str(archive), pending)
                sftp.rename(pending, archive.name)
            print(f"Uploaded {archive.name}", flush=True)

            # release and digest are generated locally from the timestamp and archive.
            with client.get_transport().open_session() as channel:
                channel.set_combine_stderr(True)
                channel.exec_command(f"bash -s -- {release} {digest}")
                channel.sendall((ROOT / "deploy" / "release.sh").read_text(encoding="utf-8").encode("utf-8"))
                channel.shutdown_write()
                with channel.makefile("rb") as output:
                    for line in output:
                        sys.stdout.buffer.write(line)
                        sys.stdout.buffer.flush()
                if channel.recv_exit_status() != 0:
                    raise RuntimeError(f"Remote release {release} failed. See the server output above.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--credentials", type=Path, default=ROOT / "服务器登录.txt")
    parser.add_argument("--bind-address", default=os.environ.get("HARNESS_DEPLOY_BIND"))
    parser.add_argument(
        "--chromium", type=Path,
        default=os.environ.get("BUILDER_TEST_CHROMIUM", "C:/Program Files/Google/Chrome/Application/chrome.exe"),
    )
    parser.add_argument("--reuse-dependencies", action="store_true", help="Reuse an existing npm ci install.")
    parser.add_argument("--skip-tests", action="store_true", help="Build and deploy without running the test suite.")
    args = parser.parse_args()
    if not args.skip_tests and not args.chromium.is_file():
        parser.error("Set --chromium to the path of an installed Chromium browser.")
    code = 0
    try:
        login = credentials(args.credentials)
        build_and_test(args)
        release = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        release_process_temp()
        with tempfile.TemporaryDirectory(prefix="builder-deploy-") as directory:
            archive = Path(directory) / f"builder-{release}.tar.gz"
            digest = package(archive)
            print(f"Prepared release {release}", flush=True)
            publish(login, args.bind_address, archive, release, digest)
    except subprocess.CalledProcessError:
        print("A local deployment command failed. No release was uploaded.", file=sys.stderr)
        code = 1
    except (OSError, ValueError, RuntimeError, paramiko.SSHException) as error:
        print(f"Deployment failed: {error}", file=sys.stderr)
        code = 1
    finally:
        for cleanup in (remove_build_temp, remove_python_cache):
            try:
                cleanup()
            except OSError as error:
                print(f"Failed to remove generated files: {error}", file=sys.stderr)
                code = 1
    return code


if __name__ == "__main__":
    sys.exit(main())
