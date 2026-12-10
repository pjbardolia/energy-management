#!/usr/bin/env python3
"""
pi_probe_flowmeters.py — READ-ONLY scan of the flowmeter RS-485 bus.

WHAT IT DOES
    Visits every Modbus slave address in a range on one serial bus, and for
    each address that answers, reads a few candidate register blocks and prints
    the raw numbers together with the common ways a totalizer could be encoded
    (32-bit integer or float, high word first or low word first).

WHY
    Four new flowmeters were added to the /dev/ttyUSB2 bus next to Jet 11 and
    Jet 12. Their addresses may still be the factory default, and their register
    maps are not yet known. This script only LOOKS: it never writes to a
    device, never changes an address, and never touches the database or
    config.json. It uses only Modbus read functions 03 and 04.

HOW TO RUN (on the Pi, as the pi user)
    The gateway service owns the serial port, so stop it first and start it
    again afterwards:

        sudo systemctl stop gateway
        python3 /home/pi/gateway/pi_probe_flowmeters.py
        sudo systemctl start gateway

    Options:
        --port /dev/ttyUSB2   serial port (default /dev/ttyUSB2)
        --baud 9600           baud rate (default 9600)
        --parity N            N, E or O (default N)
        --first 1 --last 20   range of slave addresses to scan (default 1-20)

HOW TO READ THE RESULT
    "reads ok n/3" below an address is a health check: if a meter answers only
    some of the time, two devices are probably sharing that address and talking
    at once (an RS-485 collision).
"""

import argparse
import struct
import subprocess
import sys
import time

# (function code, start address, register count, label).
# 1280/1284/2001/2007 are the addresses the gateway already uses for the
# Arrowmech AEFM-100 and the Eureka EU1000. The two generic blocks at address 0
# are there to discover unknown meters.
CANDIDATE_READS = [
    (3, 1280, 2, "AEFM-100 totalizer (Jet 12 style)"),
    (3, 1284, 2, "EU1000 RTU totalizer (Jet 11 style)"),
    (3, 2001, 2, "EU1000 instantaneous flow"),
    (3, 2007, 4, "EU1000 ASCII-mode totalizer parts"),
    (3, 0, 10, "generic holding registers 0-9"),
    (4, 0, 10, "generic input registers 0-9"),
]

# Reads used just to decide "is anything alive at this address?". Any reply
# at all, even an 'illegal address' exception, proves a device is there.
PRESENCE_READS = [(3, 1280, 2), (3, 1284, 2), (3, 0, 2), (4, 0, 2)]

PER_REQUEST_TIMEOUT_S = 0.5   # how long to wait for one reply
STABILITY_REPEATS = 3         # how many times to repeat the best read


def gateway_is_running() -> bool:
    """True if the gateway service is active (it would be using the port)."""
    try:
        out = subprocess.run(
            ["systemctl", "is-active", "gateway"],
            capture_output=True, text=True, timeout=5,
        ).stdout.strip()
        return out == "active"
    except Exception:
        # systemctl not available (e.g. a test machine): do not block.
        return False


def read_block(client, fc: int, address: int, count: int, slave: int):
    """Do one Modbus read. Returns (status, registers).

    status is "ok"        -> registers holds the values
              "exception" -> the device replied with a Modbus error
                             (it is alive, but that address is not valid)
              "silent"    -> no valid reply (nothing there, or a bad frame)
    """
    from pymodbus.exceptions import ModbusIOException

    try:
        if fc == 3:
            rr = client.read_holding_registers(address=address, count=count, device_id=slave)
        else:
            rr = client.read_input_registers(address=address, count=count, device_id=slave)
    except Exception:
        return "silent", None
    if isinstance(rr, ModbusIOException):
        return "silent", None
    if rr.isError():
        return "exception", None
    return "ok", list(rr.registers)


