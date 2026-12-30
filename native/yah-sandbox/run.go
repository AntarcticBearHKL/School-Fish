package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

type sandboxLimits struct {
	MaxProcesses int    `json:"maxProcesses,omitempty"`
	MemoryBytes  uint64 `json:"memoryBytes,omitempty"`
}

type sandboxSpec struct {
	ChainID     string            `json:"chainId"`
	BlockID     string            `json:"blockId,omitempty"`
	Profile     string            `json:"profile"`
	NetworkMode string            `json:"networkMode"`
	Cwd         string            `json:"cwd"`
	Command     string            `json:"command"`
	Args        []string          `json:"args"`
	Env         map[string]string `json:"env"`
	RWDirs      []string          `json:"rwDirs"`
	RODirs      []string          `json:"roDirs"`
	ToolDirs    []string          `json:"toolDirs"`
	UserDir     string            `json:"userDir"`
	UserDirs    []string          `json:"userDirs,omitempty"`
	Limits      sandboxLimits     `json:"limits"`
}

type preparedInfo struct {
	OK          bool     `json:"ok"`
	Error       string   `json:"error,omitempty"`
	Profile     string   `json:"profile,omitempty"`
	SID         string   `json:"sid,omitempty"`
	UserCapSID  string   `json:"userCapSid,omitempty"`
	ToolsCapSID string   `json:"toolsCapSid,omitempty"`
	Granted     []string `json:"granted,omitempty"`
}

type grantItem struct {
	Path  string `json:"path"`
	SID   string `json:"sid"`
	Perm  string `json:"perm"`
	Key   string `json:"key"`
	Label string `json:"label,omitempty"`
}

type elevatedGrantSpec struct {
	Items []grantItem `json:"items"`
}

func sandboxStateDir() string {
	base := strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
	if base == "" {
		if profile := strings.TrimSpace(os.Getenv("USERPROFILE")); profile != "" {
			base = filepath.Join(profile, "AppData", "Local")
		} else {
			base = os.TempDir()
		}
	}
	return filepath.Join(base, "YahSandbox")
}

func grantsFile() string { return filepath.Join(sandboxStateDir(), "grants.json") }
func logFile() string    { return filepath.Join(sandboxStateDir(), "helper.log") }

