//go:build windows

package setup

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"

	"github.com/RonaldoXpointSolucoes/AppRemoto/services/agent/internal/rustdesk"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const (
	wtsActiveState              = 0
	processWow64Information     = 26
	tokenElevationTypeClass     = 18
	tokenLinkedTokenClass       = 19
	tokenElevationTypeLimited   = 3
	eventObjectShow             = 0x8002
	eventSystemForeground       = 0x0003
	wineventOutOfContext        = 0x0000
	gwlExStyle                  = -20
	wsExToolWindow              = 0x00000080
	wsExAppWindow               = 0x00040000
	wsExNoActivate              = 0x08000000
	swHide                      = 0
	swpNoSize                   = 0x0001
	swpNoZOrder                 = 0x0004
	swpNoActivate               = 0x0010
	swpHideWindow               = 0x0080
	swpNoSendChanging           = 0x0400
	wmTimer                     = 0x0113
	wmQuit                      = 0x0012
	cmSuppressorMutexName       = "Local\\XPointRustDeskCMSuppressorV1"
	processQueryLimitedInfo     = 0x1000
	processVMRead               = 0x0010
	peb64ProcessParamsOffset    = 0x20
	peb32ProcessParamsOffset    = 0x10
	rtlParams64CommandLineOff   = 0x70
	rtlParams32CommandLineOff   = 0x40
	cmSuppressorSweepTimerID    = 1
	cmSuppressorSweepIntervalMs = 150
)

var (
	modKernel32Suppressor = windows.NewLazySystemDLL("kernel32.dll")
	modUser32Suppressor   = windows.NewLazySystemDLL("user32.dll")
	modWtsapi32           = windows.NewLazySystemDLL("wtsapi32.dll")
	modUserenv            = windows.NewLazySystemDLL("userenv.dll")
	modNtdll              = windows.NewLazySystemDLL("ntdll.dll")

	procWTSGetActiveConsoleSessionId = modKernel32Suppressor.NewProc("WTSGetActiveConsoleSessionId")
	procQueryFullProcessImageNameW   = modKernel32Suppressor.NewProc("QueryFullProcessImageNameW")
	procOpenProcess                  = modKernel32Suppressor.NewProc("OpenProcess")
	procReadProcessMemory            = modKernel32Suppressor.NewProc("ReadProcessMemory")
	procIsWow64Process               = modKernel32Suppressor.NewProc("IsWow64Process")

	procWTSEnumerateSessionsW = modWtsapi32.NewProc("WTSEnumerateSessionsW")
	procWTSFreeMemory         = modWtsapi32.NewProc("WTSFreeMemory")
	procWTSQueryUserToken     = modWtsapi32.NewProc("WTSQueryUserToken")

	procCreateEnvironmentBlock  = modUserenv.NewProc("CreateEnvironmentBlock")
	procDestroyEnvironmentBlock = modUserenv.NewProc("DestroyEnvironmentBlock")

	procNtQueryInformationProcess      = modNtdll.NewProc("NtQueryInformationProcess")
	procNtWow64QueryInformationProc64  = modNtdll.NewProc("NtWow64QueryInformationProcess64")
	procNtWow64ReadVirtualMemory64     = modNtdll.NewProc("NtWow64ReadVirtualMemory64")

	procEnumWindows              = modUser32Suppressor.NewProc("EnumWindows")
	procIsWindowVisible          = modUser32Suppressor.NewProc("IsWindowVisible")
	procGetWindowThreadProcessId = modUser32Suppressor.NewProc("GetWindowThreadProcessId")
	procGetWindowLongW           = modUser32Suppressor.NewProc("GetWindowLongW")
	procSetWindowLongW           = modUser32Suppressor.NewProc("SetWindowLongW")
	procSetWindowPos             = modUser32Suppressor.NewProc("SetWindowPos")
	procShowWindowAsync          = modUser32Suppressor.NewProc("ShowWindowAsync")
	procSetWinEventHook          = modUser32Suppressor.NewProc("SetWinEventHook")
	procUnhookWinEvent           = modUser32Suppressor.NewProc("UnhookWinEvent")
	procSetTimer                 = modUser32Suppressor.NewProc("SetTimer")
	procKillTimer                = modUser32Suppressor.NewProc("KillTimer")
	procGetMessageW              = modUser32Suppressor.NewProc("GetMessageW")
	procTranslateMessage         = modUser32Suppressor.NewProc("TranslateMessage")
	procDispatchMessageW         = modUser32Suppressor.NewProc("DispatchMessageW")
	procPostQuitMessage          = modUser32Suppressor.NewProc("PostQuitMessage")
)

