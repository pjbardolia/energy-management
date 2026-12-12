"""
Phase 5b — Production Gateway Service (multi-bus)
==================================================
Polls VFDs and sensors across multiple RS485 buses, buffers every reading to a
local SQLite outbox, and forwards them to the cloud API via HTTPS POST.

Architecture (ADR-006):
    Modbus Poller (per bus) → SQLite outbox buffer → HTTPS Forwarder → POST /data

Supported device models (register maps live in VFD_REGISTER_MAPS below —
hardware specs belong in code, deployment config belongs in config.json):
  - INVT_CHF100A   : 8 registers at 0x3000
  - YASKAWA_A1000  : 5 registers at 0x0023 + extra read at 0x0046 (dc_voltage)
  - YASKAWA_V1000  : same spec as A1000
  - YASKAWA_F7     : same spec as A1000
  - DELTA_CP2000   : 5 registers at 0x2200 (current/freq/dc_voltage/output_voltage)
  - ELECTROSIL_FX438 : 1 register at 138 (process temperature, whole °C)
                     — Jet 27's meter
  - ITHERM_FX438_TENTHS : same register, but the meter sends tenths of a
                     degree (raw / 10) — the 12 meters on Jets 21-26 and
                     28-33, added 2026-11-03
  - EUREKA_EU1000  : magnetic flowmeter — 2 registers at 2001 (instantaneous
                     flow, float32) + extra reads at 2007/2009 (totalizer,
                     uint32 + float32, summed into one flow_totalizer value).
                     Requires ASCII framing + 7 data bits — see bus-level
                     "framer"/"bytesize" keys in config.json (Jet 11's bus).
                     SUPERSEDED for Jet 11 by EUREKA_EU1000_RTU below (kept
                     for rollback — see that spec's comment for why).
  - EUREKA_EU1000_RTU : same physical meter, RTU mode (bench-confirmed
                     2026-09-04) — single register pair at 1284, float32,
                     totalizer only. Standard RTU framing, 8 data bits.

Bus configuration (port, baudrate, devices list) lives in config.json under the
"buses" array — add, remove, or reconfigure any bus without touching this file.

Run manually on Pi to verify:
    python3 gateway_service.py

Run as a managed service (start on boot, auto-restart on crash):
    sudo cp gateway.service /etc/systemd/system/
    sudo systemctl enable --now gateway

See README.md for full deployment instructions.
Hardware context: ADR-007 in docs/architecture-decisions.md.
Transport rationale: ADR-006 in docs/architecture-decisions.md.
"""

import json
import logging
import logging.handlers
import os
import sqlite3
import struct
import time
import traceback
from datetime import datetime, timedelta, timezone

import requests
from pymodbus.client import ModbusSerialClient
from pymodbus.exceptions import ModbusIOException
from pymodbus.framer import FramerType


# ---------------------------------------------------------------------------
# COMPONENT 6 — Logging
# Set up before anything else so every failure at startup is recorded.
# ---------------------------------------------------------------------------

# Place gateway.log beside this script so it works from any working directory.
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
LOG_FILE = os.path.join(_SCRIPT_DIR, "gateway.log")

log = logging.getLogger("gateway")
log.setLevel(logging.DEBUG)   # capture everything; handlers filter by level

# Console handler — INFO and above so the terminal is readable without noise
_console_handler = logging.StreamHandler()
_console_handler.setLevel(logging.INFO)
_console_handler.setFormatter(
    logging.Formatter("%(asctime)s %(levelname)s %(message)s")
)
log.addHandler(_console_handler)

# Rotating file handler — DEBUG level so post-mortem analysis has full detail
# 5 MB × 3 backups = up to ~15 MB of history before oldest is dropped
_file_handler = logging.handlers.RotatingFileHandler(
    LOG_FILE, maxBytes=5 * 1024 * 1024, backupCount=3
)
_file_handler.setLevel(logging.DEBUG)
_file_handler.setFormatter(
    logging.Formatter("%(asctime)s %(levelname)s %(message)s")
)
log.addHandler(_file_handler)


# ---------------------------------------------------------------------------
# Modbus reply time limit  (added 12 Dec 2026)
#
# WHY: pymodbus 3.13.1 waits for a reply in a loop that only ends when a valid
# reply arrives, or when the line has been quiet for `timeout` (1 s).  If bytes
# keep arriving — a device talking without being asked, or electrical noise —
# the line is never quiet, so the loop never ends.  It also re-checks the whole
# growing buffer on every new byte, which burns CPU.  On 11–12 Dec 2026 this
# froze the gateway on the water-meter bus (/dev/ttyUSB2): twice for 5–15
# minutes and then for over 3 hours (process at 85 % CPU, last log line
# "Bus /dev/ttyUSB2: Modbus connected").
#
# FIX: the same loop, copied from pymodbus 3.13.1, plus two limits:
#   REPLY_DEADLINE_S — give up on a reply after this many seconds in total;
#   REPLY_MAX_BYTES  — give up if more bytes pile up than any valid reply has.
# Giving up raises the same TimeoutError pymodbus raises for "no reply", so the
# normal path takes over: pymodbus retries, then read_modbus() logs
# "Skipping — no data this cycle" and the gateway moves on to the next device.
# The patch is only applied to the exact pymodbus version it was copied from.
# ---------------------------------------------------------------------------
import asyncio                                   # pymodbus uses asyncio's TimeoutError
import pymodbus
from pymodbus.transaction.transaction import TransactionManager

REPLY_DEADLINE_S = 3.0    # a normal reply takes well under 0.5 s at 9600 baud
REPLY_MAX_BYTES  = 1024   # the largest valid Modbus RTU reply is 256 bytes


def _sync_get_response_with_limits(self, dev_id, tid):
    """pymodbus 3.13.1 TransactionManager.sync_get_response + two limits."""
    deadline = time.monotonic() + REPLY_DEADLINE_S
    databuffer = b''
    while True:
        # NEW: stop waiting if the reply is taking too long or junk piles up.
        if time.monotonic() > deadline or len(databuffer) > REPLY_MAX_BYTES:
            log.warning(
                "Modbus reply limit hit (slave %s, %d stray byte(s) buffered) — "
                "treating it as no reply", dev_id, len(databuffer),
            )
            raise asyncio.exceptions.TimeoutError()

        # Unchanged from pymodbus 3.13.1 from here on.
        if not (data := self.sync_client.recv(None)):
            raise asyncio.exceptions.TimeoutError()

        if self.sent_buffer:
            if data.startswith(self.sent_buffer):
                data = data[len(self.sent_buffer):]
                self.sent_buffer = b""
            elif self.sent_buffer.startswith(data):
                self.sent_buffer = self.sent_buffer[len(data):]
                continue
            else:
                self.sent_buffer = b""
            if not data:
                continue

        databuffer += data
        used_len, pdu = self.framer.handleFrame(
            self.trace_packet(False, databuffer), dev_id, tid
        )
        databuffer = databuffer[used_len:]
        if pdu:
            return self.trace_pdu(False, pdu)


if pymodbus.__version__ == "3.13.1":
    TransactionManager.sync_get_response = _sync_get_response_with_limits
else:
    log.warning(
        "pymodbus %s is installed: the Modbus reply time limit was written for "
        "3.13.1 and is NOT active.  A chattering bus could freeze the gateway "
        "(the systemd watchdog would still restart it).", pymodbus.__version__,
    )


# ---------------------------------------------------------------------------
# systemd watchdog ping  (added 12 Dec 2026)
#
# With "WatchdogSec=" in the service, systemd restarts the gateway if it does
# not hear "WATCHDOG=1" in time.  We send it after every completed poll cycle,
# so a gateway that freezes for ANY reason is restarted automatically instead
# of sitting there for hours.  Without systemd (manual runs) this does nothing.
# ---------------------------------------------------------------------------
import socket


def sd_notify(message: str) -> None:
    """Send a status message (e.g. "WATCHDOG=1") to systemd, if it asked for one."""
    address = os.environ.get("NOTIFY_SOCKET")   # set by systemd when WatchdogSec is on
    if not address:
        return
    if address.startswith("@"):                  # "abstract" socket name
        address = "\0" + address[1:]
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
            sock.connect(address)
            sock.sendall(message.encode())
    except OSError as exc:
        log.debug("sd_notify(%s) failed: %s", message, exc)


# ---------------------------------------------------------------------------
# VFD register maps — hardware specs, defined once here in code.
#
# Each entry in "registers" is a tuple:
#   (tag_name, register_index, divisor)
#
#   tag_name      : str  — key to look up in config["tag_definition_ids"] to
#                          get the backend tag_definition_id for this reading.
#                   None — the register is read from the device (as part of a
#                          single block read) but is never stored in the DB.
#                          Using None avoids two block reads where one suffices.
#
#   register_index: int  — 0-based position in the response register array.
#
#   divisor       : int  — raw value is divided by this to get the engineering
#                          value (e.g. raw 5000 / 100 = 50.00 Hz).
#                          Divisor of 1 means the raw value is used unchanged.
# ---------------------------------------------------------------------------

