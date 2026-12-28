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
	"path/filepath"
	"time"

	"x-printer/assets"
	"x-printer/internal/pdfium"
	"x-printer/internal/release"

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

func writeResources(config buildConfig, output string) error {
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
	if config.version != "" {
		helper, err := config.updater()
		if err != nil {
			return err
		}
		if err := resources.Set(winres.RT_RCDATA, winres.ID(release.HelperResource), 0, helper); err != nil {
			return err
		}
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
	release := config.version
	if release == "" {
		release = "0.0.0.0"
	}
	info.SetFileVersion(release)
	info.SetProductVersion(release)
	resources.SetVersionInfo(info)
	var object bytes.Buffer
	if err := resources.WriteObject(&object, winres.ArchAMD64); err != nil {
		return err
	}
	return os.WriteFile(output, object.Bytes(), 0644)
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
	output := flag.String("out", "dist", "directory for the Windows release")
	flag.Parse()
	var config buildConfig
	if !*resourcesOnly {
		var err error
		config, err = configuration()
		if err != nil {
			log.Fatal(err)
		}
	}
	private := os.Getenv("MYGO_UPDATER_PRIVATE_KEY")
	os.Unsetenv("MYGO_UPDATER_PRIVATE_KEY")
	if err := writeResources(config, "printer_windows_amd64.syso"); err != nil {
		log.Fatal(err)
	}
	if *resourcesOnly {
		return
	}
	run("build", "-mod=readonly", "-trimpath", "-tags", "mygo_noinspector",
		"-ldflags="+config.flags(false), "-o", filepath.Join(*output, release.Program), ".")
	if config.version != "" {
		if err := config.publishFiles(*output, private); err != nil {
			log.Fatal(err)
		}
	}
}