type wtsSessionInfo struct {
	SessionID uint32
	WinName   *uint16
	State     uint32
}

type winMsg struct {
	Hwnd    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      struct{ X, Y int32 }
}

type processBasicInfoNative struct {
	Reserved1       uintptr
	PebBaseAddress  uintptr
	Reserved2       [2]uintptr
	UniqueProcessID uintptr
	Reserved3       uintptr
}

type processBasicInfo64 struct {
	Reserved1       uint64
	PebBaseAddress  uint64
	Reserved2       [2]uint64
	UniqueProcessID uint64
	Reserved3       uint64
}

var rustDeskUninstallSubkeys = []string{
	`SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\RustDesk`,
	`SOFTWARE\Wow6432Node\Microsoft\Windows\CurrentVersion\Uninstall\RustDesk`,
	`SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\{54E86BC2-6C85-41F3-A9EB-1A94AC9B1F93}_is1`,
	`SOFTWARE\Wow6432Node\Microsoft\Windows\CurrentVersion\Uninstall\{54E86BC2-6C85-41F3-A9EB-1A94AC9B1F93}_is1`,
}

// ensureRustDeskShareRDPRegistry forces share_rdp="true" on installed RustDesk
// registry entries so concurrent/RDP sessions are never blocked from attaching.
func ensureRustDeskShareRDPRegistry() {
	for _, subkey := range rustDeskUninstallSubkeys {
		k, err := registry.OpenKey(registry.LOCAL_MACHINE, subkey, registry.QUERY_VALUE|registry.SET_VALUE|registry.WOW64_64KEY)
		if err != nil {
			continue
		}
		installLoc, _, _ := k.GetStringValue("InstallLocation")
		cur, _, getErr := k.GetStringValue("share_rdp")
		if (installLoc != "" || getErr == nil) && !strings.EqualFold(strings.TrimSpace(cur), "true") {
			_ = k.SetStringValue("share_rdp", "true")
		}
		_ = k.Close()
	}
}

// reconcileRustDeskPolicy reads each enforced RustDesk option first and writes
// only drifted values, avoiding unnecessary rendezvous restarts during sessions.
func reconcileRustDeskPolicy(ctx context.Context, rustDeskPath string, runner rustdesk.CommandRunner) {
	if rustDeskPath == "" || runner == nil {
		return
	}
	for _, v := range configuredOptions {
		if ctx.Err() != nil {
			return
		}
		key, expected := v[0], v[1]
		readCtx, cancelRead := context.WithTimeout(ctx, 10*time.Second)
		res, err := runner.Run(readCtx, rustDeskPath, "--option", key)
		cancelRead()
		actual := strings.TrimSpace(string(res.Stdout))
		clear(res.Stdout)
		clear(res.Stderr)
		if err != nil || res.ExitCode != 0 || actual == expected {
			continue
		}
		writeCtx, cancelWrite := context.WithTimeout(ctx, 10*time.Second)
		wr, _ := runner.Run(writeCtx, rustDeskPath, "--option", key, expected)
		cancelWrite()
		clear(wr.Stdout)
		clear(wr.Stderr)
	}
}

// ensureRustDeskServiceAliveWith checks and heals the RustDesk Windows service
// state, returning true when the service had to be restarted.
func ensureRustDeskServiceAliveWith(
	ctx context.Context,
	queryState func() (svc.State, error),
	startService func() error,
	waitRunning func(context.Context) error,
) bool {
	state, err := queryState()
	if err != nil {
		return false
	}
	if state == svc.Running || state == svc.StartPending {
		return false
	}
	if state != svc.Stopped {
		return false
	}
	if err := startService(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_ALREADY_RUNNING) {
		return false
	}
	waitCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	_ = waitRunning(waitCtx)
	return true
}