func logHelper(format string, args ...any) {
	defer func() { recover() }()
	_ = os.MkdirAll(sandboxStateDir(), 0o755)
	if info, err := os.Stat(logFile()); err == nil && info.Size() > 1024*1024 {
		_ = os.Rename(logFile(), logFile()+".old")
	}
	f, err := os.OpenFile(logFile(), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	fmt.Fprintf(f, "%s %s\n", time.Now().Format(time.RFC3339), fmt.Sprintf(format, args...))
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
	spec.Profile = strings.TrimSpace(spec.Profile)
	if !strings.HasPrefix(spec.Profile, "yah.sandbox.") || len(spec.Profile) > 64 {
		return spec, fmt.Errorf("invalid sandbox profile")
	}
	if spec.NetworkMode == "" {
		spec.NetworkMode = "none"
	}
	return spec, nil
}

func ensureAppContainer(profile string) (uintptr, string, error) {
	p := utf16Ptr(profile)
	display := utf16Ptr(profile)
	desc := utf16Ptr("YAH chain execution sandbox")
	if p == nil || display == nil || desc == nil {
		return 0, "", fmt.Errorf("invalid profile name")
	}
	var sid uintptr
	r, _, _ := procCreateAppContainerProfile.Call(
		uintptr(unsafe.Pointer(p)),
		uintptr(unsafe.Pointer(display)),
		uintptr(unsafe.Pointer(desc)),
		0, 0,
		uintptr(unsafe.Pointer(&sid)),
	)
	if int32(uint32(r)) < 0 {
		// Profile already exists (common when a chain is reused).
		var derived uintptr
		r2, _, _ := procDeriveAppContainerSidFromAppContainerName.Call(
			uintptr(unsafe.Pointer(p)),
			uintptr(unsafe.Pointer(&derived)),
		)
		if int32(uint32(r2)) < 0 {
			return 0, "", fmt.Errorf("CreateAppContainerProfile: %v; derive SID: %v", hresultError(r), hresultError(r2))
		}
		sid = derived
	}
	if sid == 0 {
		return 0, "", fmt.Errorf("AppContainer SID is empty")
	}
	s, err := sidToString(sid)
	if err != nil {
		return 0, "", err
	}
	return sid, s, nil
}

func deriveCustomCapabilitySID(name string) (string, error) {
	p := utf16Ptr(name)
	if p == nil {
		return "", fmt.Errorf("invalid capability name")
	}
	try := func(proc *syscall.LazyProc) (string, bool) {
		if err := proc.Find(); err != nil {
			return "", false
		}
		var groupSids uintptr
		var groupCount uint32
		var capSids uintptr
		var capCount uint32
		r, _, _ := proc.Call(
			uintptr(unsafe.Pointer(p)),
			uintptr(unsafe.Pointer(&groupSids)),
			uintptr(unsafe.Pointer(&groupCount)),
			uintptr(unsafe.Pointer(&capSids)),
			uintptr(unsafe.Pointer(&capCount)),
		)
		if r == 0 || capSids == 0 || capCount == 0 {
			return "", false
		}
		first := *(*uintptr)(unsafe.Pointer(capSids))
		s, err := sidToString(first)
		if err != nil {
			return "", false
		}
		return s, true
	}
	if s, ok := try(procDeriveCapabilitySidsFromNameKB); ok {
		return s, nil
	}
	if s, ok := try(procDeriveCapabilitySidsFromNameUE); ok {
		return s, nil
	}
	return "", fmt.Errorf("DeriveCapabilitySidsFromName is not available")
}

/* ------------------------------ grants + ACLs ------------------------------ */

var (
	grantsCache  = map[string]bool{}
	grantsLoaded bool
)

func loadGrants() {
	if grantsLoaded {
		return
	}
	grantsLoaded = true
	raw, err := os.ReadFile(grantsFile())
	if err != nil {
		return
	}
	var data map[string]bool
	if json.Unmarshal(raw, &data) == nil && data != nil {
		grantsCache = data
	}
}

func saveGrants() {
	_ = os.MkdirAll(sandboxStateDir(), 0o755)
	raw, err := json.MarshalIndent(grantsCache, "", "  ")
	if err != nil {
		return
	}
	tmp := grantsFile() + ".tmp"
	if os.WriteFile(tmp, raw, 0o644) == nil {
		_ = os.Rename(tmp, grantsFile())
	}
}

func normalizeDir(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	clean := filepath.Clean(p)
	if abs, err := filepath.Abs(clean); err == nil {
		clean = abs
	}
	return clean
}

func grantKey(sid, path, perm string) string {
	return sid + "|" + strings.ToLower(filepath.Clean(path)) + "|" + perm
}

func applyIcanls(path string, sid string, perm string, remove bool) error {
	if sid == "" || path == "" {
		return fmt.Errorf("empty path or SID")
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	var args []string
	if remove {
		args = []string{path, "/remove", "*" + sid, "/Q"}
	} else {
		suffix := perm
		if info.IsDir() {
			suffix = "(OI)(CI)" + perm
		}
		args = []string{path, "/grant", "*" + sid + ":" + suffix, "/Q"}
	}
	cmd := exec.Command("icacls.exe", args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		text := strings.TrimSpace(string(out))
		if len(text) > 400 {
			text = text[:400]
		}
		return fmt.Errorf("icacls %s: %v (%s)", path, err, text)
	}
	return nil
}

func runCheckNetIsolation(args ...string) (string, error) {
	full := append([]string{"LoopbackExempt"}, args...)
	cmd := exec.Command("CheckNetIsolation.exe", full...)
	out, err := cmd.CombinedOutput()
	text := strings.TrimSpace(string(out))
	if err != nil {
		return text, fmt.Errorf("CheckNetIsolation %v: %v (%s)", args, err, text)
	}
	return text, nil
}

func ensureLoopbackExemption(sid string) error {
	if _, err := runCheckNetIsolation("-a", "-p="+sid); err == nil {
		return nil
	}
	// Adding an existing exemption can report an error on some builds; verify
	// against the list before treating it as a failure.
	list, listErr := runCheckNetIsolation("-s")
	if listErr == nil && strings.Contains(list, sid) {
		return nil
	}
	_, err := runCheckNetIsolation("-a", "-p="+sid)
	return err
}

type grantResult struct {
	item    grantItem
	err     error
	elapsed time.Duration
}

// applyGrantBatch runs icacls grants concurrently across independent roots.
// Large toolchains (Python, Git, Go) dominate first-run preparation, so running
// them in parallel keeps the one-time setup bounded by the slowest root.
func applyGrantBatch(items []grantItem) []grantResult {
	results := make([]grantResult, len(items))
	if len(items) == 0 {
		return results
	}
	workers := 5
	if len(items) < workers {
		workers = len(items)
	}
	jobs := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				start := time.Now()
				err := applyIcanls(items[i].Path, items[i].SID, items[i].Perm, false)
				results[i] = grantResult{item: items[i], err: err, elapsed: time.Since(start)}
			}
		}()
	}
	for i := range items {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	return results
}

