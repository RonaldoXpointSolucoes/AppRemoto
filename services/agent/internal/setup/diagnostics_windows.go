//go:build windows

package setup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/RonaldoXpointSolucoes/AppRemoto/services/agent/internal/api"
	"github.com/RonaldoXpointSolucoes/AppRemoto/services/agent/internal/enroll"
	"github.com/RonaldoXpointSolucoes/AppRemoto/services/agent/internal/state"
	"golang.org/x/sys/windows"
)

type Event struct {
	At        time.Time `json:"at"`
	Step      int       `json:"step"`
	Operation string    `json:"operation"`
	Result    string    `json:"result"`
	Detail    string    `json:"detail,omitempty"`
}
type Report struct {
	mu     sync.Mutex
	file   *os.File
	pins   []windows.Handle
	path   string
	events []Event
	err    error
	sink   func([]Event) error
}

// OpenReport never truncates an existing log or follows a redirected log path.
func OpenReport(executable string) (*Report, error) {
	path := strings.TrimSuffix(executable, filepath.Ext(executable)) + ".log"
	r := &Report{path: path}
	var parents []string
	for d := filepath.Dir(path); ; d = filepath.Dir(d) {
		parents = append(parents, d)
		if filepath.Dir(d) == d {
			break
		}
	}
	for i := len(parents) - 1; i >= 0; i-- {
		h, e := windows.CreateFile(ptr(parents[i]), windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
		if e != nil {
			r.Close()
			return nil, e
		}
		r.pins = append(r.pins, h)
		var info windows.ByHandleFileInformation
		if e = windows.GetFileInformationByHandle(h, &info); e != nil || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			r.Close()
			return nil, errStage
		}
	}
	h, e := windows.CreateFile(ptr(path), windows.FILE_APPEND_DATA|windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_ALWAYS, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if e != nil {
		r.Close()
		return nil, e
	}
	r.file = os.NewFile(uintptr(h), path)
	var info windows.ByHandleFileInformation
	if e = windows.GetFileInformationByHandle(h, &info); e != nil || info.NumberOfLinks != 1 || info.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) != 0 || info.FileSizeHigh != 0 || info.FileSizeLow > 64<<20 {
		r.Close()
		return nil, errStage
	}
	r.Record(0, "SESSION_START", "START", nil)
	if r.Err() != nil {
		e = r.Err()
		r.Close()
		return nil, e
	}
	return r, nil
}
func (r *Report) Close() {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.file != nil {
		if e := r.file.Close(); e != nil {
			r.err = e
		}
		r.file = nil
	}
	for _, h := range r.pins {
		windows.CloseHandle(h)
	}
	r.pins = nil
}
func (r *Report) Path() string {
	if r == nil {
		return ""
	}
	return r.path
}
func (r *Report) Err() error {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.err
}
func (r *Report) Events() []Event {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]Event(nil), r.events...)
}
func (r *Report) Record(step int, operation, result string, err error) {
	if r == nil {
		return
	}
	r.Accept(Event{time.Now().UTC(), step, operation, result, diagnostic(err)})
}
func (r *Report) Accept(event Event) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	// Only fixed operation/result identifiers and a bounded safe diagnostic reach disk.
	if event.Step < 0 || event.Step > 6 || !safeIdentifier(event.Operation) || (event.Result != "START" && event.Result != "OK" && event.Result != "ERROR" && event.Result != "WAIT") || !safeDiagnostic(event.Detail) {
		return
	}
	r.events = append(r.events, event)
	if len(r.events) > 128 {
		r.events = r.events[len(r.events)-128:]
	}
	if r.file != nil {
		_, e := fmt.Fprintf(r.file, "%s version=%s pid=%d etapa=%d operacao=%s resultado=%s detalhe=%s\r\n", event.At.Format(time.RFC3339Nano), Version, os.Getpid(), event.Step, event.Operation, event.Result, event.Detail)
		if e == nil {
			e = r.file.Sync()
		}
		if e != nil {
			r.err = e
		}
	}
	if r.sink != nil {
		if e := r.sink(append([]Event(nil), r.events...)); e != nil {
			r.err = e
		}
	}
}
func safeIdentifier(s string) bool {
	if len(s) < 1 || len(s) > 64 {
		return false
	}
	for _, c := range s {
		if (c < 'A' || c > 'Z') && (c < '0' || c > '9') && c != '_' {
			return false
		}
	}
	return true
}
func safeDiagnostic(s string) bool {
	if s == "" || safeIdentifier(s) {
		return true
	}
	if strings.HasPrefix(s, "win32=") {
		for _, c := range strings.TrimPrefix(s, "win32=") {
			if c < '0' || c > '9' {
				return false
			}
		}
		return len(s) <= 24
	}
	return false
}
func diagnostic(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "TIMEOUT"
	}
	if errors.Is(err, context.Canceled) {
		return "CANCELLED"
	}
	var n syscall.Errno
	if errors.As(err, &n) {
		return fmt.Sprintf("win32=%d", uint32(n))
	}
	var nt windows.NTStatus
	if errors.As(err, &nt) {
		return fmt.Sprintf("win32=%d", uint32(nt.Errno()))
	}
	if errors.Is(err, state.ErrIdentityOwner) {
		return "IDENTITY_OWNER_MISMATCH"
	}
	var ae *api.Error
	if errors.As(err, &ae) && safeIdentifier(string(ae.Code)) {
		return string(ae.Code)
	}
	if errors.Is(err, enroll.ErrManualReconciliation) {
		return "RECONCILIATION"
	}
	if errors.Is(err, enroll.ErrRustDeskConfiguration) {
		return "PASSWORD_CONFIGURATION"
	}
	if errors.Is(err, ErrOverlay) {
		return "INVALID_OR_EXPIRED_PACKAGE"
	}
	if errors.Is(err, ErrBundle) {
		return "BUNDLE_INTEGRITY"
	}
	var preparation *preparationError
	if errors.As(err, &preparation) && safeIdentifier(preparation.Code) {
		return preparation.Code
	}
	if errors.Is(err, errUnattended) {
		return "UNATTENDED_POLICY"
	}
	var stage *enroll.StageError
	if errors.As(err, &stage) && safeIdentifier(stage.Operation+"_FAILED") {
		return stage.Operation + "_FAILED"
	}
	return "FAILED"
}

