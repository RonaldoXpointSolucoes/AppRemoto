//go:build windows

package setup

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/RonaldoXpointSolucoes/AppRemoto/services/agent/internal/rustdesk"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const ServiceName = "XPointRemoteAgent"

var errUnattended = errors.New("RustDesk unattended policy could not be confirmed")

type receipt struct {
	EnrollmentID        string `json:"enrollmentId"`
	OrganizationID      string `json:"organizationId"`
	DeviceDisplayName   string `json:"deviceDisplayName"`
	GenericInstallation bool   `json:"genericInstallation,omitempty"`
}

func sameInstall(a receipt, p Provisioning) bool {
	return a.EnrollmentID == p.EnrollmentID && a.OrganizationID == p.OrganizationID && a.DeviceDisplayName == p.DeviceDisplayName
}
func lockError(err error) string {
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return "BUSY"
	}
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return "LOCK_ACCESS"
	}
	return "LOCK"
}
func acquireSetupLock(name string, sa *windows.SecurityAttributes) (windows.Handle, string, error) {
	// Lifetime of the handle is the lock. No thread-affine mutex ownership in Go.
	h, e := windows.CreateMutex(sa, false, ptr(name))
	if e != nil {
		if h != 0 {
			windows.CloseHandle(h)
		}
		return 0, lockError(e), e
	}
	return h, "", nil
}
func recoveryDecision(r receipt, p Provisioning, pending, credentials bool) string {
	if r.OrganizationID != p.OrganizationID {
		return "EXISTING_INSTALLATION"
	}
	if credentials && pending {
		return "RESUME"
	}
	if credentials || pending {
		return "RECONCILIATION"
	}
	return "REPLACE_UNUSED"
}
func stopManagedService(ctx context.Context, s *mgr.Service) error {
	q, e := s.Query()
	if e != nil {
		return e
	}
	if q.State == svc.Stopped {
		return nil
	}
	if q.State != svc.StopPending {
		if _, e = s.Control(svc.Stop); e != nil {
			return e
		}
	}
	check, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	for {
		q, e = s.Query()
		if e != nil {
			return e
		}
		if q.State == svc.Stopped {
			return nil
		}
		select {
		case <-check.Done():
			return check.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
}
func replacePrivate(path string, data []byte, readable ...bool) error {
	tmp := path + fmt.Sprintf(".%d.next", time.Now().UnixNano())
	if e := writeNew(tmp, data, readable...); e != nil {
		return e
	}
	defer os.Remove(tmp)
	return moveFileReplace(tmp, path)
}
func clearAgentEnrollmentArtifacts(ps Paths) {
	_ = os.Remove(filepath.Join(ps.Agent, "enrollment-pending.json"))
	_ = os.Remove(filepath.Join(ps.Agent, "enrollment-credentials.json"))
	_ = os.Remove(filepath.Join(ps.Agent, "rustdesk-configured.json"))
	_ = os.Remove(filepath.Join(ps.Agent, "generic-password.json"))
	_ = os.Remove(filepath.Join(ps.Data, "setup-status.json"))
	_ = os.Remove(filepath.Join(ps.Data, "online.json"))
}
func applySystemBestPractices(ctx context.Context, rustDeskPath, agentPath string, r *Report) {
	r.Record(3, "SYSTEM_BEST_PRACTICES", "START", nil)
	runHidden := func(name string, args ...string) {
		c, cancel := context.WithTimeout(ctx, 6*time.Second)
		defer cancel()
		cmd := exec.CommandContext(c, name, args...)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		_ = cmd.Run()
	}
	if rustDeskPath != "" {
		runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=XPoint RustDesk Remote")
		runHidden("netsh", "advfirewall", "firewall", "add", "rule", "name=XPoint RustDesk Remote", "dir=in", "action=allow", "program="+rustDeskPath, "enable=yes", "profile=any")
		runHidden("netsh", "advfirewall", "firewall", "add", "rule", "name=XPoint RustDesk Remote", "dir=out", "action=allow", "program="+rustDeskPath, "enable=yes", "profile=any")
	}
	if agentPath != "" {
		runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=XPoint Remote Agent")
		runHidden("netsh", "advfirewall", "firewall", "add", "rule", "name=XPoint Remote Agent", "dir=out", "action=allow", "program="+agentPath, "enable=yes", "profile=any")
	}
	runHidden("powercfg", "/change", "standby-timeout-ac", "0")
	runHidden("powercfg", "/change", "hibernate-timeout-ac", "0")
	ensureRustDeskShareRDPRegistry()
	r.Record(3, "SYSTEM_BEST_PRACTICES", "OK", nil)
}
func Install(ctx context.Context, r *Report) (code string) {
	return InstallWithInput(ctx, r, nil)
}
func InstallWithInput(ctx context.Context, r *Report, input *InstallationInput) (code string) {
	step, operation := 1, "PACKAGE"
	fail := func(c string, e error) string { r.Record(step, operation, "ERROR", e); return c }
	start := func(s int, op string) { step, operation = s, op; r.Record(s, op, "START", nil) }
	start(1, "PACKAGE")
	exe, e := os.Executable()
	if e != nil {
		return fail("PACKAGE", e)
	}
	f, e := os.Open(exe)
	if e != nil {
		return fail("PACKAGE", e)
	}
	defer f.Close()
	st, e := f.Stat()
	if e != nil {
		return fail("PACKAGE", e)
	}
	pkg, e := ReadPackage(f, st.Size(), time.Now())
	if e != nil {
		return fail("PACKAGE", e)
	}
	p := pkg.Provisioning
	base := pkg.Bundle.RuntimeSize
	defer func() { p.EnrollmentToken = ""; pkg.Provisioning.EnrollmentToken = ""; pkg.Generic.InstallerToken = "" }()
	if ctx.Err() != nil {
		return fail("CANCELLED", ctx.Err())
	}
	start(1, "INSTALL_LOCK")
	sa, e := securityAttributes()
	if e != nil {
		return fail("LOCK", e)
	}
	lock, c, e := acquireSetupLock("Global\\XPointRemoteAgentSetup", sa)
	if e != nil {
		return fail(c, e)
	}
	defer windows.CloseHandle(lock)
	ps, e := paths()
	if e != nil {
		return fail("PATH", e)
	}
	if pkg.Bundle.Size > 0 {
		start(1, "BUNDLE_INTEGRITY")
		if e = VerifyBundle(f, pkg.Bundle); e != nil {
			return fail("BUNDLE_INTEGRITY", e)
		}
		r.Record(1, "BUNDLE_INTEGRITY", "OK", nil)
	}
	if pkg.Generic.SchemaVersion == 2 {
		if input == nil || !input.Valid() {
			return fail("PREPARATION_INPUT", ErrOverlay)
		}
		start(1, "PREPARE_INSTALLATION")
		p, e = prepareGeneric(ctx, pkg.Generic, *input, ps, r)
		if e != nil {
			return fail(preparationFailure(e), e)
		}
	}
	r.Record(1, "PACKAGE", "OK", nil)
	start(2, "RUSTDESK_DETECT")
	ps.RustDesk, e = ensureRustDesk(ctx, f, pkg.Bundle, ps, r)
	if e != nil {
		var pe *preparationError
		if errors.As(e, &pe) {
			return fail(pe.Code, e)
		}
		return fail("RUSTDESK_INSTALL", e)
	}
	if e = confirmRustDeskServiceReported(ctx, ps.RustDesk, r); e != nil {
		return fail("RUSTDESK_SERVICE", e)
	}
	r.Record(2, "RUSTDESK_READY", "OK", nil)
	start(3, "PROTECTED_DIRECTORIES")
	bh, e := secureDir(ps.Binary, true)
	if e != nil {
		return fail("PATH", e)
	}
	defer windows.CloseHandle(bh)
	dh, e := secureDir(ps.Data)
	if e != nil {
		return fail("PATH", e)
	}
	defer windows.CloseHandle(dh)
	r.Record(3, "PROTECTED_DIRECTORIES", "OK", nil)
	// Display names are editable labels, never installation identity.
	start(3, "INSTALLATION_CUSTOMER_CHECK")
	// Reject a different customer before stopping any existing managed service.
	if prior, readErr := readPrivate(filepath.Join(ps.Data, "installation.json"), 4096); readErr == nil {
		var reg receipt
		if json.Unmarshal(prior, &reg) != nil {
			if pkg.Generic.SchemaVersion == 2 {
				_ = os.Remove(filepath.Join(ps.Data, "installation.json"))
			} else {
				return fail("STATE", errStage)
			}
		} else if reg.OrganizationID != p.OrganizationID && pkg.Generic.SchemaVersion != 2 {
			return fail("EXISTING_INSTALLATION", errStage)
		}
	} else if !errors.Is(readErr, windows.ERROR_FILE_NOT_FOUND) {
		if pkg.Generic.SchemaVersion == 2 {
			_ = os.Remove(filepath.Join(ps.Data, "installation.json"))
		} else {
			return fail("STATE", readErr)
		}
	}
	runtimePath := filepath.Join(ps.Binary, "remote-agent.exe")
	start(3, "SERVICE_INSPECT")
	m, e := mgr.Connect()
	if e != nil {
		return fail("SERVICE", e)
	}
	defer m.Disconnect()
	s, e := m.OpenService(ServiceName)
	if e == nil {
		defer s.Close()
		c, ce := s.Config()
		if ce != nil {
			return fail("SERVICE", ce)
		}
		if !managedServiceConfig(c, runtimePath) {
			c.BinaryPathName = windows.EscapeArg(runtimePath) + " --service"
			c.ServiceStartName = "LocalSystem"
			c.StartType = mgr.StartAutomatic
			c.DisplayName = "XPoint Remote Agent"
			c.Description = "XPoint device enrollment and presence"
			c.Dependencies = []string{"RustDesk"}
			if ue := s.UpdateConfig(c); ue != nil {
				return fail("SERVICE_CONFLICT", errStage)
			}
		}
		start(3, "SERVICE_STOP_FOR_REPAIR")
		if e = stopManagedService(ctx, s); e != nil {
			return fail("SERVICE_STOP", e)
		}
	} else if !errors.Is(e, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return fail("SERVICE", e)
	}
	// The old service is stopped before inspecting recovery markers: it cannot race enrollment.
	start(3, "RECOVERY_STATE")
	registration := filepath.Join(ps.Data, "installation.json")
	cleanupNonSystemIdentityDir(ps.Agent)
	pending, e := privateExists(filepath.Join(ps.Agent, "enrollment-pending.json"))
	if e != nil {
		return fail("STATE", e)
	}
	credentials, e := privateExists(filepath.Join(ps.Agent, "enrollment-credentials.json"))
	if e != nil {
		return fail("STATE", e)
	}
	if pkg.Generic.SchemaVersion == 2 {
		r.Record(3, "FORCE_REINSTALL_CLEANUP", "START", nil)
		clearAgentEnrollmentArtifacts(ps)
		pending = false
		credentials = false
	}
	existing, e := readPrivate(registration, 4096)
	if e == nil {
		var reg receipt
		if json.Unmarshal(existing, &reg) != nil || !idPattern.MatchString(reg.EnrollmentID) || !idPattern.MatchString(reg.OrganizationID) {
			if pkg.Generic.SchemaVersion == 2 {
				_ = os.Remove(registration)
			} else {
				return fail("STATE", errStage)
			}
		} else if pkg.Generic.SchemaVersion == 2 {
			r.Record(3, "REPLACE_UNUSED_ATTEMPT", "START", nil)
		} else {
			decision := recoveryDecision(reg, p, pending, credentials)
			switch decision {
			case "RESUME":
				r.Record(3, "RESUME_SAVED_CREDENTIALS", "START", nil)
			case "REPLACE_UNUSED":
				r.Record(3, "REPLACE_UNUSED_ATTEMPT", "START", nil)
			default:
				if pkg.Generic.SchemaVersion == 2 {
					r.Record(3, "FORCE_REINSTALL_CLEANUP", "START", nil)
					clearAgentEnrollmentArtifacts(ps)
				} else {
					return fail(decision, errStage)
				}
			}
		}
	} else if !errors.Is(e, windows.ERROR_FILE_NOT_FOUND) {
		return fail("STATE", e)
	} else if pending || credentials {
		if pkg.Generic.SchemaVersion == 2 {
			clearAgentEnrollmentArtifacts(ps)
			r.Record(3, "STALE_ARTIFACTS_CLEARED", "OK", nil)
		} else {
			return fail("RECONCILIATION", errStage)
		}
	}
	writePackageBootstrap := func(prov Provisioning) (string, error) {
		b, _ := json.Marshal(receipt{EnrollmentID: prov.EnrollmentID, OrganizationID: prov.OrganizationID, DeviceDisplayName: prov.DeviceDisplayName, GenericInstallation: pkg.Generic.SchemaVersion == 2})
		if we := replacePrivate(registration, b); we != nil {
			return "STATE", we
		}
		b, _ = json.Marshal(prov)
		encrypted, pe := protectMachine(b)
		clear(b)
		if pe != nil {
			return "BOOTSTRAP", pe
		}
		we := replacePrivate(filepath.Join(ps.Data, "bootstrap.dpapi"), encrypted)
		clear(encrypted)
		if we != nil {
			return "BOOTSTRAP", we
		}
		return "", nil
	}
	start(3, "NEW_PACKAGE_STATE_WRITE")
	if errCode, we := writePackageBootstrap(p); we != nil {
		return fail(errCode, we)
	}
	start(3, "RUNTIME_UPDATE")
	current, e := readPrivate(runtimePath, 64<<20, true)
	if e != nil && !errors.Is(e, windows.ERROR_FILE_NOT_FOUND) {
		return fail("RUNTIME", e)
	}
	b, e := io.ReadAll(io.NewSectionReader(f, 0, base))
	if e != nil {
		return fail("RUNTIME", e)
	}
	if sha256.Sum256(current) != sha256.Sum256(b) {
		if e = replacePrivate(runtimePath, b, true); e != nil {
			return fail("RUNTIME", e)
		}
	}
	if e = writeLegalNotices(ps.Binary); e != nil {
		return fail("LEGAL_NOTICES", e)
	}
	applySystemBestPractices(ctx, ps.RustDesk, runtimePath, r)
	start(3, "SERVICE_REGISTER")
	if s == nil {
		s, e = m.CreateService(ServiceName, runtimePath, mgr.Config{DisplayName: "XPoint Remote Agent", Description: "XPoint device enrollment and presence", StartType: mgr.StartAutomatic, ServiceStartName: "LocalSystem", Dependencies: []string{"RustDesk"}}, "--service")
		if e != nil {
			return fail("SERVICE", e)
		}
		defer s.Close()
	}
	if e = s.SetRecoveryActions([]mgr.RecoveryAction{{Type: mgr.ServiceRestart, Delay: 30 * time.Second}, {Type: mgr.ServiceRestart, Delay: time.Minute}, {Type: mgr.ServiceRestart, Delay: 2 * time.Minute}}, 86400); e != nil {
		return fail("SERVICE", e)
	}
	if e = s.SetRecoveryActionsOnNonCrashFailures(true); e != nil {
		return fail("SERVICE", e)
	}
	started := time.Now().UTC()
	start(3, "SERVICE_START")
	if e = s.Start(); e != nil {
		return fail("SERVICE", e)
	}
	r.Record(3, "SERVICE_STARTED", "OK", nil)
	lastEvent := time.Time{}
	selfHealed := false
	collect := func() string {
		b, e := readPrivate(filepath.Join(ps.Data, "setup-status.json"), 64<<10)
		if e != nil {
			return ""
		}
		var failure string
		lastEvent, failure = mergeServiceProgress(r, b, p.EnrollmentID, started, lastEvent)
		events := r.Events()
		if len(events) > 0 {
			ev := events[len(events)-1]
			if ev.Step > 0 {
				step, operation = ev.Step, ev.Operation
			}
		}
		return failure
	}
	tryAutonomousSelfHeal := func(failure string) bool {
		if selfHealed || pkg.Generic.SchemaVersion != 2 || input == nil {
			return false
		}
		selfHealed = true
		r.Record(5, "AUTONOMOUS_SELF_HEAL", "START", errors.New(failure))
		_ = stopManagedService(ctx, s)
		clearAgentEnrollmentArtifacts(ps)
		_ = os.Remove(filepath.Join(ps.Data, "generic-request.dpapi"))
		newProv, prepErr := prepareGeneric(ctx, pkg.Generic, *input, ps, r)
		if prepErr != nil {
			return false
		}
		p.EnrollmentToken = ""
		p = newProv
		if _, we := writePackageBootstrap(p); we != nil {
			return false
		}
		started = time.Now().UTC()
		lastEvent = time.Time{}
		if se := s.Start(); se != nil {
			return false
		}
		r.Record(5, "AUTONOMOUS_SELF_HEAL", "OK", nil)
		return true
	}
	for {
		if failure := collect(); failure != "" {
			if tryAutonomousSelfHeal(failure) {
				continue
			}
			return failure
		}
		b, e = readPrivate(filepath.Join(ps.Data, "online.json"), 4096)
		if e == nil {
			var o online
			if json.Unmarshal(b, &o) == nil && o.EnrollmentID == p.EnrollmentID && o.At.After(started) {
				r.Record(6, "HEARTBEAT_CONFIRMED", "OK", nil)
				if pkg.Generic.SchemaVersion == 2 && input != nil && input.DesiredHostname != "" {
					opMode := input.OperationMode
					if opMode == "" {
						opMode = "NEW_INSTALL"
					}
					roleCode := input.Role
					if roleCode == "" {
						roleCode = InferRoleFromName(input.DesiredHostname)
					}
					_ = SaveNamingState(ps, PersistedNamingState{
						Cnpj:                    input.Cnpj,
						RazaoSocial:             input.RazaoSocial,
						NomeFantasia:            input.NomeFantasia,
						Role:                    roleCode,
						WindowsHostnameDesejado: input.DesiredHostname,
						StatusRenomeacao:        "NAO_SOLICITADO",
						ErroRenomeacao:          "",
						ReservationID:           input.ReservationID,
						OperationMode:           opMode,
						ReplacesDeviceID:        input.ReplacesDeviceID,
						RebootPromptPending:     false,
					})
					if input.ReservationID != "" && IsValidCnpj14(input.Cnpj) {
						devUUID, rdID, curHost := discoverLocalMachineContext()
						if devUUID != "" && rdID != "" {
							confirmCtx, cancelConfirm := context.WithTimeout(ctx, 10*time.Second)
							_ = RequestConfirmName(confirmCtx, preparationHTTPClient(), APIURL, pkg.Generic, ConfirmNameRequest{
								ReservationID:           input.ReservationID,
								Cnpj:                    NormalizeCnpjDigits(input.Cnpj),
								DeviceUUID:              devUUID,
								RustDeskID:              rdID,
								NormalizedName:          input.DesiredHostname,
								Role:                    roleCode,
								OperationMode:           opMode,
								ReplacesDeviceID:        input.ReplacesDeviceID,
								WindowsHostnameAtual:    curHost,
								WindowsHostnameDesejado: input.DesiredHostname,
								StatusRenomeacao:        "NAO_SOLICITADO",
								ErroRenomeacao:          "",
							})
							cancelConfirm()
						}
					}
				}
				if r.Err() != nil {
					return "LOG_WRITE"
				}
				if pkg.Generic.SchemaVersion == 2 {
					if e = os.Remove(filepath.Join(ps.Data, "generic-request.dpapi")); e != nil && !errors.Is(e, os.ErrNotExist) {
						return fail("PREPARATION_CLEANUP", e)
					}
				}
				return ""
			}
		}
		q, e := s.Query()
		if e != nil {
			return fail("SERVICE_QUERY", e)
		}
		if q.State == svc.Stopped {
			if failure := collect(); failure != "" {
				if tryAutonomousSelfHeal(failure) {
					continue
				}
				return failure
			}
			if tryAutonomousSelfHeal("SERVICE_STOPPED") {
				continue
			}
			if q.ServiceSpecificExitCode != 0 {
				r.Record(step, "SERVICE_EXIT_CODE", "ERROR", syscall.Errno(q.ServiceSpecificExitCode))
			}
			return fail("SERVICE_STOPPED", syscall.Errno(q.Win32ExitCode))
		}
		if r.Err() != nil {
			return "LOG_WRITE"
		}
		select {
		case <-ctx.Done():
			return fail("TIMEOUT", ctx.Err())
		case <-time.After(300 * time.Millisecond):
		}
	}
}
func managedServiceConfig(c mgr.Config, path string) bool {
	return strings.EqualFold(c.BinaryPathName, windows.EscapeArg(path)+" --service") && strings.EqualFold(c.ServiceStartName, "LocalSystem") && c.StartType == mgr.StartAutomatic
}
func configure(ctx context.Context, path string) error {
	return configureWith(ctx, path, rustdesk.NewExecRunner(4096))
}
func configureWith(ctx context.Context, path string, runner rustdesk.CommandRunner) error {
	return configureReported(ctx, path, runner, nil)
}
func configureReported(ctx context.Context, path string, runner rustdesk.CommandRunner, r *Report) error {
	for _, v := range configuredOptions {
		op := v[2]
		var writeErr, readErr error
		var ok bool
		for attempt := 0; attempt < 3; attempt++ {
			if attempt == 0 {
				r.Record(4, op+"_WRITE", "START", nil)
			}
			c, cancel := context.WithTimeout(ctx, 20*time.Second)
			result, e := runner.Run(c, path, "--option", v[0], v[1])
			cancel()
			clear(result.Stdout)
			clear(result.Stderr)
			if e != nil || result.ExitCode != 0 {
				if e == nil {
					e = errStage
				}
				writeErr = e
				if attempt < 2 {
					time.Sleep(400 * time.Millisecond)
					continue
				}
				r.Record(4, op+"_WRITE", "ERROR", writeErr)
				return configurationError(v[0])
			}
			writeErr = nil
			if attempt == 0 {
				r.Record(4, op+"_READBACK", "START", nil)
			}
			c, cancel = context.WithTimeout(ctx, 20*time.Second)
			result, e = runner.Run(c, path, "--option", v[0])
			cancel()
			ok = strings.TrimSpace(string(result.Stdout)) == v[1]
			clear(result.Stdout)
			clear(result.Stderr)
			if e == nil && result.ExitCode == 0 && ok {
				readErr = nil
				break
			}
			if e == nil {
				e = errStage
			}
			readErr = e
			if attempt < 2 {
				time.Sleep(400 * time.Millisecond)
			}
		}
		if readErr != nil || !ok {
			r.Record(4, op+"_READBACK", "ERROR", readErr)
			return configurationError(v[0])
		}
	}
	r.Record(4, "RUSTDESK_CONFIGURED", "OK", nil)
	return nil
}

// Explicit support permissions avoid enabling unrelated camera, tunnelling or
// privacy features through access-mode=full. Display scale belongs to the
// technician's per-user viewer settings and is deliberately not a server option.
var configuredOptions = [][3]string{
	{"custom-rendezvous-server", IDServer, "ID_SERVER"},
	{"relay-server", RelayServer, "RELAY_SERVER"},
	{"key", PublicKey, "PUBLIC_KEY"},
	{"api-server", "", "API_SERVER_EMPTY"},
	{"approve-mode", "password", "APPROVE_MODE"},
	{"verification-method", "use-permanent-password", "PERMANENT_PASSWORD_MODE"},
	{"access-mode", "custom", "SUPPORT_PERMISSIONS"},
	{"enable-keyboard", "Y", "KEYBOARD_MOUSE"},
	{"enable-clipboard", "Y", "CLIPBOARD"},
	{"enable-file-transfer", "Y", "FILE_TRANSFER"},
	{"enable-audio", "Y", "AUDIO"},
	{"enable-terminal", "Y", "TERMINAL"},
	{"enable-remote-restart", "Y", "REMOTE_RESTART"},
	{"enable-block-input", "Y", "BLOCK_INPUT"},
	{"allow-hide-cm", "Y", "ALLOW_HIDE_CM"},
	{"allow-auto-disconnect", "N", "ALLOW_AUTO_DISCONNECT"},
	{"stop-service", "", "STOP_SERVICE_CLEAR"},
}

func Uninstall() error {
	ps, e := paths()
	if e != nil {
		return e
	}
	m, e := mgr.Connect()
	if e != nil {
		return e
	}
	defer m.Disconnect()
	s, e := m.OpenService(ServiceName)
	if e != nil {
		return e
	}
	defer s.Close()
	c, e := s.Config()
	if e != nil || c.BinaryPathName != windows.EscapeArg(filepath.Join(ps.Binary, "remote-agent.exe"))+" --service" {
		return errStage
	}
	_, _ = s.Control(svc.Stop)
	for n := 0; n < 30; n++ {
		q, e := s.Query()
		if e != nil {
			return e
		}
		if q.State == svc.Stopped {
			return s.Delete()
		}
		time.Sleep(time.Second)
	}
	return errStage
}

func configurationError(key string) error {
	if key == "approve-mode" || key == "verification-method" {
		return errUnattended
	}
	return errStage
}