func directGrantOrFail(items []grantItem) ([]grantItem, []string, error) {
	loadGrants()
	var need []grantItem
	for _, item := range items {
		if grantsCache[item.Key] {
			continue
		}
		if _, err := os.Stat(item.Path); err != nil {
			continue
		}
		need = append(need, item)
	}
	results := applyGrantBatch(need)
	var pending []grantItem
	var failed []string
	changed := false
	for _, result := range results {
		if result.err != nil {
			pending = append(pending, result.item)
			failed = append(failed, result.err.Error())
			continue
		}
		grantsCache[result.item.Key] = true
		changed = true
		logHelper("granted %s -> %s %s (%dms)", result.item.SID, result.item.Path, result.item.Perm, result.elapsed.Milliseconds())
	}
	if changed {
		saveGrants()
	}
	return pending, failed, nil
}

func elevateGrants(items []grantItem) error {
	if len(items) == 0 {
		return nil
	}
	stateDir := sandboxStateDir()
	_ = os.MkdirAll(stateDir, 0o755)
	spec := elevatedGrantSpec{Items: items}
	raw, _ := json.Marshal(spec)
	specPath := filepath.Join(stateDir, fmt.Sprintf("elevated-%d-%d.json", os.Getpid(), time.Now().UnixNano()))
	if err := os.WriteFile(specPath, raw, 0o644); err != nil {
		return err
	}
	defer os.Remove(specPath)
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	exe, _ = filepath.Abs(exe)
	// Use PowerShell's Start-Process -Verb RunAs -Wait for the one-time UAC
	// elevation; arguments travel through environment variables so paths with
	// spaces / non-ASCII characters need no command-line quoting.
	script := `$ErrorActionPreference='Stop'; try { $p = Start-Process -FilePath $env:YAH_ELEVATE_EXE -ArgumentList @('grant-elevated','--spec',('"' + $env:YAH_ELEVATE_SPEC + '"')) -Verb RunAs -PassThru -Wait -WindowStyle Hidden; exit $p.ExitCode } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1223 }`
	cmd := exec.Command("powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script)
	cmd.Env = append(os.Environ(), "YAH_ELEVATE_EXE="+exe, "YAH_ELEVATE_SPEC="+specPath)
	out, err := cmd.CombinedOutput()
	if err != nil {
		message := strings.TrimSpace(strings.ReplaceAll(string(out), "\r", ""))
		lower := strings.ToLower(message)
		if strings.Contains(lower, "canceled") || strings.Contains(lower, "cancelled") || strings.Contains(lower, "cancel") || strings.Contains(lower, "取消") {
			return fmt.Errorf("administrator authorization was cancelled")
		}
		if len(message) > 300 {
			message = message[:300]
		}
		if message != "" {
			return fmt.Errorf("administrator authorization failed: %v (%s)", err, message)
		}
		return fmt.Errorf("administrator authorization failed: %v", err)
	}
	return nil
}

func helperPrepare(spec sandboxSpec) preparedInfo {
	var out preparedInfo
	out.Profile = spec.Profile
	sid, sidStr, err := ensureAppContainer(spec.Profile)
	if err != nil {
		out.Error = err.Error()
		return out
	}
	defer procFreeSid.Call(sid)
	userCap, err := deriveCustomCapabilitySID("yahSandboxUser")
	if err != nil {
		out.Error = err.Error()
		return out
	}
	toolsCap, err := deriveCustomCapabilitySID("yahSandboxTools")
	if err != nil {
		out.Error = err.Error()
		return out
	}
	out.SID = sidStr
	out.UserCapSID = userCap
	out.ToolsCapSID = toolsCap

	if err := ensureLoopbackExemption(sidStr); err != nil {
		out.Error = err.Error()
		return out
	}

	var items []grantItem
	seen := map[string]bool{}
	add := func(path, gsid, perm, label string, allowFile bool) {
		dir := normalizeDir(path)
		if dir == "" || gsid == "" {
			return
		}
		info, statErr := os.Stat(dir)
		if statErr != nil || (!info.IsDir() && !allowFile) {
			return
		}
		key := grantKey(gsid, dir, perm)
		if seen[key] {
			return
		}
		seen[key] = true
		items = append(items, grantItem{Path: dir, SID: gsid, Perm: perm, Key: key, Label: label})
	}
	// Toolchains are queued first so the slowest read-only roots start
	// propagating immediately alongside the user-writable hot directories.
	for _, dir := range spec.ToolDirs {
		add(dir, toolsCap, "RX", "tool", false)
	}
	// User-writable locations inside the profile are passed explicitly as a
	// list of hot directories (desktop/downloads/dev caches) so the one-time
	// ACL propagation stays short instead of walking 1M+ unrelated files.
	if spec.UserDirs != nil {
		for _, dir := range spec.UserDirs {
			add(dir, userCap, "M", "user", true)
		}
	} else if spec.UserDir != "" {
		add(spec.UserDir, userCap, "M", "user", false)
	}
	for _, dir := range spec.RWDirs {
		add(dir, sidStr, "M", "rw", false)
	}
	for _, dir := range spec.RODirs {
		add(dir, sidStr, "RX", "ro", false)
	}

	pending, _, _ := directGrantOrFail(items)
	if len(pending) > 0 {
		if err := elevateGrants(pending); err != nil {
			out.Error = "sandbox toolchain authorization is required once: " + err.Error()
			return out
		}
		loadGrantsForce()
		var stillMissing []string
		for _, item := range pending {
			if !grantsCache[item.Key] {
				stillMissing = append(stillMissing, item.Label+": "+item.Path)
			}
		}
		if len(stillMissing) > 0 {
			out.Error = "administrator grant helper did not complete: " + strings.Join(stillMissing, ", ")
			return out
		}
	}
	loadGrants()
	for _, item := range items {
		if grantsCache[item.Key] {
			out.Granted = append(out.Granted, item.Path)
		}
	}
	out.OK = true
	return out
}

func loadGrantsForce() {
	grantsLoaded = false
	grantsCache = map[string]bool{}
	loadGrants()
}

func helperRevoke(spec sandboxSpec) error {
	p := utf16Ptr(spec.Profile)
	if p == nil {
		return fmt.Errorf("invalid profile")
	}
	var derived uintptr
	r, _, _ := procDeriveAppContainerSidFromAppContainerName.Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&derived)))
	if int32(uint32(r)) < 0 || derived == 0 {
		return nil
	}
	defer procFreeSid.Call(derived)
	sidStr, err := sidToString(derived)
	if err != nil {
		return err
	}
	loadGrants()
	seen := map[string]bool{}
	for _, raw := range append(append([]string{}, spec.RWDirs...), spec.RODirs...) {
		dir := normalizeDir(raw)
		if dir == "" || seen[strings.ToLower(dir)] {
			continue
		}
		seen[strings.ToLower(dir)] = true
		if info, statErr := os.Stat(dir); statErr == nil && info.IsDir() {
			_ = applyIcanls(dir, sidStr, "", true)
		}
		delete(grantsCache, grantKey(sidStr, dir, "M"))
		delete(grantsCache, grantKey(sidStr, dir, "RX"))
	}
	saveGrants()
	return nil
}

