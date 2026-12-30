package main

import (
	"fmt"
	"syscall"
	"unsafe"
)

// Windows API bindings used by the YAH sandbox helper. Only stdlib syscall is
// available (the helper is built offline with CGO disabled).

var (
	modKernel32   = syscall.NewLazyDLL("kernel32.dll")
	modAdvapi32   = syscall.NewLazyDLL("advapi32.dll")
	modUserenv    = syscall.NewLazyDLL("userenv.dll")
	modKernelBase = syscall.NewLazyDLL("kernelbase.dll")
	modShell32    = syscall.NewLazyDLL("shell32.dll")

	procCreateAppContainerProfile                 = modUserenv.NewProc("CreateAppContainerProfile")
	procDeriveAppContainerSidFromAppContainerName = modUserenv.NewProc("DeriveAppContainerSidFromAppContainerName")
	procDeleteAppContainerProfile                 = modUserenv.NewProc("DeleteAppContainerProfile")
	procDeriveCapabilitySidsFromNameKB            = modKernelBase.NewProc("DeriveCapabilitySidsFromName")
	procDeriveCapabilitySidsFromNameUE            = modUserenv.NewProc("DeriveCapabilitySidsFromName")

	procConvertSidToStringSidW = modAdvapi32.NewProc("ConvertSidToStringSidW")
	procConvertStringSidToSidW = modAdvapi32.NewProc("ConvertStringSidToSidW")
	procFreeSid                = modAdvapi32.NewProc("FreeSid")
	procGetNamedSecurityInfoW  = modAdvapi32.NewProc("GetNamedSecurityInfoW")
	procSetNamedSecurityInfoW  = modAdvapi32.NewProc("SetNamedSecurityInfoW")
	procSetEntriesInAclW       = modAdvapi32.NewProc("SetEntriesInAclW")
	procOpenProcessToken       = modAdvapi32.NewProc("OpenProcessToken")
	procDuplicateTokenEx       = modAdvapi32.NewProc("DuplicateTokenEx")
	procCreateRestrictedToken  = modAdvapi32.NewProc("CreateRestrictedToken")
	procCreateProcessAsUserW   = modAdvapi32.NewProc("CreateProcessAsUserW")
	procCreateProcessW         = modKernel32.NewProc("CreateProcessW")

	procGetCurrentProcess           = modKernel32.NewProc("GetCurrentProcess")
	procGetCurrentProcessId         = modKernel32.NewProc("GetCurrentProcessId")
	procCloseHandle                 = modKernel32.NewProc("CloseHandle")
	procLocalFree                   = modKernel32.NewProc("LocalFree")
	procDuplicateHandle             = modKernel32.NewProc("DuplicateHandle")
	procInitializeProcThreadAttr    = modKernel32.NewProc("InitializeProcThreadAttributeList")
	procUpdateProcThreadAttribute   = modKernel32.NewProc("UpdateProcThreadAttribute")
	procDeleteProcThreadAttribute   = modKernel32.NewProc("DeleteProcThreadAttributeList")
	procCreateJobObjectW            = modKernel32.NewProc("CreateJobObjectW")
	procSetInformationJobObject     = modKernel32.NewProc("SetInformationJobObject")
	procAssignProcessToJobObject    = modKernel32.NewProc("AssignProcessToJobObject")
	procTerminateJobObject          = modKernel32.NewProc("TerminateJobObject")
	procResumeThread                = modKernel32.NewProc("ResumeThread")
	procWaitForSingleObject         = modKernel32.NewProc("WaitForSingleObject")
	procGetExitCodeProcess          = modKernel32.NewProc("GetExitCodeProcess")
	procTerminateProcess            = modKernel32.NewProc("TerminateProcess")
	procOpenProcess                 = modKernel32.NewProc("OpenProcess")
	procGetTokenInformation         = modAdvapi32.NewProc("GetTokenInformation")
	procGetNamedPipeClientProcessId = modKernel32.NewProc("GetNamedPipeClientProcessId")
	procCreateNamedPipeW            = modKernel32.NewProc("CreateNamedPipeW")
	procConnectNamedPipe            = modKernel32.NewProc("ConnectNamedPipe")
	procDisconnectNamedPipe         = modKernel32.NewProc("DisconnectNamedPipe")
	procFlushFileBuffers            = modKernel32.NewProc("FlushFileBuffers")

	procOpenSCManagerW                                       = modAdvapi32.NewProc("OpenSCManagerW")
	procCreateServiceW                                       = modAdvapi32.NewProc("CreateServiceW")
	procOpenServiceW                                         = modAdvapi32.NewProc("OpenServiceW")
	procStartServiceW                                        = modAdvapi32.NewProc("StartServiceW")
	procControlService                                       = modAdvapi32.NewProc("ControlService")
	procDeleteService                                        = modAdvapi32.NewProc("DeleteService")
	procQueryServiceStatus                                   = modAdvapi32.NewProc("QueryServiceStatus")
	procCloseServiceHandle                                   = modAdvapi32.NewProc("CloseServiceHandle")
	procStartServiceCtrlDispatcherW                          = modAdvapi32.NewProc("StartServiceCtrlDispatcherW")
	procRegisterServiceCtrlHandlerExW                        = modAdvapi32.NewProc("RegisterServiceCtrlHandlerExW")
	procSetServiceStatus                                     = modAdvapi32.NewProc("SetServiceStatus")
	procConvertStringSecurityDescriptorToSecurityDescriptorW = modAdvapi32.NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
	procShellExecuteExW                                      = modShell32.NewProc("ShellExecuteExW")
)