func ensureRustDeskServiceAlive(ctx context.Context, rustDeskPath string) bool {
	m, err := mgr.Connect()
	if err != nil {
		return false
	}
	defer m.Disconnect()
	s, err := m.OpenService("RustDesk")
	if err != nil {
		if rustDeskPath != "" && errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			_ = ensureRustDeskServiceInstalled(ctx, rustDeskPath)
			return true
		}
		return false
	}
	defer s.Close()
	if rustDeskPath != "" {
		_ = normalizeRustDeskServiceConfig(s, rustDeskPath)
	}
	return ensureRustDeskServiceAliveWith(
		ctx,
		func() (svc.State, error) {
			st, qErr := s.Query()
			if qErr != nil {
				return 0, qErr
			}
			return st.State, nil
		},
		func() error { return s.Start() },
		func(waitCtx context.Context) error { return waitForServiceRunning(waitCtx, s.Query) },
	)
}

// startRuntimeHardeningLoop keeps the per-session CM suppressor alive and repairs
// drifted RustDesk policy/registry settings without disturbing healthy connections.
func startRuntimeHardeningLoop(ctx context.Context, rustDeskPath, agentExe string) {
	if agentExe == "" {
		if p, err := os.Executable(); err == nil {
			agentExe = p
		}
	}
	runner := rustdesk.NewExecRunner(4096)
	workers := make(map[uint32]windows.Handle)
	parentPID := uint32(os.Getpid())

	cleanupWorkers := func() {
		for sid, h := range workers {
			if h != 0 {
				_ = windows.TerminateProcess(h, 0)
				_ = windows.CloseHandle(h)
			}
			delete(workers, sid)
		}
	}

	reapDead := func() {
		for sid, h := range workers {
			if h == 0 {
				delete(workers, sid)
				continue
			}
			if st, _ := windows.WaitForSingleObject(h, 0); st == windows.WAIT_OBJECT_0 {
				_ = windows.CloseHandle(h)
				delete(workers, sid)
			}
		}
	}

	syncSessions := func() {
		reapDead()
		if agentExe == "" {
			return
		}
		for _, sid := range activeInteractiveSessionIDs() {
			if _, exists := workers[sid]; exists {
				continue
			}
			if h, err := spawnSuppressorInSession(sid, agentExe, parentPID); err == nil && h != 0 {
				workers[sid] = h
			}
		}
	}

	ensureRustDeskShareRDPRegistry()
	if ensureRustDeskServiceAlive(ctx, rustDeskPath) {
		reconcileRustDeskPolicy(ctx, rustDeskPath, runner)
	}
	syncSessions()

	sessionTicker := time.NewTicker(2 * time.Second)
	policyTicker := time.NewTicker(60 * time.Second)
	defer func() {
		sessionTicker.Stop()
		policyTicker.Stop()
		cleanupWorkers()
	}()

	for {
		select {
		case <-ctx.Done():
			return
		case <-sessionTicker.C:
			syncSessions()
		case <-policyTicker.C:
			ensureRustDeskShareRDPRegistry()
			_ = ensureRustDeskServiceAlive(ctx, rustDeskPath)
			reconcileRustDeskPolicy(ctx, rustDeskPath, runner)
		}
	}
}

func activeInteractiveSessionIDs() []uint32 {
	seen := make(map[uint32]struct{})
	var ids []uint32

	if procWTSEnumerateSessionsW.Find() == nil {
		var ptr unsafe.Pointer
		var count uint32
		r1, _, _ := procWTSEnumerateSessionsW.Call(0, 0, 1, uintptr(unsafe.Pointer(&ptr)), uintptr(unsafe.Pointer(&count)))
		if r1 != 0 && ptr != nil {
			defer procWTSFreeMemory.Call(uintptr(ptr))
			entries := unsafe.Slice((*wtsSessionInfo)(ptr), count)
			for _, entry := range entries {
				if entry.State == wtsActiveState && entry.SessionID > 0 && entry.SessionID != 0xFFFFFFFF {
					if _, ok := seen[entry.SessionID]; !ok {
						seen[entry.SessionID] = struct{}{}
						ids = append(ids, entry.SessionID)
					}
				}
			}
		}
	}

	if procWTSGetActiveConsoleSessionId.Find() == nil {
		r1, _, _ := procWTSGetActiveConsoleSessionId.Call()
		sid := uint32(r1)
		if sid > 0 && sid != 0xFFFFFFFF {
			if _, ok := seen[sid]; !ok {
				ids = append(ids, sid)
			}
		}
	}
	return ids
}

