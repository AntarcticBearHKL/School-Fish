package main

import (
	"crypto/sha256"
	"encoding/binary"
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
	Prune       bool              `json:"prune,omitempty"`
	KeepDirs    []string          `json:"keepDirs,omitempty"`
}

type preparedInfo struct {
	OK          bool     `json:"ok"`
	Error       string   `json:"error,omitempty"`
	Profile     string   `json:"profile,omitempty"`
	SID         string   `json:"sid,omitempty"`
	UserCapSID  string   `json:"userCapSid,omitempty"`
	ToolsCapSID string   `json:"toolsCapSid,omitempty"`
	Granted     []string `json:"granted,omitempty"`
	Removed     []string `json:"removed,omitempty"`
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
func applyGrant(path, sid, perm string) error {
	if strings.HasPrefix(sid, "S-1-5-99-") {
		return setDirAcl(path, sid)
	}
	return applyIcanls(path, sid, perm, false)
}

func setDirAcl(path, sidStr string) error {
	return setDirAclMode(path, sidStr, false)
}

// setDirAclMode grants Modify (with object/container inheritance) or revokes a
// path SID directly through Win32, without icacls account lookup.
func setDirAclMode(path, sidStr string, remove bool) error {
	if sidStr == "" || path == "" {
		return fmt.Errorf("empty path or SID")
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("not a directory: %s", path)
	}
	sid, err := stringToSid(sidStr)
	if err != nil {
		return err
	}
	defer procLocalFree.Call(sid)
	p := utf16Ptr(path)
	if p == nil {
		return fmt.Errorf("invalid path: %s", path)
	}
	var oldDacl, sd uintptr
	ret, _, _ := procGetNamedSecurityInfoW.Call(
		uintptr(unsafe.Pointer(p)), seFileObject, daclSecurityInformation,
		0, 0, uintptr(unsafe.Pointer(&oldDacl)), 0, uintptr(unsafe.Pointer(&sd)),
	)
	if ret != 0 {
		return fmt.Errorf("GetNamedSecurityInfoW: %v", syscall.Errno(ret))
	}
	defer procLocalFree.Call(sd)
	ea := explicitAccessW{
		Trustee: trusteeW{
			TrusteeForm: trusteeIsSid,
			TrusteeType: trusteeIsUnknown,
			Name:        sid,
		},
	}
	if remove {
		ea.AccessMode = revokeAccess
	} else {
		ea.AccessPermissions = fileModifyAccessMask
		ea.AccessMode = grantAccess
		ea.Inheritance = objectInheritAce | containerInheritAce
	}
	var newDacl uintptr
	ret, _, _ = procSetEntriesInAclW.Call(
		1, uintptr(unsafe.Pointer(&ea)), oldDacl, uintptr(unsafe.Pointer(&newDacl)),
	)
	if ret != 0 {
		return fmt.Errorf("SetEntriesInAclW: %v", syscall.Errno(ret))
	}
	defer procLocalFree.Call(newDacl)
	ret, _, _ = procSetNamedSecurityInfoW.Call(
		uintptr(unsafe.Pointer(p)), seFileObject, daclSecurityInformation,
		0, 0, newDacl, 0,
	)
	if ret != 0 {
		return fmt.Errorf("SetNamedSecurityInfoW: %v", syscall.Errno(ret))
	}
	if !remove {
		cleanupOtherPathSids(path, sidStr)
	}
	return nil
}

// listExplicitPathSids returns path SIDs explicitly present on the directory
// root (ignoring inherited entries from a parent).
func listExplicitPathSids(path string) []string {
	out, err := exec.Command("icacls.exe", path).CombinedOutput()
	if err != nil {
		return nil
	}
	seen := map[string]bool{}
	var list []string
	for _, line := range strings.Split(string(out), "\n") {
		idx := strings.Index(line, "S-1-5-99-")
		if idx < 0 {
			continue
		}
		colon := strings.Index(line[idx:], ":")
		if colon < 0 {
			continue
		}
		sid := strings.TrimSpace(line[idx : idx+colon])
		after := line[idx+colon+1:]
		if strings.HasPrefix(after, "(I)") {
			continue
		}
		if sid == "" || seen[sid] {
			continue
		}
		seen[sid] = true
		list = append(list, sid)
	}
	return list
}

// cleanupOtherPathSids removes stale path SIDs left on a directory after a
// move/rename or from an earlier copy. The directory's canonical path SID is
// always kept.
func cleanupOtherPathSids(path, keepSid string) {
	for _, sid := range listExplicitPathSids(path) {
		if strings.EqualFold(sid, keepSid) {
			continue
		}
		if err := setDirAclMode(path, sid, true); err != nil {
			logHelper("stale path SID cleanup failed %s %s: %v", sid, path, err)
			continue
		}
		logHelper("removed stale path SID %s from %s", sid, path)
	}
}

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
				err := applyGrant(items[i].Path, items[i].SID, items[i].Perm)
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

// derivePathSid maps a directory to a stable arbitrary SID. One SID is shared
// by every chain allowed to write the same directory, so ACLs grow with the
// number of directories rather than the number of chains.
func derivePathSid(dir string) (uintptr, string, error) {
	sum := sha256.Sum256([]byte(strings.ToLower(normalizeDir(dir))))
	sidStr := fmt.Sprintf("S-1-5-99-%d-%d-%d-%d",
		binary.BigEndian.Uint32(sum[0:4]),
		binary.BigEndian.Uint32(sum[4:8]),
		binary.BigEndian.Uint32(sum[8:12]),
		binary.BigEndian.Uint32(sum[12:16]),
	)
	sid, err := stringToSid(sidStr)
	if err != nil {
		return 0, "", err
	}
	return sid, sidStr, nil
}

func isInsideDir(parent, child string) bool {
	parent = strings.ToLower(normalizeDir(parent))
	child = strings.ToLower(normalizeDir(child))
	if parent == "" || child == "" {
		return false
	}
	rel, err := filepath.Rel(parent, child)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return !filepath.IsAbs(rel) && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// cleanupLegacyUserGrants removes explicit Modify ACEs that earlier builds
// added for the current user SID on workspace directories. The user SID stays
// in the token only to allow the home directory; leaving standing user ACEs on
// shared workspaces would let every chain write them.
func cleanupLegacyUserGrants(userSid string) {
	loadGrants()
	changed := false
	for key := range grantsCache {
		parts := strings.Split(key, "|")
		if len(parts) != 3 {
			continue
		}
		sid, path, perm := parts[0], parts[1], parts[2]
		if sid != userSid || perm != "M" {
			continue
		}
		if info, err := os.Stat(path); err == nil && info.IsDir() {
			if removeErr := applyIcanls(path, sid, "", true); removeErr != nil {
				logHelper("legacy user ACE cleanup failed %s: %v", path, removeErr)
				continue
			}
		}
		delete(grantsCache, key)
		changed = true
	}
	if changed {
		saveGrants()
	}
}

// Drop cache keys for path SIDs whose directories no longer exist; their ACL
// entries disappeared together with the directory.
func pruneMissingPathGrants() {
	loadGrants()
	changed := false
	for key := range grantsCache {
		parts := strings.Split(key, "|")
		if len(parts) != 3 {
			continue
		}
		if !strings.HasPrefix(parts[0], "S-1-5-99-") || parts[2] != "M" {
			continue
		}
		if info, err := os.Stat(parts[1]); err != nil || !info.IsDir() {
			delete(grantsCache, key)
			changed = true
		}
	}
	if changed {
		saveGrants()
	}
}

func currentUserSidString() (string, error) {
	processToken := uintptr(0)
	r, _, e := procOpenProcessToken.Call(procCurrentProcess(), tokenQuery, uintptr(unsafe.Pointer(&processToken)))
	if r == 0 {
		return "", fmt.Errorf("OpenProcessToken: %v", e)
	}
	defer procCloseHandle.Call(processToken)
	var size uint32
	procGetTokenInformation.Call(processToken, tokenUserInfo, 0, 0, uintptr(unsafe.Pointer(&size)))
	if size == 0 {
		return "", fmt.Errorf("GetTokenInformation(TokenUser): empty size")
	}
	buf := make([]byte, size)
	r, _, e = procGetTokenInformation.Call(processToken, tokenUserInfo, uintptr(unsafe.Pointer(&buf[0])), uintptr(size), uintptr(unsafe.Pointer(&size)))
	if r == 0 {
		return "", fmt.Errorf("GetTokenInformation(TokenUser): %v", e)
	}
	sid := *(*uintptr)(unsafe.Pointer(&buf[0]))
	return sidToString(sid)
}

// createWriteRestrictedToken derives the current user's token into a
// WRITE_RESTRICTED token: reads use the normal user SID (so every file the
// user can read stays readable) while write-class access must also match one
// of the restricting SIDs: Everyone + Logon SID (Win32/DLL init invariants)
// and the current user SID (which owns/writes the user profile and any
// workspace directory explicitly granted to that SID).
func createWriteRestrictedToken(extraSids []uintptr) (uintptr, error) {
	processToken := uintptr(0)
	r, _, e := procOpenProcessToken.Call(procCurrentProcess(), tokenDuplicate|tokenQuery|tokenAssignPrimary, uintptr(unsafe.Pointer(&processToken)))
	if r == 0 {
		return 0, fmt.Errorf("OpenProcessToken: %v", e)
	}
	defer procCloseHandle.Call(processToken)

	var size uint32
	procGetTokenInformation.Call(processToken, tokenUserInfo, 0, 0, uintptr(unsafe.Pointer(&size)))
	userBuf := make([]byte, size)
	r, _, e = procGetTokenInformation.Call(processToken, tokenUserInfo, uintptr(unsafe.Pointer(&userBuf[0])), uintptr(size), uintptr(unsafe.Pointer(&size)))
	if r == 0 {
		return 0, fmt.Errorf("GetTokenInformation(TokenUser): %v", e)
	}
	userSid := *(*uintptr)(unsafe.Pointer(&userBuf[0]))

	procGetTokenInformation.Call(processToken, tokenGroupsInfo, 0, 0, uintptr(unsafe.Pointer(&size)))
	groupBuf := make([]byte, size)
	r, _, _ = procGetTokenInformation.Call(processToken, tokenGroupsInfo, uintptr(unsafe.Pointer(&groupBuf[0])), uintptr(size), uintptr(unsafe.Pointer(&size)))
	var logonSid uintptr
	if r != 0 && len(groupBuf) >= 8 {
		count := *(*uint32)(unsafe.Pointer(&groupBuf[0]))
		if count > 0 {
			groups := unsafe.Slice((*sidAndAttributes)(unsafe.Pointer(&groupBuf[8])), int(count))
			for _, g := range groups {
				if g.Sid == 0 {
					continue
				}
				s, err := sidToString(g.Sid)
				if err == nil && strings.HasPrefix(s, "S-1-5-5-") {
					logonSid = g.Sid
					break
				}
			}
		}
	}

	everyoneSid := uintptr(0)
	everyoneName, _ := syscall.UTF16PtrFromString("S-1-1-0")
	r, _, e = procConvertStringSidToSidW.Call(uintptr(unsafe.Pointer(everyoneName)), uintptr(unsafe.Pointer(&everyoneSid)))
	if r == 0 {
		return 0, fmt.Errorf("ConvertStringSidToSidW(Everyone): %v", e)
	}
	defer procLocalFree.Call(everyoneSid)

	restrict := []sidAndAttributes{{Sid: everyoneSid}}
	if logonSid != 0 {
		restrict = append(restrict, sidAndAttributes{Sid: logonSid})
	}
	// The user SID is kept for the home directory (already owned by the user)
	// and must not be used to grant workspace directories.
	restrict = append(restrict, sidAndAttributes{Sid: userSid})
	for _, sid := range extraSids {
		if sid != 0 {
			restrict = append(restrict, sidAndAttributes{Sid: sid})
		}
	}

	newToken := uintptr(0)
	r, _, e = procCreateRestrictedToken.Call(
		processToken,
		uintptr(writeRestricted|disableMaxPrivilege|luaToken),
		0, 0, 0, 0,
		uintptr(len(restrict)),
		uintptr(unsafe.Pointer(&restrict[0])),
		uintptr(unsafe.Pointer(&newToken)),
	)
	if r == 0 {
		return 0, fmt.Errorf("CreateRestrictedToken: %v", e)
	}
	return newToken, nil
}

func helperPrepare(spec sandboxSpec) preparedInfo {
	var out preparedInfo
	out.Profile = spec.Profile
	userSid, err := currentUserSidString()
	if err != nil {
		out.Error = err.Error()
		return out
	}
	out.SID = userSid
	cleanupLegacyUserGrants(userSid)
	pruneMissingPathGrants()

	// Read-only/read-all comes from the normal user token. Each writable
	// directory outside the home gets a stable path SID ACE once; every chain
	// that allows that directory includes the same SID in its token.
	var items []grantItem
	seen := map[string]bool{}
	for _, raw := range spec.RWDirs {
		dir := normalizeDir(raw)
		if dir == "" {
			continue
		}
		info, statErr := os.Stat(dir)
		if statErr != nil || !info.IsDir() {
			continue
		}
		if isInsideDir(spec.UserDir, dir) {
			// The whole home is already writable through the current user SID.
			continue
		}
		sid, sidStr, err := derivePathSid(dir)
		if err != nil {
			out.Error = err.Error()
			return out
		}
		procLocalFree.Call(sid)
		key := grantKey(sidStr, dir, "M")
		if seen[key] {
			continue
		}
		seen[key] = true
		items = append(items, grantItem{Path: dir, SID: sidStr, Perm: "M", Key: key, Label: "rw"})
	}
	pending, failed, _ := directGrantOrFail(items)
	if len(pending) > 0 {
		// Never prompt for elevation for workspace write grants: the user owns
		// its workspace and dialogs per project are forbidden.
		if len(failed) > 0 {
			out.Error = "sandbox write grant failed: " + strings.Join(failed, "; ")
			return out
		}
		out.Error = "sandbox write grant requires direct ACL access on your own workspace"
		return out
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
	// The write-restricted token uses the standing user SID ACE on workspaces;
	// removing it would force a full tree scan on the next command. Nothing to
	// revoke for read-only paths (reads are never restricted).
	return nil
}

func helperCleanup(spec sandboxSpec) ([]string, error) {
	// Remove a legacy AppContainer profile if one exists for this chain.
	if p := utf16Ptr(spec.Profile); p != nil {
		procDeleteAppContainerProfile.Call(uintptr(unsafe.Pointer(p)))
	}
	if !spec.Prune {
		return nil, nil
	}
	loadGrants()
	keep := map[string]bool{}
	for _, raw := range spec.KeepDirs {
		dir := normalizeDir(raw)
		if dir != "" {
			keep[strings.ToLower(dir)] = true
		}
	}
	var removed []string
	changed := false
	for key := range grantsCache {
		parts := strings.Split(key, "|")
		if len(parts) != 3 {
			continue
		}
		sid, path, perm := parts[0], parts[1], parts[2]
		if !strings.HasPrefix(sid, "S-1-5-99-") || perm != "M" {
			continue
		}
		if keep[strings.ToLower(normalizeDir(path))] {
			continue
		}
		if info, statErr := os.Stat(path); statErr == nil && info.IsDir() {
			if err := setDirAclMode(path, sid, true); err != nil {
				logHelper("acl prune failed %s %s: %v", sid, path, err)
				continue
			}
			removed = append(removed, path)
		}
		delete(grantsCache, key)
		changed = true
	}
	if changed {
		saveGrants()
	}
	return removed, nil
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

	var pathSids []uintptr
	seenPathSid := map[string]bool{}
	for _, raw := range spec.RWDirs {
		dir := normalizeDir(raw)
		if dir == "" || isInsideDir(spec.UserDir, dir) {
			continue
		}
		info, statErr := os.Stat(dir)
		if statErr != nil || !info.IsDir() {
			continue
		}
		sid, sidStr, deriveErr := derivePathSid(dir)
		if deriveErr != nil {
			for _, used := range pathSids {
				procLocalFree.Call(used)
			}
			return 125, deriveErr
		}
		if seenPathSid[sidStr] {
			procLocalFree.Call(sid)
			continue
		}
		seenPathSid[sidStr] = true
		pathSids = append(pathSids, sid)
	}
	defer func() {
		for _, sid := range pathSids {
			procLocalFree.Call(sid)
		}
	}()

	token, err := createWriteRestrictedToken(pathSids)
	if err != nil {
		return 125, err
	}
	defer procCloseHandle.Call(token)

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

	var si startupInfoW
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Flags = startfUseStdHandles
	self := procCurrentProcess()
	for _, pair := range []struct {
		src uintptr
		dst *uintptr
	}{
		{os.Stdin.Fd(), &si.StdInput},
		{os.Stdout.Fd(), &si.StdOutput},
		{os.Stderr.Fd(), &si.StdError},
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
	flags := uint32(createUnicodeEnvironment | createSuspended | createNoWindow)
	var pi processInformation
	r, _, createErr := procCreateProcessAsUserW.Call(
		token,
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
		return 125, fmt.Errorf("CreateProcessAsUser: %v", createErr)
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
