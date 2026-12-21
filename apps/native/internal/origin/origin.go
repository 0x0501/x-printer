package origin

import (
	"errors"
	"net/url"
	"strconv"
	"strings"
)

func Parse(value string) (*url.URL, error) {
	value = strings.TrimSpace(value)
	base, err := url.Parse(value)
	if err != nil || (base.Scheme != "http" && base.Scheme != "https") || base.Hostname() == "" ||
		base.User != nil || (base.Path != "/" && base.Path != "") || base.RawPath != "" ||
		strings.ContainsAny(value, "?#") || strings.HasSuffix(base.Host, ":") {
		return nil, errors.New("expected an HTTP or HTTPS origin without credentials, path, query or fragment")
	}
	if port := base.Port(); port != "" {
		number, err := strconv.ParseUint(port, 10, 16)
		if err != nil || number == 0 {
			return nil, errors.New("invalid server port")
		}
	}
	base.Path = "/"
	base.Host = strings.ToLower(base.Host)
	if (base.Scheme == "https" && base.Port() == "443") || (base.Scheme == "http" && base.Port() == "80") {
		base.Host = strings.TrimSuffix(base.Host, ":"+base.Port())
	}
	return base, nil
}
