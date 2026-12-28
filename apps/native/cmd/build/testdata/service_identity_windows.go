// This file replaces the installation identity only in the E2E build.
// SCM starts the installed copy without the interactive user's environment.
package main

import (
	"errors"
	"log"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo"
	_ "github.com/egoist/mygo/plugins/automation"
)

var testName string

func newServiceSetup(simulated bool) (serviceSetup, error) {
	if !simulated || !strings.HasPrefix(testName, "XPrinterTest-") || strings.ContainsAny(testName, "/\\:.") {
		return serviceSetup{}, errors.New("expected isolated simulator installation")
	}
	return serviceSetup{name: testName, title: testName, simulated: true}.withPaths()
}

func init() {
	if len(os.Args) == 2 && os.Args[1] == "--seed-test-station" {
		if err := seedStation(); err != nil {
			log.Fatal(err)
		}
		os.Exit(0)
	}
	socket := os.Getenv("MYGO_AUTOMATION")
	if socket == "" {
		return
	}
	mygo.App.WhenReady(func() {
		if err := os.WriteFile(socket+".pid", []byte(strconv.Itoa(os.Getpid())), 0600); err != nil {
			log.Fatal(err)
		}
		go func() {
			for {
				if _, err := os.Stat(socket + ".quit"); err == nil {
					mygo.RunOnMain(mygo.App.Quit)
					return
				}
				time.Sleep(100 * time.Millisecond)
			}
		}()
	})
}

func seedStation() error {
	local, err := openStore(os.Getenv("X_PRINTER_DB"))
	if err != nil {
		return err
	}
	defer local.close()
	if err := local.save(config{releaseOrigin, testName, "test-only-secret", []string{simulatorName}, true}); err != nil {
		return err
	}
	if err := local.savePreferences(preferences{Language: "en", Theme: "light"}); err != nil {
		return err
	}
	return local.setBackground(false)
}