func obtainInteractivePrimaryToken(sessionID uint32) (windows.Token, error) {
	var userTok windows.Token
	r1, _, callErr := procWTSQueryUserToken.Call(uintptr(sessionID), uintptr(unsafe.Pointer(&userTok)))
	if r1 == 0 {
		if callErr != nil && !errors.Is(callErr, windows.ERROR_SUCCESS) {
			return 0, callErr
		}
		return 0, syscall.EINVAL
	}
	defer userTok.Close()

	// Prefer the linked elevated token when UAC split-token is present so UIPI
	// never blocks hiding even an elevated RustDesk --cm window.
	var elevType uint32
	var retLen uint32
	if err := windows.GetTokenInformation(userTok, tokenElevationTypeClass, (*byte)(unsafe.Pointer(&elevType)), uint32(unsafe.Sizeof(elevType)), &retLen); err == nil && elevType == tokenElevationTypeLimited {
		var linkedTok windows.Token
		if err := windows.GetTokenInformation(userTok, tokenLinkedTokenClass, (*byte)(unsafe.Pointer(&linkedTok)), uint32(unsafe.Sizeof(linkedTok)), &retLen); err == nil && linkedTok != 0 {
			defer linkedTok.Close()
			var primary windows.Token
			if err := windows.DuplicateTokenEx(linkedTok, windows.TOKEN_ALL_ACCESS, nil, windows.SecurityImpersonation, windows.TokenPrimary, &primary); err == nil {
				return primary, nil
			}
		}
	}

	var primary windows.Token
	if err := windows.DuplicateTokenEx(userTok, windows.TOKEN_ALL_ACCESS, nil, windows.SecurityImpersonation, windows.TokenPrimary, &primary); err != nil {
		return 0, err
	}
	return primary, nil
}

func spawnSuppressorInSession(sessionID uint32, agentExe string, parentPID uint32) (windows.Handle, error) {
	token, err := obtainInteractivePrimaryToken(sessionID)
	if err != nil {
		return 0, err
	}
	defer token.Close()

	var envBlock *uint16
	creationFlags := uint32(windows.CREATE_NO_WINDOW)
	if procCreateEnvironmentBlock.Find() == nil {
		r1, _, _ := procCreateEnvironmentBlock.Call(uintptr(unsafe.Pointer(&envBlock)), uintptr(token), 0)
		if r1 != 0 && envBlock != nil {
			defer procDestroyEnvironmentBlock.Call(uintptr(unsafe.Pointer(envBlock)))
			creationFlags |= windows.CREATE_UNICODE_ENVIRONMENT
		} else {
			envBlock = nil
		}
	}

	cmdLine := windows.EscapeArg(agentExe) + " --cm-suppressor " + strconv.FormatUint(uint64(parentPID), 10)
	cmdPtr, err := windows.UTF16PtrFromString(cmdLine)
	if err != nil {
		return 0, err
	}
	exePtr, err := windows.UTF16PtrFromString(agentExe)
	if err != nil {
		return 0, err
	}
	dirPtr, err := windows.UTF16PtrFromString(filepath.Dir(agentExe))
	if err != nil {
		return 0, err
	}
	desktopPtr := ptr(`winsta0\default`)

	si := windows.StartupInfo{
		Cb:         uint32(unsafe.Sizeof(windows.StartupInfo{})),
		Desktop:    desktopPtr,
		Flags:      windows.STARTF_USESHOWWINDOW,
		ShowWindow: swHide,
	}
	var pi windows.ProcessInformation
	if err := windows.CreateProcessAsUser(token, exePtr, cmdPtr, nil, nil, false, creationFlags, envBlock, dirPtr, &si, &pi); err != nil {
		return 0, fmt.Errorf("CreateProcessAsUser session %d: %w", sessionID, err)
	}
	_ = windows.CloseHandle(pi.Thread)
	return pi.Process, nil
}

type cmProcessClassifier struct {
	mu    sync.Mutex
	cache map[uint32]cmCacheEntry
}

type cmCacheEntry struct {
	isCM      bool
	checkedAt time.Time
}

func (c *cmProcessClassifier) isCM(pid uint32) bool {
	if pid == 0 {
		return false
	}
	now := time.Now()
	c.mu.Lock()
	if entry, ok := c.cache[pid]; ok && now.Sub(entry.checkedAt) < 10*time.Second {
		c.mu.Unlock()
		return entry.isCM
	}
	if len(c.cache) > 512 {
		for k, v := range c.cache {
			if now.Sub(v.checkedAt) > 15*time.Second {
				delete(c.cache, k)
			}
		}
	}
	c.mu.Unlock()

	exePath, cmdLine, err := inspectProcessExeAndCmdLine(pid)
	isCM := err == nil && isRustDeskCMCommandLine(exePath, cmdLine)

	c.mu.Lock()
	c.cache[pid] = cmCacheEntry{isCM: isCM, checkedAt: now}
	c.mu.Unlock()
	return isCM
}

