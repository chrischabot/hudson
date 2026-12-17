export const TELEMETRY_PRUNE_TABLES = ["receipt", "active", "update_install"] as const;

export const TELEMETRY_D1_V1_DDL = `CREATE TABLE IF NOT EXISTS counts (
    day TEXT NOT NULL,
    kind TEXT NOT NULL,
    dimensions TEXT NOT NULL,
    total INTEGER NOT NULL,
    PRIMARY KEY (day, kind, dimensions)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS receipt (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    dimensions TEXT NOT NULL,
    day TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS receipt_day ON receipt(day);

CREATE TABLE IF NOT EXISTS active (
    day TEXT NOT NULL,
    install TEXT NOT NULL,
    release TEXT NOT NULL,
    dimensions TEXT NOT NULL,
    PRIMARY KEY (day, install, release)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS update_install (
    day TEXT NOT NULL,
    install TEXT NOT NULL,
    to_version TEXT NOT NULL,
    failed INTEGER NOT NULL CHECK (failed IN (0, 1)),
    PRIMARY KEY (day, install, to_version)
) WITHOUT ROWID;

CREATE VIEW IF NOT EXISTS update_delivery(id, install, dimensions) AS
SELECT id, NULL, dimensions FROM receipt WHERE kind = 'update_outcome';

CREATE TRIGGER IF NOT EXISTS receive_event AFTER INSERT ON receipt BEGIN
    INSERT INTO counts(day, kind, dimensions, total) VALUES (NEW.day, NEW.kind, NEW.dimensions, 1)
    ON CONFLICT(day, kind, dimensions) DO UPDATE SET total = total + 1;
END;

CREATE TRIGGER IF NOT EXISTS receive_install AFTER INSERT ON active BEGIN
    INSERT INTO counts(day, kind, dimensions, total) VALUES (NEW.day, 'active_install', NEW.dimensions, 1)
    ON CONFLICT(day, kind, dimensions) DO UPDATE SET total = total + 1;
END;

CREATE TRIGGER IF NOT EXISTS improve_install_census AFTER UPDATE OF dimensions ON active BEGIN
    UPDATE counts SET total = total - 1 WHERE day = OLD.day AND kind = 'active_install' AND dimensions = OLD.dimensions;
    DELETE FROM counts WHERE day = OLD.day AND kind = 'active_install' AND dimensions = OLD.dimensions AND total = 0;
    INSERT INTO counts(day, kind, dimensions, total) VALUES (NEW.day, 'active_install', NEW.dimensions, 1)
    ON CONFLICT(day, kind, dimensions) DO UPDATE SET total = total + 1;
END;

CREATE TRIGGER IF NOT EXISTS receive_update_delivery INSTEAD OF INSERT ON update_delivery
WHEN NOT EXISTS (SELECT 1 FROM receipt WHERE id = NEW.id) BEGIN
    INSERT INTO receipt(id, kind, dimensions, day) VALUES (NEW.id, 'update_outcome', NEW.dimensions, date('now'));
    INSERT INTO update_install(day, install, to_version, failed)
    VALUES (date('now'), NEW.install, json_extract(NEW.dimensions, '$.toVersion'), json_extract(NEW.dimensions, '$.outcome') <> 'applied')
    ON CONFLICT(day, install, to_version) DO UPDATE SET failed = 1 WHERE update_install.failed = 0 AND excluded.failed = 1;
END;

CREATE TRIGGER IF NOT EXISTS count_reporting_update AFTER INSERT ON update_install BEGIN
    INSERT INTO counts(day, kind, dimensions, total) VALUES (NEW.day, 'update_reporting_install', json_object('toVersion', NEW.to_version), 1)
    ON CONFLICT(day, kind, dimensions) DO UPDATE SET total = total + 1;
    INSERT INTO counts(day, kind, dimensions, total)
    SELECT NEW.day, 'update_failed_install', json_object('toVersion', NEW.to_version), 1 WHERE NEW.failed = 1
    ON CONFLICT(day, kind, dimensions) DO UPDATE SET total = total + 1;
END;

CREATE TRIGGER IF NOT EXISTS count_first_update_failure AFTER UPDATE OF failed ON update_install
WHEN OLD.failed = 0 AND NEW.failed = 1 BEGIN
    INSERT INTO counts(day, kind, dimensions, total) VALUES (NEW.day, 'update_failed_install', json_object('toVersion', NEW.to_version), 1)
    ON CONFLICT(day, kind, dimensions) DO UPDATE SET total = total + 1;
END;`;
