package main

import (
	"log"
	"os"
	"os/exec"

	"x-printer/internal/origin"
)

func run(args ...string) {
	command := exec.Command("go", args...)
	command.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS=windows", "GOARCH=amd64")
	command.Stdout, command.Stderr = os.Stdout, os.Stderr
	if err := command.Run(); err != nil {
		log.Fatal(err)
	}
}

func main() {
	server, err := origin.Parse(os.Getenv("X_PRINTER_URL"))
	if err != nil {
		log.Fatalf("Set X_PRINTER_URL before building X Printer (for example https://print.example.org): %v", err)
	}
	run("tool", "rsrc", "-arch", "amd64", "-ico", "assets/app-icon.ico", "-o", "printer_windows_amd64.syso")
	run("build", "-mod=readonly", "-trimpath", "-tags", "mygo_noinspector",
		"-ldflags=-H windowsgui -s -w -X main.releaseOrigin="+server.String(), "-o", "dist/x-printer.exe", ".")
}