# INVT CHF100A — 8 consecutive registers starting at 0x3000.
# Source: INVT CHF100A communications manual, parameter group F7.
_INVT_CHF100A_SPEC = {
    "address": 0x3000,
    "count": 8,
    "registers": [
        ("frequency",      0, 100),  # Output frequency  / 100 → Hz
        (None,             1, 100),  # Reference frequency — read but not stored
        ("dc_voltage",     2, 10),   # DC bus voltage    / 10  → V
        ("output_voltage", 3, 1),    # Output voltage    raw   → V
        ("current",        4, 10),   # Output current    / 10  → A
        ("rpm",            5, 1),    # Motor speed       raw   → RPM
        ("power",          6, 100),  # Output power      / 100 → kW  (verified 2026-07-16: raw×0.01=kW)
        ("torque",         7, 10),   # Output torque     / 10  → %
    ],
}

# Yaskawa A1000 / V1000 — 6 consecutive registers starting at 0x0023.
# Both models use the same register layout so they share this spec.
# Source: Yaskawa A1000 technical manual, U1-xx monitor parameters.
# Note: register [5] holds a speed/rpm value but it is not reliable on this
# installation — tag_name is None so it is read as part of the block but
# never stored in the database.
_YASKAWA_SPEC = {
    # Yaskawa MEMOBUS monitor registers — A1000 / V1000 / F7.
    #
    # *** Verified against the VFD front panel on 2026-07-12 (Jet 16, slave 3) ***
    # 0x0023 is the frequency REFERENCE (setpoint), NOT the output frequency.
    # The previous spec started here and mapped fields sequentially, which
    # shifted every label one register late:
    #   - output voltage (308.2 V) was reported as current (30.82 A)
    #   - output current (4.0 A)   was reported as power   (4.0 kW)
    # Frequency appeared correct only because at setpoint the reference
    # equals the output. Do NOT "simplify" this back to a contiguous
    # 5-register read from index 0 — the off-by-one returns silently.
    #
    # Single read of 36 registers (0x0023..0x0046); indices are offsets.
    #
    #   idx  addr    monitor  meaning              scale
    #    0   0x0023  U1-01    frequency reference  (not stored)
    #    1   0x0024  U1-02    output frequency     /100 -> Hz
    #    2   0x0025  U1-06    output voltage       /10  -> V
    #    3   0x0026  U1-03    output current       /10  -> A
    #    4   0x0027  U1-08    output power         /100 -> kW
    #   35   0x0046  U1-07    DC bus voltage       x1   -> V
    #
    # rpm and torque are NOT mapped. 0x0042 does not decode to either under
    # any scaling that matches the panel. Unmapped renders as an em-dash;
    # wrong renders as a plausible lie.
    # NOTE: the A1000 rejects reads longer than ~16 registers with Modbus
    # exception 3 (Illegal Data Value). Verified on the wire 2026-07-12:
    # count=12 succeeds, count=24 and count=36 both fail. dc_voltage (0x0046)
    # therefore CANNOT be folded into this block and needs its own read.
    # Do NOT "optimize" these back into a single transaction.
    "address": 0x0023,
    "count": 5,
    "registers": [
        ("frequency",      1, 100),
        ("output_voltage", 2,  10),
        ("current",        3,  10),
        ("power",          4, 100),
    ],
    "extra_reads": [
        {"address": 0x0046, "count": 1,
         "registers": [("dc_voltage", 0, 1)]},
    ],
}

# Delta CP2000 — two non-consecutive register blocks.
# Source: CP2000 manual Chapter 12, address list p.12-142.
# Verified scaling: frequency XXX.XX (÷100), current AXXX.X (÷10),
#                   voltage XXX.X (÷10), power X.XXX kW (÷1000).
# NOTE: divisor for power is 1000 (NOT 100 like INVT CHF100A) — the CP2000
# encodes kW in the format X.XXX, so raw=1234 → 1.234 kW.
_DELTA_CP2000_SPEC = {
    "address": 0x2200,   # Monitor block — confirmed accessible 2026-07-17
    "count":   5,        # 0x2200=current, 0x2201=counter(skip), 0x2202=freq, 0x2203=dc_bus, 0x2204=output_v
    "registers": [
        ("current",        0, 100),  # 0x2200 Output current    / 100 → A (corrected 2026-07-19, verified against panel)
        # index 1 = 0x2201 counter — skipped
        ("frequency",      2, 100),  # 0x2202 Output frequency  / 100 → Hz
        ("dc_voltage",     3,  10),  # 0x2203 DC bus voltage    / 10  → V
        ("output_voltage", 4,  10),  # 0x2204 Output voltage    / 10  → V
    ],
    # extra_reads removed — 0x210B block not accessible, investigate later
}

# Electrosil Fx-438 PID temperature controller (dyebath temperature sensor).
# Register 138 (0x008A) = Process Value (current measured temperature).
# Jet 27's meter sends whole degrees: raw value = °C, no scaling (verified
# against its display 2026-07-19). Meters set to show one decimal send
# tenths instead - those use _ITHERM_FX438_TENTHS_SPEC below.
_ELECTROSIL_FX438_SPEC = {
    "address": 138,       # PV register (decimal 138 = 0x008A per official Modbus address doc)
    "count":   1,
    "registers": [
        ("temperature", 0, 1),   # Process value raw → °C (no scaling, verified 2026-07-19)
    ],
}

# iTherm FX-438 meters that send TENTHS of a degree (raw 1358 = 135.8 °C):
# the 12 meters on Jets 21-26 and 28-33 (slaves 4-15 on /dev/ttyUSB0).
# Same physical model and register as Jet 27's meter above, but their
# displays show one decimal, so the register carries tenths. Probed
# read-only 2026-11-02: all 12 answer at register 138 / FC03.
_ITHERM_FX438_TENTHS_SPEC = {
    "address": 138,       # PV register, same as _ELECTROSIL_FX438_SPEC
    "count":   1,
    "registers": [
        ("temperature", 0, 10),  # raw / 10 → °C (meter shows one decimal)
    ],
}

# Eureka EU1000 magnetic flowmeter (Jet 11 water meter — bus dedicated to this
# device only, no other device shares the port).
#
# Serial settings (bus-level, see config.json): 9600 baud, Odd parity, 7 data
# bits, 1 stop bit, ASCII framing. Slave address = 1 — confirmed 2026-08-06
# by reading the meter's own front-panel menu directly (not inferred from any
# bench script). ASCII framing is the setting that made the meter respond at
# all; every pre-ASCII-framing test (RTU default, full baud/parity/bytesize
# sweep) got total silence.
#
# Register map confirmed against the physical front-panel display:
#   2001 (2 regs, float32) = instantaneous flow, m3/h
#   2007 (2 regs, uint32)  = totalizer integer part, L
#   2009 (2 regs, float32) = totalizer fraction part, L
# total_liters = int_part + frac_part — confirmed against a live display
# reading of "Σ +11834910.06 L" (11834910 int + 0.06 frac, exact match).
#
# TORN-READ FIX (2026-08-06): 2007-2010 is one contiguous 4-register span, so
# the integer and fraction parts are now read as a SINGLE Modbus transaction
# instead of two separate ones. This closes the cross-transaction skew window
# entirely, but does NOT by itself rule out the meter's own firmware tearing
# a multi-register response internally (no EU1000 documentation confirming
# register-level snapshot/latch behavior exists in this repo) — see the
# plausibility bounds-check in read_modbus()'s EU1000 post-processing step,
# which is the actual defense against a torn read regardless of where it
# originates. Root-cause diagnosis: production totalizer values were swinging
# by 5,000-44,000 L between ~30s polls while real flow (~3 m3/h) could only
# account for ~25-27 L — the magnitude (all under 65536 = 2^16) matches a
# 16-bit high/low word tear, not the ~1 L error a pure int/frac skew would
# produce, which is why the bounds-check exists in addition to this combine.
#
# Both totalizer parts are summed into a single "flow_totalizer" tag by
# read_modbus() below (see the EU1000-specific post-processing step) — only
# flow_instantaneous and flow_totalizer are ever written to the outbox, never
# the intermediate int/frac parts.
_EUREKA_EU1000_SPEC = {
    "address": 2001,
    "count":   2,
    "registers": [
        ("flow_instantaneous", 0, 1, "float32"),
    ],
    "extra_reads": [
        {"address": 2007, "count": 4,   # 2007-2010: int part (2007-2008) + frac part (2009-2010), one read
         "registers": [
             ("_flow_totalizer_int",  0, 1, "uint32"),
             ("_flow_totalizer_frac", 2, 1, "float32"),
         ]},
    ],
}

