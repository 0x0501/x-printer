package pdfium

import (
	"crypto/sha256"
	"fmt"
)

const (
	Build      = "8230"
	ResourceID = 101
	archiveSHA = "87e9e231c61305fb571cd18e2fa19f9d95a2f3604bd2214a82153da9bfaebdfa"
	dllSHA     = "1e87882fd4e480fc1ced12d6fb5c1b39f0d920f00a228832422cc8bbc128cb8f"
)

func VerifyArchive(data []byte) error {
	if fmt.Sprintf("%x", sha256.Sum256(data)) != archiveSHA {
		return fmt.Errorf("PDFium %s archive checksum mismatch", Build)
	}
	return nil
}