const (
	// Access rights.
	tokenAllAccess                             = 0x000F01FF
	tokenDuplicate                             = 0x0002
	tokenQuery                                 = 0x0008
	tokenAssignPrimary                         = 0x0001
	disableMaxPrivilege                        = 0x0001
	luaToken                                   = 0x0004
	writeRestricted                            = 0x0008
	tokenUserInfo                              = 1
	tokenGroupsInfo                            = 2
	duplicateSameAccess                        = 0x00000002
	processQueryLimitedInfo                    = 0x1000
	maximumAllowed                             = 0x02000000
	securityImpersonation                      = 2
	tokenPrimary                               = 1
	seGroupEnabled                             = 0x00000004
	startfUseStdHandles                        = 0x00000100
	startfUsShowWindow                         = 0x00000001
	createSuspended                            = 0x00000004
	createUnicodeEnvironment                   = 0x00000400
	createNoWindow                             = 0x08000000
	extendedStartupInfoPresent                 = 0x00080000
	procThreadAttrSecurityCapabilities         = 0x00020009
	procThreadAttrAllApplicationPackagesPolicy = 0x0002000F
	procThreadAttrHandleList                   = 0x00020002
	jobObjectExtendedLimitInfo                 = 9
	jobObjectLimitActiveProcess                = 0x00000008
	jobObjectLimitProcessMemory                = 0x00000100
	jobObjectLimitJobMemory                    = 0x00000200
	jobObjectLimitKillOnJobClose               = 0x00002000
	waitObject0                                = 0
	waitInfinite                               = 0xFFFFFFFF
	errorAlreadyExists                         = 183
	errorPipeConnected                         = 535
	errorInsufficientBuffer                    = 122
	errorNoMoreItems                           = 259
	stillActive                                = 259
	tokenIsAppContainer                        = 29
	pipeAccessDuplex                           = 0x00000003
	pipeRejectRemoteClients                    = 0x00000008
	pipeUnlimitedInstances                     = 255
	genericAll                                 = 0x10000000
	scManagerConnect                           = 0x0001
	scManagerCreateService                     = 0x0002
	serviceAllAccess                           = 0x000F01FF
	serviceWin32OwnProcess                     = 0x00000010
	serviceAutoStart                           = 0x00000002
	seFileObject                               = 1
	daclSecurityInformation                    = 0x00000004
	grantAccess                                = 1
	revokeAccess                               = 4
	trusteeIsSid                               = 0
	trusteeIsUnknown                           = 0
	objectInheritAce                           = 0x00000001
	containerInheritAce                        = 0x00000002
	fileModifyAccessMask                       = 0x001301BF
	serviceErrorNormal                         = 0x00000001
	serviceControlStop                         = 0x00000001
	serviceControlInterrogate                  = 0x00000004
	serviceControlShutdown                     = 0x00000005
	serviceStopped                             = 0x00000001
	serviceStartPending                        = 0x00000002
	serviceStopPending                         = 0x00000003
	serviceRunning                             = 0x00000004
	serviceAcceptStop                          = 0x00000001
	serviceAcceptShutdown                      = 0x00000004
	seeMaskNoCloseProcess                      = 0x00000040
	seeMaskNoAsync                             = 0x00000100
	swHide                                     = 0
)