func helperCleanup(spec sandboxSpec) error {
	p := utf16Ptr(spec.Profile)
	if p == nil {
		return fmt.Errorf("invalid profile")
	}
	var derived uintptr
	r, _, _ := procDeriveAppContainerSidFromAppContainerName.Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&derived)))
	if int32(uint32(r)) >= 0 && derived != 0 {
		sidStr, err := sidToString(derived)
		if err == nil {
			_, _ = runCheckNetIsolation("-d", "-p="+sidStr)
			loadGrants()
			seen := map[string]bool{}
			for _, raw := range append(append([]string{}, spec.RWDirs...), spec.RODirs...) {
				dir := normalizeDir(raw)
				if dir == "" || seen[strings.ToLower(dir)] {
					continue
				}
				seen[strings.ToLower(dir)] = true
				if info, statErr := os.Stat(dir); statErr == nil && info.IsDir() {
					_ = applyIcanls(dir, sidStr, "", true)
				}
				delete(grantsCache, grantKey(sidStr, dir, "M"))
				delete(grantsCache, grantKey(sidStr, dir, "RX"))
			}
			saveGrants()
		}
		procFreeSid.Call(derived)
	}
	procDeleteAppContainerProfile.Call(uintptr(unsafe.Pointer(p)))
	return nil
}

