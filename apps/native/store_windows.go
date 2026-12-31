package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	_ "modernc.org/sqlite"
)

type store struct {
	db      *sql.DB
	lock    *os.File
	jobLock string
	machine bool
}

// Byte zero is the station's single-instance lock. Each claim holds a shared
// lock on byte one through delivery. The updater needs byte one exclusively,
// including when a separate Windows service owns the worker.
func (local *store) lockJobs(updating bool) (*os.File, error) {
	file, err := os.OpenFile(local.jobLock, os.O_RDWR|os.O_CREATE, 0600)
	if err != nil {
		return nil, err
	}
	flags := uint32(windows.LOCKFILE_FAIL_IMMEDIATELY)
	if updating {
		flags |= windows.LOCKFILE_EXCLUSIVE_LOCK
	}
	if err := windows.LockFileEx(windows.Handle(file.Fd()), flags, 0, 1, 0, &windows.Overlapped{Offset: 1}); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

func exclusive(path string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0600)
	if err != nil {
		return nil, err
	}
	if err := windows.LockFileEx(windows.Handle(file.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &windows.Overlapped{}); err != nil {
		file.Close()
		return nil, fmt.Errorf("another instance may be running: %w", err)
	}
	return file, nil
}

func openStore(path string) (*store, error) {
	return openStationStore(path, false, false)
}

func openStationStore(path string, machine, controller bool) (*store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	lockPath := path + ".lock"
	if controller {
		lockPath = path + ".ui.lock"
	}
	lock, err := exclusive(lockPath)
	if err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", path+"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)")
	if err != nil {
		lock.Close()
		return nil, err
	}
	db.SetMaxOpenConns(1)
	local := &store{db: db, lock: lock, machine: machine, jobLock: path + ".lock"}
	_, err = db.Exec(`BEGIN IMMEDIATE;
	CREATE TABLE IF NOT EXISTS profile(
		singleton INTEGER PRIMARY KEY CHECK(singleton = 1), encrypted BLOB NOT NULL
	);
	CREATE TABLE IF NOT EXISTS preferences(
		singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
		language TEXT NOT NULL CHECK(language IN ('', 'zh', 'en')),
		theme TEXT NOT NULL CHECK(theme IN ('system', 'light', 'dark'))
	);
	CREATE TABLE IF NOT EXISTS outbox(
		origin TEXT NOT NULL, device TEXT NOT NULL, job TEXT NOT NULL, lease TEXT NOT NULL,
		printer TEXT NOT NULL, event TEXT NOT NULL, receipt TEXT CHECK(receipt IN ('accepted','stale')),
		pdf_sha256 TEXT NOT NULL, spooler_job_id TEXT, received_at TEXT NOT NULL,
		submitted_at TEXT, completed_at TEXT, reported_at TEXT,
		execution_state TEXT NOT NULL, reprint INTEGER NOT NULL,
		PRIMARY KEY(origin, device, job, lease)
	);
	CREATE INDEX IF NOT EXISTS unreported ON outbox(origin, device) WHERE receipt IS NULL;
	CREATE INDEX IF NOT EXISTS execution_history ON outbox(origin, job, reprint);
	CREATE TABLE IF NOT EXISTS spool_watch AS
		SELECT origin, device, printer, job, lease, spooler_job_id FROM outbox
		WHERE execution_state='review' AND spooler_job_id IS NOT NULL;
	CREATE UNIQUE INDEX IF NOT EXISTS watched_lease ON spool_watch(origin, device, printer, job, lease);
	CREATE TRIGGER IF NOT EXISTS watch_review AFTER UPDATE OF execution_state ON outbox
	WHEN NEW.execution_state='review' AND NEW.spooler_job_id IS NOT NULL
	BEGIN
		INSERT OR IGNORE INTO spool_watch VALUES(NEW.origin, NEW.device, NEW.printer, NEW.job, NEW.lease, NEW.spooler_job_id);
	END;
	CREATE TABLE IF NOT EXISTS incidents(
		origin TEXT NOT NULL, device TEXT NOT NULL, event_id TEXT PRIMARY KEY,
		code TEXT NOT NULL, job TEXT NOT NULL, status INTEGER NOT NULL, occurred_at TEXT NOT NULL,
		detail TEXT NOT NULL DEFAULT ''
	);
	CREATE TABLE IF NOT EXISTS sessions(
		origin TEXT NOT NULL, device TEXT NOT NULL, started TEXT NOT NULL, PRIMARY KEY(origin,device)
	);
	CREATE TABLE IF NOT EXISTS background(
		singleton INTEGER PRIMARY KEY CHECK(singleton = 1), enabled INTEGER NOT NULL DEFAULT 1,
		snapshot BLOB, updated INTEGER
	);
	CREATE TABLE IF NOT EXISTS simulator(
		singleton INTEGER PRIMARY KEY CHECK(singleton = 1), preset TEXT NOT NULL
	);`)
	var hasDetail bool
	if err == nil {
		err = db.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_table_info('incidents') WHERE name='detail')").Scan(&hasDetail)
	}
	if err == nil && !hasDetail {
		_, err = db.Exec("ALTER TABLE incidents ADD COLUMN detail TEXT NOT NULL DEFAULT ''")
	}
	if err == nil {
		_, err = db.Exec("COMMIT")
	}
	if err != nil {
		local.close()
		return nil, err
	}
	return local, nil
}

