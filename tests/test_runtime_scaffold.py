import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]


def run_smoke_with_docker_stub(
    stub_body: str,
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    with tempfile.TemporaryDirectory() as directory:
        temporary = pathlib.Path(directory)
        calls = temporary / "calls"
        docker = temporary / "docker"
        docker.write_text(
            '#!/bin/sh\nprintf "%s\\n" "$*" >> "$DOCKER_CALL_LOG"\n' + stub_body
        )
        docker.chmod(0o755)
        environment = {
            **os.environ,
            "COMPOSE_PROJECT_NAME": "fresh-test-project",
            "DOCKER_CALL_LOG": str(calls),
            "PATH": f"{temporary}:{os.environ['PATH']}",
        }

        result = subprocess.run(
            ["sh", str(ROOT / "scripts" / "smoke-compose-workers.sh"), "named"],
            capture_output=True,
            check=False,
            env=environment,
            text=True,
        )
        return result, calls.read_text().splitlines()


def resolved_project_name(calls: list[str]) -> str:
    prefix = "ps --all --quiet --filter label=com.docker.compose.project="
    return calls[0].removeprefix(prefix)


class RuntimeScaffoldTests(unittest.TestCase):
    def test_compose_runtime_paths_are_fixed_to_persistent_mounts(self) -> None:
        compose = (ROOT / "compose.yaml").read_text()

        expected_paths = {
            "RIP_DVD_DATABASE_PATH": "/data/rip-dvd.sqlite",
            "RIP_DVD_MEDIA_LIBRARY_PATH": "/media/movies",
            "RIP_DVD_ORIGINALS_LIBRARY_PATH": "/media/originals",
        }
        for variable, path in expected_paths.items():
            self.assertIn(f"{variable}: {path}", compose)
            self.assertNotIn(f"${{{variable}", compose)
        self.assertEqual(compose.count("*runtime-environment"), 5)

    def test_compose_environment_example_does_not_expose_container_paths(self) -> None:
        example = (ROOT / ".env.example").read_text()

        for variable in (
            "RIP_DVD_DATABASE_PATH",
            "RIP_DVD_MEDIA_LIBRARY_PATH",
            "RIP_DVD_ORIGINALS_LIBRARY_PATH",
        ):
            self.assertNotIn(f"{variable}=", example)

    def test_web_defaults_to_a_loopback_only_trusted_origin(self) -> None:
        compose = (ROOT / "compose.yaml").read_text()
        example = (ROOT / ".env.example").read_text()

        self.assertIn(
            '"${RIP_DVD_WEB_BIND_ADDRESS:-127.0.0.1}:${RIP_DVD_WEB_PORT:-3000}:3000"',
            compose,
        )
        self.assertIn(
            "RIP_DVD_WEB_TRUSTED_ORIGIN: ${RIP_DVD_WEB_TRUSTED_ORIGIN:-http://localhost:${RIP_DVD_WEB_PORT:-3000}}",
            compose,
        )
        self.assertIn("RIP_DVD_WEB_BIND_ADDRESS=127.0.0.1", example)
        self.assertIn(
            "# RIP_DVD_WEB_TRUSTED_ORIGIN=http://dvd-host.example:3000",
            example,
        )

    @unittest.skipUnless(shutil.which("docker"), "Docker Compose is unavailable")
    def test_web_trusted_origin_follows_the_published_port(self) -> None:
        environment = {**os.environ, "RIP_DVD_WEB_PORT": "4321"}
        result = subprocess.run(
            ["docker", "compose", "config", "--format", "json"],
            cwd=ROOT,
            capture_output=True,
            check=False,
            env=environment,
            text=True,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        config = json.loads(result.stdout)
        web = config["services"]["web"]
        self.assertEqual(
            web["environment"]["RIP_DVD_WEB_TRUSTED_ORIGIN"],
            "http://localhost:4321",
        )
        self.assertEqual(web["ports"][0]["host_ip"], "127.0.0.1")
        self.assertEqual(web["ports"][0]["published"], "4321")

    def test_archive_worker_receives_only_the_configured_optical_device(self) -> None:
        compose = (ROOT / "compose.yaml").read_text()

        self.assertIn(
            '"${RIP_DVD_ARCHIVE_DEVICE_PATH:-/dev/sr0}:${RIP_DVD_ARCHIVE_DEVICE_PATH:-/dev/sr0}:r"',
            compose,
        )
        self.assertIn(
            '"${RIP_DVD_ARCHIVE_CSS_DEVICE_PATH:-/dev/sg1}:${RIP_DVD_ARCHIVE_CSS_DEVICE_PATH:-/dev/sg1}:r"',
            compose,
        )

    def test_archive_worker_builds_a_verified_libdvdcss_reader(self) -> None:
        dockerfile = (ROOT / "docker" / "runtime.Dockerfile").read_text()
        reader = (ROOT / "docker" / "dvdcss-reader.c").read_text()

        self.assertIn("ARG LIBDVDCSS_VERSION=1.6.0", dockerfile)
        self.assertIn(
            "ARG LIBDVDCSS_SHA256="
            "7ea556c846b7bfc32d47b41cae56d1863a6b6d5f706bb162778d6f298490977c",
            dockerfile,
        )
        self.assertIn("sha256sum --check --strict", dockerfile)
        self.assertIn("--libdir=lib", dockerfile)
        self.assertIn("rip-dvd-dvdcss-reader", dockerfile)
        self.assertIn("/usr/share/doc/rip-dvd-dvdcss-reader/COPYING", dockerfile)
        self.assertIn(
            "/usr/share/doc/rip-dvd-dvdcss-reader/dvdcss-reader.c",
            dockerfile,
        )
        self.assertIn(
            "/usr/share/doc/rip-dvd-dvdcss-reader/libdvdcss-sg-io.c",
            dockerfile,
        )
        self.assertIn("CFLAGS=\"-include /tmp/libdvdcss-sg-io.h\"", dockerfile)
        self.assertIn("#define READ_BLOCKS 31", reader)

    def test_archive_worker_packages_a_css_enabled_lsdvd_command(self) -> None:
        dockerfile = (ROOT / "docker" / "runtime.Dockerfile").read_text()
        command = (ROOT / "docker" / "lsdvd-with-css.sh").read_text()

        self.assertIn("--default-library=shared", dockerfile)
        self.assertIn("' dvdcss_open$'", dockerfile)
        self.assertIn("/usr/local/lib/libdvdcss.so.2", dockerfile)
        self.assertIn("/usr/local/lib/libdvdcss-sg-io.so.0", dockerfile)
        self.assertIn(
            "COPY docker/lsdvd-with-css.sh /usr/local/bin/rip-dvd-lsdvd",
            dockerfile,
        )
        self.assertIn(
            "chmod 0555 /usr/local/bin/rip-dvd-handbrake "
            "/usr/local/bin/rip-dvd-lsdvd",
            dockerfile,
        )
        self.assertIn("LD_LIBRARY_PATH=/usr/local/lib", command)
        self.assertIn("exec /usr/bin/lsdvd", command)

    def test_encode_worker_packages_and_checks_css_enabled_handbrake(self) -> None:
        dockerfile = (ROOT / "docker" / "runtime.Dockerfile").read_text()
        entrypoint = (ROOT / "docker" / "encode-worker-entrypoint.sh").read_text()
        encode_runtime = dockerfile.split(
            "FROM encode-worker-runtime-base AS encode-worker", maxsplit=1
        )[1]

        self.assertIn(
            "/usr/local/lib/libdvdcss.so.2.4.0 /usr/local/lib/libdvdcss.so.2",
            encode_runtime,
        )
        self.assertIn("/usr/local/lib/libdvdcss-sg-io.so.0", encode_runtime)
        self.assertIn(
            "COPY docker/handbrake-with-css.sh /usr/local/bin/rip-dvd-handbrake",
            encode_runtime,
        )
        self.assertIn("ldconfig -p | grep --quiet 'libdvdcss.so.2'", encode_runtime)
        self.assertIn('ENV DVDCSS_CACHE="off"', encode_runtime)
        self.assertIn(
            'ENTRYPOINT ["sh", "/app/scripts/encode-worker-entrypoint.sh"]',
            encode_runtime,
        )
        self.assertIn("/usr/local/bin/rip-dvd-handbrake", entrypoint)
        self.assertIn('RIP_DVD_HANDBRAKE_VERSION="1.9.2"', dockerfile)
        self.assertIn(
            "COPY --from=worker-runtime-base --chown=node:node /app /app",
            dockerfile,
        )
        self.assertIn("handbrake_package_version", entrypoint)
        self.assertIn("/usr/local/lib/libdvdcss.so.2", entrypoint)
        self.assertIn("worker-priority-entrypoint.sh", entrypoint)

    def test_worker_smoke_uses_configured_command_and_bounded_shutdown(self) -> None:
        smoke = (ROOT / "scripts" / "smoke-compose-workers.sh").read_text()

        self.assertIn('compose up --detach --no-deps "$service"', smoke)
        self.assertIn('compose stop --timeout 10 "$service"', smoke)
        self.assertIn('while [ "$attempt" -lt "$readiness_attempts" ]', smoke)
        self.assertIn('"$shutdown_message"', smoke)
        self.assertNotIn('node "$entry_point"', smoke)

    def test_worker_smoke_dispatches_complete_worker_descriptors(self) -> None:
        smoke = (ROOT / "scripts" / "smoke-compose-workers.sh").read_text()

        self.assertIn('worker_roles="archive encode notification"', smoke)
        self.assertIn("worker_service=archive-worker", smoke)
        self.assertIn("worker_writable_path=/media/originals", smoke)
        self.assertIn('worker_ready_message="Archive worker ready"', smoke)
        self.assertIn(
            'worker_shutdown_message="Archive worker received SIGTERM; stopping"',
            smoke,
        )
        self.assertIn("worker_service=encode-worker", smoke)
        self.assertIn("worker_writable_path=/media/movies", smoke)
        self.assertIn('worker_ready_message="Encode worker ready"', smoke)
        self.assertIn(
            'worker_shutdown_message="Encode worker received SIGTERM; stopping"',
            smoke,
        )
        self.assertIn("worker_service=notification-worker", smoke)
        self.assertIn("worker_writable_path=/data", smoke)
        self.assertIn('worker_ready_message="Notification dispatcher started"', smoke)
        self.assertIn(
            'worker_shutdown_message="Notification worker received SIGTERM; stopping"',
            smoke,
        )
        self.assertIn('smoke_worker "$worker_role"', smoke)
        self.assertNotIn("IFS='|'", smoke)
        self.assertNotIn("smoke_worker \\\n    archive-worker", smoke)

    def test_worker_smoke_fails_closed_on_project_and_marker_collisions(self) -> None:
        smoke = (ROOT / "scripts" / "smoke-compose-workers.sh").read_text()

        self.assertIn('/dev/urandom', smoke)
        self.assertIn('label=com.docker.compose.project="$candidate"', smoke)
        self.assertIn('test ! -e "$marker"', smoke)
        self.assertIn('${run_token}', smoke)

    def test_worker_smoke_stops_when_docker_preflight_fails(self) -> None:
        result, calls = run_smoke_with_docker_stub("exit 17\n")

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("refusing to continue", result.stderr)
        self.assertEqual(len(calls), 1)
        self.assertRegex(
            resolved_project_name(calls),
            r"^fresh-test-project-[0-9a-f]{16}-named$",
        )

    def test_worker_smoke_stops_when_project_resources_exist(self) -> None:
        result, calls = run_smoke_with_docker_stub('printf "existing-container\\n"\n')

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("matching containers already exist", result.stderr)
        self.assertEqual(len(calls), 1)
        self.assertRegex(
            resolved_project_name(calls),
            r"^fresh-test-project-[0-9a-f]{16}-named$",
        )

    def test_explicit_project_base_always_gets_fresh_entropy(self) -> None:
        first_result, first_calls = run_smoke_with_docker_stub("exit 17\n")
        second_result, second_calls = run_smoke_with_docker_stub("exit 17\n")

        self.assertNotEqual(first_result.returncode, 0)
        self.assertNotEqual(second_result.returncode, 0)
        first_project = resolved_project_name(first_calls)
        second_project = resolved_project_name(second_calls)
        self.assertRegex(first_project, r"^fresh-test-project-[0-9a-f]{16}-named$")
        self.assertRegex(second_project, r"^fresh-test-project-[0-9a-f]{16}-named$")
        self.assertNotEqual(first_project, second_project)

    def test_worker_smoke_rejects_an_unlabelled_exact_name_volume(self) -> None:
        result, calls = run_smoke_with_docker_stub(
            'case "$*" in\n'
            '  "volume ls --quiet --filter name="*"_rip-dvd-data$")\n'
            '    printf "unlabelled-volume\\n"\n'
            "    exit 0\n"
            "    ;;\n"
            "esac\n"
            'case "$1" in\n'
            "  ps|volume|network|image) exit 0 ;;\n"
            "  *) exit 17 ;;\n"
            "esac\n"
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("matching volumes already exist", result.stderr)
        self.assertTrue(
            any(
                call.startswith("volume ls --quiet --filter name=^")
                and call.endswith("_rip-dvd-data$")
                for call in calls
            )
        )

    def test_production_sharp_override_is_patched(self) -> None:
        workspace = (ROOT / "pnpm-workspace.yaml").read_text()
        lockfile = (ROOT / "pnpm-lock.yaml").read_text()
        dockerfile = (ROOT / "docker" / "runtime.Dockerfile").read_text()
        standalone_packaging = (ROOT / "scripts" / "copy-standalone-sharp-libraries.sh").read_text()

        self.assertIn("sharp: 0.35.0", workspace)
        self.assertIn("sharp@0.35.0", lockfile)
        self.assertNotIn("sharp@0.34.5", lockfile)
        self.assertIn("@img+sharp-libvips-linux-*", dockerfile)
        self.assertIn("RUN sh scripts/copy-standalone-sharp-libraries.sh", dockerfile)
        self.assertIn('cp -a "$source/." "$destination/"', standalone_packaging)
        self.assertIn("lib/libvips-cpp.so.*", dockerfile)
        self.assertIn("&& ldconfig", dockerfile)


if __name__ == "__main__":
    unittest.main()
