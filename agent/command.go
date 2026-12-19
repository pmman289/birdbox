package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"time"
)

type commandResult struct {
	stdout string
	stderr string
	code   any
	ok     bool
}

func commandBinary(name string) string {
	for _, candidate := range []string{"/usr/sbin/" + name, "/usr/bin/" + name, name} {
		if candidate == name {
			return candidate
		}
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return name
}

func runCommand(parent context.Context, executable string, args []string, timeout time.Duration, max int64) commandResult {
	return runCommandInDir(parent, executable, args, timeout, max, "")
}

func runCommandInDir(parent context.Context, executable string, args []string, timeout time.Duration, max int64, directory string) commandResult {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, commandBinary(executable), args...)
	if directory != "" {
		cmd.Dir = directory
	}
	return runLimited(ctx, cmd, max)
}

func runLimited(ctx context.Context, cmd *exec.Cmd, max int64) commandResult {
	// A child may exit while a descendant keeps one of its pipes open.
	// Waiting indefinitely here would block the next serialized change.
	cmd.WaitDelay = time.Second
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &limitedWriter{target: &stdout, remaining: max}
	cmd.Stderr = &limitedWriter{target: &stderr, remaining: max}
	err := cmd.Run()
	result := commandResult{stdout: stdout.String(), stderr: stderr.String(), ok: err == nil}
	if ctx.Err() != nil || errors.Is(err, exec.ErrWaitDelay) {
		result.code = "TIMEOUT"
		result.ok = false
	} else if err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			result.code = exit.ExitCode()
		} else {
			result.code = "EXEC_FAILED"
		}
	}
	return result
}

type limitedWriter struct {
	target    *bytes.Buffer
	remaining int64
}

func (w *limitedWriter) Write(p []byte) (int, error) {
	if w.remaining <= 0 {
		return len(p), nil
	}
	n := int64(len(p))
	if n > w.remaining {
		n = w.remaining
	}
	_, _ = w.target.Write(p[:n])
	w.remaining -= n
	return len(p), nil
}
