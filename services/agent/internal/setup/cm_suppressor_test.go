//go:build windows

package setup

import (
	"context"
	"github.com/RonaldoXpointSolucoes/AppRemoto/services/agent/internal/rustdesk"
	"golang.org/x/sys/windows/svc"
	"testing"
)

func TestParseWindowsCommandLineArgsAndCMMatcher(t *testing.T) {
	args := parseWindowsCommandLineArgs(`"C:\Program Files\RustDesk\RustDesk.exe" --cm`)
	if len(args) != 2 || args[0] != `C:\Program Files\RustDesk\RustDesk.exe` || args[1] != `--cm` {
		t.Fatalf("unexpected parsed args: %#v", args)
	}

	positives := []struct {
		exe string
		cmd string
	}{
		{`C:\Program Files\RustDesk\RustDesk.exe`, `"C:\Program Files\RustDesk\RustDesk.exe" --cm`},
		{`C:\Program Files (x86)\RustDesk\rustdesk.exe`, `rustdesk.exe --cm-no-ui`},
		{`C:\Program Files\RustDesk\RustDesk.exe`, `"C:\Program Files\RustDesk\RustDesk.exe" --foo "bar \"baz\"" --cm`},
	}
	for _, tc := range positives {
		if !isRustDeskCMCommandLine(tc.exe, tc.cmd) {
			t.Fatalf("expected CM match for exe=%q cmd=%q", tc.exe, tc.cmd)
		}
	}

	negatives := []struct {
		exe string
		cmd string
	}{
		{`C:\Program Files\RustDesk\RustDesk.exe`, `"C:\Program Files\RustDesk\RustDesk.exe"`},
		{`C:\Program Files\RustDesk\RustDesk.exe`, `"C:\Program Files\RustDesk\RustDesk.exe" --tray`},
		{`C:\Program Files\RustDesk\RustDesk.exe`, `"C:\Program Files\RustDesk\RustDesk.exe" --service`},
		{`C:\Program Files\RustDesk\RustDesk.exe`, `"C:\Program Files\RustDesk\RustDesk.exe" --server`},
		{`C:\Program Files\RustDesk\RustDesk.exe`, `"C:\Program Files\RustDesk\RustDesk.exe" --connect 123456789`},
		{`C:\Program Files\RustDesk\RustDesk.exe`, `"C:\Program Files\RustDesk\RustDesk.exe" --cm-other`},
		{`C:\Windows\System32\notepad.exe`, `notepad.exe --cm`},
	}
	for _, tc := range negatives {
		if isRustDeskCMCommandLine(tc.exe, tc.cmd) {
			t.Fatalf("unexpected CM match for non-CM process exe=%q cmd=%q", tc.exe, tc.cmd)
		}
	}
}

func TestReconcileRustDeskPolicyReadsFirstAndWritesOnlyDriftedKeys(t *testing.T) {
	state := map[string]string{
		"custom-rendezvous-server": IDServer,
		"relay-server":             RelayServer,
		"key":                      PublicKey,
		"api-server":               "",
		"approve-mode":             "click", // drifted
		"verification-method":      "use-permanent-password",
		"access-mode":              "custom",
		"enable-keyboard":          "Y",
		"enable-clipboard":         "Y",
		"enable-file-transfer":     "Y",
		"enable-audio":             "Y",
		"enable-terminal":          "Y",
		"enable-remote-restart":    "Y",
		"enable-block-input":       "Y",
		"allow-hide-cm":            "",  // drifted
		"allow-auto-disconnect":    "Y", // drifted
		"stop-service":             "Y", // drifted
	}
	var writes []string
	reads := 0
	runner := fakeRunner(func(_ context.Context, _ string, a ...string) (rustdesk.CommandResult, error) {
		if len(a) == 2 && a[0] == "--option" {
			reads++
			return rustdesk.CommandResult{Stdout: []byte(state[a[1]])}, nil
		}
		if len(a) == 3 && a[0] == "--option" {
			writes = append(writes, a[1]+"="+a[2])
			state[a[1]] = a[2]
			return rustdesk.CommandResult{}, nil
		}
		t.Fatalf("unexpected runner args: %#v", a)
		return rustdesk.CommandResult{}, nil
	})

	reconcileRustDeskPolicy(context.Background(), `C:\Program Files\RustDesk\RustDesk.exe`, runner)

	if reads != len(configuredOptions) {
		t.Fatalf("expected %d read checks, got %d", len(configuredOptions), reads)
	}
	if len(writes) != 4 {
		t.Fatalf("expected only 4 drifted writes, got %d (%v)", len(writes), writes)
	}
	if state["approve-mode"] != "password" || state["allow-hide-cm"] != "Y" || state["allow-auto-disconnect"] != "N" || state["stop-service"] != "" {
		t.Fatalf("drifted options were not reconciled: %#v", state)
	}
}

func TestEnsureRustDeskServiceAliveWithRestartsOnlyWhenStopped(t *testing.T) {
	started := 0
	waited := 0
	if ensureRustDeskServiceAliveWith(
		context.Background(),
		func() (svc.State, error) { return svc.Running, nil },
		func() error { started++; return nil },
		func(context.Context) error { waited++; return nil },
	) {
		t.Fatal("expected running service not to trigger restart")
	}
	if started != 0 || waited != 0 {
		t.Fatalf("expected 0 starts/waits when already running, got %d/%d", started, waited)
	}

	if !ensureRustDeskServiceAliveWith(
		context.Background(),
		func() (svc.State, error) { return svc.Stopped, nil },
		func() error { started++; return nil },
		func(context.Context) error { waited++; return nil },
	) {
		t.Fatal("expected stopped service to trigger restart and return true")
	}
	if started != 1 || waited != 1 {
		t.Fatalf("expected 1 start and 1 wait when stopped, got %d/%d", started, waited)
	}
}