func (local *store) preferences() (preferences, error) {
	var saved preferences
	err := local.db.QueryRow("SELECT language, theme FROM preferences WHERE singleton=1").Scan(&saved.Language, &saved.Theme)
	if errors.Is(err, sql.ErrNoRows) {
		return preferences{Theme: "system"}, nil
	}
	return saved, err
}

func (local *store) savePreferences(next preferences) error {
	_, err := local.db.Exec("INSERT OR REPLACE INTO preferences(singleton, language, theme) VALUES(1, ?, ?)", next.Language, next.Theme)
	return err
}

func (local *store) close() {
	local.db.Close()
	local.lock.Close()
}

func (local *store) protect(data []byte, encrypt bool) ([]byte, error) {
	if len(data) == 0 {
		return nil, errors.New("empty device profile")
	}
	input := windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
	var output windows.DataBlob
	var err error
	if encrypt {
		flags := uint32(windows.CRYPTPROTECT_UI_FORBIDDEN)
		if local.machine {
			flags |= windows.CRYPTPROTECT_LOCAL_MACHINE
		}
		err = windows.CryptProtectData(&input, nil, nil, 0, nil, flags, &output)
	} else {
		err = windows.CryptUnprotectData(&input, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &output)
	}
	if err != nil {
		return nil, fmt.Errorf("Windows profile protection: %w", err)
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(output.Data)))
	return bytes.Clone(unsafe.Slice(output.Data, output.Size)), nil
}

func (local *store) save(profile config) error {
	data, err := json.Marshal(profile)
	if err != nil {
		return err
	}
	encrypted, err := local.protect(data, true)
	if err != nil {
		return err
	}
	_, err = local.db.Exec("INSERT OR REPLACE INTO profile VALUES(1, ?)", encrypted)
	return err
}

func (local *store) load(profile *config) error {
	var data []byte
	err := local.db.QueryRow("SELECT encrypted FROM profile WHERE singleton=1").Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return local.decodeProfile(data, profile)
}

func (local *store) decodeProfile(data []byte, profile *config) error {
	decoded, err := local.protect(data, false)
	if err != nil {
		return err
	}
	return json.Unmarshal(decoded, profile)
}

func (local *store) backgroundEnabled() (bool, error) {
	var enabled bool
	err := local.db.QueryRow("SELECT coalesce((SELECT enabled FROM background WHERE singleton=1),1)").Scan(&enabled)
	return enabled, err
}

func (local *store) setBackground(enabled bool) error {
	_, err := local.db.Exec(`INSERT INTO background(singleton,enabled) VALUES(1,?)
		ON CONFLICT(singleton) DO UPDATE SET enabled=excluded.enabled`, enabled)
	return err
}