func runGrantElevated(specPath string) error {
	raw, err := os.ReadFile(specPath)
	if err != nil {
		return err
	}
	_ = os.Remove(specPath)
	var spec elevatedGrantSpec
	if err := json.Unmarshal(raw, &spec); err != nil {
		return fmt.Errorf("invalid grant spec: %w", err)
	}
	loadGrantsForce()
	var failures []string
	var valid []grantItem
	for _, item := range spec.Items {
		if item.Path == "" || item.SID == "" || !strings.HasPrefix(item.SID, "S-1-15-") {
			failures = append(failures, "invalid grant item")
			continue
		}
		if info, statErr := os.Stat(item.Path); statErr != nil || !info.IsDir() {
			continue
		}
		valid = append(valid, item)
	}
	results := applyGrantBatch(valid)
	changed := false
	for _, result := range results {
		if result.err != nil {
			failures = append(failures, result.err.Error())
			logHelper("elevated grant failed: %v", result.err)
			continue
		}
		grantsCache[result.item.Key] = true
		changed = true
		logHelper("elevated granted %s -> %s %s (%dms)", result.item.SID, result.item.Path, result.item.Perm, result.elapsed.Milliseconds())
	}
	if changed {
		saveGrants()
	}
	if len(failures) > 0 {
		return fmt.Errorf("%s", strings.Join(failures, "; "))
	}
	return nil
}

/* ------------------------------- launch target ------------------------------- */

