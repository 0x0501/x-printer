package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/ananthb/chonker"
	"golang.org/x/sync/errgroup"
)

const (
	maxPDF        = 30 << 20
	downloadIdle  = 10 * time.Second
	partSize      = 384 << 10
	parallelParts = 22
)

var errRangeRejected = errors.New("PDF range rejected")
var errInterrupted = errors.New("PDF download interrupted")
var errDownloadFailed = errors.New("PDF download failed")

type pdfDownload struct {
	data          bytes.Buffer
	total         int64
	rangeRejected bool
	// Each worker owns one disjoint range and advances it after each response.
	// A retry keeps both completed ranges and partial progress in memory.
	pending []chonker.Chunk
}

func (pdf *pdfDownload) buffered() int {
	n := pdf.data.Len()
	for _, part := range pdf.pending {
		n -= int(part.Length)
	}
	return n
}

func (pdf *pdfDownload) canResume() bool {
	n := pdf.buffered()
	return n > 0 && int64(n) < pdf.total
}

func (server *api) download(ctx context.Context, item *job) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 110*time.Second)
	defer cancel()
	var pdf pdfDownload
	for attempt := 0; ; attempt++ {
		started := time.Now()
		offset := pdf.buffered()
		err := server.fetchPDF(ctx, item, &pdf, attempt)
		log.Printf("%s · PDF attempt %d · buffered %d → %d · parts %d · %v", item.ID, attempt+1, offset, pdf.buffered(), max(1, len(pdf.pending)), time.Since(started))
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if err == nil {
			return pdf.data.Bytes(), nil
		}
		if errors.Is(err, errInvalidPDF) || errors.Is(err, errUnauthorized) {
			return nil, err
		}
		var failure *responseError
		if errors.As(err, &failure) && failure.status < 500 && failure.status != http.StatusTooManyRequests {
			return nil, err
		}
		server.files.CloseIdleConnections()
		server.parts.CloseIdleConnections()
		if errors.Is(err, errRangeRejected) {
			continue
		}
		// A disconnected interface can fail immediately for many seconds.
		// Let the download deadline and lease bound transport retries.
		if attempt >= 2 && !errors.Is(err, errInterrupted) && !errors.Is(err, errDownloadFailed) {
			return nil, err
		}
		select {
		case <-time.After(backoff(min(attempt, 2), err)):
			server.note("download", item.ID, err)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (server *api) fetchPDF(ctx context.Context, item *job, pdf *pdfDownload, attempt int) error {
	address, err := server.base.Parse(item.URL)
	if err != nil || address.User != nil || address.Host == "" || (address.Scheme != "https" && (address.Scheme != "http" || server.base.Scheme == "https")) {
		return errors.New("invalid PDF URL")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address.String(), nil)
	if err != nil {
		return errors.New("invalid download request")
	}
	if address.Scheme == server.base.Scheme && address.Host == server.base.Host && address.RawQuery == "" {
		req.Header.Set("Authorization", server.auth)
	}
	req.Header.Set("Accept-Encoding", "identity")
	if len(pdf.pending) > 0 {
		err = server.fetchParts(req, pdf, attempt, nil)
	} else {
		err = server.startPDF(req, pdf, attempt)
	}
	if errors.Is(err, errRangeRejected) {
		// Never combine a full response or a mismatched range with earlier bytes.
		*pdf = pdfDownload{rangeRejected: true}
	}
	if err != nil {
		return err
	}
	data := pdf.data.Bytes()
	if !bytes.HasPrefix(data, []byte("%PDF-")) || !strings.EqualFold(fmt.Sprintf("%x", sha256.Sum256(data)), item.SHA256) {
		return errInvalidPDF
	}
	return nil
}

// The first GET doubles as the range probe. Small files need only this request,
// and servers that ignore Range can stream a full 200 response as before.
func (server *api) startPDF(req *http.Request, pdf *pdfDownload, attempt int) error {
	if !pdf.rangeRejected {
		if pdf.canResume() {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", pdf.data.Len()))
		} else {
			req.Header.Set("Range", chonker.Chunk{Length: partSize}.RangeHeader())
		}
	}
	res, err := server.openPDF(req, &server.files)
	if err != nil {
		return err
	}
	defer res.close()
	switch res.StatusCode {
	case http.StatusOK:
		pdf.data.Reset()
		pdf.total = res.ContentLength
		if pdf.total > maxPDF {
			return errInvalidPDF
		}
		if pdf.total > 0 {
			pdf.data.Grow(int(pdf.total))
		}
	case http.StatusPartialContent:
		if req.Header.Get("Range") == "" {
			return responseFailure(res.Response)
		}
		if pdf.canResume() {
			offset := uint64(pdf.data.Len())
			remainder := chonker.Chunk{Start: offset, Length: uint64(pdf.total) - offset}
			if !res.validPart(remainder, uint64(pdf.total)) {
				return errRangeRejected
			}
			break
		}
		_, size, err := chonker.ParseContentRange(res.Header.Get("Content-Range"))
		if err != nil || size == 0 {
			return errRangeRejected
		}
		if size > maxPDF {
			return errInvalidPDF
		}
		if !res.validPart(chonker.Chunk{Length: min(size, partSize)}, size) {
			return errRangeRejected
		}
		pdf.total = int64(size)
		if size > partSize {
			pdf.data = *bytes.NewBuffer(make([]byte, size))
			pdf.pending = chonker.Chunks(partSize, 0, size)
			return server.fetchParts(req, pdf, attempt, res)
		}
	default:
		return res.failure(req)
	}
	return res.read(&pdf.data, pdf.total, attempt)
}

type pdfResponse struct {
	*http.Response
	cancel context.CancelFunc
	idle   *time.Timer
}

func (res *pdfResponse) close() {
	res.idle.Stop()
	res.Body.Close()
	res.cancel()
}

func (res *pdfResponse) failure(req *http.Request) error {
	if req.Header.Get("Range") != "" && (res.StatusCode == http.StatusRequestedRangeNotSatisfiable || res.StatusCode == http.StatusOK) {
		return errRangeRejected
	}
	return responseFailure(res.Response)
}

func (res *pdfResponse) validPart(part chonker.Chunk, size uint64) bool {
	return res.Header.Get("Content-Range") == part.ContentRangeHeader(size) &&
		(res.ContentLength < 0 || res.ContentLength == int64(part.Length))
}

func (server *api) openPDF(req *http.Request, client *http.Client) (*pdfResponse, error) {
	ctx, cancel := context.WithCancel(req.Context())
	idle := time.AfterFunc(downloadIdle, cancel)
	res, err := client.Do(req.WithContext(ctx))
	if err != nil {
		idle.Stop()
		cancel()
		return nil, errDownloadFailed
	}
	reply := &pdfResponse{res, cancel, idle}
	if res.StatusCode == http.StatusUnauthorized && req.Header.Get("Authorization") != "" {
		reply.close()
		return nil, server.revoke()
	}
	return reply, nil
}

func (server *api) fetchParts(req *http.Request, pdf *pdfDownload, attempt int, first *pdfResponse) error {
	if first == nil {
		// After an outage, verify connectivity with one outstanding range
		// before starting the remaining connections.
		for len(pdf.pending) > 0 && pdf.pending[0].Length == 0 {
			pdf.pending = pdf.pending[1:]
		}
		if len(pdf.pending) == 0 {
			return nil
		}
		var err error
		first, err = server.openPart(req, pdf, pdf.pending[0], attempt)
		if err != nil {
			return err
		}
		defer first.close()
	}
	workers, ctx := errgroup.WithContext(req.Context())
	workers.SetLimit(parallelParts)
	stop := context.AfterFunc(ctx, first.cancel)
	defer stop()
	for i := range pdf.pending {
		part := &pdf.pending[i]
		if part.Length == 0 || ctx.Err() != nil {
			continue
		}
		workers.Go(func() error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			var initial *pdfResponse
			if i == 0 {
				initial = first
			}
			err := server.readPart(req.Clone(ctx), pdf, part, attempt, initial)
			// Recover a dropped socket without cancelling the other workers.
			if errors.Is(err, errInterrupted) && part.Length > 0 && attempt == 0 && ctx.Err() == nil {
				return server.readPart(req.Clone(ctx), pdf, part, attempt+1, nil)
			}
			return err
		})
	}
	return workers.Wait()
}

func (server *api) openPart(req *http.Request, pdf *pdfDownload, part chonker.Chunk, attempt int) (*pdfResponse, error) {
	req.Header.Set("Range", part.RangeHeader())
	client := &server.parts
	if attempt >= 2 {
		// Also support origins that require HTTP/2.
		client = &server.files
	}
	res, err := server.openPDF(req, client)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusPartialContent {
		defer res.close()
		return nil, res.failure(req)
	}
	if !res.validPart(part, uint64(pdf.total)) {
		res.close()
		return nil, errRangeRejected
	}
	return res, nil
}

func (server *api) readPart(req *http.Request, pdf *pdfDownload, part *chonker.Chunk, attempt int, res *pdfResponse) error {
	if res == nil {
		var err error
		res, err = server.openPart(req, pdf, *part, attempt)
		if err != nil {
			return err
		}
		defer res.close()
	}
	// Cap each writer at its own end so workers never share writable bytes.
	end := part.Start + part.Length
	dst := bytes.NewBuffer(pdf.data.Bytes()[part.Start:part.Start:end])
	err := res.read(dst, int64(part.Length), attempt)
	part.Start += uint64(dst.Len())
	part.Length -= uint64(dst.Len())
	return err
}

func (res *pdfResponse) read(dst *bytes.Buffer, total int64, attempt int) error {
	// Retry a stalled or trickling range on another TCP connection. Relax
	// the rate floor after two attempts for genuinely bandwidth-limited links.
	const progress = 128 << 10
	const window = 1500 * time.Millisecond
	checkpoint := dst.Len()
	watchRate := attempt < 2 && total-int64(dst.Len()) >= 64<<10
	if watchRate {
		res.idle.Reset(window)
	} else {
		res.idle.Reset(downloadIdle)
	}
	var buf [32 << 10]byte
	for {
		n, err := res.Body.Read(buf[:])
		if n > 0 {
			if dst.Len()+n > maxPDF || (total >= 0 && int64(dst.Len()+n) > total) {
				return errInvalidPDF
			}
			dst.Write(buf[:n])
			if !watchRate {
				res.idle.Reset(downloadIdle)
			} else if dst.Len()-checkpoint >= progress {
				res.idle.Reset(window)
				checkpoint = dst.Len()
			}
		}
		if err == io.EOF {
			if total >= 0 && int64(dst.Len()) != total {
				return errInterrupted
			}
			return nil
		}
		if err != nil {
			return errInterrupted
		}
	}
}
