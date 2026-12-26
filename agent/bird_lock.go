package main

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
)

const birdLockSuffix = ".birdbox.lock"
const birdClaimSuffix = ".birdbox.busy"

// SSH and Agent can briefly address the same node during a migration. Lock a
// stable inode, never the configuration itself (which is replaced by rename).
// The directory must not be removed or replaced when the lock is released.
func lockBirdFiles(generated string) (func(), error) {
	lock := generated + birdLockSuffix
	claim := generated + birdClaimSuffix
	if _, noFlock := exec.LookPath("flock"); noFlock != nil {
		// A minimal SSH shell uses mkdir instead of flock. A PATH change
		// must not let it race a second writer that can still use flock.
		if _, absent := os.Lstat(lock); os.IsNotExist(absent) {
			if err := os.Mkdir(claim, 0700); err != nil {
				return nil, err
			}
			release := func() { _ = syscall.Rmdir(claim) }
			if _, absent = os.Lstat(lock); !os.IsNotExist(absent) {
				release()
				return nil, fmt.Errorf("BIRD transaction lock changed while acquiring %s", claim)
			}
			return release, nil
		}
	}
	if err := os.Mkdir(lock, 0755); err != nil && !os.IsExist(err) {
		return nil, err
	}
	dir, err := os.OpenFile(lock, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(dir.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		dir.Close()
		return nil, fmt.Errorf("BIRD transaction lock: %w", err)
	}
	if _, occupied := os.Lstat(claim); !os.IsNotExist(occupied) {
		dir.Close()
		return nil, fmt.Errorf("BIRD transaction in progress, check %s", claim)
	}
	return func() { _ = dir.Close() }, nil
}

func birdLockFailure(r result, err error) result {
	r.OK, r.Code, r.Stderr = false, "BIRD_TRANSACTION_BUSY", err.Error()
	return r
}