func (local *store) simulatorPreset(preset string) (bool, error) {
	if preset == "" {
		return false, nil
	}
	result, err := local.db.Exec(`INSERT INTO simulator(singleton,preset) VALUES(1,?)
		ON CONFLICT(singleton) DO UPDATE SET preset=excluded.preset WHERE preset<>excluded.preset`, preset)
	if err != nil {
		return false, err
	}
	rows, err := result.RowsAffected()
	return rows > 0, err
}

func (local *store) migrate(path string, profile config) (*store, error) {
	staging, err := os.CreateTemp(filepath.Dir(path), "station-*.sqlite3")
	if err != nil {
		return nil, err
	}
	name := staging.Name()
	defer os.Remove(name)
	defer os.Remove(name + ".lock")
	if err := staging.Close(); err != nil {
		return nil, err
	}
	if _, err := local.db.Exec("VACUUM INTO ?", name); err != nil {
		return nil, err
	}
	copy, err := openStationStore(name, true, false)
	if err != nil {
		return nil, err
	}
	err = copy.save(profile)
	if err == nil {
		err = copy.setBackground(true)
	}
	copy.close()
	if err != nil {
		return nil, err
	}
	if err := windows.MoveFile(windows.StringToUTF16Ptr(name), windows.StringToUTF16Ptr(path)); err != nil {
		return nil, err
	}
	return openStationStore(path, true, true)
}

func (local *store) change(query string, values ...any) error {
	result, err := local.db.Exec(query, values...)
	if err != nil {
		return err
	}
	rows, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if rows != 1 {
		return errors.New("duplicate or missing print lease")
	}
	return nil
}

func (local *store) begin(server *api, message event, item *job) error {
	payload, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return local.change(`INSERT INTO outbox(origin, device, job, lease, printer, event, pdf_sha256, reprint, execution_state, received_at)
		VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, server.base.String(), message.Device, message.ID, message.Lease,
		item.Printer, string(payload), item.SHA256, item.Reprint, message.State, timestamp())
}

const executionStates = "('submitting','submitted','completed','review','reconcile')"

func (local *store) executed(server *api, item *job) (bool, error) {
	var exists bool
	err := local.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM outbox WHERE origin=? AND job=? AND reprint>=?
		AND execution_state IN `+executionStates+`)`,
		server.base.String(), item.ID, item.Reprint).Scan(&exists)
	return exists, err
}

func (local *store) update(server *api, message event) error {
	payload, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return local.change(`UPDATE outbox SET event=?, execution_state=?,
		completed_at=CASE WHEN ?='completed' THEN coalesce(completed_at,?) ELSE completed_at END
		WHERE origin=? AND device=? AND job=? AND lease=? AND receipt IS NULL`,
		string(payload), message.State, message.State, timestamp(), server.base.String(), message.Device, message.ID, message.Lease)
}

func timestamp() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

type execution struct {
	local  *store
	server *api
	lease
	reprint   int
	handedOff bool
}

var errAlreadyExecuted = errors.New("another lease already reached Windows submission")

func (run *execution) submitting() error {
	message := event{run.lease, run.server.device, review, "Windows submission interrupted"}
	payload, err := json.Marshal(message)
	if err != nil {
		return err
	}
	// Two leases can both pass the pre-download check. Reserve the spooler handoff in one write.
	var state string
	err = run.local.db.QueryRow(`UPDATE outbox AS current SET event=?, execution_state=CASE WHEN EXISTS(
			SELECT 1 FROM outbox AS prior WHERE prior.origin=current.origin AND prior.job=current.job
			AND prior.reprint>=current.reprint AND prior.execution_state IN `+executionStates+`
		) THEN 'review' ELSE 'submitting' END
		WHERE origin=? AND device=? AND job=? AND lease=? AND receipt IS NULL AND execution_state='unsubmitted'
		RETURNING execution_state`, string(payload), run.server.base.String(), run.server.device, run.ID, run.Lease).Scan(&state)
	if err != nil {
		return err
	}
	if state == "review" {
		return errAlreadyExecuted
	}
	return nil
}

