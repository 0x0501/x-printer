package main

import (
	"bytes"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"time"

	"x-printer/assets"
	"x-printer/internal/origin"
	"x-printer/internal/pdfium"

	"github.com/tc-hib/winres"
	"github.com/tc-hib/winres/version"
)

func pdfiumArchive() ([]byte, error) {
	const cache = "dist/pdfium-win-x64-" + pdfium.Build + ".tgz"
	if data, err := os.ReadFile(cache); err == nil && pdfium.VerifyArchive(data) == nil {
		return data, nil
	}
	client := http.Client{Timeout: 90 * time.Second}
	response, err := client.Get("https://github.com/bblanchon/pdfium-binaries/releases/download/chromium/" + pdfium.Build + "/pdfium-win-x64.tgz")
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("downloading PDFium: %s", response.Status)
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, 16<<20))
	if err != nil {
		return nil, err
	}
	if err := pdfium.VerifyArchive(data); err != nil {
		return nil, err
	}
	if err := os.MkdirAll("dist", 0755); err != nil {
		return nil, err
	}
	return data, os.WriteFile(cache, data, 0644)
}

func writeResources() error {
	file, err := os.Open("assets/app-icon.ico")
	if err != nil {
		return err
	}
	defer file.Close()
	icon, err := winres.LoadICO(file)
	if err != nil {
		return err
	}
	var resources winres.ResourceSet
	if err := resources.SetIcon(winres.ID(1), icon); err != nil {
		return err
	}
	archive, err := pdfiumArchive()
	if err != nil {
		return err
	}
	if err := resources.Set(winres.RT_RCDATA, winres.ID(pdfium.ResourceID), 0, archive); err != nil {
		return err
	}
	var info version.Info
	for field, value := range map[string]string{
		version.FileDescription:  assets.AppName,
		version.ProductName:      assets.AppName,
		version.InternalName:     "x-printer",
		version.OriginalFilename: "x-printer.exe",
	} {
		if err := info.Set(version.LangDefault, field, value); err != nil {
			return err
		}
	}
	release, tagged := strings.CutPrefix(os.Getenv("GITHUB_REF"), "refs/tags/win-v")
	if !tagged || release == "" {
		release = "0.0.0.0"
	}
	info.SetFileVersion(release)
	info.SetProductVersion(release)
	resources.SetVersionInfo(info)
	var object bytes.Buffer
	if err := resources.WriteObject(&object, winres.ArchAMD64); err != nil {
		return err
	}
	return os.WriteFile("printer_windows_amd64.syso", object.Bytes(), 0644)
}

func run(args ...string) {
	command := exec.Command("go", args...)
	command.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS=windows", "GOARCH=amd64")
	command.Stdout, command.Stderr = os.Stdout, os.Stderr
	if err := command.Run(); err != nil {
		log.Fatal(err)
	}
}

func main() {
	resourcesOnly := flag.Bool("resources", false, "generate only the Windows application resources")
	flag.Parse()
	if err := writeResources(); err != nil {
		log.Fatal(err)
	}
	if *resourcesOnly {
		return
	}
	server, err := origin.Parse(os.Getenv("X_PRINTER_URL"))
	if err != nil {
		log.Fatalf("Set X_PRINTER_URL before building X Printer (for example https://print.example.org): %v", err)
	}
	run("build", "-mod=readonly", "-trimpath", "-tags", "mygo_noinspector",
		"-ldflags=-H windowsgui -s -w -X main.releaseOrigin="+server.String(), "-o", "dist/x-printer.exe", ".")
}
