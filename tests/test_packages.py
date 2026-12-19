import io
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path


MANAGER_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MANAGER_DIR))
import server  # noqa: E402


class ProfilePackageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.config = self.root / "config"
        self.backups = self.root / "backups"
        self.config.mkdir()
        server.CONFIG_DIR = str(self.config)
        server.CONFIG_FILE = str(self.config / "config.txt")
        server.BACKUP_DIR = str(self.backups)

    def tearDown(self):
        self.temp.cleanup()

    def write(self, relative, data):
        path = self.config / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def test_round_trip_includes_assets_and_external_vst(self):
        self.write("root.txt", b"Include: profiles/room.txt\r\n")
        self.write("profiles/room.txt", b"Convolution: ../impulses/room.wav\r\nVSTPlugin: Library C:\\VST\\Nova.dll\r\n")
        self.write("impulses/room.wav", b"RIFF-test-wave")
        package, manifest = server.build_profile_package("root.txt")
        self.assertEqual({item["path"] for item in manifest["files"]}, {
            "root.txt", "profiles/room.txt", "impulses/room.wav",
        })
        self.assertEqual(manifest["externalDependencies"][0]["type"], "vst2-library")
        imported = self.root / "imported"
        imported.mkdir()
        server.CONFIG_DIR = str(imported)
        server.CONFIG_FILE = str(imported / "config.txt")
        result = server.install_profile_package(package)
        self.assertEqual(result["root"], "root.txt")
        self.assertEqual((imported / "impulses/room.wav").read_bytes(), b"RIFF-test-wave")

    def test_rejects_traversal_and_missing_dependency(self):
        with self.assertRaises(server.ApiError):
            server.normalize_relative_path("../outside.txt")
        self.write("root.txt", b"Include: missing.txt\n")
        with self.assertRaises(server.ApiError) as caught:
            server.build_profile_package("root.txt")
        self.assertEqual(caught.exception.status, 409)

    def test_rejects_include_cycle(self):
        self.write("a.txt", b"Include: b.txt\n")
        self.write("b.txt", b"Include: a.txt\n")
        graph = server.dependency_graph("a.txt")
        self.assertEqual(graph["cycles"][0], ["a.txt", "b.txt", "a.txt"])
        with self.assertRaises(server.ApiError):
            server.build_profile_package("a.txt")

    def test_rejects_tampered_payload(self):
        self.write("root.txt", b"Preamp: -6 dB\n")
        package, _manifest = server.build_profile_package("root.txt")
        source = zipfile.ZipFile(io.BytesIO(package), "r")
        altered = io.BytesIO()
        with source, zipfile.ZipFile(altered, "w", zipfile.ZIP_DEFLATED) as target:
            for name in source.namelist():
                payload = source.read(name)
                if name == "config/root.txt":
                    payload = b"Preamp: +20 dB\n"
                target.writestr(name, payload)
        with self.assertRaises(server.ApiError) as caught:
            server.validate_profile_package(altered.getvalue())
        self.assertIn("Integrit", caught.exception.message)

    def test_overwrite_creates_recoverable_backup(self):
        self.write("root.txt", b"Preamp: -6 dB\n")
        package, _manifest = server.build_profile_package("root.txt")
        self.write("root.txt", b"Preamp: -12 dB\n")
        with self.assertRaises(server.ApiError) as caught:
            server.install_profile_package(package)
        self.assertEqual(caught.exception.status, 409)
        result = server.install_profile_package(package, overwrite=True)
        backup = Path(result["backup"]) / "root.txt"
        self.assertEqual(backup.read_bytes(), b"Preamp: -12 dB\n")
        self.assertEqual((self.config / "root.txt").read_bytes(), b"Preamp: -6 dB\n")

    def test_rejects_case_ambiguous_windows_names(self):
        files = [
            {"path": "Room.txt", "kind": "config", "size": 1, "sha256": server.sha256_bytes(b"a")},
            {"path": "room.txt", "kind": "config", "size": 1, "sha256": server.sha256_bytes(b"b")},
        ]
        manifest = {"schema": server.PACKAGE_SCHEMA, "root": "Room.txt", "files": files}
        package = io.BytesIO()
        with zipfile.ZipFile(package, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("manifest.json", __import__("json").dumps(manifest))
            archive.writestr("config/Room.txt", b"a")
            archive.writestr("config/room.txt", b"b")
        with self.assertRaises(server.ApiError):
            server.validate_profile_package(package.getvalue())


if __name__ == "__main__":
    unittest.main()