var stepLabels = []string{
	"Autorizar instalação segura no servidor XPoint",
	"Preparar motor de acesso remoto e serviço automático",
	"Configurar agente de proteção local",
	"Aplicar criptografia e permissões de suporte",
	"Vincular identificação deste computador no painel",
	"Confirmar presença online imediata",
}

func (r *Report) ProgressPercent() int {
	events := r.Events()
	states := [7]string{}
	for _, e := range events {
		if e.Step > 0 && e.Step <= 6 {
			states[e.Step] = e.Result
		}
	}
	okCount := 0
	activeBonus := 0
	for i := 1; i <= 6; i++ {
		switch states[i] {
		case "OK":
			okCount++
		case "START", "WAIT":
			activeBonus = 8
		}
	}
	if states[6] == "OK" {
		return 100
	}
	pct := okCount*16 + activeBonus
	if pct < 6 {
		pct = 6
	}
	if pct > 96 {
		pct = 96
	}
	return pct
}

func (r *Report) ProgressText() string {
	events := r.Events()
	states := [7]string{}
	var stepStart [7]time.Time
	var last Event
	for _, e := range events {
		if e.Step > 0 && e.Step <= 6 {
			if stepStart[e.Step].IsZero() {
				stepStart[e.Step] = e.At
			}
			states[e.Step] = e.Result
			last = e
		}
	}
	var b strings.Builder
	for i, label := range stepLabels {
		mark := "○"
		switch states[i+1] {
		case "OK":
			mark = "✓"
		case "ERROR":
			mark = "✕"
		case "START", "WAIT":
			mark = "▶"
		}
		fmt.Fprintf(&b, " %s   %d. %s\r\n", mark, i+1, label)
	}
	if last.Operation != "" {
		ref := last.At
		if last.Step > 0 && last.Step <= 6 && !stepStart[last.Step].IsZero() && (last.Result == "WAIT" || last.Operation == "HEARTBEAT_REQUEST" || last.Operation == "HEARTBEAT_RETRY") {
			ref = stepStart[last.Step]
		}
		elapsed := int(time.Since(ref).Seconds())
		if elapsed < 0 {
			elapsed = 0
		}
		fmt.Fprintf(&b, "\r\n Etapa atual: %s (%ds)", last.Operation, elapsed)
	}
	return b.String()
}

type serviceProgress struct {
	EnrollmentID string    `json:"enrollmentId"`
	Started      time.Time `json:"started"`
	Events       []Event   `json:"events"`
}

func serviceReport(directory, enrollmentID string) *Report {
	started := time.Now().UTC()
	return &Report{sink: func(events []Event) error {
		b, e := json.Marshal(serviceProgress{enrollmentID, started, events})
		if e != nil {
			return e
		}
		_ = publishStatus(directory, "setup-status.json", b)
		return nil
	}}
}