# Eureka EU1000 — RTU-mode config, bench-confirmed 2026-09-04. Supersedes
# _EUREKA_EU1000_SPEC for Jet 11 (kept above, unused, for rollback — the ASCII
# spec was never verified against real flowing conditions and its own
# torn-read history is unresolved; RTU mode may or may not share that issue).
#
# Serial (bus-level, config.json): 9600 baud, 8 data bits, No parity, 1 stop
# bit, RTU framing. Slave address = 1.
#
# Register 1284 (2 regs, float32, LOW word first) = totalizer, function code
# 03 (holding registers) — confirmed against the physical front-panel display:
# decoded 12365.287 vs display's 12365.3.
#
# UNIT MISMATCH (found 2026-09-05, fixed same day): the physical display
# shows this value in CUBIC METERS ("12365.3 m3"), not liters — confirmed
# by direct observation of the display's own unit label, not assumed. But
# tag_definition_id=11 ("flow_totalizer") is unit='L' (confirmed live DB
# query, matches migration 007). The raw register value is therefore
# multiplied by 1000 in read_modbus()'s EU1000 post-processing step before
# it is ever stored, so every downstream consumer (DB, /water/consumption,
# the Water tab) receives correct liters — this is written down explicitly
# here so it isn't lost again, unlike the original spec above which never
# recorded the display's unit at all.
#
# flow_instantaneous is deliberately OMITTED — not tested at any address on
# this device, and we only need the totalizer. Only flow_totalizer is ever
# written to the outbox; the intermediate _flow_totalizer_raw key never
# leaves read_modbus() (folded/validated in the EU1000 post-processing step
# below, same as the old spec's int/frac parts).
_EUREKA_EU1000_RTU_SPEC = {
    "address": 1284,
    "count":   2,
    "registers": [
        ("_flow_totalizer_raw", 0, 1, "float32_lo_hi"),
    ],
}

# Arrowmech AEFM-100 electromagnetic flowmeter (Jet 12 water meter — same
# physical bus as Jet 11, /dev/ttyUSB2, RTU, 9600 8-N-1, but slave_id=2).
#
# Register 1280 (2 regs, uint32, LOW word first) = totalizer, function code
# 03 (holding registers) — confirmed against the physical front-panel
# display: decoded 12758796 vs display's "+12758795.4L" (off by <1, expected
# truncation of the .4 fraction — this meter's totalizer is a plain
# integer, unlike the old Eureka's int+frac split or Jet 11 RTU's float32).
#
# UNIT: the display explicitly shows LITERS ("...4L"), unlike Jet 11's
# meter (which explicitly showed m3, requiring the x1000 conversion in
# _EUREKA_EU1000_RTU_SPEC's post-processing). No conversion is applied here
# — this is a working hypothesis based on the display's own unit label, not
# yet independently verified the way Jet 11's mismatch was. Compare the
# first few stored values against a fresh physical reading once this is
# live before treating it as settled.
#
# No plausibility check (unlike EUREKA_EU1000/EUREKA_EU1000_RTU): that
# check exists specifically for the old Eureka's confirmed torn-read
# mechanism (register instability under active flow, tied to its split
# int/frac register architecture). This meter uses a different, simpler
# single-register uint32 read with no evidence of a similar problem —
# deliberately not building protection for a failure mode with no evidence
# yet. Watch this closely once real flow happens; add a check later if a
# real problem shows up.
_ARROWMECH_AEFM100_SPEC = {
    "address": 1280,
    "count":   2,
    "registers": [
        ("flow_totalizer", 0, 1, "uint32_lo_hi"),
    ],
}

# Master lookup: vfd_model string (as used in config.json) → register spec.
# YASKAWA_A1000 and YASKAWA_V1000 point to the same spec object — they are
# kept as separate model names so the device list is self-documenting.
VFD_REGISTER_MAPS = {
    "INVT_CHF100A":     _INVT_CHF100A_SPEC,
    "YASKAWA_A1000":    _YASKAWA_SPEC,
    "YASKAWA_V1000":    _YASKAWA_SPEC,      # same layout as A1000
    "YASKAWA_F7":       _YASKAWA_SPEC,
    "DELTA_CP2000":     _DELTA_CP2000_SPEC,
    "ELECTROSIL_FX438": _ELECTROSIL_FX438_SPEC,
    "ITHERM_FX438_TENTHS": _ITHERM_FX438_TENTHS_SPEC,
    "EUREKA_EU1000":    _EUREKA_EU1000_SPEC,
    "EUREKA_EU1000_RTU": _EUREKA_EU1000_RTU_SPEC,
    "ARROWMECH_AEFM100": _ARROWMECH_AEFM100_SPEC,
}

# Non-VFD device models handled by their own dedicated read function
# rather than the generic read_modbus()/VFD_REGISTER_MAPS path.
_NON_VFD_MODELS = {"WAVESHARE_AI8CH"}

# ---------------------------------------------------------------------------
# COMPONENT 1 — Config loader
# ---------------------------------------------------------------------------

_CONFIG_PATH = os.path.join(_SCRIPT_DIR, "config.json")

# Top-level keys the service cannot start without.
_REQUIRED_TOP_KEYS = [
    "api_base_url",
    "api_username",
    "api_password",
    "polling_interval_seconds",
    "company_id",
    "tag_definition_ids",  # {tag_name: tag_definition_id} — same across all buses
    "buses",               # list of bus dicts, each with port + devices list
]

# Keys required inside each bus entry.
_REQUIRED_BUS_KEYS = ["port", "baudrate", "parity", "stopbits", "devices"]

# Keys required inside each device entry within a bus.
_REQUIRED_DEVICE_KEYS = ["name", "slave_id", "vfd_model", "component_instance_id"]


def load_config() -> dict:
    """Load and validate config.json.

    Raises FileNotFoundError if config.json is absent.
    Raises ValueError if required keys are missing, any bus/device entry is
    malformed, or a device references an unknown vfd_model.
    Never logs credentials.
    """
    if not os.path.exists(_CONFIG_PATH):
        raise FileNotFoundError(
            "config.json not found at {path}.  "
            "Copy config.json.example → config.json and fill in real "
            "credentials and DB IDs.".format(path=_CONFIG_PATH)
        )

    with open(_CONFIG_PATH) as f:
        config = json.load(f)

    # Check top-level required keys.
    missing = [k for k in _REQUIRED_TOP_KEYS if k not in config]
    if missing:
        raise ValueError("config.json is missing required keys: {}".format(missing))

    # Validate tag_definition_ids is a non-empty dict.
    if not isinstance(config["tag_definition_ids"], dict) or not config["tag_definition_ids"]:
        raise ValueError("config.json: 'tag_definition_ids' must be a non-empty dict.")

    # Validate buses list.
    buses = config["buses"]
    if not isinstance(buses, list) or len(buses) == 0:
        raise ValueError("config.json: 'buses' must be a non-empty list.")

    total_devices = 0
    for b_idx, bus in enumerate(buses):
        # Each bus must have the required top-level keys.
        missing_bus = [k for k in _REQUIRED_BUS_KEYS if k not in bus]
        if missing_bus:
            raise ValueError(
                "config.json: buses[{}] (port={}) is missing keys: {}".format(
                    b_idx, bus.get("port", "?"), missing_bus
                )
            )

        devices = bus["devices"]
        if not isinstance(devices, list) or len(devices) == 0:
            raise ValueError(
                "config.json: buses[{}] (port={}) has an empty 'devices' list.".format(
                    b_idx, bus["port"]
                )
            )

        for d_idx, device in enumerate(devices):
            # Each device must have all required fields.
            missing_dev = [k for k in _REQUIRED_DEVICE_KEYS if k not in device]
            if missing_dev:
                raise ValueError(
                    "config.json: buses[{}].devices[{}] ({}) is missing keys: {}".format(
                        b_idx, d_idx, device.get("name", "?"), missing_dev
                    )
                )
            # The vfd_model must map to a known register spec.
            if device["vfd_model"] not in VFD_REGISTER_MAPS and device["vfd_model"] not in _NON_VFD_MODELS:
                raise ValueError(
                    "config.json: device '{}' has unknown vfd_model '{}'. "
                    "Known models: {}".format(
                        device["name"],
                        device["vfd_model"],
                        list(VFD_REGISTER_MAPS.keys()),
                    )
                )

        total_devices += len(devices)

    # Log non-sensitive config values so startup is auditable.
    log.info(
        "Config loaded — api_base_url=%s  poll=%ds  %d bus(es)  %d total device(s)",
        config["api_base_url"],
        config["polling_interval_seconds"],
        len(buses),
        total_devices,
    )
    for b_idx, bus in enumerate(buses):
        log.info(
            "  Bus %d: port=%s  baud=%d  %d device(s)",
            b_idx + 1, bus["port"], bus["baudrate"], len(bus["devices"]),
        )
        for device in bus["devices"]:
            log.info(
                "    Device: %-8s  slave=%2d  model=%-16s  component_instance_id=%d",
                device["name"],
                device["slave_id"],
                device["vfd_model"],
                device["component_instance_id"],
            )

    return config


