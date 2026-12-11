#!/usr/bin/env python3
"""
pi_compare_meters.py — READ-ONLY comparison of two flowmeters' Modbus registers.

WHY (Dec 2026)
    Jet 12's water meter records about a quarter of the water that Jets 9, 10
    and 11 record.  Jet 9's and Jet 12's meters are the SAME model (Arrowmech
    AEFM-100) and are read by the same gateway code, so their settings should be
    identical.  Meters of this type usually keep their settings (pipe size,
    sensor factor, low-flow cut-off, flow direction ...) in Modbus holding
    registers.  This script reads the same registers from both meters and lists
    the ones that differ — no one has to open the meters' menus.

    It NEVER writes anything: only Modbus read functions 03/04 are used.

HOW IT TELLS SETTINGS FROM LIVE VALUES
    Everything that differs is read a second time a few seconds later.
      - A register that changed between the two reads is a live measurement
        (flow rate, totals).  Those are expected to differ between meters.
      - A register that did NOT change but still differs between the two meters
        is marked "SETTING?" — a candidate setting difference.  That is what we
        are looking for.

HOW TO RUN (on the Pi, as the pi user)
    The gateway owns the serial port, so stop it first and start it again
    afterwards (the dashboard pauses for the 1–3 minutes this takes):

        sudo systemctl stop gateway
        python3 /home/pi/gateway/pi_compare_meters.py
        sudo systemctl start gateway

    Defaults: --port /dev/ttyUSB2 --baud 9600 --parity N
              --ref 3 --ref-name "Jet 09"   (the meter we trust)
              --test 2 --test-name "Jet 12" (the meter we doubt)
              --ranges 0-511,1024-1535 --block 8 --fc 3
"""

import argparse
import struct
import subprocess
import sys
import time

PER_REQUEST_TIMEOUT_S = 0.3   # how long to wait for one reply
SECOND_PASS_DELAY_S = 5       # pause before re-reading registers that differ

# Registers already known to be live values on these meters (for the report).
KNOWN_LIVE = {
    1280: "forward total, litres (low word)", 1281: "forward total, litres (high word)",
    1284: "total, m3 float (low word)", 1285: "total, m3 float (high word)",
}


def gateway_is_running() -> bool:
    """True if the gateway service is active (it would be using the port)."""
    try:
        out = subprocess.run(["systemctl", "is-active", "gateway"],
                             capture_output=True, text=True, timeout=5).stdout.strip()
        return out == "active"
    except Exception:
        return False   # no systemctl (test machine): do not block


def parse_ranges(text: str):
    """'0-511,1024-1535' -> [(0, 511), (1024, 1535)] (inclusive)."""
    ranges = []
    for part in text.split(","):
        lo, _, hi = part.strip().partition("-")
        lo, hi = int(lo), int(hi or lo)
        if not (0 <= lo <= hi <= 65535):
            raise ValueError("bad range: %s" % part)
        ranges.append((lo, hi))
    return ranges