def decodings(regs):
    """Show a 2-register block in the common 32-bit encodings."""
    a, b = regs[0], regs[1]
    hi_lo = struct.pack(">HH", a, b)   # first register is the high word
    lo_hi = struct.pack(">HH", b, a)   # first register is the low word
    return {
        "uint32 hi-lo": (a << 16) | b,
        "uint32 lo-hi": (b << 16) | a,
        "float32 hi-lo": round(struct.unpack(">f", hi_lo)[0], 4),
        "float32 lo-hi": round(struct.unpack(">f", lo_hi)[0], 4),
    }


def probe_address(client, slave: int):
    """Probe one slave address. Returns a result dict, or None if silent."""
    alive = False
    for fc, address, count in PRESENCE_READS:
        status, _ = read_block(client, fc, address, count, slave)
        if status in ("ok", "exception"):
            alive = True
            break
    if not alive:
        return None

    reads = []
    best = None  # first block that returned ok, used for the stability check
    for fc, address, count, label in CANDIDATE_READS:
        status, regs = read_block(client, fc, address, count, slave)
        if status == "ok":
            reads.append((fc, address, count, label, regs))
            if best is None:
                best = (fc, address, count)

    ok_repeats = 0
    if best is not None:
        for _ in range(STABILITY_REPEATS):
            status, _regs = read_block(client, best[0], best[1], best[2], slave)
            if status == "ok":
                ok_repeats += 1
            time.sleep(0.1)
    return {"slave": slave, "reads": reads, "ok_repeats": ok_repeats, "had_best": best is not None}


def run_scan(client, first: int, last: int):
    """Scan the range and print a report. Returns the list of live addresses."""
    found = []
    print("Scanning slave addresses %d-%d (read-only) ..." % (first, last))
    for slave in range(first, last + 1):
        res = probe_address(client, slave)
        if res is None:
            continue
        found.append(slave)
        print("\n=== Slave %d answered ===" % slave)
        if not res["reads"]:
            print("  Alive, but none of the candidate registers returned data.")
            print("  (Its register map is different. Need the meter's manual.)")
            continue
        for fc, address, count, label, regs in res["reads"]:
            kind = "holding" if fc == 3 else "input"
            print("  %s reg %d x%d  [%s]" % (kind, address, count, label))
            print("    raw: %s" % regs)
            if count >= 2:
                for name, value in decodings(regs).items():
                    print("      %-14s = %s" % (name, value))
        if res["had_best"]:
            print("  reads ok %d/%d on repeat%s" % (
                res["ok_repeats"], STABILITY_REPEATS,
                "" if res["ok_repeats"] == STABILITY_REPEATS
                else "   <-- NOT stable: possible address collision",
            ))
    print("\nAddresses that answered: %s" % (found if found else "none"))
    return found


def main():
    ap = argparse.ArgumentParser(description="Read-only flowmeter bus scan")
    ap.add_argument("--port", default="/dev/ttyUSB2")
    ap.add_argument("--baud", type=int, default=9600)
    ap.add_argument("--parity", default="N", choices=["N", "E", "O"])
    ap.add_argument("--first", type=int, default=1)
    ap.add_argument("--last", type=int, default=20)
    args = ap.parse_args()

    if not (1 <= args.first <= args.last <= 247):
        sys.exit("Address range must satisfy 1 <= first <= last <= 247.")

    # Refuse to run while the gateway holds the port: two programs on one
    # serial port corrupt each other's frames.
    if gateway_is_running():
        sys.exit("The gateway service is running and is using the serial port.\n"
                 "Run:  sudo systemctl stop gateway\n"
                 "then run this script again, and afterwards:  sudo systemctl start gateway")

    from pymodbus.client import ModbusSerialClient

    client = ModbusSerialClient(
        port=args.port, baudrate=args.baud, parity=args.parity,
        stopbits=1, bytesize=8, timeout=PER_REQUEST_TIMEOUT_S, retries=0,
    )
    if not client.connect():
        sys.exit("Cannot open %s. Is the USB adapter plugged in?" % args.port)
    try:
        run_scan(client, args.first, args.last)
    finally:
        client.close()
        print("\nPort closed. Remember:  sudo systemctl start gateway")


if __name__ == "__main__":
    main()