func quoteWindowsArg(arg string) string {
	if arg == "" {
		return `""`
	}
	if !strings.ContainsAny(arg, " \t\n\v\"") {
		return arg
	}
	var b strings.Builder
	b.WriteByte('"')
	backslashes := 0
	for i := 0; i < len(arg); i++ {
		c := arg[i]
		if c == '\\' {
			backslashes++
			continue
		}
		if c == '"' {
			b.WriteString(strings.Repeat(`\`, backslashes*2+1))
			b.WriteByte('"')
			backslashes = 0
			continue
		}
		if backslashes > 0 {
			b.WriteString(strings.Repeat(`\`, backslashes))
			backslashes = 0
		}
		b.WriteByte(c)
	}
	if backslashes > 0 {
		b.WriteString(strings.Repeat(`\`, backslashes*2))
	}
	b.WriteByte('"')
	return b.String()
}

func buildCommandLine(command string, args []string) string {
	parts := make([]string, 0, len(args)+1)
	parts = append(parts, quoteWindowsArg(command))
	for _, arg := range args {
		parts = append(parts, quoteWindowsArg(arg))
	}
	return strings.Join(parts, " ")
}

func makeEnvBlock(env map[string]string) ([]uint16, error) {
	keys := make([]string, 0, len(env))
	for key := range env {
		if key == "" || strings.ContainsRune(key, 0) || strings.ContainsRune(key, '=') {
			continue
		}
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool {
		return strings.ToUpper(keys[i]) < strings.ToUpper(keys[j])
	})
	var block []uint16
	for _, key := range keys {
		value := env[key]
		entry := key + "=" + value
		u, err := syscall.UTF16FromString(entry)
		if err != nil {
			continue
		}
		block = append(block, u...)
	}
	if len(block) == 0 {
		block = append(block, 0)
	}
	block = append(block, 0)
	return block, nil
}

func launchInSandbox(spec sandboxSpec) (int, error) {
	if strings.TrimSpace(spec.Command) == "" {
		return 125, fmt.Errorf("empty command")
	}
	if strings.TrimSpace(spec.Cwd) == "" {
		spec.Cwd = spec.UserDir
	}
	commandPath := spec.Command
	if resolved, err := exec.LookPath(commandPath); err == nil {
		commandPath = resolved
	} else if !filepath.IsAbs(commandPath) {
		return 126, fmt.Errorf("command not found: %s", spec.Command)
	}

	sid, _, err := ensureAppContainer(spec.Profile)
	if err != nil {
		return 125, err
	}
	defer procFreeSid.Call(sid)

	// Client capabilities: shared file capabilities + network capabilities.
	capNames := []string{"yahSandboxUser", "yahSandboxTools"}
	mode := strings.ToLower(strings.TrimSpace(spec.NetworkMode))
	if mode == "lan" || mode == "internet" {
		capNames = append(capNames, "S-1-15-3-3") // privateNetworkClientServer
	}
	if mode == "internet" {
		capNames = append(capNames, "S-1-15-3-1") // internetClient
	}
	capSids := make([]uintptr, 0, len(capNames))
	for _, name := range capNames {
		sidString := name
		if !strings.HasPrefix(name, "S-1-15-") {
			derived, err := deriveCustomCapabilitySID(name)
			if err != nil {
				return 125, err
			}
			sidString = derived
		}
		csid, err := stringToSid(sidString)
		if err != nil {
			return 125, fmt.Errorf("capability %s: %w", name, err)
		}
		capSids = append(capSids, csid)
	}
	defer func() {
		for _, s := range capSids {
			procLocalFree.Call(s)
		}
	}()
	capArray := make([]sidAndAttributes, len(capSids))
	for i, s := range capSids {
		capArray[i] = sidAndAttributes{Sid: s, Attributes: seGroupEnabled}
	}
	secCaps := securityCapabilities{
		AppContainerSid: sid,
		Capabilities:    uintptr(unsafe.Pointer(&capArray[0])),
		CapabilityCount: uint32(len(capArray)),
	}

	// Job object: hard limits + kill-on-close (kills the whole tree if this
	// helper is cancelled, crashes, or the Block/chain is terminated).
	job, _, jobErr := procCreateJobObjectW.Call(0, 0)
	if job == 0 {
		return 125, fmt.Errorf("CreateJobObject: %v", jobErr)
	}
	defer procCloseHandle.Call(job)
	maxProcs := spec.Limits.MaxProcesses
	if maxProcs <= 0 {
		maxProcs = 256
	}
	memLimit := spec.Limits.MemoryBytes
	if memLimit == 0 {
		memLimit = 8 << 30
	}
	var limits jobObjectExtendedLimitInformation
	limits.BasicLimitInformation.LimitFlags = jobObjectLimitKillOnJobClose | jobObjectLimitActiveProcess | jobObjectLimitJobMemory
	limits.BasicLimitInformation.ActiveProcessLimit = uint32(maxProcs)
	limits.JobMemoryLimit = uintptr(memLimit)
	r, _, setErr := procSetInformationJobObject.Call(
		job, jobObjectExtendedLimitInfo,
		uintptr(unsafe.Pointer(&limits)), uintptr(unsafe.Sizeof(limits)),
	)
	if r == 0 {
		return 125, fmt.Errorf("SetInformationJobObject: %v", setErr)
	}

	// Attribute list with one SECURITY_CAPABILITIES entry. CreateProcessW uses
	// the caller's primary token and converts the child to an AppContainer
	// (LowBox) token from this attribute; no administrator token is needed.
	var attrSize uintptr
	procInitializeProcThreadAttr.Call(0, 1, 0, uintptr(unsafe.Pointer(&attrSize)))
	if attrSize == 0 {
		return 125, fmt.Errorf("InitializeProcThreadAttributeList returned zero size")
	}
	attrBuf := make([]byte, attrSize)
	attrList := uintptr(unsafe.Pointer(&attrBuf[0]))
	r, _, attrErr := procInitializeProcThreadAttr.Call(attrList, 1, 0, uintptr(unsafe.Pointer(&attrSize)))
	if r == 0 {
		return 125, fmt.Errorf("InitializeProcThreadAttributeList: %v", attrErr)
	}
	defer procDeleteProcThreadAttribute.Call(attrList)
	r, _, updErr := procUpdateProcThreadAttribute.Call(
		attrList, 0, procThreadAttrSecurityCapabilities,
		uintptr(unsafe.Pointer(&secCaps)), unsafe.Sizeof(secCaps), 0, 0,
	)
	if r == 0 {
		return 125, fmt.Errorf("UpdateProcThreadAttribute: %v", updErr)
	}

	var si startupInfoExW
	si.StartupInfo.Cb = uint32(unsafe.Sizeof(si))
	si.AttributeList = attrList
	si.StartupInfo.Flags = startfUseStdHandles
	self := procCurrentProcess()
	for _, pair := range []struct {
		src uintptr
		dst *uintptr
	}{
		{os.Stdin.Fd(), &si.StartupInfo.StdInput},
		{os.Stdout.Fd(), &si.StartupInfo.StdOutput},
		{os.Stderr.Fd(), &si.StartupInfo.StdError},
	} {
		var dup uintptr
		r, _, _ := procDuplicateHandle.Call(self, pair.src, self, uintptr(unsafe.Pointer(&dup)), 0, 1, duplicateSameAccess)
		if r == 0 {
			dup = pair.src
		} else {
			defer procCloseHandle.Call(dup)
		}
		*pair.dst = dup
	}

	envBlock, err := makeEnvBlock(spec.Env)
	if err != nil {
		return 125, err
	}
	cmdLine := buildCommandLine(commandPath, spec.Args)
	cmdLinePtr := utf16Ptr(cmdLine)
	commandPtr := utf16Ptr(commandPath)
	cwdPtr := utf16Ptr(spec.Cwd)
	flags := uint32(extendedStartupInfoPresent | createUnicodeEnvironment | createSuspended | createNoWindow)
	var pi processInformation
	r, _, createErr := procCreateProcessW.Call(
		uintptr(unsafe.Pointer(commandPtr)),
		uintptr(unsafe.Pointer(cmdLinePtr)),
		0, 0, 1,
		uintptr(flags),
		uintptr(unsafe.Pointer(&envBlock[0])),
		uintptr(unsafe.Pointer(cwdPtr)),
		uintptr(unsafe.Pointer(&si)),
		uintptr(unsafe.Pointer(&pi)),
	)
	if r == 0 {
		return 125, fmt.Errorf("CreateProcess: %v", createErr)
	}
	// Assign to the job before the first instruction runs.
	r, _, assignErr := procAssignProcessToJobObject.Call(job, pi.Process)
	if r == 0 {
		procTerminateProcess.Call(pi.Process, 126)
		procCloseHandle.Call(pi.Thread)
		procCloseHandle.Call(pi.Process)
		return 125, fmt.Errorf("AssignProcessToJobObject: %v", assignErr)
	}
	r, _, _ = procResumeThread.Call(pi.Thread)
	procCloseHandle.Call(pi.Thread)
	if r == 0xFFFFFFFF {
		procTerminateProcess.Call(pi.Process, 126)
		procCloseHandle.Call(pi.Process)
		return 125, fmt.Errorf("ResumeThread failed")
	}
	procWaitForSingleObject.Call(pi.Process, waitInfinite)
	var exitCode uint32
	procGetExitCodeProcess.Call(pi.Process, uintptr(unsafe.Pointer(&exitCode)))
	procCloseHandle.Call(pi.Process)
	// Closing the last job handle kills any descendants still alive, so a
	// finished/cancelled command can never leak background children.
	return int(exitCode), nil
}

func procCurrentProcess() uintptr {
	r, _, _ := procGetCurrentProcess.Call()
	return r
}
