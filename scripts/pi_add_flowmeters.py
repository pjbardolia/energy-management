#!/usr/bin/env python3
"""
pi_add_flowmeters.py — adds the Jet 09 and Jet 10 water flowmeters to the
gateway's config.json on the Pi. Safe to re-run.

Run it ON THE PI, from the gateway folder, without sudo, BEFORE restarting the
gateway:

    cd /home/pi/gateway
    python3 pi_add_flowmeters.py

Both meters are on the /dev/ttyUSB2 bus (9600 8-N-1, no parity) next to Jet 11
and Jet 12, read with the ARROWMECH_AEFM100 spec that Jet 12 already uses
(register 1280, totalizer in litres). Slave 3 = Jet 09, slave 4 = Jet 10. The
component ids (57, 58) come from migration 014, so RUN THAT MIGRATION FIRST:
until the rows exist, the server rejects every upload for these two ids.

What it does, in order:
  1. Refuses unless gateway_service.py in this folder knows ARROWMECH_AEFM100.
     A config naming a model the code doesn't know stops the gateway from
     starting at all.
  2. Refuses unless config.json has the /dev/ttyUSB2 bus and
     tag_definition_ids["flow_totalizer"] is 11.
  3. For each meter: skips it if the exact entry is already there; refuses if
     its slave id (on /dev/ttyUSB2) or its component id (on any bus) is
     already used by something else.
  4. Copies config.json to config.json.bak-<date_time>, writes the new file,
     then checks it with gateway_service.load_config() — the same check the
     gateway runs at startup. If that check fails, it puts the backup back.

It never removes entries and never restarts the gateway: you restart after it
prints OK.
"""

import datetime
import json
import os
import shutil
import sys

GATEWAY_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG = os.path.join(GATEWAY_DIR, "config.json")
BUS_PORT = "/dev/ttyUSB2"
MODEL = "ARROWMECH_AEFM100"
FLOW_TAG_KEY = "flow_totalizer"
FLOW_TAG_ID = 11

# (slave_id, jet, machine_component_instance id from migration 014)
METERS = [
    (3, "Jet 09", 57),
    (4, "Jet 10", 58),
]


def fail(message):
    print("NOT CHANGED: " + message)
    sys.exit(1)


def main():
    for name in ("gateway_service.py", "config.json"):
        if not os.path.exists(os.path.join(GATEWAY_DIR, name)):
            fail("{} not found in {}. Put this script in the gateway folder "
                 "(/home/pi/gateway) and run it from there.".format(name, GATEWAY_DIR))

    # 1. The gateway code must already know the model.
    sys.path.insert(0, GATEWAY_DIR)
    import gateway_service
    if MODEL not in gateway_service.VFD_REGISTER_MAPS:
        fail("gateway_service.py in {} doesn't know {}.".format(GATEWAY_DIR, MODEL))

    with open(CONFIG, encoding="utf-8") as fh:
        config = json.load(fh)

    # 2. The bus and the flow tag.
    buses = config.get("buses", [])
    bus = next((b for b in buses if b.get("port") == BUS_PORT), None)
    if bus is None:
        fail("there is no bus with port {} in config.json.".format(BUS_PORT))
    tag = config.get("tag_definition_ids", {}).get(FLOW_TAG_KEY)
    if tag != FLOW_TAG_ID:
        fail('tag_definition_ids["{}"] is {!r}, expected {}.'.format(FLOW_TAG_KEY, tag, FLOW_TAG_ID))

    # 3. What's already there, and is anything in the way?
    devices = bus["devices"]
    existing = {(d.get("slave_id"), d.get("component_instance_id"), d.get("vfd_model")) for d in devices}
    to_add, already, problems = [], [], []
    for slave, jet, comp in METERS:
        if (slave, comp, MODEL) in existing:
            already.append(jet)
            continue
        for d in devices:                           # slave ids only clash on the same bus
            if d.get("slave_id") == slave:
                problems.append('{}: slave {} on {} is already used by "{}"'.format(
                    jet, slave, BUS_PORT, d.get("name")))
        for b in buses:                             # component ids are global
            for d in b.get("devices", []):
                if d.get("component_instance_id") == comp:
                    problems.append('{}: component id {} is already used by "{}" on {}'.format(
                        jet, comp, d.get("name"), b.get("port")))
        to_add.append({"name": "{} Flowmeter".format(jet), "slave_id": slave,
                       "vfd_model": MODEL, "component_instance_id": comp})
    if problems:
        fail("\n  " + "\n  ".join(problems))
    if not to_add:
        print("Nothing to do: {} already in config.json.".format(", ".join(already)))
        return

    # 4. Back up, write atomically, check with the gateway's own loader.
    stamp = datetime.datetime.now().strftime("%Y-%m-%d_%H%M%S")
    backup = CONFIG + ".bak-" + stamp
    shutil.copy2(CONFIG, backup)
    devices.extend(to_add)
    tmp = CONFIG + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(config, fh, indent=2, ensure_ascii=False)
        fh.write("\n")
    os.replace(tmp, CONFIG)
    try:
        gateway_service.load_config()
    except Exception as exc:
        shutil.copy2(backup, CONFIG)
        fail("the gateway's own config check rejected the new file ({}). "
             "The old config.json was put back.".format(exc))

    print("OK: added {} flowmeter(s) to {}:".format(len(to_add), BUS_PORT))
    for d in to_add:
        print("  {:18} slave {:>2} -> component {}".format(d["name"], d["slave_id"], d["component_instance_id"]))
    if already:
        print("Already there, unchanged: " + ", ".join(already))
    print("Backup of the old file: " + backup)
    print("Next: sudo systemctl restart gateway && tail -f gateway.log")


if __name__ == "__main__":
    main()
