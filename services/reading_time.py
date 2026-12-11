"""
Reading-time helpers — how much time each telemetry reading "stands for".

WHY THIS FILE EXISTS (Dec 2026)
-------------------------------
Runtime (hours running) and energy (kWh) used to be calculated as

    number of readings × 23 seconds

because in July 2026 the Pi gateway read every machine about every 23 s.
Since then more devices were added to the RS-485 buses (pressure modules,
temperature meters, flowmeters), so one full polling round now takes about
42 s (measured on the server on 11 Dec 2026: median 42 s, range 35–60 s).
Every reading still counted as only 23 s, so running hours, kWh and ₹ were
shown at roughly 55 % of their real value.

THE FIX
-------
Each reading now counts for the REAL time until the same component's next
reading — the machine is assumed to stay in the state of its latest reading
until a newer reading replaces it:

    seconds(reading i) = timestamp(reading i+1) − timestamp(reading i)

with two safety rules:

  1. Never more than MAX_GAP_SEC.  When the Pi, a panel or a drive is off
     there are no readings.  Without this cap, the last reading before the
     outage would be credited with the whole outage (e.g. "running" for the
     3 hours the Pi was unplugged).
  2. The newest reading in the period counts until `window_end` — now, or the
     end of the period if that is earlier — again capped at MAX_GAP_SEC.

Because this uses the stored timestamps, it does not depend on how fast the
gateway polls: it stays correct when devices are added or removed, and it
also corrects past days.  Duplicate readings (same timestamp sent twice)
automatically count as 0 seconds instead of being counted twice.
"""

from datetime import datetime, timezone

# Longest time (seconds) a single reading may stand for.
# Normal gap between readings is about 35–60 s, so 120 s still covers one or
# two missed polls of a flaky device, but never credits a real outage.
MAX_GAP_SEC = 120

# SQL expression: the number of seconds the reading in row `td` stands for.
#
# Rules for using it:
#   - It must appear in a SELECT over telemetry_data aliased as `td`.
#   - That SELECT must be filtered to ONE tag_definition_id, because the
#     window below is partitioned by component only.
#   - The query needs two bind parameters:
#       :window_end — naive UTC datetime, from window_end_utc() below
#       :max_gap    — MAX_GAP_SEC
#
# How it works, inside out:
#   LEAD(td.timestamp) OVER (...)  → timestamp of this component's NEXT reading
#   COALESCE(..., :window_end)      → the newest reading has no next one, so it
#                                     runs until window_end instead
#   EXTRACT(EPOCH FROM (a - b))     → length of that interval in seconds
#   LEAST(..., :max_gap)            → apply the outage cap
#   GREATEST(0, ...)                → never negative (protects against a Pi
#                                     clock that ran ahead of the server)
READING_SECONDS_SQL = """
    GREATEST(0, LEAST(
        CAST(EXTRACT(EPOCH FROM (
            COALESCE(
                LEAD(td.timestamp) OVER (
                    PARTITION BY td.component_instance_id
                    ORDER BY td.timestamp
                ),
                CAST(:window_end AS timestamp)
            ) - td.timestamp
        )) AS double precision),
        :max_gap
    ))
"""


def window_end_utc(period_end_utc: datetime) -> datetime:
    """Return the earlier of the period end and "now", as a NAIVE UTC datetime.

    telemetry_data.timestamp is stored as 'timestamp without time zone' in
    UTC, so the value we compare it with must also be naive UTC.  Using "now"
    for a period that has not finished yet (e.g. the current shift) means the
    newest reading is not credited with time that has not happened yet.

    period_end_utc must be timezone-aware (UTC), as returned by the shift and
    operational-day helpers in routers/runtime.py and routers/energy.py.
    """
    now_utc = datetime.now(timezone.utc)        # timezone-aware "now"
    end = min(period_end_utc, now_utc)          # both aware → safe to compare
    return end.replace(tzinfo=None)             # drop tzinfo → naive UTC