type sidAndAttributes struct {
	Sid        uintptr
	Attributes uint32
	_          uint32
}

type securityCapabilities struct {
	AppContainerSid uintptr
	Capabilities    uintptr
	CapabilityCount uint32
	Reserved        uint32
}

type startupInfoW struct {
	Cb            uint32
	Reserved      *uint16
	Desktop       *uint16
	Title         *uint16
	X             uint32
	Y             uint32
	XSize         uint32
	YSize         uint32
	XCountChars   uint32
	YCountChars   uint32
	FillAttribute uint32
	Flags         uint32
	ShowWindow    uint16
	CbReserved2   uint16
	Reserved2     *byte
	StdInput      uintptr
	StdOutput     uintptr
	StdError      uintptr
}

type startupInfoExW struct {
	StartupInfo   startupInfoW
	AttributeList uintptr
}

type processInformation struct {
	Process   uintptr
	Thread    uintptr
	ProcessId uint32
	ThreadId  uint32
}

type jobObjectBasicLimitInformation struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	_                       uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	_                       uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type ioCounters struct {
	ReadOperationCount  uint64
	WriteOperationCount uint64
	OtherOperationCount uint64
	ReadTransferCount   uint64
	WriteTransferCount  uint64
	OtherTransferCount  uint64
}

type jobObjectExtendedLimitInformation struct {
	BasicLimitInformation jobObjectBasicLimitInformation
	IoInfo                ioCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

type serviceStatus struct {
	ServiceType             uint32
	CurrentState            uint32
	ControlsAccepted        uint32
	Win32ExitCode           uint32
	ServiceSpecificExitCode uint32
	CheckPoint              uint32
	WaitHint                uint32
}

type serviceTableEntry struct {
	ServiceName *uint16
	ServiceProc uintptr
}

type shellExecuteInfoW struct {
	CbSize       uint32
	FMask        uint32
	Hwnd         uintptr
	LpVerb       *uint16
	LpFile       *uint16
	LpParameters *uint16
	LpDirectory  *uint16
	NShow        int32
	_            uint32
	HInstApp     uintptr
	LpIDList     uintptr
	LpClass      *uint16
	HkeyClass    uintptr
	DwHotKey     uint32
	_            uint32
	HIcon        uintptr
	HProcess     uintptr
}

type securityAttributes struct {
	Length             uint32
	SecurityDescriptor uintptr
	InheritHandle      uint32
}

type trusteeW struct {
	MultipleTrustee          uintptr
	MultipleTrusteeOperation uint32
	TrusteeForm              uint32
	TrusteeType              uint32
	_                        uint32
	Name                     uintptr
}

type explicitAccessW struct {
	AccessPermissions uint32
	AccessMode        uint32
	Inheritance       uint32
	Trustee           trusteeW
}

func hresultError(code uintptr) error {
	if int32(uint32(code)) >= 0 {
		return nil
	}
	return fmt.Errorf("HRESULT 0x%08X", uint32(code))
}

func lastErr(prefix string) error {
	err := syscall.GetLastError()
	if err == nil || err == syscall.Errno(0) {
		return fmt.Errorf("%s failed", prefix)
	}
	return fmt.Errorf("%s: %v", prefix, err)
}

func utf16Ptr(s string) *uint16 {
	p, err := syscall.UTF16PtrFromString(s)
	if err != nil {
		return nil
	}
	return p
}

func sidToString(sid uintptr) (string, error) {
	var out *uint16
	r, _, _ := procConvertSidToStringSidW.Call(sid, uintptr(unsafe.Pointer(&out)))
	if r == 0 {
		return "", lastErr("ConvertSidToStringSidW")
	}
	defer procLocalFree.Call(uintptr(unsafe.Pointer(out)))
	return syscall.UTF16ToString((*[1 << 16]uint16)(unsafe.Pointer(out))[:]), nil
}

func stringToSid(s string) (uintptr, error) {
	p := utf16Ptr(s)
	if p == nil {
		return 0, fmt.Errorf("invalid SID string")
	}
	var sid uintptr
	r, _, _ := procConvertStringSidToSidW.Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&sid)))
	if r == 0 {
		return 0, lastErr("ConvertStringSidToSidW")
	}
	return sid, nil
}
