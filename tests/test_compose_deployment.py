import json
import os
import pathlib
import re
import shlex
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from unittest import mock


ROOT = pathlib.Path(__file__).resolve().parents[1]
OLD_COMMIT = "1" * 40
TARGET_COMMIT = "2" * 40


def dockerfile_stage(dockerfile: str, name: str) -> str:
    header = re.search(rf"^FROM .+ AS {re.escape(name)}$", dockerfile, re.MULTILINE)
    if header is None:
        raise AssertionError(f"Missing Dockerfile stage: {name}")
    return dockerfile[header.end():].split("\nFROM ", 1)[0]


def compose_config(
    *profiles: str,
    files: tuple[str, ...] = (),
) -> dict[str, object]:
    if shutil.which("docker") is None:
        raise unittest.SkipTest("Docker Compose is unavailable")
    command = ["docker", "compose"]
    for file in files:
        command.extend(["--file", file])
    for profile in profiles:
        command.extend(["--profile", profile])
    command.extend(["config", "--format", "json"])
    result = subprocess.run(
        command,
        capture_output=True,
        check=False,
        cwd=ROOT,
        text=True,
    )
    if result.returncode != 0:
        raise AssertionError(result.stderr)
    return json.loads(result.stdout)


def write_fake_docker(directory: pathlib.Path) -> None:
    docker = directory / "docker"
    docker.write_text(
        "#!/bin/sh\n"
        "if [ \"$*\" = 'compose config --environment' ]; then\n"
        "  if [ -n \"${DOCKER_COMPOSE_ENVIRONMENT:-}\" ]; then\n"
        "    printf '%s\\n' \"$DOCKER_COMPOSE_ENVIRONMENT\"\n"
        "  else\n"
        "    [ -z \"${RIP_DVD_ENABLE_BLOCK_IO_WEIGHTS:-}\" ] || "
        "printf 'RIP_DVD_ENABLE_BLOCK_IO_WEIGHTS=%s\\n' "
        "\"$RIP_DVD_ENABLE_BLOCK_IO_WEIGHTS\"\n"
        "    [ -z \"${RIP_DVD_BACKUP_HOST_PATH:-}\" ] || "
        "printf 'RIP_DVD_BACKUP_HOST_PATH=%s\\n' "
        "\"$RIP_DVD_BACKUP_HOST_PATH\"\n"
        "  fi\n"
        "  exit 0\n"
        "fi\n"
        "if [ \"${DOCKER_LOG_STYLE:-compose}\" = update ]; then\n"
        "  printf 'docker|%s\\n' \"$*\" >> \"$DOCKER_CALL_LOG\"\n"
        "else\n"
        "  printf '%s|%s|%s\\n' \"$PWD\" "
        "\"${RIP_DVD_BACKUP_HOST_PATH:-}\" \"$*\" >> \"$DOCKER_CALL_LOG\"\n"
        "fi\n"
        "if [ -n \"${DOCKER_FAIL_MATCH:-}\" ]; then\n"
        "  case \"$*\" in\n"
        "    *\"$DOCKER_FAIL_MATCH\"*) "
        "exit \"${DOCKER_FAIL_STATUS:-1}\" ;;\n"
        "  esac\n"
        "fi\n"
        "case \"$*\" in\n"
        "  'compose --profile maintenance run --rm --no-deps backup')\n"
        "    if [ -z \"${DOCKER_SKIP_BACKUP_FILE:-}\" ]; then\n"
        "      mkdir -p \"${RIP_DVD_BACKUP_HOST_PATH}\"\n"
        "      printf 'backup fixture\\n' > "
        "\"${RIP_DVD_BACKUP_HOST_PATH}/rip-dvd-test.sqlite\"\n"
        "    fi\n"
        "    printf 'SQLite backup written to /backups/rip-dvd-test.sqlite\\n'\n"
        "    ;;\n"
        "  'compose ps --quiet web') printf 'web-container\\n' ;;\n"
        "  'inspect --format {{if .State.Health}}{{.State.Health.Status}}"
        "{{else}}{{.State.Status}}{{end}} web-container') "
        "printf '%s\\n' \"${WEB_HEALTH_STATUS:-healthy}\" ;;\n"
        "  'compose ps --status running --services') "
        "printf '%s\\n' \"${RUNNING_SERVICES:-web archive-worker encode-worker notification-worker}\" | "
        "tr ' ' '\\n' ;;\n"
        "esac\n"
    )
    docker.chmod(0o755)


