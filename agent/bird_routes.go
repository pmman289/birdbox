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
	verbose                 bool
	table                   []byte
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

// In verbose output BIRD prints a five-character status field, replacing
// repeated codes with spaces. A new network starts in column six. Other
// paths for it, next hops and attributes are indented. This also covers
// VPN, MPLS, ASPA and FlowSpec networks without guessing address syntax.
func (p *routePage) line(line []byte) {
	newNetwork := false
	if p.verbose {
		if len(line) > 5 && (bytes.HasPrefix(line, []byte("1007-")) || bytes.HasPrefix(line, []byte("     "))) {
			row := line[5:]
			if bytes.HasPrefix(row, []byte("Table ")) && p.count <= p.offset && p.offset > 0 {
				p.table = append(p.table[:0], line...)
				return
			}
			newNetwork = row[0] != ' ' && row[0] != '\t' && bytes.Contains(row, []byte(" ["))
		}
	} else {
		newNetwork = birdRouteHeader.Match(line)
	}
	if newNetwork {
		p.count++
		if p.count > p.offset+p.limit {
			p.selected.WriteString("---BIRDBOX-ROUTE-TRUNCATED---")
			p.finish(errPageComplete)
			return
		}
	}
	diagnostic := p.verbose && len(line) > 4 && (line[0] == '8' || line[0] == '9')
	if p.count > 0 && p.count <= p.offset && !diagnostic {
		return
	}
	if p.selected.Len()+len(p.table)+len(line) > p.maxBytes-64 {
		p.finish(errPageOverflow)
		return
	}
	if p.count > p.offset && p.table != nil {
		p.selected.Write(p.table)
		p.table = nil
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
	return runBirdRoutePage(parent, socket, query, offset, limit, maxBytes, false)
}

func runBirdRoutePage(parent context.Context, socket, query string, offset, limit, maxBytes int, verbose bool) commandResult {
	bounded, cancel := context.WithTimeout(parent, birdReadTimeout)
	defer cancel()
	ctx, stop := context.WithCancelCause(bounded)
	defer stop(nil)
	page := newRoutePage(offset, limit, maxBytes, stop)
	page.verbose = verbose
	args := []string{"-s", socket}
	if verbose {
		args = append(args, "-v")
	}
	cmd := exec.CommandContext(ctx, commandBinary("birdc"), append(args, query)...)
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
