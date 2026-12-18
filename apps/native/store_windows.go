package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
	_ "modernc.org/sqlite"
)

type store struct {
	db   *sql.DB
	lock *os.File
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
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	lock, err := exclusive(path + ".lock")
	if err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", path+"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)")
	if err != nil {
		lock.Close()
		return nil, err
	}
	db.SetMaxOpenConns(1)
	local := &store{db, lock}
	_, err = db.Exec(`CREATE TABLE IF NOT EXISTS profile(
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
		PRIMARY KEY(origin, device, job, lease)
	);
	CREATE INDEX IF NOT EXISTS unreported ON outbox(origin, device) WHERE receipt IS NULL;`)
	var hasPrinter bool
	if err == nil {
		err = db.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_table_info('outbox') WHERE name = 'printer')").Scan(&hasPrinter)
	}
	if err == nil && !hasPrinter {
		_, err = db.Exec("ALTER TABLE outbox ADD COLUMN printer TEXT NOT NULL DEFAULT ''")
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

func protect(data []byte, encrypt bool) ([]byte, error) {
	if len(data) == 0 {
		return nil, errors.New("empty device profile")
	}
	input := windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
	var output windows.DataBlob
	var err error
	if encrypt {
		err = windows.CryptProtectData(&input, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &output)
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
	encrypted, err := protect(data, true)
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
	decoded, err := protect(data, false)
	if err != nil {
		return err
	}
	return json.Unmarshal(decoded, profile)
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

func (local *store) begin(server *api, message event, target string) error {
	payload, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return local.change(`INSERT INTO outbox(origin, device, job, lease, printer, event)
		VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`, server.base.String(), message.Device, message.ID, message.Lease, target, string(payload))
}

func (local *store) update(server *api, message event) error {
	payload, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return local.change(`UPDATE outbox SET event=? WHERE origin=? AND device=? AND job=? AND lease=? AND receipt IS NULL`,
		string(payload), server.base.String(), message.Device, message.ID, message.Lease)
}

func (local *store) acknowledge(server *api, message event, receipt string) error {
	return local.change(`UPDATE outbox SET receipt=? WHERE origin=? AND device=? AND job=? AND lease=? AND receipt IS NULL`,
		receipt, server.base.String(), message.Device, message.ID, message.Lease)
}

func (local *store) pending(server *api) (*event, error) {
	var data string
	err := local.db.QueryRow(`SELECT event FROM outbox WHERE origin=? AND device=? AND receipt IS NULL ORDER BY rowid LIMIT 1`,
		server.base.String(), server.device).Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var message event
	if err := json.Unmarshal([]byte(data), &message); err != nil {
		return nil, err
	}
	return &message, nil
}

type record struct {
	ID, Printer, Status, Detail string
}

func (local *store) history() ([]record, error) {
	rows, err := local.db.Query("SELECT job, printer, event, receipt FROM outbox ORDER BY rowid DESC LIMIT 20")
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
		if err := rows.Scan(&row.ID, &row.Printer, &data, &receipt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(data), &message); err != nil {
			return nil, err
		}
		switch message.State {
		case completed:
			row.Status = "Completed"
		case retry:
			row.Status = "Retry requested"
		case review:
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