func inspectProcessExeAndCmdLine(pid uint32) (string, string, error) {
	hRaw, _, callErr := procOpenProcess.Call(uintptr(processQueryLimitedInfo|processVMRead), 0, uintptr(pid))
	if hRaw == 0 {
		if callErr != nil && !errors.Is(callErr, windows.ERROR_SUCCESS) {
			return "", "", callErr
		}
		return "", "", syscall.EACCES
	}
	h := windows.Handle(hRaw)
	defer windows.CloseHandle(h)

	exeBuf := make([]uint16, 1024)
	exeLen := uint32(len(exeBuf))
	r1, _, _ := procQueryFullProcessImageNameW.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&exeBuf[0])), uintptr(unsafe.Pointer(&exeLen)))
	if r1 == 0 || exeLen == 0 {
		return "", "", syscall.EINVAL
	}
	exePath := syscall.UTF16ToString(exeBuf[:exeLen])
	if !strings.EqualFold(filepath.Base(exePath), "rustdesk.exe") {
		return exePath, "", nil
	}
	cmdLine, err := readProcessCommandLine(h)
	if err != nil {
		return "", "", err
	}
	return exePath, cmdLine, nil
}

func isHandleWow64(h windows.Handle) bool {
	if procIsWow64Process.Find() != nil {
		return false
	}
	var wow int32
	r1, _, _ := procIsWow64Process.Call(uintptr(h), uintptr(unsafe.Pointer(&wow)))
	return r1 != 0 && wow != 0
}

func readProcessCommandLine(h windows.Handle) (string, error) {
	native64 := unsafe.Sizeof(uintptr(0)) == 8
	targetIsWow64 := isHandleWow64(h)

	if native64 {
		if targetIsWow64 {
			var peb32 uintptr
			var retLen uint32
			st, _, _ := procNtQueryInformationProcess.Call(uintptr(h), processWow64Information, uintptr(unsafe.Pointer(&peb32)), unsafe.Sizeof(peb32), uintptr(unsafe.Pointer(&retLen)))
			if st == 0 && peb32 != 0 {
				var params32 uint32
				if readProcessMemoryNative(h, peb32+peb32ProcessParamsOffset, (*byte)(unsafe.Pointer(&params32)), 4) && params32 != 0 {
					return readUnicodeString32(h, uintptr(params32)+rtlParams32CommandLineOff)
				}
			}
		}
		var pbi processBasicInfoNative
		var retLen uint32
		st, _, _ := procNtQueryInformationProcess.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&pbi)), unsafe.Sizeof(pbi), uintptr(unsafe.Pointer(&retLen)))
		if st != 0 || pbi.PebBaseAddress == 0 {
			return "", fmt.Errorf("NtQueryInformationProcess status=0x%x", st)
		}
		var params64 uint64
		if !readProcessMemoryNative(h, pbi.PebBaseAddress+peb64ProcessParamsOffset, (*byte)(unsafe.Pointer(&params64)), 8) || params64 == 0 {
			return "", errors.New("read params64 failed")
		}
		return readUnicodeString64Native(h, uintptr(params64)+rtlParams64CommandLineOff)
	}

	// 32-bit process inspecting either 32-bit or 64-bit target (Windows 7 x86 or WOW64).
	selfWow64 := isHandleWow64(windows.CurrentProcess())
	if selfWow64 && !targetIsWow64 && procNtWow64QueryInformationProc64.Find() == nil && procNtWow64ReadVirtualMemory64.Find() == nil {
		var pbi64 processBasicInfo64
		var retLen uint32
		st, _, _ := procNtWow64QueryInformationProc64.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&pbi64)), unsafe.Sizeof(pbi64), uintptr(unsafe.Pointer(&retLen)))
		if st != 0 || pbi64.PebBaseAddress == 0 {
			return "", fmt.Errorf("NtWow64QueryInformationProcess64 status=0x%x", st)
		}
		var params64 uint64
		if !readProcessMemoryWow64(h, pbi64.PebBaseAddress+peb64ProcessParamsOffset, unsafe.Pointer(&params64), 8) || params64 == 0 {
			return "", errors.New("read wow64 params64 failed")
		}
		return readUnicodeStringWow64(h, params64+rtlParams64CommandLineOff)
	}

	var pbi processBasicInfoNative
	var retLen uint32
	st, _, _ := procNtQueryInformationProcess.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&pbi)), unsafe.Sizeof(pbi), uintptr(unsafe.Pointer(&retLen)))
	if st != 0 || pbi.PebBaseAddress == 0 {
		return "", fmt.Errorf("NtQueryInformationProcess status=0x%x", st)
	}
	var params32 uint32
	if !readProcessMemoryNative(h, pbi.PebBaseAddress+peb32ProcessParamsOffset, (*byte)(unsafe.Pointer(&params32)), 4) || params32 == 0 {
		return "", errors.New("read params32 failed")
	}
	return readUnicodeString32(h, uintptr(params32)+rtlParams32CommandLineOff)
}

