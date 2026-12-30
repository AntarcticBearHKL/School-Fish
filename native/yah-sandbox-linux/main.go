package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

const (
	sysLandlockCreateRuleset = 444
	sysLandlockAddRule       = 445
	sysLandlockRestrictSelf  = 446

	landlockCreateRulesetVersion = 1
	landlockRulePathBeneath      = 1

	llExecute    = uint64(1 << 0)
	llWriteFile  = uint64(1 << 1)
	llReadFile   = uint64(1 << 2)
	llReadDir    = uint64(1 << 3)
	llRemoveDir  = uint64(1 << 4)
	llRemoveFile = uint64(1 << 5)
	llMakeChar   = uint64(1 << 6)
	llMakeDir    = uint64(1 << 7)
	llMakeReg    = uint64(1 << 8)
	llMakeSock   = uint64(1 << 9)
	llMakeFifo   = uint64(1 << 10)
	llMakeBlock  = uint64(1 << 11)
	llMakeSym    = uint64(1 << 12)
	llRefer      = uint64(1 << 13)
	llTruncate   = uint64(1 << 14)

	oPath = 0x200000
)

type sandboxLimits struct {
	MaxProcesses int    `json:"maxProcesses,omitempty"`
	MemoryBytes  uint64 `json:"memoryBytes,omitempty"`
}

type sandboxSpec struct {
	ChainID     string            `json:"chainId"`
	ProjectID   string            `json:"projectId,omitempty"`
	UserDir     string            `json:"userDir"`
	RWDirs      []string          `json:"rwDirs"`
	Cwd         string            `json:"cwd"`
	Command     string            `json:"command"`
	Args        []string          `json:"args"`
	Env         map[string]string `json:"env"`
	Limits      sandboxLimits     `json:"limits"`
	NetworkMode string            `json:"networkMode,omitempty"`
}

type rulesetAttr struct {
	HandledAccessFS uint64
}

type pathBeneathAttr struct {
	AllowedAccess uint64
	ParentFD      int32
	_             uint32
}

func printJSON(v any) {
	raw, _ := json.Marshal(v)
	fmt.Println(string(raw))
}

func readSpecFile(path string) (sandboxSpec, error) {
	var spec sandboxSpec
	raw, err := os.ReadFile(path)
	if err != nil {
		return spec, err
	}
	_ = os.Remove(path)
	if err := json.Unmarshal(raw, &spec); err != nil {
		return spec, fmt.Errorf("invalid sandbox spec: %w", err)
	}
	if strings.TrimSpace(spec.Command) == "" {
		return spec, fmt.Errorf("empty command")
	}
	if strings.TrimSpace(spec.Cwd) == "" {
		spec.Cwd = spec.UserDir
	}
	return spec, nil
}

func landlockABI() (int, error) {
	r, _, errno := syscall.Syscall(sysLandlockCreateRuleset, 0, 0, landlockCreateRulesetVersion)
	if errno != 0 {
		return 0, fmt.Errorf("landlock not available: %v", errno)
	}
	return int(r), nil
}

func handledWriteMask(abi int) uint64 {
	mask := llWriteFile | llRemoveDir | llRemoveFile | llMakeChar | llMakeDir |
		llMakeReg | llMakeSock | llMakeFifo | llMakeBlock | llMakeSym
	if abi >= 2 {
		mask |= llRefer
	}
	if abi >= 3 {
		mask |= llTruncate
	}
	return mask
}

func applyLandlock(spec sandboxSpec) error {
	abi, err := landlockABI()
	if err != nil {
		return err
	}
	handled := handledWriteMask(abi)
	attr := rulesetAttr{HandledAccessFS: handled}
	fd, _, errno := syscall.Syscall(sysLandlockCreateRuleset,
		uintptr(unsafe.Pointer(&attr)), unsafe.Sizeof(attr), 0)
	if errno != 0 {
		return fmt.Errorf("landlock_create_ruleset: %v", errno)
	}
	rulesetFD := int(fd)
	defer syscall.Close(rulesetFD)

	allowed := make([]string, 0, 1+len(spec.RWDirs))
	seen := map[string]bool{}
	addPath := func(raw string) {
		dir := strings.TrimSpace(raw)
		if dir == "" {
			return
		}
		if abs, absErr := filepath.Abs(dir); absErr == nil {
			dir = abs
		}
		dir = filepath.Clean(dir)
		if seen[dir] {
			return
		}
		info, statErr := os.Stat(dir)
		if statErr != nil || !info.IsDir() {
			return
		}
		seen[dir] = true
		allowed = append(allowed, dir)
	}
	addPath(spec.UserDir)
	addPath("/dev")
	for _, dir := range spec.RWDirs {
		addPath(dir)
	}

	for _, dir := range allowed {
		pathFD, openErr := syscall.Open(dir, oPath|syscall.O_CLOEXEC, 0)
		if openErr != nil {
			return fmt.Errorf("open %s: %w", dir, openErr)
		}
		rule := pathBeneathAttr{AllowedAccess: handled, ParentFD: int32(pathFD)}
		r, _, addErrno := syscall.Syscall6(sysLandlockAddRule, uintptr(rulesetFD),
			uintptr(landlockRulePathBeneath), uintptr(unsafe.Pointer(&rule)), 0, 0, 0)
		_ = syscall.Close(pathFD)
		if addErrno != 0 || r != 0 {
			return fmt.Errorf("landlock_add_rule %s: %v", dir, addErrno)
		}
	}

	if _, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, 38, 1, 0, 0, 0, 0); errno != 0 {
		return fmt.Errorf("prctl(PR_SET_NO_NEW_PRIVS): %v", errno)
	}
	if _, _, errno := syscall.Syscall(sysLandlockRestrictSelf, uintptr(rulesetFD), 0, 0); errno != 0 {
		return fmt.Errorf("landlock_restrict_self: %v", errno)
	}
	return nil
}

