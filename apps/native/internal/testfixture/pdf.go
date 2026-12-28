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
	objects := []string{"<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Count 1/Kids[3 0 R]>>",
		"<</Type/Page/Parent 2 0 R/MediaBox[0 0 842 595]/Resources<<>>/Contents 4 0 R>>",
		fmt.Sprintf("<</Length %d>>\nstream\n%sendstream", drawing.Len(), drawing.String())}
	for index, object := range objects {
		fmt.Fprintf(&offsets, "%010d 00000 n \n", pdf.Len())
		fmt.Fprintf(&pdf, "%d 0 obj\n%s\nendobj\n", index+1, object)
	}
	fmt.Fprintf(&pdf, "xref\n0 5\n0000000000 65535 f \n%strailer\n<</Root 1 0 R/Size 5>>\nstartxref\n%d\n%%%%EOF\n", offsets.String(), pdf.Len())
	return pdf.Bytes()
}