func readProcessMemoryNative(h windows.Handle, addr uintptr, out *byte, size uintptr) bool {
	var read uintptr
	r1, _, _ := procReadProcessMemory.Call(uintptr(h), addr, uintptr(unsafe.Pointer(out)), size, uintptr(unsafe.Pointer(&read)))
	return r1 != 0 && read == size
}

func readProcessMemoryWow64(h windows.Handle, addr uint64, out unsafe.Pointer, size uint64) bool {
	var read uint64
	// On 32-bit x86 stdcall, uint64 arguments consume two 32-bit stack slots (low, high).
	st, _, _ := procNtWow64ReadVirtualMemory64.Call(
		uintptr(h),
		uintptr(uint32(addr)),
		uintptr(uint32(addr>>32)),
		uintptr(out),
		uintptr(uint32(size)),
		uintptr(uint32(size>>32)),
		uintptr(unsafe.Pointer(&read)),
	)
	return st == 0 && read == size
}

func decodeUTF16Bytes(raw []byte) string {
	n := len(raw) / 2
	u := make([]uint16, n)
	for i := 0; i < n; i++ {
		u[i] = binary.LittleEndian.Uint16(raw[i*2:])
	}
	return string(utf16.Decode(u))
}

func readUnicodeString32(h windows.Handle, addr uintptr) (string, error) {
	var header [8]byte
	if !readProcessMemoryNative(h, addr, &header[0], 8) {
		return "", errors.New("read UNICODE_STRING32 header failed")
	}
	length := binary.LittleEndian.Uint16(header[0:2])
	bufPtr := binary.LittleEndian.Uint32(header[4:8])
	if length == 0 || length > 32768 || bufPtr == 0 {
		return "", errors.New("empty command line")
	}
	raw := make([]byte, length)
	if !readProcessMemoryNative(h, uintptr(bufPtr), &raw[0], uintptr(length)) {
		return "", errors.New("read command line bytes failed")
	}
	return decodeUTF16Bytes(raw), nil
}

func readUnicodeString64Native(h windows.Handle, addr uintptr) (string, error) {
	var header [16]byte
	if !readProcessMemoryNative(h, addr, &header[0], 16) {
		return "", errors.New("read UNICODE_STRING64 header failed")
	}
	length := binary.LittleEndian.Uint16(header[0:2])
	bufPtr := binary.LittleEndian.Uint64(header[8:16])
	if length == 0 || length > 32768 || bufPtr == 0 {
		return "", errors.New("empty command line")
	}
	raw := make([]byte, length)
	if !readProcessMemoryNative(h, uintptr(bufPtr), &raw[0], uintptr(length)) {
		return "", errors.New("read command line bytes failed")
	}
	return decodeUTF16Bytes(raw), nil
}

func readUnicodeStringWow64(h windows.Handle, addr uint64) (string, error) {
	var header [16]byte
	if !readProcessMemoryWow64(h, addr, unsafe.Pointer(&header[0]), 16) {
		return "", errors.New("read wow64 UNICODE_STRING64 header failed")
	}
	length := binary.LittleEndian.Uint16(header[0:2])
	bufPtr := binary.LittleEndian.Uint64(header[8:16])
	if length == 0 || length > 32768 || bufPtr == 0 {
		return "", errors.New("empty command line")
	}
	raw := make([]byte, length)
	if !readProcessMemoryWow64(h, bufPtr, unsafe.Pointer(&raw[0]), uint64(length)) {
		return "", errors.New("read wow64 command line bytes failed")
	}
	return decodeUTF16Bytes(raw), nil
}