def run_compose_script(
    script_name: str,
    *,
    environment: dict[str, str] | None = None,
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    with tempfile.TemporaryDirectory() as directory:
        temporary = pathlib.Path(directory)
        calls = temporary / "calls"
        write_fake_docker(temporary)
        result = subprocess.run(
            ["sh", str(ROOT / "scripts" / script_name)],
            capture_output=True,
            check=False,
            cwd=temporary,
            env={
                "DOCKER_CALL_LOG": str(calls),
                "PATH": f"{temporary}:/usr/bin:/bin",
                **(environment or {}),
            },
            text=True,
        )
        return result, calls.read_text().splitlines() if calls.exists() else []


def run_update_script(
    *,
    environment: dict[str, str] | None = None,
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    with tempfile.TemporaryDirectory() as directory:
        temporary = pathlib.Path(directory)
        calls = temporary / "calls"
        pull_marker = temporary / "pulled"
        update_state = temporary / "state"
        git = temporary / "git"
        git.write_text(
            "#!/bin/sh\n"
            "printf 'git|%s\\n' \"$*\" >> \"$UPDATE_CALL_LOG\"\n"
            "case \"$*\" in\n"
            "  'rev-parse --show-toplevel') printf '%s\\n' \"$UPDATE_ROOT\" ;;\n"
            "  'rev-parse --git-path rip-dvd-update.lock') "
            "printf '%s\\n' \"$UPDATE_LOCK_FILE\" ;;\n"
            "  'rev-parse --git-path rip-dvd-deployment') "
            "printf '%s\\n' \"$UPDATE_STATE_DIR\" ;;\n"
            "  'status --porcelain --untracked-files=normal') "
            "printf '%s' \"${GIT_STATUS_OUTPUT:-}\" ;;\n"
            "  'symbolic-ref --quiet --short HEAD') printf 'main\\n' ;;\n"
            "  'rev-parse --abbrev-ref --symbolic-full-name @{upstream}') "
            "printf 'origin/main\\n' ;;\n"
            "  'rev-parse HEAD')\n"
            "    if [ -f \"$UPDATE_PULL_MARKER\" ]; then\n"
            f"      printf '{TARGET_COMMIT}\\n'\n"
            "    else\n"
            f"      printf '{OLD_COMMIT}\\n'\n"
            "    fi\n"
            "    ;;\n"
            f"  'cat-file -e {TARGET_COMMIT}^{{commit}}') exit 0 ;;\n"
            f"  'merge-base --is-ancestor {OLD_COMMIT} {TARGET_COMMIT}') exit 0 ;;\n"
            f"  'merge --ff-only {TARGET_COMMIT}')\n"
            "    [ -z \"${GIT_MERGE_FAIL_STATUS:-}\" ] || "
            "exit \"$GIT_MERGE_FAIL_STATUS\"\n"
            "    : > \"$UPDATE_PULL_MARKER\"\n"
            "    ;;\n"
            "  *) exit 64 ;;\n"
            "esac\n"
        )
        git.chmod(0o755)

        write_fake_docker(temporary)

        flock = temporary / "flock"
        flock.write_text(
            "#!/bin/sh\n"
            "case \"$*\" in\n"
            "  '-n 8') [ \"${CREATE_CONTROLLER_LOCK:-0}\" != 1 ] ;;\n"
            "  *) exit \"${FLOCK_STATUS:-0}\" ;;\n"
            "esac\n"
        )
        flock.chmod(0o755)

        stat = temporary / "stat"
        stat.write_text("#!/bin/sh\nprintf '15\\n'\n")
        stat.chmod(0o755)

        result = subprocess.run(
            [
                "sh",
                str(ROOT / "scripts" / "update.sh"),
                "--target",
                TARGET_COMMIT,
            ],
            capture_output=True,
            check=False,
            cwd=temporary,
            env={
                "PATH": f"{temporary}:/usr/bin:/bin",
                "DOCKER_CALL_LOG": str(calls),
                "DOCKER_LOG_STYLE": "update",
                "RIP_DVD_BACKUP_HOST_PATH": str(temporary / "backups"),
                "UPDATE_CALL_LOG": str(calls),
                "UPDATE_LOCK_FILE": str(temporary / "update.lock"),
                "UPDATE_PULL_MARKER": str(pull_marker),
                "UPDATE_ROOT": str(ROOT),
                "UPDATE_STATE_DIR": str(update_state),
                **(environment or {}),
            },
            text=True,
        )
        return result, calls.read_text().splitlines() if calls.exists() else []


def run_worker_entrypoint(
    *,
    ionice_class: str,
    nice_level: str,
    ionice_exit: int = 0,
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    with tempfile.TemporaryDirectory() as directory:
        temporary = pathlib.Path(directory)
        calls = temporary / "calls"
        for command in ("ionice", "nice"):
            executable = temporary / command
            exit_status = ionice_exit if command == "ionice" else 0
            executable.write_text(
                f"#!/bin/sh\nprintf '{command}|%s\\n' \"$*\" >> \"$CALL_LOG\"\n"
                f"exit {exit_status}\n"
            )
            executable.chmod(0o755)

        result = subprocess.run(
            [
                "sh",
                str(ROOT / "docker" / "worker-priority-entrypoint.sh"),
                "node",
                "worker.js",
            ],
            capture_output=True,
            check=False,
            env={
                "CALL_LOG": str(calls),
                "PATH": f"{temporary}:/usr/bin:/bin",
                "RIP_DVD_WORKER_IONICE_CLASS": ionice_class,
                "RIP_DVD_WORKER_IONICE_LEVEL": "7",
                "RIP_DVD_WORKER_NICE_LEVEL": nice_level,
            },
            text=True,
        )
        return result, calls.read_text().splitlines() if calls.exists() else []


class ComposeDeploymentTests(unittest.TestCase):
    def test_runtime_roles_have_exact_mount_device_and_image_boundaries(self) -> None:
        services = compose_config()["services"]

        expected = {
            "web": {
                "mounts": [
                    ("/data", False),
                    ("/media/movies", True),
                    ("/media/originals", True),
                ],
                "devices": None,
                "target": "web",
            },
            "notification-worker": {
                "mounts": [("/data", False)],
                "devices": None,
                "target": "notification-worker",
            },
            "archive-worker": {
                "mounts": [
                    ("/data", False),
                    ("/media/movies", True),
                    ("/media/originals", False),
                ],
                "devices": [
                    {
                        "source": "/dev/sr0",
                        "target": "/dev/sr0",
                        "permissions": "r",
                    },
                    {
                        "source": "/dev/sg1",
                        "target": "/dev/sg1",
                        "permissions": "r",
                    },
                ],
                "target": "archive-worker",
            },
            "encode-worker": {
                "mounts": [
                    ("/data", False),
                    ("/media/movies", False),
                    ("/media/originals", True),
                ],
                "devices": None,
                "target": "encode-worker",
            },
        }

        for service_name, boundary in expected.items():
            service = services[service_name]
            self.assertEqual(
                [
                    (volume["target"], volume.get("read_only", False))
                    for volume in service["volumes"]
                ],
                boundary["mounts"],
            )
            self.assertEqual(service.get("devices"), boundary["devices"])
            self.assertEqual(service["build"]["target"], boundary["target"])

        self.assertEqual(services["archive-worker"]["group_add"], ["24"])

    def test_artwork_consumers_share_application_data_apart_from_originals(self) -> None:
        services = compose_config("maintenance")["services"]

        for name in ("web", "operator-cli"):
            with self.subTest(service=name):
                service = services[name]
                self.assertEqual(
                    service["environment"]["RIP_DVD_DATABASE_PATH"], "/data/rip-dvd.sqlite"
                )
                mounts = {volume["target"]: volume for volume in service["volumes"]}
                self.assertEqual(mounts["/data"]["source"], "rip-dvd-data")
                self.assertFalse(mounts["/data"].get("read_only", False))
                originals = service["environment"]["RIP_DVD_ORIGINALS_LIBRARY_PATH"]
                self.assertEqual(originals, "/media/originals")
                self.assertNotEqual(mounts[originals]["source"], mounts["/data"]["source"])

    def test_reviewed_hardware_override_replaces_stale_base_device_mappings(
        self,
    ) -> None:
        archive = compose_config(
            files=("compose.yaml", "compose.hardware.example.yaml")
        )["services"]["archive-worker"]

        self.assertEqual(
            archive["devices"],
            [
                {"source": "/dev/sr1", "target": "/dev/sr1", "permissions": "r"},
                {
                    "source": "/dev/sg2",
                    "target": "/dev/sg2",
                    "permissions": "r",
                },
            ],
        )
        self.assertEqual(
            archive["environment"]["RIP_DVD_ARCHIVE_DEVICE_PATH"], "/dev/sr1"
        )
        self.assertEqual(
            archive["environment"]["RIP_DVD_ARCHIVE_CSS_DEVICE_PATH"],
            "/dev/sg2",
        )
        self.assertEqual(archive["group_add"], ["24"])

    def test_build_script_builds_every_deployable_image_sequentially(self) -> None:
        result, calls = run_compose_script("compose-build.sh")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            calls,
            [
                f"{ROOT}||compose --progress plain --profile maintenance build migrate",
                f"{ROOT}||compose --progress plain --profile maintenance build backup",
                f"{ROOT}||compose --progress plain --profile maintenance build operator-cli",
                f"{ROOT}||compose --progress plain --profile maintenance build web",
                f"{ROOT}||compose --progress plain --profile maintenance build archive-worker",
                f"{ROOT}||compose --progress plain --profile maintenance build encode-worker",
                f"{ROOT}||compose --progress plain --profile maintenance build notification-worker",
            ],
        )

    def test_operator_cli_uses_the_production_image_without_web(self) -> None:
        service = compose_config("maintenance")["services"]["operator-cli"]

        self.assertEqual(service["build"]["target"], "operator-cli")
        self.assertEqual(
            [
                (volume["target"], volume.get("read_only", False))
                for volume in service["volumes"]
            ],
            [
                ("/data", False),
                ("/media/movies", True),
                ("/media/originals", True),
            ],
        )
        self.assertNotIn("depends_on", service)
        self.assertIn("TMDB_API_KEY", service["environment"])
        self.assertIn("TMDB_API_TOKEN", service["environment"])

    def test_tv_catalog_locale_reaches_both_operator_adapters(self) -> None:
        with mock.patch.dict(os.environ, {"TMDB_CATALOG_LOCALE": "fr-CA"}):
            services = compose_config("maintenance")["services"]
        for name in ("web", "operator-cli"):
            self.assertEqual(services[name]["environment"]["TMDB_CATALOG_LOCALE"], "fr-CA")

    def test_web_builder_has_archive_worker_test_dependencies_only_at_build_time(
        self,
    ) -> None:
        dockerfile = (ROOT / "docker" / "runtime.Dockerfile").read_text()
        web_builder = dockerfile_stage(dockerfile, "web-builder")
        web_runtime = dockerfile_stage(dockerfile, "web")

        archive_source_copy = (
            "COPY apps/archive-worker/src apps/archive-worker/src"
        )
        self.assertIn(archive_source_copy, web_builder)
        self.assertLess(
            web_builder.index(archive_source_copy),
            web_builder.index("RUN pnpm --filter @rip-dvd/web build"),
        )
        self.assertNotIn("apps/archive-worker", web_runtime)

    def test_web_builder_includes_cross_app_imports_before_typechecking(self) -> None:
        dockerfile = (ROOT / "docker" / "runtime.Dockerfile").read_text()
        builder_inputs = dockerfile_stage(dockerfile, "web-builder").split(
            "RUN pnpm --filter @rip-dvd/web build", 1
        )[0]
        copies = []
        for line in builder_inputs.splitlines():
            if not line.startswith("COPY "):
                continue
            parts = shlex.split(line)
            if not parts[1].startswith("--"):
                copies.extend((ROOT / source, ROOT / parts[-1]) for source in parts[1:-1])

        web = ROOT / "apps" / "web"
        dependencies = set()
        for source in web.rglob("*"):
            if source.suffix not in (".ts", ".tsx") or any(
                part in {"node_modules", ".next"} for part in source.relative_to(web).parts
            ):
                continue
            for specifier in re.findall(
                r'''(?:\bfrom\s+|\bimport\s*\()\s*["']([^"']+)["']''',
                source.read_text(),
            ):
                if not specifier.startswith("."):
                    continue
                imported = (source.parent / specifier).resolve()
                if not imported.is_relative_to(ROOT / "apps") or imported.is_relative_to(web):
                    continue
                candidates = [imported, pathlib.Path(f"{imported}.ts"), pathlib.Path(f"{imported}.tsx")]
                if imported.suffix == ".js":
                    candidates.extend([imported.with_suffix(".ts"), imported.with_suffix(".tsx")])
                dependency = next((path for path in candidates if path.is_file()), None)
                self.assertIsNotNone(dependency, specifier)
                dependencies.add(dependency)

        for dependency in sorted(dependencies):
            available = any(
                (source.is_dir() and dependency.is_relative_to(source)
                 and destination / dependency.relative_to(source) == dependency)
                or (source == dependency and destination == dependency)
                for source, destination in copies
            )
            self.assertTrue(
                available,
                f"{dependency.relative_to(ROOT)} is unavailable before the web build",
            )

    def test_start_resolves_local_hardware_before_migration(self) -> None:
        start_script = (ROOT / "scripts" / "compose-start.sh").read_text()

        self.assertIn('.local/optical-drives.json', start_script)
        self.assertLess(
            start_script.index('optical-drive-mapping.mjs'),
            start_script.index('compose-migrate.sh'),
        )

    def test_update_script_backs_up_merges_exact_target_builds_starts_and_verifies(
        self,
    ) -> None:
        result, calls = run_update_script()

        self.assertEqual(result.returncode, 0, result.stderr)
        backup = next(
            index
            for index, call in enumerate(calls)
            if "compose --profile maintenance run --rm --no-deps backup" in call
        )
        merge = calls.index(f"git|merge --ff-only {TARGET_COMMIT}")
        builds = [
            index
            for index, call in enumerate(calls)
            if "compose --progress plain --profile maintenance build" in call
        ]
        first_stop = next(
            index
            for index, call in enumerate(calls)
            if "compose stop --timeout 30" in call
        )
        migrate = next(
            index
            for index, call in enumerate(calls)
            if "compose --profile maintenance run --rm --no-deps migrate" in call
        )
        start = next(
            index
            for index, call in enumerate(calls)
            if "compose up --detach --no-build" in call
        )
        health = next(
            index
            for index, call in enumerate(calls)
            if call.startswith("docker|inspect --format")
        )

        self.assertLess(backup, merge)
        self.assertEqual(len(builds), 7)
        self.assertLess(merge, builds[0])
        self.assertLess(builds[-1], first_stop)
        self.assertLess(first_stop, migrate)
        self.assertLess(migrate, start)
        self.assertLess(start, health)
        self.assertIn(f"{OLD_COMMIT} -> {TARGET_COMMIT}", result.stdout)

    def test_update_script_refuses_a_dirty_checkout_before_backup(self) -> None:
        result, calls = run_update_script(
            environment={"GIT_STATUS_OUTPUT": " M compose.yaml\n"}
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("local changes", result.stderr)
        self.assertNotIn(f"git|merge --ff-only {TARGET_COMMIT}", calls)
        self.assertFalse(any(call.startswith("docker|") for call in calls))

    def test_update_script_refuses_a_concurrent_controller_run(self) -> None:
        result, calls = run_update_script(
            environment={"CREATE_CONTROLLER_LOCK": "1"}
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("deployment controller is running", result.stderr)
        self.assertFalse(any(call.startswith("docker|") for call in calls))

    def test_update_build_failure_leaves_existing_services_running(self) -> None:
        result, calls = run_update_script(
            environment={
                "DOCKER_FAIL_MATCH": (
                    "compose --progress plain --profile maintenance build web"
                ),
                "DOCKER_FAIL_STATUS": "72",
            }
        )

        self.assertEqual(result.returncode, 72, result.stderr)
        self.assertIn(f"git|merge --ff-only {TARGET_COMMIT}", calls)
        self.assertFalse(any("compose stop --timeout 30" in call for call in calls))

    def test_update_verification_failure_stops_partial_runtime(self) -> None:
        result, calls = run_update_script(
            environment={"WEB_HEALTH_STATUS": "unhealthy"}
        )

        self.assertNotEqual(result.returncode, 0)
        stops = [call for call in calls if "compose stop --timeout 30" in call]
        self.assertEqual(len(stops), 2)
        self.assertIn("stopping all runtime services", result.stderr)

    def test_build_context_excludes_operational_files_and_keeps_project_inputs(
        self,
    ) -> None:
        if shutil.which("docker") is None:
            raise unittest.SkipTest("Docker is unavailable")

        required_inputs = (
            ".env.example",
            ".node-version",
            "apps/web/package.json",
            "compose.yaml",
            "docker/runtime.Dockerfile",
            "package.json",
            "packages/config/package.json",
            "pnpm-lock.yaml",
            "pnpm-workspace.yaml",
            "scripts/check-toolchain.mjs",
            "tests/test_compose_deployment.py",
            "tsconfig.base.json",
        )
        operational_files = (
            ".env",
            "backups/rip-dvd.sqlite",
            "compose.override.yaml",
        )

        with tempfile.TemporaryDirectory() as directory:
            temporary = pathlib.Path(directory)
            context = temporary / "context"
            output = temporary / "output"
            context.mkdir()
            shutil.copy(ROOT / ".dockerignore", context / ".dockerignore")

            for relative_path in (*required_inputs, *operational_files):
                path = context / relative_path
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(f"fixture for {relative_path}\n")

            result = subprocess.run(
                [
                    "docker",
                    "build",
                    "--file",
                    "-",
                    "--output",
                    f"type=local,dest={output}",
                    str(context),
                ],
                input="FROM scratch\nCOPY . /build-context\n",
                capture_output=True,
                check=False,
                text=True,
            )

            self.assertEqual(result.returncode, 0, result.stderr)
            exported_context = output / "build-context"
            for relative_path in operational_files:
                self.assertFalse((exported_context / relative_path).exists())
            for relative_path in required_inputs:
                self.assertTrue((exported_context / relative_path).is_file())

    def test_migration_script_quiesces_runtime_services_before_migrating(self) -> None:
        result, calls = run_compose_script("compose-migrate.sh")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            calls,
            [
                f"{ROOT}||compose stop --timeout 30 archive-worker encode-worker notification-worker web",
                f"{ROOT}||compose --profile maintenance run --rm --no-deps migrate"
            ],
        )

    def test_migration_aborts_before_ddl_when_runtime_quiescence_fails(
        self,
    ) -> None:
        result, calls = run_compose_script(
            "compose-migrate.sh",
            environment={
                "DOCKER_FAIL_MATCH": "compose stop --timeout 30",
                "DOCKER_FAIL_STATUS": "73",
            },
        )

        self.assertEqual(result.returncode, 73, result.stderr)
        self.assertEqual(
            calls,
            [
                f"{ROOT}||compose stop --timeout 30 archive-worker encode-worker notification-worker web"
            ],
        )

    def test_start_script_quiesces_then_migrates_before_starting_services(
        self,
    ) -> None:
        result, calls = run_compose_script("compose-start.sh")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            calls,
            [
                f"{ROOT}||compose stop --timeout 30 archive-worker encode-worker notification-worker web",
                f"{ROOT}||compose --profile maintenance run --rm --no-deps migrate",
                f"{ROOT}||compose up --detach --no-build web archive-worker encode-worker notification-worker",
            ],
        )

    def test_start_script_can_enable_verified_native_linux_io_weights(self) -> None:
        result, calls = run_compose_script(
            "compose-start.sh",
            environment={"RIP_DVD_ENABLE_BLOCK_IO_WEIGHTS": "1"},
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            calls,
            [
                f"{ROOT}||compose stop --timeout 30 archive-worker encode-worker notification-worker web",
                f"{ROOT}||compose --profile maintenance run --rm --no-deps migrate",
                f"{ROOT}||compose --file compose.yaml --file compose.linux-priority.yaml up --detach --no-build web archive-worker encode-worker notification-worker",
            ],
        )

    def test_start_script_reads_io_weight_mode_from_compose_dotenv(self) -> None:
        result, calls = run_compose_script(
            "compose-start.sh",
            environment={
                "DOCKER_COMPOSE_ENVIRONMENT": (
                    "RIP_DVD_ENABLE_BLOCK_IO_WEIGHTS=1"
                ),
            },
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            calls,
            [
                f"{ROOT}||compose stop --timeout 30 archive-worker encode-worker notification-worker web",
                f"{ROOT}||compose --profile maintenance run --rm --no-deps migrate",
                f"{ROOT}||compose --file compose.yaml --file compose.linux-priority.yaml up --detach --no-build web archive-worker encode-worker notification-worker",
            ],
        )

    def test_start_script_rejects_invalid_io_weight_mode_before_migration(self) -> None:
        result, calls = run_compose_script(
            "compose-start.sh",
            environment={"RIP_DVD_ENABLE_BLOCK_IO_WEIGHTS": "sometimes"},
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("must be 0 or 1", result.stderr)
        self.assertEqual(calls, [])

    def test_start_script_rejects_public_bind_with_loopback_trusted_origin(
        self,
    ) -> None:
        result, calls = run_compose_script(
            "compose-start.sh",
            environment={
                "DOCKER_COMPOSE_ENVIRONMENT": "\n".join(
                    (
                        "RIP_DVD_WEB_BIND_ADDRESS=0.0.0.0",
                        "RIP_DVD_WEB_TRUSTED_ORIGIN=http://localhost:3000",
                    )
                ),
            },
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn(
            "RIP_DVD_WEB_BIND_ADDRESS exposes the dashboard beyond loopback",
            result.stderr,
        )
        self.assertIn(
            "RIP_DVD_WEB_TRUSTED_ORIGIN must use the browser-facing origin",
            result.stderr,
        )
        self.assertEqual(calls, [])

    def test_start_script_allows_loopback_backend_with_https_proxy_origin(
        self,
    ) -> None:
        result, calls = run_compose_script(
            "compose-start.sh",
            environment={
                "DOCKER_COMPOSE_ENVIRONMENT": "\n".join(
                    (
                        "RIP_DVD_WEB_BIND_ADDRESS=127.0.0.1",
                        "RIP_DVD_WEB_TRUSTED_ORIGIN=https://dvd.example.test",
                    )
                ),
            },
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            calls,
            [
                f"{ROOT}||compose stop --timeout 30 archive-worker encode-worker notification-worker web",
                f"{ROOT}||compose --profile maintenance run --rm --no-deps migrate",
                f"{ROOT}||compose up --detach --no-build web archive-worker encode-worker notification-worker",
            ],
        )

    def test_start_script_allows_public_bind_with_public_trusted_origin(
        self,
    ) -> None:
        result, calls = run_compose_script(
            "compose-start.sh",
            environment={
                "DOCKER_COMPOSE_ENVIRONMENT": "\n".join(
                    (
                        "RIP_DVD_WEB_BIND_ADDRESS=0.0.0.0",
                        "RIP_DVD_WEB_TRUSTED_ORIGIN=https://dvd.example.test",
                    )
                ),
            },
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            calls,
            [
                f"{ROOT}||compose stop --timeout 30 archive-worker encode-worker notification-worker web",
                f"{ROOT}||compose --profile maintenance run --rm --no-deps migrate",
                f"{ROOT}||compose up --detach --no-build web archive-worker encode-worker notification-worker",
            ],
        )

    def test_failed_runtime_start_requiesces_partial_services_for_safe_retry(
        self,
    ) -> None:
        result, calls = run_compose_script(
            "compose-start.sh",
            environment={
                "DOCKER_FAIL_MATCH": "compose up --detach",
                "DOCKER_FAIL_STATUS": "42",
            },
        )

        self.assertEqual(result.returncode, 42, result.stderr)
        self.assertEqual(
            calls,
            [
                f"{ROOT}||compose stop --timeout 30 archive-worker encode-worker notification-worker web",
                f"{ROOT}||compose --profile maintenance run --rm --no-deps migrate",
                f"{ROOT}||compose up --detach --no-build web archive-worker encode-worker notification-worker",
                f"{ROOT}||compose stop --timeout 30 archive-worker encode-worker notification-worker web",
            ],
        )
        self.assertIn("runtime startup failed", result.stderr.lower())

    def test_retry_after_failed_start_repeats_the_safe_upgrade_sequence(
        self,
    ) -> None:
        failed, _ = run_compose_script(
            "compose-start.sh",
            environment={"DOCKER_FAIL_MATCH": "compose up --detach"},
        )
        retried, retry_calls = run_compose_script("compose-start.sh")

        self.assertNotEqual(failed.returncode, 0)
        self.assertEqual(retried.returncode, 0, retried.stderr)
        self.assertEqual(
            retry_calls,
            [
                f"{ROOT}||compose stop --timeout 30 archive-worker encode-worker notification-worker web",
                f"{ROOT}||compose --profile maintenance run --rm --no-deps migrate",
                f"{ROOT}||compose up --detach --no-build web archive-worker encode-worker notification-worker",
            ],
        )

    def test_stop_script_preserves_containers_networks_and_volumes(self) -> None:
        result, calls = run_compose_script("compose-stop.sh")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            calls,
            [
                f"{ROOT}||compose stop --timeout 30 archive-worker encode-worker notification-worker web"
            ],
        )

    def test_backup_script_prepares_an_explicit_host_destination(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            backup_directory = pathlib.Path(directory) / "sqlite-backups"
            result, calls = run_compose_script(
                "compose-backup.sh",
                environment={
                    "RIP_DVD_BACKUP_HOST_PATH": str(backup_directory),
                },
            )

            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(backup_directory.is_dir())
            self.assertEqual(
                calls,
                [
                    f"{ROOT}|{backup_directory.resolve()}|compose --profile maintenance run --rm --no-deps backup"
                ],
            )

    def test_backup_script_reads_destination_from_compose_dotenv(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            backup_directory = pathlib.Path(directory) / "sqlite backups"
            result, calls = run_compose_script(
                "compose-backup.sh",
                environment={
                    "DOCKER_COMPOSE_ENVIRONMENT": (
                        f"RIP_DVD_BACKUP_HOST_PATH={backup_directory}"
                    ),
                },
            )

            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(backup_directory.is_dir())
            self.assertEqual(
                calls,
                [
                    f"{ROOT}|{backup_directory.resolve()}|compose --profile maintenance run --rm --no-deps backup"
                ],
            )

    def test_maintenance_services_mount_only_the_state_they_operate_on(self) -> None:
        config = compose_config("maintenance")
        services = config["services"]

        migrate = services["migrate"]
        self.assertEqual(
            migrate["volumes"],
            [
                {
                    "type": "volume",
                    "source": "rip-dvd-data",
                    "target": "/data",
                    "volume": {},
                }
            ],
        )

        backup = services["backup"]
        self.assertEqual(
            [
                (volume["type"], volume["source"], volume["target"],
                 volume.get("read_only", False))
                for volume in backup["volumes"]
            ],
            [
                ("volume", "rip-dvd-data", "/data", False),
                ("bind", str(ROOT / "backups"), "/backups", False),
            ],
        )
        self.assertNotIn("devices", migrate)
        self.assertNotIn("devices", backup)

    def test_workers_have_role_ordered_cpu_io_and_process_priorities(self) -> None:
        services = compose_config()["services"]
        web = services["web"]
        archive = services["archive-worker"]
        encode = services["encode-worker"]

        self.assertNotIn("cpu_shares", web)
        self.assertNotIn("blkio_config", web)
        self.assertNotIn("RIP_DVD_WORKER_NICE_LEVEL", web["environment"])

        self.assertEqual(archive["cpu_shares"], 512)
        self.assertNotIn("blkio_config", archive)
        self.assertEqual(archive["environment"]["RIP_DVD_WORKER_NICE_LEVEL"], "10")
        self.assertEqual(archive["environment"]["RIP_DVD_WORKER_IONICE_CLASS"], "2")
        self.assertEqual(archive["environment"]["RIP_DVD_WORKER_IONICE_LEVEL"], "7")

        self.assertEqual(encode["cpu_shares"], 128)
        self.assertNotIn("blkio_config", encode)
        self.assertEqual(encode["environment"]["RIP_DVD_WORKER_NICE_LEVEL"], "19")
        self.assertEqual(encode["environment"]["RIP_DVD_WORKER_IONICE_CLASS"], "3")
        self.assertEqual(encode["environment"]["RIP_DVD_WORKER_IONICE_LEVEL"], "7")

        native_linux = compose_config(
            files=("compose.yaml", "compose.linux-priority.yaml")
        )["services"]
        self.assertEqual(native_linux["archive-worker"]["blkio_config"]["weight"], 500)
        self.assertEqual(native_linux["encode-worker"]["blkio_config"]["weight"], 100)

    def test_worker_entrypoint_applies_configured_process_priorities(self) -> None:
        result, priority_calls = run_worker_entrypoint(
            ionice_class="2",
            nice_level="10",
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertRegex(priority_calls[0], r"^ionice\|-c 2 -n 7 -p [0-9]+$")
        self.assertEqual(priority_calls[1], "nice|-n 10 node worker.js")

    def test_worker_entrypoint_keeps_running_when_host_ionice_is_unsupported(
        self,
    ) -> None:
        result, priority_calls = run_worker_entrypoint(
            ionice_class="3",
            nice_level="19",
            ionice_exit=73,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("continuing with CPU nice priority only", result.stderr)
        self.assertEqual(priority_calls[-1], "nice|-n 19 node worker.js")

    def test_deployment_documentation_covers_host_setup_and_state_recovery(
        self,
    ) -> None:
        readme = (ROOT / "README.md").read_text()
        environment_example = (ROOT / ".env.example").read_text()

        for script in (
            "scripts/update.sh",
            "scripts/deploy.mjs",
            "scripts/compose-build.sh",
            "scripts/compose-migrate.sh",
            "scripts/compose-start.sh",
            "scripts/compose-stop.sh",
            "scripts/compose-backup.sh",
            "scripts/optical-drive-mapping.mjs",
        ):
            self.assertIn(script, readme)
        for expectation in (
            "Never run `docker compose down --volumes`",
            "SQLite online backup API",
            "Stop all runtime services before restoring",
            "remain stopped after a failed migration or startup",
            "UID/GID 1000",
            "`/dev/sr0`",
            "`/dev/sg1`",
            "compose.hardware.example.yaml",
            "optical-drives.example.json",
            ".local/optical-drives.json",
            "RIP_DVD_OPTICAL_DEVICE_GID",
            "read-only",
            "`cpu_shares`",
            "`blkio_config.weight`",
            "I/O scheduler",
        ):
            self.assertIn(expectation, readme)

        for setting in (
            "RIP_DVD_BACKUP_HOST_PATH=./backups",
            "RIP_DVD_OPTICAL_DEVICE_GID=24",
            "RIP_DVD_ARCHIVE_CSS_DEVICE_PATH=/dev/sg1",
            "RIP_DVD_ARCHIVE_CPU_SHARES=512",
            "RIP_DVD_ARCHIVE_NICE_LEVEL=10",
            "RIP_DVD_ENCODE_CPU_SHARES=128",
            "RIP_DVD_ENCODE_NICE_LEVEL=19",
        ):
            self.assertIn(setting, environment_example)

    @unittest.skipUnless(shutil.which("sqlite3"), "sqlite3 is unavailable")
    def test_backup_tool_captures_committed_wal_state_in_a_verified_snapshot(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            database_path = root / "rip-dvd.sqlite"
            backup_directory = root / "backups"
            backup_directory.mkdir()

            database = sqlite3.connect(database_path)
            self.addCleanup(database.close)
            self.assertEqual(
                database.execute("PRAGMA journal_mode = WAL").fetchone(), ("wal",)
            )
            database.execute("CREATE TABLE archive_jobs (id TEXT PRIMARY KEY)")
            database.execute("INSERT INTO archive_jobs VALUES ('archive-job-18')")
            database.commit()

            result = subprocess.run(
                ["sh", str(ROOT / "docker" / "backup-sqlite.sh")],
                capture_output=True,
                check=False,
                env={
                    "PATH": (
                        f"{pathlib.Path(shutil.which('sqlite3')).parent}:/usr/bin:/bin"
                    ),
                    "RIP_DVD_BACKUP_DIRECTORY": str(backup_directory),
                    "RIP_DVD_DATABASE_PATH": str(database_path),
                },
                text=True,
            )

            self.assertEqual(result.returncode, 0, result.stderr)
            backups = list(backup_directory.glob("rip-dvd-*.sqlite"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(backups[0].stat().st_mode & 0o777, 0o600)
            with sqlite3.connect(backups[0]) as snapshot:
                self.assertEqual(
                    snapshot.execute("PRAGMA integrity_check").fetchone(), ("ok",)
                )
                self.assertEqual(
                    snapshot.execute("SELECT id FROM archive_jobs").fetchone(),
                    ("archive-job-18",),
                )
            self.assertEqual(list(backup_directory.glob("*.partial*")), [])

    @unittest.skipUnless(shutil.which("sqlite3"), "sqlite3 is unavailable")
    def test_backup_tool_cleans_partial_artifacts_when_integrity_check_fails(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            database_path = root / "rip-dvd.sqlite"
            backup_directory = root / "backups"
            backup_directory.mkdir()
            sqlite3_path = shutil.which("sqlite3")
            self.assertIsNotNone(sqlite3_path)

            with sqlite3.connect(database_path) as database:
                database.execute("CREATE TABLE archive_jobs (id TEXT PRIMARY KEY)")

            sqlite3_wrapper = root / "sqlite3"
            sqlite3_wrapper.write_text(
                "#!/bin/sh\n"
                "if [ \"$#\" -eq 2 ] && "
                "[ \"$2\" = 'PRAGMA integrity_check;' ]; then\n"
                "  : > \"$1-wal\"\n"
                "  : > \"$1-shm\"\n"
                "  printf 'corrupt\\n'\n"
                "  exit 0\n"
                "fi\n"
                "exec \"$REAL_SQLITE3\" \"$@\"\n"
            )
            sqlite3_wrapper.chmod(0o755)

            result = subprocess.run(
                ["sh", str(ROOT / "docker" / "backup-sqlite.sh")],
                capture_output=True,
                check=False,
                env={
                    "PATH": f"{root}:/usr/bin:/bin",
                    "REAL_SQLITE3": str(sqlite3_path),
                    "RIP_DVD_BACKUP_DIRECTORY": str(backup_directory),
                    "RIP_DVD_DATABASE_PATH": str(database_path),
                },
                text=True,
            )

            self.assertNotEqual(result.returncode, 0)
            self.assertIn("SQLite backup integrity check failed", result.stderr)
            self.assertEqual(list(backup_directory.glob("*.partial*")), [])
            self.assertEqual(list(backup_directory.glob("rip-dvd-*.sqlite")), [])

    def test_deployment_tools_image_is_separate_from_the_web_runtime(self) -> None:
        dockerfile = (ROOT / "docker" / "runtime.Dockerfile").read_text()
        web_runtime = dockerfile_stage(dockerfile, "web")
        deployment_runtime = dockerfile_stage(dockerfile, "deployment-tools")
        archive_runtime = dockerfile_stage(dockerfile, "archive-worker")
        encode_runtime = dockerfile_stage(dockerfile, "encode-worker")

        self.assertNotIn("sqlite3", web_runtime)
        self.assertNotIn("lsdvd", web_runtime)
        self.assertNotIn("handbrake-cli", web_runtime)
        self.assertIn("sqlite3", deployment_runtime)
        self.assertIn("scripts/migrate-database.mjs", deployment_runtime)
        self.assertIn("scripts/backup-sqlite.sh", deployment_runtime)
        self.assertIn("USER node", deployment_runtime)
        self.assertIn("lsdvd sg3-utils util-linux", archive_runtime)
        self.assertIn("handbrake-cli", archive_runtime)
        self.assertIn("handbrake-cli ffmpeg util-linux", encode_runtime)
        self.assertNotIn("lsdvd", encode_runtime)


if __name__ == "__main__":
    unittest.main()
