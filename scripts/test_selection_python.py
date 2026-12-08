import json
import os
import subprocess
import tempfile
import unittest
from importlib.metadata import PackagePath
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

import selection_python


class WheelFileTests(unittest.TestCase):
    def test_only_runtime_files_from_the_selected_distribution(self):
        cases = {
            ("requests", "requests/sessions.py"): True,
            ("requests", "requests-2.33.0.dist-info/METADATA"): True,
            ("requests", "unrelated-2.33.0.dist-info/METADATA"): False,
            ("requests", "requests-2.33.0.dist-info/direct_url.json"): False,
            ("requests", "requests/__pycache__/sessions.pyc"): False,
            ("requests", "../Scripts/normalizer.exe"): False,
            ("requests", "requests/../../private.py"): False,
            ("requests", "requests/local.pth"): False,
            ("certifi", "certifi/cacert.pem"): True,
            ("certifi", "certifi/private.pem"): False,
            ("charset-normalizer", "81d243bd2c585b0f4821__mypyc.cp312-win_amd64.pyd"): True,
        }
        for (name, path), accepted in cases.items():
            with self.subTest(name=name, path=path):
                self.assertEqual(selection_python.wheel_file(name, PackagePath(path)), accepted)


@unittest.skipUnless(os.name == "nt", "portable runtime is prepared on Windows")
class PortableRuntimeTests(unittest.TestCase):
    def test_complete_cache_supports_sibling_imports_and_reuse(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / "tools"
            executable = selection_python.research_python(cache)
            self.assertEqual(selection_python.research_python(cache), executable)
            self.assertEqual(list(cache.iterdir()), [executable.parent])
            manifest = json.loads((executable.parent / "runtime.json").read_text(encoding="utf-8"))
            self.assertEqual(set(manifest["packages"]), set(selection_python.PACKAGES))
            with ZipFile(next(executable.parent.glob("python*.zip"))) as archive:
                self.assertNotIn("sitecustomize.py", archive.namelist())
                self.assertFalse(any(name.startswith("site-packages/") for name in archive.namelist()))
            (root / "sibling.py").write_text("answer = 42", encoding="utf-8")
            probe = root / "probe.py"
            probe.write_text(
                "import sqlite3, ssl, sys, requests\n"
                "from pathlib import Path\n"
                "from bs4 import BeautifulSoup\n"
                "from PIL import Image\n"
                "from sibling import answer\n"
                "assert answer == 42 and Path(sys.prefix) == Path(sys.executable).parent\n"
                "assert Path(requests.certs.where()).is_file()\n"
                "assert BeautifulSoup('<b>OK</b>', 'html.parser').b.text == 'OK'\n"
                "Image.new('RGB', (1, 1))\n", encoding="utf-8")
            subprocess.run([str(executable), "-E", "-s", "-B", "-X", "utf8", str(probe)],
                           cwd=root, check=True, capture_output=True, timeout=30)

    def test_failed_preparation_leaves_no_visible_partial_runtime(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "tools"
            with patch.object(selection_python, "copy_interpreter", side_effect=OSError("test")):
                with self.assertRaises(OSError):
                    selection_python.research_python(cache)
            self.assertEqual(list(cache.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
