package testfixture

import (
	"bytes"
	"fmt"
)

func PDF() []byte {
	var pdf, offsets bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	var drawing bytes.Buffer
	for index := range 512 {
		fmt.Fprintf(&drawing, "%.3f 0 0 rg %d %d 12 12 re f\n", float64(index)/512, index%32*14, index/32*14)
	}
	// Solid blue, then half-transparent blue preblended against a red matte.
	drawing.WriteString("q 72 0 0 72 600 100 cm BI /W 1 /H 1 /CS /RGB /BPC 8 ID \x00\x00\xff EI Q\n")
	drawing.WriteString("q 72 0 0 72 600 300 cm /Masked Do Q\n")
	// A continuous strip crossing every print band, with a change near the bottom.
	drawing.WriteString("0 1 0 rg 790 20 20 575 re f\n0 0 1 rg 790 0 20 20 re f\n")
	stream := func(attrs, data string) string {
		return fmt.Sprintf("<<%s /Length %d>>\nstream\n%s\nendstream", attrs, len(data), data)
	}
	const image = "/Type/XObject/Subtype/Image/Width 2/Height 2/BitsPerComponent 8/ColorSpace/"
	objects := []string{"<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Count 1/Kids[3 0 R]>>",
		"<</Type/Page/Parent 2 0 R/MediaBox[0 0 842 595]/Resources<</XObject<</Masked 5 0 R>>>>/Contents 4 0 R>>",
		stream("", drawing.String()),
		stream(image+"DeviceRGB/SMask 6 0 R", "\x7f\x00\x80\x7f\x00\x80\x7f\x00\x80\x7f\x00\x80"),
		stream(image+"DeviceGray/Matte [1 0 0]", "\x80\x80\x80\x80")}
	for index, object := range objects {
		fmt.Fprintf(&offsets, "%010d 00000 n \n", pdf.Len())
		fmt.Fprintf(&pdf, "%d 0 obj\n%s\nendobj\n", index+1, object)
	}
	size := len(objects) + 1
	fmt.Fprintf(&pdf, "xref\n0 %d\n0000000000 65535 f \n%strailer\n<</Root 1 0 R/Size %d>>\nstartxref\n%d\n%%%%EOF\n", size, offsets.String(), size, pdf.Len())
	return pdf.Bytes()
}