func (run *execution) submitted(id string) error {
	if run == nil {
		return nil
	}
	run.handedOff = true
	err := run.local.change(`UPDATE outbox SET spooler_job_id=coalesce(spooler_job_id,nullif(?,'')),
		submitted_at=coalesce(submitted_at,?), execution_state='submitted'
		WHERE origin=? AND device=? AND job=? AND lease=? AND receipt IS NULL AND execution_state IN ('submitting','submitted')`,
		id, timestamp(), run.server.base.String(), run.server.device, run.ID, run.Lease)
	if err != nil {
		run.server.note("storage", run.ID, err)
	}
	return err
}

func (local *store) acknowledge(server *api, message event, receipt string) error {
	return local.change(`UPDATE outbox SET receipt=?, reported_at=CASE WHEN ?='accepted' THEN ? END
		WHERE origin=? AND device=? AND job=? AND lease=? AND receipt IS NULL`,
		receipt, receipt, timestamp(), server.base.String(), message.Device, message.ID, message.Lease)
}

type pendingEvent struct {
	event
	printer, state, spoolID string
	submittedAt             string
}

func (local *store) pendingEvents(server *api) ([]pendingEvent, error) {
	rows, err := local.db.Query(`SELECT event,printer,execution_state,coalesce(spooler_job_id,''),coalesce(submitted_at,'') FROM outbox
		WHERE origin=? AND device=? AND receipt IS NULL ORDER BY rowid`,
		server.base.String(), server.device)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var pending []pendingEvent
	for rows.Next() {
		var data string
		var entry pendingEvent
		if err := rows.Scan(&data, &entry.printer, &entry.state, &entry.spoolID, &entry.submittedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(data), &entry.event); err != nil {
			return nil, err
		}
		pending = append(pending, entry)
	}
	return pending, rows.Err()
}

type watchedSpool struct {
	lease
	printer, spoolID string
}

func (local *store) watchedSpools(server *api) ([]watchedSpool, error) {
	rows, err := local.db.Query(`SELECT printer, job, lease, spooler_job_id FROM spool_watch WHERE origin=? AND device=?`,
		server.base.String(), server.device)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var watched []watchedSpool
	for rows.Next() {
		var entry watchedSpool
		if err := rows.Scan(&entry.printer, &entry.ID, &entry.Lease, &entry.spoolID); err != nil {
			return nil, err
		}
		watched = append(watched, entry)
	}
	return watched, rows.Err()
}

func (local *store) clearWatch(server *api, entry watchedSpool) error {
	return local.change(`DELETE FROM spool_watch WHERE origin=? AND device=? AND printer=? AND job=? AND lease=?`,
		server.base.String(), server.device, entry.printer, entry.ID, entry.Lease)
}

type record struct {
	ID, Printer, Status, Detail, JobTime string
}

func (local *store) history() ([]record, error) {
	rows, err := local.db.Query(`SELECT job, printer, event, receipt,
		coalesce(received_at, submitted_at, completed_at, reported_at, '')
		FROM outbox ORDER BY rowid DESC LIMIT 20`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []record
	for rows.Next() {
		var row record
		var data string
		var receipt sql.NullString
		var message event
		if err := rows.Scan(&row.ID, &row.Printer, &data, &receipt, &row.JobTime); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(data), &message); err != nil {
			return nil, err
		}
		switch message.State {
		case completed:
			row.Status = "Completed"
		case retry, unsubmitted, blocked:
			row.Status = "Retry requested"
		case invalid, unsupported:
			row.Status = "Failed"
		case review, reconcile:
			row.Status = "Needs review"
		default:
			row.Status = "Processing"
		}
		if !receipt.Valid {
			row.Detail = "Pending report"
		} else if receipt.String == "stale" {
			row.Detail = "Lease expired"
		}
		result = append(result, row)
	}
	return result, rows.Err()
}