func mergeServiceProgress(r *Report, b []byte, enrollmentID string, started, last time.Time) (time.Time, string) {
	var p serviceProgress
	if json.Unmarshal(b, &p) != nil || p.EnrollmentID != enrollmentID || p.Started.Before(started) {
		return last, ""
	}
	failure := ""
	for _, e := range p.Events {
		if e.At.After(last) {
			r.Accept(e)
			last = e.At
			if e.Result == "ERROR" {
				if e.Operation == "DEVICE_RECONFIGURE_REQUEST" {
					// Erro recuperável por fallback de novo enrollment. Não interrompe o instalador.
					continue
				}
				if e.Detail == "RECONCILIATION" {
					failure = "RECONCILIATION"
				} else if failure == "" {
					failure = e.Operation
				}
			}
		}
	}
	return last, failure
}

func FailureMessage(code string) string {
	switch code {
	case "BUSY":
		return "Outra configuracao XPoint ainda esta em execucao. Aguarde a janela anterior terminar; nao abra outro instalador."
	case "LOCK_ACCESS", "LOCK":
		return "O Windows recusou o controle da instalacao. Consulte o codigo Win32 no log."
	case "RUSTDESK_MISSING":
		return "Instale o RustDesk no computador (incluindo o servico) e execute novamente este arquivo. Este configurador nao baixa nem instala o RustDesk."
	case "RUSTDESK_CONFLICT":
		return "O servico RustDesk existente usa um caminho diferente do esperado. A instalacao foi preservada. Encaminhe o log ao suporte XPoint."
	case "RUSTDESK_INSTALL", "RUSTDESK_INSTALL_FAILED":
		return "O instalador incluido nao confirmou o servico RustDesk. Verifique a ultima operacao no log e execute novamente para retomar."
	case "BUNDLE_INTEGRITY":
		return "O arquivo de instalacao esta incompleto ou foi alterado. Baixe novamente o instalador completo no painel XPoint."
	case "GENERIC_INSTALLER_DENIED", "INSTALLER_NOT_AUTHORIZED":
		return "A autorizacao deste instalador foi revogada ou nao e valida. Obtenha um novo instalador completo no painel XPoint."
	case "GENERIC_INSTALLER_EXPIRED":
		return "A preparacao anterior venceu. Execute novamente o instalador para preparar uma nova tentativa; os dados de recuperacao serao preservados."
	case "ORGANIZATION_CONFLICT":
		return "A empresa informada nao corresponde ao cadastro atual ou ha empresas com esse nome. Nenhuma identidade foi substituida. Consulte o suporte XPoint."
	case "PREPARATION_NETWORK", "PREPARATION_TIMEOUT", "PREPARATION_UNAVAILABLE", "GENERIC_INSTALLER_UNAVAILABLE":
		return "Nao foi possivel autorizar o cadastro no servidor XPoint. Verifique a internet e execute novamente; a mesma tentativa sera retomada com seguranca."
	case "PREPARATION_INPUT":
		return "Informe os nomes da empresa e do computador, com ate 128 caracteres em cada campo."
	case "PACKAGE":
		return "Pacote invalido, incompleto ou vencido. Baixe um novo instalador no painel XPoint. O instalador completo pede empresa e nome ao iniciar."
	case "EXISTING_INSTALLATION":
		return "Este computador pertence a outro cliente. Baixe o instalador para o cliente correto; o nome do computador pode ser alterado livremente."
	case "RECONCILIATION":
		return "Uma tentativa anterior pode ter enviado o cadastro, mas nao salvou a resposta. Preserve os dados e encaminhe o log ao tecnico para reconciliar o cadastro."
	case "IDENTITY_DIRECTORY_PREPARE", "IDENTITY_LOAD_CREATE":
		return "O Windows impediu a preparacao da identidade protegida deste computador. O cadastro ainda nao foi enviado ao painel. Consulte a operacao e o codigo do Windows no log."
	case "DEVICE_RECONFIGURE_REQUEST":
		return "A reconexão do computador anterior falhou no servidor. Execute o instalador novamente para forçar a reinstalação e o novo registro automático no painel."
	case "DEVICE_ENROLL_REQUEST":
		return "O servidor não aceitou o cadastro deste computador. Verifique a conexão com a internet ou gere um novo instalador no painel."
	default:
		return "A configuracao nao foi concluida. O log identifica a ultima operacao e o erro. Os dados de recuperacao foram preservados."
	}
}