var (
	enumCMWindowsOnce   sync.Once
	enumCMWindowsCB     uintptr
	activeCMClassifier  atomic.Pointer[cmProcessClassifier]
)

func hideCMWindow(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	idxVar := int(gwlExStyle)
	idx := uintptr(idxVar)
	exStyle, _, _ := procGetWindowLongW.Call(hwnd, idx)
	newStyle := (uint32(exStyle) &^ wsExAppWindow) | wsExToolWindow | wsExNoActivate
	if newStyle != uint32(exStyle) {
		procSetWindowLongW.Call(hwnd, idx, uintptr(newStyle))
	}
	offscreenVar := int(-32000)
	offscreen := uintptr(offscreenVar)
	procSetWindowPos.Call(
		hwnd,
		0,
		offscreen,
		offscreen,
		0,
		0,
		swpHideWindow|swpNoActivate|swpNoZOrder|swpNoSize|swpNoSendChanging,
	)
	procShowWindowAsync.Call(hwnd, swHide)
}

func sweepVisibleCMWindows(classifier *cmProcessClassifier) {
	activeCMClassifier.Store(classifier)
	enumCMWindowsOnce.Do(func() {
		enumCMWindowsCB = syscall.NewCallback(func(hwnd, _ uintptr) uintptr {
			vis, _, _ := procIsWindowVisible.Call(hwnd)
			if vis == 0 {
				return 1
			}
			cls := activeCMClassifier.Load()
			if cls == nil {
				return 1
			}
			var pid uint32
			procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
			if cls.isCM(pid) {
				hideCMWindow(hwnd)
			}
			return 1
		})
	})
	procEnumWindows.Call(enumCMWindowsCB, 0)
}

// RunCMSuppressor runs in an active desktop session, hiding RustDesk Connection
// Manager popup windows immediately while keeping the _cm IPC process alive.
func RunCMSuppressor(parentPID uint32) error {
	mutex, err := windows.CreateMutex(nil, false, ptr(cmSuppressorMutexName))
	if err != nil {
		if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
			if mutex != 0 {
				_ = windows.CloseHandle(mutex)
			}
			return nil
		}
		return err
	}
	defer windows.CloseHandle(mutex)

	var parentHandle windows.Handle
	if parentPID != 0 {
		if h, openErr := windows.OpenProcess(windows.SYNCHRONIZE, false, parentPID); openErr == nil {
			parentHandle = h
			defer windows.CloseHandle(parentHandle)
		}
	}

	classifier := &cmProcessClassifier{cache: make(map[uint32]cmCacheEntry)}
	sweepVisibleCMWindows(classifier)

	winEventCb := syscall.NewCallback(func(_ uintptr, _ uint32, hwnd uintptr, idObject, idChild int32, _ uint32, _ uint32) uintptr {
		if hwnd == 0 || idObject != 0 || idChild != 0 {
			return 0
		}
		vis, _, _ := procIsWindowVisible.Call(hwnd)
		if vis == 0 {
			return 0
		}
		var pid uint32
		procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		if classifier.isCM(pid) {
			hideCMWindow(hwnd)
		}
		return 0
	})

	hookShow, _, _ := procSetWinEventHook.Call(eventObjectShow, eventObjectShow, 0, winEventCb, 0, 0, wineventOutOfContext)
	if hookShow != 0 {
		defer procUnhookWinEvent.Call(hookShow)
	}
	hookFg, _, _ := procSetWinEventHook.Call(eventSystemForeground, eventSystemForeground, 0, winEventCb, 0, 0, wineventOutOfContext)
	if hookFg != 0 {
		defer procUnhookWinEvent.Call(hookFg)
	}

	timerID, _, _ := procSetTimer.Call(0, 0, cmSuppressorSweepIntervalMs, 0)
	if timerID != 0 {
		defer procKillTimer.Call(0, timerID)
	}

	var msg winMsg
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		if msg.Message == wmTimer {
			if parentHandle != 0 {
				if st, _ := windows.WaitForSingleObject(parentHandle, 0); st == windows.WAIT_OBJECT_0 {
					procPostQuitMessage.Call(0)
					continue
				}
			}
			sweepVisibleCMWindows(classifier)
			continue
		}
		if msg.Message == wmQuit {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
	return nil
}
