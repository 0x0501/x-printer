package release

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/egoist/mygo/netproxy"
)

// The helper uses this exit code when a newer publication retired the offered archive.
const ExitNotFound = 44

var ErrNotFound = errors.New("update file is no longer available")

func Request(ctx context.Context, address string) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	client := http.Client{Transport: netproxy.Transport(), CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		if response.StatusCode == http.StatusNotFound || response.StatusCode == http.StatusGone {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("update server returned HTTP %d", response.StatusCode)
	}
	return response.Body, nil
}
