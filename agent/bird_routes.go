package main

import (
	"bytes"
	"context"
	"errors"
	"os/exec"
)

// The output may be a full internet table. Keep a partial line and the
// selected route blocks only; an offset may be far beyond the output limit.
type routePage struct {
	offset, limit, maxBytes int
	count                   int
	partial                 []byte
	selected                bytes.Buffer
	stop                    context.CancelCauseFunc
	done                    bool
}

var errPageComplete = errors.New("route page complete")
var errPageOverflow = errors.New("route page exceeds output limit")

func newRoutePage(offset, limit, maxBytes int, stop context.CancelCauseFunc) *routePage {
	page := &routePage{offset: offset, limit: limit, maxBytes: maxBytes, stop: stop}
	if offset > 0 {
		page.selected.WriteString("---BIRDBOX-ROUTE-PAGED---\n")
	}
	return page
}

func (p *routePage) finish(reason error) {
	p.done = true
	if p.stop != nil {
		p.stop(reason)
	}
}

func (p *routePage) line(line []byte) {
	if birdRouteHeader.Match(line) {
		p.count++
		if p.count > p.offset+p.limit {
			p.selected.WriteString("---BIRDBOX-ROUTE-TRUNCATED---")
			p.finish(errPageComplete)
			return
		}
	}
	if p.count > 0 && p.count <= p.offset {
		return
	}
	if p.selected.Len()+len(line) > p.maxBytes-64 {
		p.finish(errPageOverflow)
		return
	}
	p.selected.Write(line)
}

func (p *routePage) Write(chunk []byte) (int, error) {
	n := len(chunk)
	for !p.done && len(chunk) > 0 {
		end := bytes.IndexByte(chunk, '\n') + 1
		if end == 0 {
			end = len(chunk)
		}
		if len(p.partial)+end > p.maxBytes {
			p.finish(errPageOverflow)
			break
		}
		if chunk[end-1] != '\n' {
			p.partial = append(p.partial, chunk...)
			break
		}
		if len(p.partial) == 0 {
			p.line(chunk[:end])
		} else {
			p.partial = append(p.partial, chunk[:end]...)
			p.line(p.partial)
			p.partial = p.partial[:0]
		}
		chunk = chunk[end:]
	}
	return n, nil
}

func (p *routePage) output() string {
	if !p.done && len(p.partial) > 0 {
		p.line(p.partial)
		p.partial = nil
	}
	return p.selected.String()
}

func runBirdRoutes(parent context.Context, socket, query string, offset, limit, maxBytes int) commandResult {
	bounded, cancel := context.WithTimeout(parent, birdReadTimeout)
	defer cancel()
	ctx, stop := context.WithCancelCause(bounded)
	defer stop(nil)
	page := newRoutePage(offset, limit, maxBytes, stop)
	cmd := exec.CommandContext(ctx, commandBinary("birdc"), "-s", socket, query)
	out := runWithOutput(ctx, cmd, page, maxResultStderr)
	out.stdout = page.output()
	if bounded.Err() == nil {
		switch context.Cause(ctx) {
		case errPageComplete:
			// The next header proved that the page has a successor. Only this
			// deliberate stop is successful; real timeouts and query errors remain.
			out.ok, out.code = true, nil
		case errPageOverflow:
			out.ok, out.code, out.stderr = false, "OUTPUT_LIMIT", errPageOverflow.Error()
		}
	}
	return out
}
