"""Builds an empty wheel, slowly and without needing anything from the network.

Slower than the two seconds py-controller waits after an object change, so that whatever a rebuild
triggers by stopping the instance happens while that rebuild is still running.
"""

import os
import time
import zipfile

DURATION_S = 5

WHEEL = "Wheel-Version: 1.0\nGenerator: slowdemo\nRoot-Is-Purelib: true\nTag: py3-none-any\n"
METADATA = "Metadata-Version: 2.1\nName: slowdemo\nVersion: 1.0.0\n"
RECORD = "slowdemo.py,,\n{0}/METADATA,,\n{0}/WHEEL,,\n{0}/RECORD,,\n"


def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):
    time.sleep(DURATION_S)

    name = "slowdemo-1.0.0-py3-none-any.whl"
    info = "slowdemo-1.0.0.dist-info"

    with zipfile.ZipFile(os.path.join(wheel_directory, name), "w") as wheel:
        wheel.writestr("slowdemo.py", "")
        wheel.writestr(f"{info}/METADATA", METADATA)
        wheel.writestr(f"{info}/WHEEL", WHEEL)
        wheel.writestr(f"{info}/RECORD", RECORD.format(info))

    return name