def read_block(client, fc: int, address: int, count: int, slave: int):
    """One Modbus read -> (status, registers).

    status: "ok"        registers holds the values
            "exception" the meter answered with a Modbus error (alive, but
                        some address in the block is not mapped)
            "silent"    no valid reply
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


def scan(client, slave: int, fc: int, ranges, block: int, stats: dict):
    """Read every register in the ranges.  Returns {address: value}.

    Step 1: read in blocks (fast).
    Step 2: a block that came back as an exception but sits NEXT TO a readable
            block is read again one register at a time, so the edges of a
            mapped area are not lost.  Blocks far away from anything readable
            are not retried (that would only cost time).
    """
    values = {}
    blocks = []   # (start, count, status)
    for start, end in ranges:
        addr = start
        while addr <= end:
            count = min(block, end - addr + 1)
            status, regs = read_block(client, fc, addr, count, slave)
            stats["reads"] += 1
            if status == "ok":
                for i, v in enumerate(regs):
                    values[addr + i] = v
            blocks.append((addr, count, status))
            addr += count

    for i, (addr, count, status) in enumerate(blocks):
        if status != "exception" or count == 1:
            continue
        prev_ok = i > 0 and blocks[i - 1][2] == "ok" and blocks[i - 1][0] + blocks[i - 1][1] == addr
        next_ok = i + 1 < len(blocks) and blocks[i + 1][2] == "ok" and addr + count == blocks[i + 1][0]
        if not (prev_ok or next_ok):
            continue
        for a in range(addr, addr + count):
            st, r = read_block(client, fc, a, 1, slave)
            stats["reads"] += 1
            if st == "ok":
                values[a] = r[0]
    return values


def as_floats(lo: int, hi: int) -> str:
    """Show a register pair as float32, both word orders."""
    f_lohi = struct.unpack(">f", struct.pack(">HH", hi, lo))[0]   # first reg = low word
    f_hilo = struct.unpack(">f", struct.pack(">HH", lo, hi))[0]   # first reg = high word
    return "float lo-hi %.6g | hi-lo %.6g" % (f_lohi, f_hilo)


def compare(client, args, fc: int, ranges):
    """Scan both meters, re-read differences, and print the report."""
    stats = {"reads": 0}
    t0 = time.time()
    ref = scan(client, args.ref, fc, ranges, args.block, stats)
    test = scan(client, args.test, fc, ranges, args.block, stats)

    kind = "holding (fc 3)" if fc == 3 else "input (fc 4)"
    print("\n=== %s registers, ranges %s ===" % (kind, args.ranges))
    print("readable: %s %d registers, %s %d registers" % (
        args.ref_name, len(ref), args.test_name, len(test)))
    if not ref and not test:
        print("Nothing readable in these ranges on either meter.")
        print("(A block is only read if EVERY register in it exists.  If the meter")
        print(" has only a few scattered registers, run again with --block 2.)")
        print("\n(%d reads in %.0f s)" % (stats["reads"], time.time() - t0))
        return

    differing = sorted(a for a in set(ref) & set(test) if ref[a] != test[a])
    only_ref = sorted(set(ref) - set(test))
    only_test = sorted(set(test) - set(ref))

    # Second pass: re-read only the registers that differ, to spot live values.
    time.sleep(SECOND_PASS_DELAY_S)
    changed = set()
    for a in differing:
        for slave, first in ((args.ref, ref), (args.test, test)):
            st, r = read_block(client, fc, a, 1, slave)
            stats["reads"] += 1
            if st == "ok" and r[0] != first[a]:
                changed.add(a)

    same = len(set(ref) & set(test)) - len(differing)
    print("identical on both meters: %d registers" % same)
    print("different: %d registers  (%d live, %d possible settings)" % (
        len(differing), len(changed & set(differing)), len(set(differing) - changed)))

    if differing:
        print("\n  %-9s %-8s %12s %12s   note" % ("kind", "register", args.ref_name, args.test_name))
        for a in differing:
            tag = "live" if a in changed else "SETTING?"
            note = KNOWN_LIVE.get(a, "")
            print("  %-9s %-8d %12d %12d   %s" % (tag, a, ref[a], test[a], note))

        # Settings are often stored as 32-bit floats over two registers, and
        # only ONE of the two words may differ (e.g. 1.0 and 0.25 share the
        # same low word).  So show both pairs around each possible setting:
        # (a-1, a) and (a, a+1), whenever both registers were readable.
        pairs = []
        for a in differing:
            if a in changed:
                continue
            for p in (a - 1, a):
                if p not in pairs and all(x in ref and x in test for x in (p, p + 1)):
                    pairs.append(p)
        if pairs:
            print("\n  Possible settings read as 32-bit numbers (registers p and p+1):")
            for p in sorted(pairs):
                print("  %5d+%-3d %s: %s" % (p, p + 1, args.ref_name, as_floats(ref[p], ref[p + 1])))
                print("  %9s %s: %s" % ("", args.test_name, as_floats(test[p], test[p + 1])))

    if only_ref or only_test:
        print("\n  Readable on one meter only: %s only %s ; %s only %s" % (
            args.ref_name, only_ref[:20], args.test_name, only_test[:20]))
    print("\n(%d reads in %.0f s)" % (stats["reads"], time.time() - t0))


def main():
    ap = argparse.ArgumentParser(description="Read-only comparison of two meters' registers")
    ap.add_argument("--port", default="/dev/ttyUSB2")
    ap.add_argument("--baud", type=int, default=9600)
    ap.add_argument("--parity", default="N", choices=["N", "E", "O"])
    ap.add_argument("--ref", type=int, default=3, help="slave id of the meter we trust")
    ap.add_argument("--ref-name", default="Jet 09")
    ap.add_argument("--test", type=int, default=2, help="slave id of the meter we doubt")
    ap.add_argument("--test-name", default="Jet 12")
    ap.add_argument("--ranges", default="0-511,1024-1535")
    ap.add_argument("--block", type=int, default=8)
    ap.add_argument("--fc", default="3", help="3, 4 or 3,4")
    args = ap.parse_args()

    try:
        ranges = parse_ranges(args.ranges)
        fcs = [int(x) for x in args.fc.split(",")]
    except ValueError as exc:
        sys.exit("Bad option: %s" % exc)
    if any(fc not in (3, 4) for fc in fcs) or not (1 <= args.block <= 60):
        sys.exit("--fc must be 3 and/or 4, and --block 1..60.")
    if args.ref == args.test or not (1 <= args.ref <= 247 and 1 <= args.test <= 247):
        sys.exit("--ref and --test must be two different slave ids (1-247).")

    # Two programs on one serial port corrupt each other's frames.
    if gateway_is_running():
        sys.exit("The gateway service is running and is using the serial port.\n"
                 "Run:  sudo systemctl stop gateway\n"
                 "then run this script again, and afterwards:  sudo systemctl start gateway")

    from pymodbus.client import ModbusSerialClient
    client = ModbusSerialClient(port=args.port, baudrate=args.baud, parity=args.parity,
                                stopbits=1, bytesize=8, timeout=PER_REQUEST_TIMEOUT_S, retries=1)
    if not client.connect():
        sys.exit("Could not open %s — is the USB adapter plugged in?" % args.port)
    print("Comparing %s (slave %d) with %s (slave %d) on %s — read-only." % (
        args.ref_name, args.ref, args.test_name, args.test, args.port))
    try:
        for fc in fcs:
            compare(client, args, fc, ranges)
    finally:
        client.close()
    print("\nDone.  Now start the gateway again:  sudo systemctl start gateway")


if __name__ == "__main__":
    main()
