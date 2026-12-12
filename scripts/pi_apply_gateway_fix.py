#!/usr/bin/env python3
"""
pi_apply_gateway_fix.py — add the 12 Dec 2026 gateway fix to the
gateway_service.py that is ACTUALLY on the Pi, keeping any local changes.

What it adds (same code as commit 0014b74 in GitHub):
  1. a 3-second time limit on every Modbus reply, so a device that talks
     without being asked (or noise) can no longer freeze the gateway;
  2. a "WATCHDOG=1" ping to systemd after every poll cycle, so systemd can
     restart a frozen gateway (needs WatchdogSec= in the service).

Safety:
  - It only edits the file if both insertion points are found exactly once;
    otherwise it changes nothing and says so.
  - It makes a timestamped backup first, compiles the result, and only then
    replaces the live file.  Running it twice does nothing the second time.

Usage (on the Pi):  python3 pi_apply_gateway_fix.py [path]
         default path: /home/pi/gateway/gateway_service.py
"""
import os
import py_compile
import re
import shutil
import sys
import time

PATH = sys.argv[1] if len(sys.argv) > 1 else "/home/pi/gateway/gateway_service.py"
MARK = "# Modbus reply time limit  (added 12 Dec 2026)"

# Insertion point 1: right after the log file handler is attached.
ANCHOR_1 = 'log.addHandler(_file_handler)\n'
BLOCK_1 = '\n\n# ---------------------------------------------------------------------------\n# Modbus reply time limit  (added 12 Dec 2026)\n#\n# WHY: pymodbus 3.13.1 waits for a reply in a loop that only ends when a valid\n# reply arrives, or when the line has been quiet for `timeout` (1 s).  If bytes\n# keep arriving — a device talking without being asked, or electrical noise —\n# the line is never quiet, so the loop never ends.  It also re-checks the whole\n# growing buffer on every new byte, which burns CPU.  On 11–12 Dec 2026 this\n# froze the gateway on the water-meter bus (/dev/ttyUSB2): twice for 5–15\n# minutes and then for over 3 hours (process at 85 % CPU, last log line\n# "Bus /dev/ttyUSB2: Modbus connected").\n#\n# FIX: the same loop, copied from pymodbus 3.13.1, plus two limits:\n#   REPLY_DEADLINE_S — give up on a reply after this many seconds in total;\n#   REPLY_MAX_BYTES  — give up if more bytes pile up than any valid reply has.\n# Giving up raises the same TimeoutError pymodbus raises for "no reply", so the\n# normal path takes over: pymodbus retries, then read_modbus() logs\n# "Skipping — no data this cycle" and the gateway moves on to the next device.\n# The patch is only applied to the exact pymodbus version it was copied from.\n# ---------------------------------------------------------------------------\nimport asyncio                                   # pymodbus uses asyncio\'s TimeoutError\nimport pymodbus\nfrom pymodbus.transaction.transaction import TransactionManager\n\nREPLY_DEADLINE_S = 3.0    # a normal reply takes well under 0.5 s at 9600 baud\nREPLY_MAX_BYTES  = 1024   # the largest valid Modbus RTU reply is 256 bytes\n\n\ndef _sync_get_response_with_limits(self, dev_id, tid):\n    """pymodbus 3.13.1 TransactionManager.sync_get_response + two limits."""\n    deadline = time.monotonic() + REPLY_DEADLINE_S\n    databuffer = b\'\'\n    while True:\n        # NEW: stop waiting if the reply is taking too long or junk piles up.\n        if time.monotonic() > deadline or len(databuffer) > REPLY_MAX_BYTES:\n            log.warning(\n                "Modbus reply limit hit (slave %s, %d stray byte(s) buffered) — "\n                "treating it as no reply", dev_id, len(databuffer),\n            )\n            raise asyncio.exceptions.TimeoutError()\n\n        # Unchanged from pymodbus 3.13.1 from here on.\n        if not (data := self.sync_client.recv(None)):\n            raise asyncio.exceptions.TimeoutError()\n\n        if self.sent_buffer:\n            if data.startswith(self.sent_buffer):\n                data = data[len(self.sent_buffer):]\n                self.sent_buffer = b""\n            elif self.sent_buffer.startswith(data):\n                self.sent_buffer = self.sent_buffer[len(data):]\n                continue\n            else:\n                self.sent_buffer = b""\n            if not data:\n                continue\n\n        databuffer += data\n        used_len, pdu = self.framer.handleFrame(\n            self.trace_packet(False, databuffer), dev_id, tid\n        )\n        databuffer = databuffer[used_len:]\n        if pdu:\n            return self.trace_pdu(False, pdu)\n\n\nif pymodbus.__version__ == "3.13.1":\n    TransactionManager.sync_get_response = _sync_get_response_with_limits\nelse:\n    log.warning(\n        "pymodbus %s is installed: the Modbus reply time limit was written for "\n        "3.13.1 and is NOT active.  A chattering bus could freeze the gateway "\n        "(the systemd watchdog would still restart it).", pymodbus.__version__,\n    )\n\n\n# ---------------------------------------------------------------------------\n# systemd watchdog ping  (added 12 Dec 2026)\n#\n# With "WatchdogSec=" in the service, systemd restarts the gateway if it does\n# not hear "WATCHDOG=1" in time.  We send it after every completed poll cycle,\n# so a gateway that freezes for ANY reason is restarted automatically instead\n# of sitting there for hours.  Without systemd (manual runs) this does nothing.\n# ---------------------------------------------------------------------------\nimport socket\n\n\ndef sd_notify(message: str) -> None:\n    """Send a status message (e.g. "WATCHDOG=1") to systemd, if it asked for one."""\n    address = os.environ.get("NOTIFY_SOCKET")   # set by systemd when WatchdogSec is on\n    if not address:\n        return\n    if address.startswith("@"):                  # "abstract" socket name\n        address = "\\0" + address[1:]\n    try:\n        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:\n            sock.connect(address)\n            sock.sendall(message.encode())\n    except OSError as exc:\n        log.debug("sd_notify(%s) failed: %s", message, exc)\n'