# ---------------------------------------------------------------------------
# COMPONENT 2 — SQLite outbox buffer
# ---------------------------------------------------------------------------

_OUTBOX_DB = os.path.join(_SCRIPT_DIR, "outbox.db")

# Readings that have failed this many times are logged as permanently failed
# and never retried — prevents infinite retry of a corrupt or rejected payload.
MAX_RETRIES = 10

# Number of outbox rows bundled into a single POST /data/batch request.
# At ~340 ms round-trip, 200 rows per request raises throughput from
# ~2.9 rows/s (one POST per row) to 500+ rows/s.
BATCH_SIZE = 200


def init_outbox():
    """Create the outbox table if it does not already exist.

    Uses CREATE TABLE IF NOT EXISTS — safe to call on an existing database.
    """
    conn = sqlite3.connect(_OUTBOX_DB)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS outbox (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            payload     TEXT    NOT NULL,       -- JSON string of one /data payload
            created_at  TEXT    NOT NULL,       -- UTC ISO timestamp when recorded
            sent_at     TEXT,                   -- NULL until HTTP 201 received
            retry_count INTEGER DEFAULT 0       -- incremented on each failed attempt
        )
    """)
    conn.commit()
    conn.close()
    log.debug("Outbox ready at %s", _OUTBOX_DB)


def write_to_outbox(payload_dict: dict):
    """Persist one reading to the local outbox BEFORE any network attempt.

    Every reading is stored locally first so a network failure at send time
    never loses data — the forwarder picks it up on the next cycle.
    """
    payload_json = json.dumps(payload_dict)
    created_at = datetime.utcnow().isoformat()

    conn = sqlite3.connect(_OUTBOX_DB)
    conn.execute(
        "INSERT INTO outbox (payload, created_at) VALUES (?, ?)",
        (payload_json, created_at),
    )
    conn.commit()
    conn.close()

    log.debug(
        "Outbox write: component_instance_id=%s  tag_definition_id=%s  value_num=%s",
        payload_dict.get("component_instance_id"),
        payload_dict.get("tag_definition_id"),
        payload_dict.get("value_num"),
    )


def mark_sent(row_id: int):
    """Record successful delivery by setting sent_at to the current UTC time."""
    conn = sqlite3.connect(_OUTBOX_DB)
    conn.execute(
        "UPDATE outbox SET sent_at = ? WHERE id = ?",
        (datetime.utcnow().isoformat(), row_id),
    )
    conn.commit()
    conn.close()


def increment_retry(row_id: int):
    """Increment retry_count for a row that failed to send."""
    conn = sqlite3.connect(_OUTBOX_DB)
    conn.execute(
        "UPDATE outbox SET retry_count = retry_count + 1 WHERE id = ?",
        (row_id,),
    )
    conn.commit()
    conn.close()


def get_retry_count(row_id: int) -> int:
    """Return the current retry_count for a row (used after increment)."""
    conn = sqlite3.connect(_OUTBOX_DB)
    row = conn.execute(
        "SELECT retry_count FROM outbox WHERE id = ?", (row_id,)
    ).fetchone()
    conn.close()
    return row[0] if row else 0


def fetch_unsent(limit: int = 0) -> list:
    """Return unsent rows eligible for retry, ordered oldest-first (by id).

    Rows with retry_count >= MAX_RETRIES are excluded — they have been
    permanently failed and logged.

    Args:
        limit: Maximum rows to return.  0 (default) returns all unsent rows.
               Pass BATCH_SIZE to cap a single forward cycle.

    Returns:
        List of (id, payload_json) tuples.
    """
    conn = sqlite3.connect(_OUTBOX_DB)
    if limit > 0:
        rows = conn.execute(
            "SELECT id, payload FROM outbox "
            "WHERE sent_at IS NULL AND retry_count < ? "
            "ORDER BY id ASC LIMIT ?",
            (MAX_RETRIES, limit),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT id, payload FROM outbox "
            "WHERE sent_at IS NULL AND retry_count < ? "
            "ORDER BY id ASC",
            (MAX_RETRIES,),
        ).fetchall()
    conn.close()
    return rows


def count_unsent() -> int:
    """Return the number of outbox rows still waiting to be sent.

    Used after a successful batch flush to log the remaining backlog.
    That single number is the health signal: if it climbs, the forwarder
    is falling behind.
    """
    conn = sqlite3.connect(_OUTBOX_DB)
    row = conn.execute(
        "SELECT COUNT(*) FROM outbox WHERE sent_at IS NULL AND retry_count < ?",
        (MAX_RETRIES,),
    ).fetchone()
    conn.close()
    return row[0] if row else 0


def mark_batch_sent(row_ids: list):
    """Mark a batch of rows sent in a single UPDATE inside one transaction.

    Only called after the server returns 2xx — if the process dies between
    the HTTP response and this UPDATE, the rows stay unsent and are re-sent
    on the next cycle (duplicates are far better than lost data).
    """
    if not row_ids:
        return
    placeholders = ",".join("?" * len(row_ids))
    conn = sqlite3.connect(_OUTBOX_DB)
    conn.execute(
        "UPDATE outbox SET sent_at = ? WHERE id IN ({})".format(placeholders),
        # datetime.now(timezone.utc) is the non-deprecated replacement for utcnow()
        [datetime.now(timezone.utc).isoformat()] + list(row_ids),
    )
    conn.commit()
    conn.close()


def increment_retry_batch(row_ids: list):
    """Increment retry_count for a batch of rows in a single UPDATE.

    Used only for 4xx responses on single-row fallback sends — never on a
    full 200-row batch, to avoid silently expiring the entire backlog.
    """
    if not row_ids:
        return
    placeholders = ",".join("?" * len(row_ids))
    conn = sqlite3.connect(_OUTBOX_DB)
    conn.execute(
        "UPDATE outbox SET retry_count = retry_count + 1 WHERE id IN ({})".format(
            placeholders
        ),
        list(row_ids),
    )
    conn.commit()
    conn.close()


# ---------------------------------------------------------------------------
# COMPONENT 3 — JWT token manager
# ---------------------------------------------------------------------------

class TokenManager:
    """Manages the JWT Bearer token for cloud API authentication.

    Handles login, token caching, expiry detection, and forced re-login
    on 401 responses — so the forwarder never needs to know about auth state.

    The server issues tokens that expire in 60 minutes (Phase 4d setting).
    We treat tokens as expired after 55 minutes to avoid using a token that
    expires in flight.

    Credentials are read from config at construction time.
    They are never written to logs or exception messages.
    """

    _TOKEN_LIFETIME_MINUTES = 55  # server expiry is 60 min; renew 5 min early

    def __init__(self, api_base_url: str, username: str, password: str):
        # Trailing slash on base URL would produce double-slash — strip it.
        self._login_url = api_base_url.rstrip("/") + "/login"
        self._username = username
        self._password = password   # stored in memory only; never logged
        self._token: str | None = None
        self._expires_at: datetime | None = None

    def _is_valid(self) -> bool:
        """Return True if we hold a non-expired token."""
        if self._token is None or self._expires_at is None:
            return False
        return datetime.utcnow() < self._expires_at

    def login(self):
        """POST /login with credentials and cache the returned access_token.

        Raises requests.exceptions.RequestException on network or HTTP error.
        The exception message from requests does not contain credentials.
        """
        log.info("Authenticating with API (username: %s)", self._username)

        # requests.post with json= serialises the body and sets Content-Type.
        resp = requests.post(
            self._login_url,
            json={"username": self._username, "password": self._password},
            timeout=10,
        )
        resp.raise_for_status()  # raises HTTPError on 4xx / 5xx

        self._token = resp.json()["access_token"]
        self._expires_at = (
            datetime.utcnow() + timedelta(minutes=self._TOKEN_LIFETIME_MINUTES)
        )
        log.info(
            "Authentication successful — token valid for %d minutes",
            self._TOKEN_LIFETIME_MINUTES,
        )

    def get_token(self) -> str:
        """Return a valid token, logging in first if the current one is stale."""
        if not self._is_valid():
            self.login()
        return self._token

    def on_401(self):
        """Invalidate the cached token so the next get_token() triggers login.

        Called when the server returns 401 — the token may have been revoked
        server-side before the local expiry we calculated.
        """
        log.warning("Received 401 from API — will re-authenticate on next request")
        self._token = None
        self._expires_at = None


# ---------------------------------------------------------------------------
# COMPONENT 4 — HTTPS forwarder
# ---------------------------------------------------------------------------

def _fallback_send_one_by_one(
    row_ids: list,
    readings: list,
    token_manager: TokenManager,
    api_base_url: str,
):
    """Send each row individually after a batch 4xx to isolate the bad row.

    A 4xx on a 200-row batch does not mean all 200 rows are bad — one corrupt
    row can poison the whole payload.  Incrementing retry_count on all 200
    would silently expire the entire backlog after MAX_RETRIES cycles.

    This function re-sends each row as a single-item batch.  Good rows are
    marked sent normally; only the genuinely bad row gets its retry_count
    incremented.  This path is slow (one round-trip per row) but only runs
    on error, so it does not affect steady-state throughput.
    """
    url = api_base_url.rstrip("/") + "/data/batch"
    for row_id, reading in zip(row_ids, readings):
        try:
            token = token_manager.get_token()
            resp = requests.post(
                url,
                json={"readings": [reading]},
                headers={"Authorization": "Bearer " + token},
                timeout=10,
            )
        except requests.exceptions.ConnectionError:
            log.warning(
                "Network unreachable during per-row fallback — stopping"
            )
            return
        except requests.exceptions.Timeout:
            log.warning(
                "Timeout during per-row fallback for row %d — stopping", row_id
            )
            return

        if resp.status_code in (200, 201, 202):
            mark_sent(row_id)

        elif resp.status_code == 401:
            token_manager.on_401()
            try:
                new_token = token_manager.get_token()
                resp2 = requests.post(
                    url,
                    json={"readings": [reading]},
                    headers={"Authorization": "Bearer " + new_token},
                    timeout=10,
                )
                if resp2.status_code in (200, 201, 202):
                    mark_sent(row_id)
                else:
                    increment_retry(row_id)
                    log.warning(
                        "Fallback row %d failed after re-auth: HTTP %d",
                        row_id, resp2.status_code,
                    )
            except Exception as exc:
                increment_retry(row_id)
                log.warning("Fallback row %d re-auth raised: %s", row_id, exc)

        elif 400 <= resp.status_code < 500:
            # This specific row is bad — charge only this row.
            increment_retry(row_id)
            log.warning(
                "Fallback row %d rejected: HTTP %d — %s",
                row_id, resp.status_code, resp.text[:100],
            )

        else:
            # 5xx — server problem, stop the loop; remaining rows stay unsent
            # and will be picked up in the next batch cycle.
            log.warning(
                "Fallback row %d: server error HTTP %d — stopping fallback, "
                "remaining rows will retry next cycle",
                row_id, resp.status_code,
            )
            return


def _forward_one_batch(token_manager: TokenManager, api_base_url: str) -> bool:
    """Send ONE batch of up to BATCH_SIZE rows to POST /data/batch.

    Returns True only if a batch was successfully flushed — the caller uses
    this to decide whether to keep draining. Any other outcome (empty outbox,
    network error, 4xx, 5xx) returns None/False, which stops the drain loop
    and defers to the next poll cycle.

    Behaviour per response code:
    - 2xx         → mark_batch_sent() in one UPDATE, log backlog count
    - 401         → on_401() + one retry; fall back to per-row on second failure
    - other 4xx   → _fallback_send_one_by_one() to isolate the bad row;
                    only that row gets its retry_count incremented
    - 5xx         → leave all rows unsent (server problem, payload is fine)
    - network err → leave all rows unsent, stop this cycle
    """
    url = api_base_url.rstrip("/") + "/data/batch"
    rows = fetch_unsent(limit=BATCH_SIZE)

    if not rows:
        log.debug("Outbox is empty — nothing to forward")
        return

    row_ids = [r[0] for r in rows]

    # Build the batch body.  Strip company_id — the API derives it from the JWT.
    # value_text defaults to None for VFD numeric readings not present in payload.
    readings = []
    for _, payload_json in rows:
        p = json.loads(payload_json)
        readings.append({
            "timestamp":             p["timestamp"],
            "component_instance_id": p["component_instance_id"],
            "tag_definition_id":     p["tag_definition_id"],
            "value_num":             p.get("value_num"),
            "value_text":            p.get("value_text"),
        })

    try:
        token = token_manager.get_token()
        resp = requests.post(
            url,
            json={"readings": readings},
            headers={"Authorization": "Bearer " + token},
            timeout=30,   # larger than single-row; 200 rows at ~340 ms RTT
        )
    except requests.exceptions.ConnectionError:
        log.warning(
            "Network unreachable — stopping forward cycle, will retry at next poll"
        )
        return
    except requests.exceptions.Timeout:
        log.warning(
            "Batch request timed out (%d rows) — will retry at next poll", len(rows)
        )
        return

    if resp.status_code in (200, 201, 202):
        mark_batch_sent(row_ids)
        remaining = count_unsent()
        log.info("Flushed %d rows (backlog: %d remaining)", len(rows), remaining)
        return True

    elif resp.status_code == 401:
        token_manager.on_401()
        try:
            new_token = token_manager.get_token()
            resp2 = requests.post(
                url,
                json={"readings": readings},
                headers={"Authorization": "Bearer " + new_token},
                timeout=30,
            )
            if resp2.status_code in (200, 201, 202):
                mark_batch_sent(row_ids)
                remaining = count_unsent()
                log.info(
                    "Flushed %d rows after re-auth (backlog: %d remaining)",
                    len(rows), remaining,
                )
                return True
            else:
                # Re-auth succeeded but the batch was still rejected.
                # Fall back to per-row to avoid blanket retry charges.
                log.warning(
                    "Batch of %d rows failed after re-auth: HTTP %d — "
                    "falling back to per-row send to isolate bad row",
                    len(rows), resp2.status_code,
                )
                _fallback_send_one_by_one(row_ids, readings, token_manager, api_base_url)
        except Exception as exc:
            log.warning(
                "Re-auth attempt raised: %s — batch of %d rows left unsent", exc, len(rows)
            )

    elif 400 <= resp.status_code < 500:
        # One bad row in the batch caused a 4xx.  Blanket-incrementing retry_count
        # on all 200 rows would silently expire the entire backlog after MAX_RETRIES
        # cycles — the blast radius is 200× that of the old single-row forwarder.
        # Fall back to per-row sends so only the offending row gets charged.
        log.warning(
            "Batch rejected (HTTP %d) — falling back to per-row send to isolate bad row. "
            "%s",
            resp.status_code, resp.text[:200],
        )
        _fallback_send_one_by_one(row_ids, readings, token_manager, api_base_url)

    else:
        # 5xx: server-side problem — the payload is fine, the server is not.
        # Leave all rows unsent and do NOT increment retry_count.
        log.warning(
            "Batch of %d rows: server error HTTP %d — leaving unsent, "
            "will retry at next poll",
            len(rows), resp.status_code,
        )


def forward_outbox(token_manager: TokenManager, api_base_url: str):
    """Drain the outbox, up to MAX_BATCHES_PER_CYCLE batches per poll cycle.

    Batching alone was not enough. _forward_one_batch() sends 200 rows in one
    request, but the poll loop only calls the forwarder once per cycle, and a
    cycle takes ~23 s (14 Modbus reads at 9600 baud, plus timeouts on any dead
    slave). That capped the drain at 200 rows / 23 s ≈ 8.7 rows/sec against a
    ~3.8 rows/sec production rate — barely positive, and hopeless against a
    132k-row backlog.

    Looping lifts the ceiling to 5,000 rows per cycle. Once the backlog is
    cleared the loop exits on the first empty fetch, so steady-state cost is
    one cheap SELECT per cycle.

    The MAX_BATCHES_PER_CYCLE cap matters: without it, a first run against a
    large backlog would block the poll loop for minutes and we would miss
    Modbus reads. Bounded, the worst case is ~25 s of flushing while catching
    up, and effectively zero once caught up.
    """
    MAX_BATCHES_PER_CYCLE = 25   # 25 × 200 = 5,000 rows/cycle ceiling

    for _ in range(MAX_BATCHES_PER_CYCLE):
        if not _forward_one_batch(token_manager, api_base_url):
            return   # empty, or an error the batch function already logged


def post_heartbeat(
    token_manager:    TokenManager,
    api_base_url:     str,
    poll_duration_sec: float,
    machines_polled:  int,
    machines_failed:  int,
) -> None:
    """
    POST /gateway/heartbeat after every poll cycle.
    Tells the server the Pi is alive and reports basic poll health.
    Failures are logged as warnings but never raise — a heartbeat failure
    must never interrupt the poll loop.
    """
    try:
        token = token_manager.get_token()
        resp  = requests.post(
            api_base_url.rstrip("/") + "/gateway/heartbeat",
            json = {
                "poll_duration_sec": round(poll_duration_sec, 2),
                "machines_polled":   machines_polled,
                "machines_failed":   machines_failed,
            },
            headers = {"Authorization": "Bearer " + token},
            timeout = 5,  # must never slow down the poll cycle
        )
        if resp.status_code == 204:
            log.debug(
                "Heartbeat posted (%.1fs poll, %d/%d machines ok)",
                poll_duration_sec,
                machines_polled - machines_failed,
                machines_polled,
            )
        elif resp.status_code == 401:
            token_manager.on_401()
            log.warning("Heartbeat 401 — token invalidated, will retry next cycle")
        else:
            log.warning("Heartbeat unexpected status %d", resp.status_code)
    except Exception as exc:
        # Fire-and-forget: any exception is logged but never propagated.
        log.warning("Heartbeat post failed: %s", exc)


# ---------------------------------------------------------------------------
# COMPONENT 5a — Modbus reader (single device)
# ---------------------------------------------------------------------------

def _decode_register(registers: list[int], reg_index: int, divisor: float, decode: str) -> float:
    """Decode one tag's value out of a register block.

    decode:
        "scaled_int" (default) — registers[reg_index] / divisor. Unchanged
            behaviour for every VFD spec that predates this function.
        "float32" — registers[reg_index:reg_index+2] as one big-endian
            IEEE-754 float (word order confirmed against the Eureka EU1000's
            bench-tested totalizer fraction decode: high register first).
            divisor is ignored (must be 1 in the spec, kept for symmetry).
        "float32_lo_hi" — same as "float32" but with the two registers
            swapped before packing (low word first) — confirmed against the
            Eureka EU1000's RTU-mode totalizer register (1284), which uses
            the opposite word order from the ASCII-mode spec's frac part.
            divisor is ignored (must be 1 in the spec).
        "uint32"  — (registers[reg_index] << 16) | registers[reg_index+1],
            i.e. a 32-bit unsigned long split across two registers, high
            word first. divisor is ignored (must be 1 in the spec).
        "uint32_lo_hi" — same as "uint32" but with the two registers
            swapped (low word first) — confirmed against the Arrowmech
            AEFM-100's totalizer register (1280, Jet 12), which uses the
            opposite word order from every other uint32 spec in this file.
            divisor is ignored (must be 1 in the spec).
    """
    if decode == "float32":
        packed = struct.pack(">HH", registers[reg_index], registers[reg_index + 1])
        return struct.unpack(">f", packed)[0]
    if decode == "float32_lo_hi":
        packed = struct.pack(">HH", registers[reg_index + 1], registers[reg_index])
        return struct.unpack(">f", packed)[0]
    if decode == "uint32":
        return (registers[reg_index] << 16) | registers[reg_index + 1]
    if decode == "uint32_lo_hi":
        return (registers[reg_index + 1] << 16) | registers[reg_index]
    return registers[reg_index] / divisor


# EU1000 totalizer plausibility check — defends against a torn multi-register
# read regardless of whether the tear happens in our own two-transaction gap
# (now closed, see _EUREKA_EU1000_SPEC) or inside the meter's own firmware
# response-building (which we cannot verify or rule out — no EU1000 register-
# atomicity documentation exists in this repo). Keyed by component_instance_id
# (not slave_id) so it stays correct once Jet 12 exists on a different bus and
# happens to reuse slave_id=1 — a plain slave_id key would silently conflate
# the two devices' totalizer histories.
#
# Threshold derivation (2026-08-06, confirmed running flow ~3 m3/h):
#   generous realistic max flow ceiling = 4x observed = 12 m3/h (an assumption,
#   not a manufacturer spec — no rated max flow for this install is documented
#   anywhere in this repo; adjust if a real rating becomes available)
#   x10 safety margin (requested explicitly) = 120 m3/h = 33.33 L/s
# At the ~30s poll spacing seen in production this is a ~1000 L window: ~40x
# headroom above any physically real delta (~25 L @ 3 m3/h over 30s), and
# comfortably below every torn reading observed (smallest was 5,875 L).
#
# This rate check is paired with an unconditional monotonic-decrease check
# (any delta < 0 is rejected outright) — added after confirming against the
# actual 2026-08-06 incident sequence that the rate check alone accepts a
# torn reading once enough prior rejections have widened the window. See the
# monotonic-decrease branch below for the reset-vs-torn-read tradeoff this
# implies.
_EU1000_MAX_PLAUSIBLE_RATE_L_PER_SEC = 33.33

# component_instance_id -> (last_accepted_total_liters, wall_clock_time)
# Only updated on ACCEPTED readings — a rejected reading does not move the
# baseline, so the next reading is compared against the same last-known-good
# value with a correspondingly wider (correctly so) plausible window.
_last_totalizer_reading: dict[int, tuple[float, float]] = {}


# Plausible range per tag, in engineering units after scaling. A value
# outside its range is a sensor-fault code, not a measurement: read_modbus()
# drops it (with a WARNING) instead of writing it. On a broken thermocouple
# or RTD a PID meter typically reports a sentinel such as 32767 or 65535,
# which would otherwise be stored as 3276.7 °C (tenths) or 65535 °C, poison
# the charts and need a bulk clean-up later. A dropped reading just leaves
# the tile stale, which is the honest signal. Dyebaths run ~25-140 °C.
_PLAUSIBLE_RANGE = {
    "temperature": (0.0, 200.0),   # °C
}

def read_modbus(
    client: ModbusSerialClient,
    slave_id: int,
    vfd_model: str,
    component_instance_id: int | None = None,
) -> dict | None:
    """Read registers from one VFD and return decoded tag values.

    Looks up the register spec for vfd_model from VFD_REGISTER_MAPS, reads
    the appropriate address and count, then decodes each register per its
    spec entry — either scaled-integer (default, unchanged since Phase 5a)
    or float32/uint32 for multi-register values (added for the Eureka EU1000
    flowmeter — see _decode_register()).

    Args:
        client:    Open ModbusSerialClient (one shared connection for all devices
                   on the same RS485 bus).
        slave_id:  Modbus slave address of this specific device.
        vfd_model: Key into VFD_REGISTER_MAPS (e.g. "INVT_CHF100A").
        component_instance_id: Only used by the EUREKA_EU1000 plausibility
                   check below, to key the last-accepted-totalizer cache per
                   physical device. Unused (and harmless to omit) for every
                   other vfd_model.

    Returns:
        dict mapping tag_name → float value for all non-None named registers.
        Returns None on any Modbus error — caller should skip this device's
        readings for this cycle without writing to outbox.

    Error handling:
        ModbusIOException is caught here and logged as WARNING — it is a normal
        transient condition (CRC error, timeout, VFD powered off) that does not
        warrant a full traceback.  The isError() check below catches error
        response objects that pymodbus returns instead of raising.
    """
    spec = VFD_REGISTER_MAPS[vfd_model]
    address = spec["address"]
    count = spec["count"]

    try:
        rr = client.read_holding_registers(
            address=address,
            count=count,
            device_id=slave_id,
        )
    except ModbusIOException as exc:
        # Transient serial-level failure (CRC mismatch, no response, framing
        # error).  Log as WARNING — one bad read is expected occasionally.
        log.warning("Slave %d [%s]: Modbus read failed: %s", slave_id, vfd_model, exc)
        return None

    if rr.isError():
        # pymodbus can also signal errors as a response object rather than
        # raising an exception — this guard catches those cases.
        log.warning("Slave %d [%s]: Modbus error response: %s", slave_id, vfd_model, rr)
        return None

    # Decode registers using this model's spec.
    # Skip entries where tag_name is None — those registers are read as part
    # of the block but carry no value we store in the database.
    # Each entry is (tag_name, reg_index, divisor) or, for multi-register
    # values, (tag_name, reg_index, divisor, decode) — decode defaults to
    # "scaled_int" (today's behaviour) when the 4th element is absent.
    values = {}
    for entry in spec["registers"]:
        tag_name, reg_index, divisor, *rest = entry
        if tag_name is None:
            continue
        decode = rest[0] if rest else "scaled_int"
        values[tag_name] = _decode_register(rr.registers, reg_index, divisor, decode)

    log.debug(
        "Slave %d [%s]: OK — freq=%.2f Hz  current=%.3f A  "
        "%d tag(s) decoded",
        slave_id, vfd_model,
        values.get("frequency", 0.0),
        values.get("current", 0.0),
        len(values),
    )

    # Some models keep a value outside the main block (e.g. Yaskawa dc_voltage
    # at 0x0046 — the drive rejects a read long enough to reach it). Each
    # extra read is its own Modbus transaction. A failure here is non-fatal:
    # log it and return the values we did get, rather than dropping the whole
    # device for the cycle.
    for extra in spec.get("extra_reads", []):
        try:
            er = client.read_holding_registers(
                address=extra["address"],
                count=extra["count"],
                device_id=slave_id,
            )
        except ModbusIOException as exc:
            log.warning("Slave %d [%s]: extra read at 0x%04X failed: %s",
                        slave_id, vfd_model, extra["address"], exc)
            continue
        if er.isError():
            log.warning("Slave %d [%s]: extra read at 0x%04X error: %s",
                        slave_id, vfd_model, extra["address"], er)
            continue
        for entry in extra["registers"]:
            tag_name, reg_index, divisor, *rest = entry
            if tag_name is None:
                continue
            decode = rest[0] if rest else "scaled_int"
            values[tag_name] = _decode_register(er.registers, reg_index, divisor, decode)

    # Eureka EU1000 (either mode): fold the totalizer reading into one
    # flow_totalizer value, then run it past a plausibility check before
    # accepting it. Only flow_instantaneous and flow_totalizer are ever
    # written to the outbox — the intermediate _flow_totalizer_* keys never
    # leave this function. If the read failed this cycle, the intermediate
    # keys are simply absent (per the non-fatal handling above) and
    # flow_totalizer is skipped — flow_instantaneous (ASCII mode only) is
    # still returned untouched.
    #
    # EUREKA_EU1000 (ASCII mode) reads int + frac parts in one 4-register
    # transaction (see _EUREKA_EU1000_SPEC) and sums them. EUREKA_EU1000_RTU
    # reads one complete float32 value directly (see _EUREKA_EU1000_RTU_SPEC)
    # — nothing to fold, but it still goes through the same plausibility
    # check below, since it's never been verified under real flowing
    # conditions and may or may not share the ASCII spec's torn-read history.
    if vfd_model in ("EUREKA_EU1000", "EUREKA_EU1000_RTU"):
        if vfd_model == "EUREKA_EU1000":
            int_part = values.pop("_flow_totalizer_int", None)
            frac_part = values.pop("_flow_totalizer_frac", None)
            candidate_total = (
                int_part + frac_part
                if int_part is not None and frac_part is not None
                else None
            )
        else:
            candidate_total = values.pop("_flow_totalizer_raw", None)
            # RTU-mode register 1284 stores cubic meters, but
            # tag_definition_id=11 ("flow_totalizer") is unit='L' — see
            # _EUREKA_EU1000_RTU_SPEC's comment for the discovery. Convert
            # BEFORE the plausibility check below so the rate-ceiling
            # comparison (_EU1000_MAX_PLAUSIBLE_RATE_L_PER_SEC, defined in
            # L/s) actually compares like units — pre-conversion it was
            # comparing an L/s threshold against m3-scale deltas, making it
            # ~1000x more lenient than intended for this meter.
            if candidate_total is not None:
                candidate_total = candidate_total * 1000

        if candidate_total is not None:
            now = time.time()
            last = _last_totalizer_reading.get(component_instance_id)

            if last is None:
                # First reading ever for this device (process just started, or
                # this is the very first poll since deploy) — there is nothing
                # to compare against. Accept unconditionally: rejecting here
                # would mean a service restart silently withholds
                # flow_totalizer forever, since the cache is always empty
                # immediately after a restart and no later reading would ever
                # have anything "known-good" to compare against either.
                values["flow_totalizer"] = candidate_total
                _last_totalizer_reading[component_instance_id] = (candidate_total, now)
            else:
                last_total, last_time = last
                elapsed = max(now - last_time, 0.01)  # guard only against div-by-zero
                delta = candidate_total - last_total
                max_plausible = _EU1000_MAX_PLAUSIBLE_RATE_L_PER_SEC * elapsed

                # Monotonic-decrease check FIRST, independent of elapsed time —
                # a real totalizer never decreases, so this catches torn reads
                # the rate check alone would miss once enough consecutive
                # rejections have widened the plausible window (confirmed
                # against production incident data: reading #4 in the 2026-08-06
                # sequence was a decrease that the rate check alone accepted
                # after 3 prior rejections widened the window to ±4233 L).
                #
                # KNOWN LIMITATION: a genuine meter reset (totalizer physically
                # zeroed) is also a decrease and will be rejected by this check
                # forever — the cache never updates on rejection, so every
                # subsequent post-reset reading looks like "a decrease from the
                # old high baseline" too, permanently withholding
                # flow_totalizer until the gateway service restarts (which
                # clears the in-memory cache). This is a deliberate tradeoff,
                # not an oversight: distinguishing "torn read" from "genuine
                # reset" here would need a near-zero-value carve-out that adds
                # real complexity, and reset handling is already planned at
                # the backend/consumption-calculation layer (see Part B spec)
                # where the full reading history is visible, not just the
                # last one. A real meter reset is a rare, known event — restart
                # the gateway service after one.
                if delta < 0:
                    log.warning(
                        "Slave %d [%s]: totalizer decreased by %.2f L "
                        "(torn read, or a genuine meter reset — see code comment) "
                        "— skipping flow_totalizer this cycle (last good: %.2f L)",
                        slave_id, vfd_model, -delta, last_total,
                    )
                elif delta > max_plausible:
                    # Implausible jump — almost certainly a torn read (see
                    # _EUREKA_EU1000_SPEC / _EUREKA_EU1000_RTU_SPEC comments).
                    # Skip flow_totalizer this cycle rather than write garbage;
                    # deliberately do NOT update the cache, so the next
                    # reading is compared against the same last-known-good
                    # value with a correspondingly wider (still correct)
                    # plausible window.
                    log.warning(
                        "Slave %d [%s]: implausible totalizer jump "
                        "%.2f L in %.1fs (max plausible %.2f L) — likely a "
                        "torn read, skipping flow_totalizer this cycle "
                        "(last good: %.2f L)",
                        slave_id, vfd_model, delta, elapsed, max_plausible, last_total,
                    )
                else:
                    values["flow_totalizer"] = candidate_total
                    _last_totalizer_reading[component_instance_id] = (candidate_total, now)

    # Drop sensor-fault values (see _PLAUSIBLE_RANGE). Only the offending
    # tag is dropped; any other tags from the same device are kept.
    for tag_name, (low, high) in _PLAUSIBLE_RANGE.items():
        value = values.get(tag_name)
        if value is not None and not (low <= value <= high):
            log.warning(
                "Slave %d [%s]: %s %.1f outside the plausible range "
                "%.0f-%.0f — likely a sensor fault code, skipping it this cycle",
                slave_id, vfd_model, tag_name, value, low, high,
            )
            del values[tag_name]

    return values

def read_ai8ch_pressure(client: ModbusSerialClient, slave_id: int, channel: int = 1) -> dict | None:
    """Read one channel from a Waveshare Analog IN 8CH module (pressure transmitter).

    Unlike read_modbus(), this uses function code 04 (Read Input Registers),
    not 03 — a different Modbus operation, hence a separate function rather
    than a VFD_REGISTER_MAPS entry.

    Register = 0x0000 + (channel - 1) — e.g. channel=1 (AI1) reads 0x0000,
    channel=2 (AI2) reads 0x0001. This mapping was confirmed 2026-09-04 by
    physically probing each channel against live hardware
    (ai8ch_channel_scan.py, same function code as this function) and
    cross-checking against the on-site engineer's physical terminal labels
    — AI1->Jet 27, AI2->Jet 25, AI3->Jet 26 — NOT assumed from a datasheet.

    channel defaults to 1 (AI1) so any config.json entry predating this
    parameter keeps reading exactly what it always has — backward
    compatible with Jet 27's original single-channel deployment and any
    other site's AI8CH config that hasn't been updated yet.

    Channel already configured (during commissioning) to mode 3 (4-20mA),
    returns current directly in microamps, on every channel of this module
    — same scaling for all three currently-wired channels (Jet 27/25/26 all
    use identical Baumer CTX3 transmitters, 0-6 bar). Scaling verified via
    live bench test 03 Aug 2026: 4mA = 0 kg/cm2 (confirmed on idle Jet 27).

    Returns dict with one key, "pressure" — same dict[str, float] contract
    as read_modbus(), so it plugs into the existing outbox-writing loop
    with no changes there.
    """
    RANGE_KGCM2 = 6.0 * 1.01972
    MA_MIN, MA_MAX = 4.0, 20.0
    address = 0x0000 + (channel - 1)

    try:
        rr = client.read_input_registers(address=address, count=1, device_id=slave_id)
    except ModbusIOException as exc:
        log.warning("Slave %d CH%d [WAVESHARE_AI8CH]: Modbus read failed: %s", slave_id, channel, exc)
        return None

    if rr.isError():
        log.warning("Slave %d CH%d [WAVESHARE_AI8CH]: Modbus error response: %s", slave_id, channel, rr)
        return None

    current_ma = rr.registers[0] / 1000.0
    ma_clamped = max(current_ma, MA_MIN)
    pressure_kgcm2 = (ma_clamped - MA_MIN) / (MA_MAX - MA_MIN) * RANGE_KGCM2

    return {"pressure": round(pressure_kgcm2, 3)}
# ---------------------------------------------------------------------------
# COMPONENT 5b — Main polling loop
# ---------------------------------------------------------------------------

def _poll_bus(
    bus: dict,
    timestamp: str,
    company_id: int,
    tag_definition_ids: dict,
) -> tuple[int, int, int]:
    """Open a Modbus connection to one RS485 bus, poll all its devices, close.

    Returns (machines_polled, machines_failed, total_written) for this bus.
    Any connection or unexpected error is caught here so the caller can
    continue with the remaining buses.

    Each device's Modbus failures are already caught inside read_modbus() —
    those return None and are counted as machine failures, not bus failures.
    """
    port     = bus["port"]
    baudrate = bus["baudrate"]
    parity   = bus.get("parity", "N")
    stopbits = bus.get("stopbits", 1)
    # bytesize/framer default to today's only-ever-used values (8 data bits,
    # RTU framing) so every existing bus config is unaffected. The Eureka
    # EU1000 flowmeter bus is the first to override either — 7 data bits,
    # ASCII framing (see config.json).
    bytesize = bus.get("bytesize", 8)
    framer   = FramerType.ASCII if bus.get("framer") == "ascii" else FramerType.RTU
    devices  = bus["devices"]

    machines_polled = len(devices)
    machines_failed = 0
    total_written   = 0

    client = ModbusSerialClient(
        port=port,
        baudrate=baudrate,
        parity=parity,
        stopbits=stopbits,
        bytesize=bytesize,
        framer=framer,
        timeout=1,
    )

    if not client.connect():
        # Serial port unavailable — USB adapter may be unplugged.
        # Count all devices on this bus as failed and continue to the next bus.
        log.error(
            "Bus %s: cannot open serial port — "
            "is the USB adapter plugged in?  Skipping all %d device(s) this cycle.",
            port, len(devices),
        )
        machines_failed = len(devices)
        return machines_polled, machines_failed, total_written

    log.debug("Bus %s: Modbus connected", port)

    try:
        for device in devices:
            dev_name     = device["name"]
            slave_id     = device["slave_id"]
            vfd_model    = device["vfd_model"]
            component_id = device["component_instance_id"]
            dev_label    = "{} / slave={}".format(dev_name, slave_id)

            # read_modbus() catches Modbus-layer errors and returns None.
            # component_instance_id is only used by the EU1000 plausibility
            # check (see read_modbus()'s docstring) — harmless for every
            # other vfd_model.
            if vfd_model == "WAVESHARE_AI8CH":
                values = read_ai8ch_pressure(client, slave_id, channel=device.get("channel", 1))
            else:
                values = read_modbus(client, slave_id, vfd_model, component_instance_id=component_id)

            if values is None:
                machines_failed += 1
                log.warning("[%s] Skipping — no data this cycle", dev_label)
                continue

            # Write each decoded tag value to the SQLite outbox.
            # Tags absent from tag_definition_ids have no DB entry — skip silently.
            written = 0
            for tag_name, value in values.items():
                tag_def_id = tag_definition_ids.get(tag_name)
                if tag_def_id is None:
                    log.debug(
                        "[%s] No tag_definition_id for '%s' — skipping",
                        dev_label, tag_name,
                    )
                    continue

                payload = {
                    "timestamp":             timestamp,
                    "component_instance_id": component_id,
                    "tag_definition_id":     tag_def_id,
                    "value_num":             value,
                    "company_id":            company_id,
                }
                write_to_outbox(payload)
                written += 1

            total_written += written
            log.info("[%s] %d reading(s) written to outbox", dev_label, written)

    except Exception as exc:
        # Unexpected mid-poll error on this bus (e.g. serial device dropped).
        # Log it and return what we have — the outer loop continues with other buses.
        log.error(
            "Bus %s: unexpected error mid-poll — %s.  "
            "Readings collected so far are preserved in the outbox.",
            port, exc,
        )
        # We cannot know which devices hadn't been reached yet, so we don't
        # inflate machines_failed here — the logged error is the audit trail.

    finally:
        # Always close, even if an exception occurred.
        client.close()
        log.debug("Bus %s: Modbus disconnected", port)

    return machines_polled, machines_failed, total_written


def run(config: dict):
    """Poll all buses, buffer readings, and forward to the cloud.  Runs indefinitely.

    Each poll cycle:
      1. For each RS485 bus, open a Modbus connection and poll every device.
         Each bus is wrapped in its own error handler so a failing bus does not
         prevent the others from being polled.
      2. Outbox reads from all buses are batched and forwarded to the cloud API.
      3. A single heartbeat is posted with the accumulated poll stats.
      4. Sleep for polling_interval_seconds.

    Error handling:
      - ModbusIOException per device  → skip that device, handled by read_modbus().
      - Bus connection failure         → skip that bus, counted as all-failed.
      - Unexpected mid-poll exception  → per-bus error; logged; other buses continue.
      - 5 consecutive unhandled exceptions in the outer loop → exit for systemd restart.

    Args:
        config: Validated dict from load_config().
    """
    poll_interval      = config["polling_interval_seconds"]
    company_id         = config["company_id"]
    api_base_url       = config["api_base_url"]
    buses              = config["buses"]
    tag_definition_ids = config["tag_definition_ids"]

    token_manager = TokenManager(
        api_base_url=api_base_url,
        username=config["api_username"],
        password=config["api_password"],
    )

    total_devices = sum(len(bus["devices"]) for bus in buses)
    log.info(
        "Gateway starting up — %d bus(es)  %d total device(s)  poll=%ds",
        len(buses), total_devices, poll_interval,
    )

    # Consecutive-failure counter for truly unexpected top-level exceptions.
    # Device- and bus-level failures are handled inside _poll_bus() and do not
    # increment this counter.  At 5, we exit so systemd restarts cleanly.
    _MAX_CONSECUTIVE_FAILURES = 5
    _consecutive_failures = 0

    while True:
        try:
            poll_cycle_start = time.time()
            timestamp        = datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%S")
            total_written    = 0
            machines_polled  = 0
            machines_failed  = 0

            # ── Step 1: Poll each bus independently ─────────────────────
            for bus in buses:
                polled, failed, written = _poll_bus(
                    bus, timestamp, company_id, tag_definition_ids
                )
                machines_polled += polled
                machines_failed += failed
                total_written   += written

            # ── Step 2: Forward outbox to cloud API ─────────────────────
            log.info(
                "Poll cycle complete — %d reading(s) across %d bus(es)  "
                "(%d/%d devices ok)",
                total_written, len(buses),
                machines_polled - machines_failed, machines_polled,
            )
            forward_outbox(token_manager, api_base_url)

            # ── Step 3: Post heartbeat ───────────────────────────────────
            # Fire-and-forget — failures are logged but never raised.
            poll_duration = time.time() - poll_cycle_start
            post_heartbeat(
                token_manager     = token_manager,
                api_base_url      = api_base_url,
                poll_duration_sec = poll_duration,
                machines_polled   = machines_polled,
                machines_failed   = machines_failed,
            )

            # A complete cycle resets the consecutive-failure counter.
            _consecutive_failures = 0

            # Tell systemd we are alive (see "systemd watchdog ping" above).
            sd_notify("WATCHDOG=1")

        except Exception:
            _consecutive_failures += 1

            # Five unhandled exceptions in a row without a successful cycle means
            # the process is in a broken state.  Exit so systemd restarts cleanly.
            if _consecutive_failures >= _MAX_CONSECUTIVE_FAILURES:
                log.critical(
                    "%d consecutive unhandled exceptions — "
                    "exiting for systemd restart.  Last error:\n%s",
                    _consecutive_failures,
                    traceback.format_exc(),
                )
                raise SystemExit(1)

            # Recoverable unexpected error — log the full traceback, sleep 30 s.
            log.error(
                "Unexpected error in poll loop "
                "(failure %d/%d before forced restart):\n%s",
                _consecutive_failures,
                _MAX_CONSECUTIVE_FAILURES,
                traceback.format_exc(),
            )
            time.sleep(30)
            continue

        time.sleep(poll_interval)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    try:
        config = load_config()
    except (FileNotFoundError, ValueError) as exc:
        log.critical("Cannot start: %s", exc)
        raise SystemExit(1)

    init_outbox()
    run(config)
