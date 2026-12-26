package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const maxUpgradeBytes = 128 * 1024 * 1024

var validServiceName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.@-]*$`)

// A release can be mirrored elsewhere. It has no RPC credentials and is
// verified against the digest from the original task before it can run.
func releaseRedirect(next *http.Request, via []*http.Request) error {
	if len(via) >= 10 || next.URL.User != nil || (via[len(via)-1].URL.Scheme == "https" && next.URL.Scheme != "https") {
		return http.ErrUseLastResponse
	}
	return nil
}

func (c *Client) upgradeTask(parent context.Context, t task, r result, probe func(context.Context, string) error) result {
	url, _ := t.Params["url"].(string)
	sha, _ := t.Params["sha256"].(string)
	target, _ := t.Params["targetPath"].(string)
	service, _ := t.Params["service"].(string)
	fail := func(code string, err error) result {
		r.Code, r.Stderr = code, err.Error()
		return r
	}
	if len(sha) != sha256.Size*2 || !absoluteSafePath(target) || target == "/" {
		return fail("INVALID_UPGRADE", errors.New("upgrade requires an absolute targetPath and sha256"))
	}
	if _, err := hex.DecodeString(sha); err != nil {
		return fail("INVALID_UPGRADE", errors.New("invalid sha256"))
	}
	if service != "" && !validServiceName.MatchString(service) {
		return fail("INVALID_UPGRADE", errors.New("invalid service name"))
	}
	ctx, cancel := context.WithTimeout(parent, 10*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil || req.URL.User != nil || req.URL.Hostname() == "" || (req.URL.Scheme != "https" && (req.URL.Scheme != "http" || c.cfg.RequireHTTPS)) {
		return fail("INVALID_UPGRADE", errors.New("invalid release URL or scheme"))
	}
	resp, err := c.download.Do(req)
	if err != nil {
		return fail("DOWNLOAD_FAILED", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fail("DOWNLOAD_FAILED", fmt.Errorf("release server returned HTTP %d", resp.StatusCode))
	}
	if resp.ContentLength > maxUpgradeBytes {
		return fail("DOWNLOAD_FAILED", errReleaseTooLarge)
	}
	tmp, err := os.CreateTemp(filepath.Dir(target), ".birdbox-agent-*")
	if err != nil {
		return fail("INSTALL_FAILED", err)
	}
	name := tmp.Name()
	defer os.Remove(name)
	if code, err := writeRelease(tmp, resp.Body, sha, maxUpgradeBytes); err != nil {
		return fail(code, err)
	}
	if err := probe(ctx, name); err != nil {
		return fail("INSTALL_FAILED", fmt.Errorf("new agent binary cannot run on this host: %w", err))
	}
	if err := ctx.Err(); err != nil {
		return fail("TIMEOUT", err)
	}
	if err := replaceAgent(name, target); err != nil {
		return fail("INSTALL_FAILED", err)
	}
	r.OK = true
	r.restartService = service
	// The new process, not the installer, attests its running version when it
	// registers. This acknowledgement only describes the file on disk.
	r.Result = map[string]any{"version": t.Params["version"], "stage": "replaced"}
	return r
}

var errReleaseTooLarge = errors.New("release exceeds maximum download size")

// The staging file must be closed before the probe. Read the extra byte even
// for chunked responses so the limit cannot silently truncate a valid prefix.
func writeRelease(tmp *os.File, body io.Reader, sha string, limit int64) (string, error) {
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(body, limit+1))
	if err != nil || n > limit {
		tmp.Close()
		if err == nil {
			err = errReleaseTooLarge
		}
		return "DOWNLOAD_FAILED", err
	}
	if n == 0 || !strings.EqualFold(hex.EncodeToString(h.Sum(nil)), sha) {
		tmp.Close()
		return "CHECKSUM_FAILED", errors.New("empty release or sha256 mismatch")
	}
	if err = tmp.Chmod(0755); err == nil {
		err = tmp.Sync()
	}
	if err = errors.Join(err, tmp.Close()); err != nil {
		return "INSTALL_FAILED", err
	}
	return "", nil
}

func replaceAgent(staged, target string) error {
	dir := filepath.Dir(target)
	if info, err := os.Lstat(target); err == nil {
		if !info.Mode().IsRegular() && info.Mode()&os.ModeSymlink == 0 {
			return errors.New("existing agent path is not a file or symbolic link")
		}
		// Never discard a working backup before its replacement exists. A failed
		// replacement must also leave the running version at its original path.
		backup := staged + ".prev"
		if err := os.Link(target, backup); err != nil {
			return fmt.Errorf("back up current agent: %w", err)
		}
		defer os.Remove(backup)
		if err := os.Rename(backup, target+".prev"); err != nil {
			return fmt.Errorf("publish agent backup: %w", err)
		}
		if err := syncDirectory(dir); err != nil {
			return fmt.Errorf("sync agent backup: %w", err)
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := os.Rename(staged, target); err != nil {
		return err
	}
	if err := syncDirectory(dir); err != nil {
		return fmt.Errorf("agent replaced but directory sync failed: %w", err)
	}
	return nil
}

func probeBinary(parent context.Context, path string) error {
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "-version")
	cmd.Env = []string{}
	out := runLimited(ctx, cmd, 64*1024)
	// Older agents may not recognize -version and exit with status 1.
	if out.ok || out.code == 1 {
		return nil
	}
	return fmt.Errorf("probe failed (%v): %s", out.code, strings.TrimSpace(out.stderr+"\n"+out.stdout))
}

func runServiceCommand(ctx context.Context, name string, args ...string) error {
	return exec.CommandContext(ctx, name, args...).Run()
}

func restartAgentService(parent context.Context, service string, run func(context.Context, string, ...string) error) error {
	if service == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(parent, 30*time.Second)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}
	systemdErr := run(ctx, "systemctl", "restart", service)
	if systemdErr == nil {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	serviceErr := run(ctx, "service", service, "restart")
	if serviceErr == nil {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// Minimal OpenWrt has procd init scripts without the service wrapper.
	// Never construct an init-script path from a controller-supplied name or
	// retry a restart that the wrapper might already have started.
	if service == "birdbox-agent" && (errors.Is(serviceErr, exec.ErrNotFound) || errors.Is(serviceErr, os.ErrNotExist)) {
		if err := run(ctx, "/etc/init.d/birdbox-agent", "restart"); err == nil {
			return nil
		} else {
			serviceErr = errors.Join(serviceErr, err)
		}
	}
	return fmt.Errorf("cannot restart service %s: %w", service, errors.Join(systemdErr, serviceErr))
}