func systemdScopeUsable() bool {
	if _, err := exec.LookPath("systemd-run"); err != nil {
		return false
	}
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		return false
	}
	runtimeDir := os.Getenv("XDG_RUNTIME_DIR")
	if runtimeDir == "" {
		runtimeDir = fmt.Sprintf("/run/user/%d", os.Getuid())
	}
	if info, err := os.Stat(runtimeDir); err != nil || !info.IsDir() {
		return false
	}
	return true
}

func runSandboxed(spec sandboxSpec) (int, error) {
	commandPath := spec.Command
	if resolved, err := exec.LookPath(commandPath); err == nil {
		commandPath = resolved
	} else if !filepath.IsAbs(commandPath) {
		return 127, fmt.Errorf("command not found: %s", spec.Command)
	}
	if err := applyLandlock(spec); err != nil {
		return 125, err
	}
	var cmd *exec.Cmd
	if (spec.Limits.MaxProcesses > 0 || spec.Limits.MemoryBytes > 0) && systemdScopeUsable() {
		args := []string{"--user", "--scope", "--quiet"}
		if spec.Limits.MemoryBytes > 0 {
			args = append(args, "-p", fmt.Sprintf("MemoryMax=%d", spec.Limits.MemoryBytes), "-p", "MemorySwapMax=0")
		}
		if spec.Limits.MaxProcesses > 0 {
			args = append(args, "-p", fmt.Sprintf("TasksMax=%d", spec.Limits.MaxProcesses))
		}
		args = append(args, "--", commandPath)
		args = append(args, spec.Args...)
		cmd = exec.Command("systemd-run", args...)
	} else {
		cmd = exec.Command(commandPath, spec.Args...)
	}
	cmd.Dir = spec.Cwd
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if len(spec.Env) > 0 {
		env := make([]string, 0, len(spec.Env))
		for key, value := range spec.Env {
			if key == "" || strings.ContainsRune(key, '=') || strings.ContainsRune(key, '\x00') {
				continue
			}
			if strings.ContainsRune(value, '\x00') {
				value = strings.ReplaceAll(value, "\x00", "")
			}
			env = append(env, key+"="+value)
		}
		cmd.Env = env
	} else {
		cmd.Env = os.Environ()
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Pdeathsig: syscall.SIGKILL}

	if err := cmd.Start(); err != nil {
		return 125, err
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	done := make(chan struct{})
	go func() {
		select {
		case <-sigCh:
			if cmd.Process != nil {
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			}
		case <-done:
		}
	}()

	waitErr := cmd.Wait()
	close(done)
	if waitErr == nil {
		return 0, nil
	}
	var exitErr *exec.ExitError
	if errors.As(waitErr, &exitErr) {
		if status, ok := exitErr.Sys().(syscall.WaitStatus); ok {
			if status.Signaled() {
				return 128 + int(status.Signal()), nil
			}
			return status.ExitStatus(), nil
		}
		return exitErr.ExitCode(), nil
	}
	return 125, waitErr
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: yah-sandbox <run|cleanup|version> [--spec file]")
		os.Exit(2)
	}
	cmd := os.Args[1]
	args := os.Args[2:]
	switch cmd {
	case "version":
		printJSON(map[string]any{"ok": true, "helper": "yah-sandbox", "platform": "linux", "version": "1.0.0"})
	case "cleanup":
		printJSON(map[string]any{"ok": true})
	case "prepare":
		printJSON(map[string]any{"ok": true, "granted": []string{}})
	case "run":
		fs := flag.NewFlagSet("run", flag.ContinueOnError)
		specPath := fs.String("spec", "", "sandbox spec file")
		if err := fs.Parse(args); err != nil || *specPath == "" {
			fmt.Fprintln(os.Stderr, "run requires --spec <file>")
			os.Exit(2)
		}
		spec, err := readSpecFile(*specPath)
		if err != nil {
			printJSON(map[string]any{"ok": false, "error": err.Error()})
			fmt.Fprintln(os.Stderr, "[yah-sandbox] "+err.Error())
			os.Exit(125)
		}
		code, err := runSandboxed(spec)
		if err != nil {
			fmt.Fprintln(os.Stderr, "[yah-sandbox] "+err.Error())
			if code == 0 {
				code = 125
			}
		}
		os.Exit(code)
	default:
		fmt.Fprintln(os.Stderr, "unknown command: "+cmd)
		os.Exit(2)
	}
}