# Insertion point 2: right after the failure counter is reset at the end of a
# completed poll cycle (the indented one inside the loop, not the first one).
ANCHOR_2 = re.compile(r"^            _consecutive_failures = 0\n", re.M)
LINE_2 = '\n            # Tell systemd we are alive (see "systemd watchdog ping" above).\n            sd_notify("WATCHDOG=1")' + "\n"


def main():
    src = open(PATH, encoding="utf-8").read()
    if MARK in src:
        print("Fix already present in", PATH, "- nothing to do.")
        return 0
    if src.count(ANCHOR_1) != 1:
        print("STOP: insertion point 1 found %d times (need exactly 1). Nothing changed." % src.count(ANCHOR_1))
        return 1
    hits = ANCHOR_2.findall(src)
    if len(hits) != 1:
        print("STOP: insertion point 2 found %d times (need exactly 1). Nothing changed." % len(hits))
        return 1

    new = src.replace(ANCHOR_1, ANCHOR_1 + BLOCK_1, 1)
    m = ANCHOR_2.search(new)
    new = new[:m.end()] + LINE_2 + new[m.end():]

    backup = PATH + ".bak-" + time.strftime("%Y-%m-%d_%H%M%S")
    shutil.copy2(PATH, backup)
    tmp = PATH[:-3] + "_fixed_tmp.py"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(new)
    try:
        py_compile.compile(tmp, doraise=True)
    except py_compile.PyCompileError as exc:
        os.remove(tmp)
        print("STOP: the patched file does not compile. Nothing changed.", exc)
        return 1
    shutil.copymode(PATH, tmp)
    os.replace(tmp, PATH)
    print("Fix applied to", PATH)
    print("Backup of the previous file:", backup)
    return 0


if __name__ == "__main__":
    sys.exit(main())
