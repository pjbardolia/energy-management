"""014 jet09 + jet10 flowmeters — two new machines, each with a water flowmeter

Jets 9 and 10 do not exist in the machine table yet (confirmed with a live
query on 2026-12-10: only Jet 11 = id 28 and Jet 12 = id 29 matched), so this
migration adds the machines AND their flowmeters, the same situation
migrations 007 and 009 handled for Jets 11 and 12.

Hardware: two flowmeters on the same RS-485 bus as Jet 11 and Jet 12
(/dev/ttyUSB2, 9600 8-N-1, no parity), read-only scan on 2026-12-10:
    slave 3 -> Jet 9    slave 4 -> Jet 10
They answer at the same registers as Jet 12's Arrowmech AEFM-100: register
1280 = totalizer in LITRES (uint32, low word first), and register 1284 = the
same total in cubic metres (float32), exactly 1000 times smaller. The gateway
therefore reads them with the existing ARROWMECH_AEFM100 spec, no new code.

No new component_type, tag_definition or component_type_tag rows: both
flowmeters reuse the "Flowmeter" component_type (id=4) and the
"flow_totalizer" tag (id=11), already linked from migration 007.

IDs, confirmed against the live production DB on 2026-12-10:
    machine.id                    max was 29 (Jet 12)  -> Jet 09 = 30, Jet 10 = 31
    machine_component_instance.id max was 56 (Jet 33 temperature)
                                                       -> 57 and 58
Even so, this migration checks for itself and refuses to run (an error rolls
everything back and changes nothing) if:
  - component_type 4 isn't the Flowmeter type, tag 11 isn't "flow_totalizer",
    or the two aren't linked by component_type_tag;
  - machine ids 30/31 or component ids 57/58 are used by anything other than
    these rows;
  - the names 'Jet 09' / 'Jet 10' already exist for company 1 under another id.

Jets 13 and 14 are NOT part of this migration: their old flowmeters' settings
are not known yet, so they get their own migration later.

Downgrade deletes only these four rows. Once the gateway has written flow data
for them, the downgrade fails on the telemetry_data foreign key instead of
deleting data, by design.

Revision ID: 014
Revises: 013
Create Date: 2026-12-10
"""

from alembic import op

revision      = '014'
down_revision = '013'
branch_labels = None
depends_on    = None


def upgrade():
    op.execute("""
        DO $$
        DECLARE
            r record;
        BEGIN
            -- 1. component_type 4 must be the Flowmeter type.
            IF NOT EXISTS (SELECT 1 FROM component_type
                           WHERE id = 4 AND name ILIKE '%%flow%%') THEN
                RAISE EXCEPTION 'migration 014: component_type 4 is not the Flowmeter type. '
                                'Check: SELECT id, name FROM component_type;';
            END IF;

            -- 2. tag 11 must be flow_totalizer, linked to component_type 4.
            IF NOT EXISTS (SELECT 1 FROM tag_definition
                           WHERE id = 11 AND key = 'flow_totalizer') THEN
                RAISE EXCEPTION 'migration 014: tag_definition 11 is not flow_totalizer.';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM component_type_tag
                           WHERE component_type_id = 4 AND tag_definition_id = 11) THEN
                RAISE EXCEPTION 'migration 014: component_type 4 is not linked to tag 11.';
            END IF;

            -- 3. Machine ids 30/31 must be free, or already hold these jets
            --    (so a re-run is harmless).
            FOR r IN
                SELECT m.id, m.name
                FROM machine m
                JOIN (VALUES (30, 'Jet 09'), (31, 'Jet 10')) AS v(id, jet) ON v.id = m.id
                WHERE m.name <> v.jet
            LOOP
                RAISE EXCEPTION 'migration 014: machine id % is already used by "%". '
                                'Run SELECT MAX(id) FROM machine; and renumber this migration.',
                                r.id, r.name;
            END LOOP;

            -- 4. The names must not exist already under a different id.
            FOR r IN
                SELECT m.id, m.name
                FROM machine m
                JOIN (VALUES (30, 'Jet 09'), (31, 'Jet 10')) AS v(id, jet)
                  ON m.name = v.jet AND m.company_id = 1
                WHERE m.id <> v.id
            LOOP
                RAISE EXCEPTION 'migration 014: machine "%" already exists as id %.',
                                r.name, r.id;
            END LOOP;

            -- 5. Component ids 57/58 must be free, or already these flowmeters.
            FOR r IN
                SELECT ci.id, ci.name
                FROM machine_component_instance ci
                JOIN (VALUES (57, 30, 'Jet 09'), (58, 31, 'Jet 10')) AS v(id, machine_id, jet)
                  ON v.id = ci.id
                WHERE ci.name <> v.jet || ' Flowmeter'
                   OR ci.component_type_id <> 4
                   OR ci.machine_id <> v.machine_id
            LOOP
                RAISE EXCEPTION 'migration 014: machine_component_instance id % is already used by "%". '
                                'Run SELECT MAX(id) FROM machine_component_instance; and renumber this migration.',
                                r.id, r.name;
            END LOOP;
        END $$;

        -- New machines: Jet 09 and Jet 10. Same machine_type, department and
        -- company as Jet 12 (migration 009).
        INSERT INTO machine (id, name, machine_type_id, description, company_id, department_id)
        VALUES
            (30, 'Jet 09', 1,
             'Jet dyeing machine - water flowmeter on the /dev/ttyUSB2 bus, slave ID 3 '
             '(same register map as Jet 12''s Arrowmech AEFM-100)',
             1, 1),
            (31, 'Jet 10', 1,
             'Jet dyeing machine - water flowmeter on the /dev/ttyUSB2 bus, slave ID 4 '
             '(same register map as Jet 12''s Arrowmech AEFM-100)',
             1, 1)
        ON CONFLICT (id) DO UPDATE SET
            name            = EXCLUDED.name,
            machine_type_id = EXCLUDED.machine_type_id,
            description     = EXCLUDED.description,
            company_id      = EXCLUDED.company_id,
            department_id   = EXCLUDED.department_id;

        -- The flowmeters themselves, reusing component_type 4 (Flowmeter).
        INSERT INTO machine_component_instance (id, name, component_type_id, machine_id, company_id)
        VALUES
            (57, 'Jet 09 Flowmeter', 4, 30, 1),
            (58, 'Jet 10 Flowmeter', 4, 31, 1)
        ON CONFLICT (id) DO UPDATE SET
            name              = EXCLUDED.name,
            component_type_id = EXCLUDED.component_type_id,
            machine_id        = EXCLUDED.machine_id,
            company_id        = EXCLUDED.company_id;

        -- Advance the sequences past the highest IDs just inserted, same
        -- pattern as every prior migration/seed script in this project.
        SELECT setval('machine_id_seq',
            (SELECT COALESCE(MAX(id), 31) FROM machine));
        SELECT setval('machine_component_instance_id_seq',
            (SELECT COALESCE(MAX(id), 58) FROM machine_component_instance));
    """)


def downgrade():
    op.execute("""
        DELETE FROM machine_component_instance
        WHERE id IN (57, 58)
          AND component_type_id = 4
          AND name LIKE 'Jet %% Flowmeter';

        DELETE FROM machine
        WHERE id IN (30, 31)
          AND name IN ('Jet 09', 'Jet 10');
    """)
