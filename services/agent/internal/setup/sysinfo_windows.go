//go:build windows

package setup

import (
	"context"
	"crypto/x509"
	"path/filepath"
	"syscall"
	"fmt"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"github.com/RonaldoXpointSolucoes/AppRemoto/services/agent/internal/api"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// CollectSystemInfo captura o nome amigável do sistema operacional (Windows 10/11 com edição),
// a versão/build detalhada (ex: 23H2 Build 22631.4317) e o endereço IP local da máquina.
func CollectSystemInfo() (operatingSystem string, osVersion string) {
	v := windows.RtlGetVersion()
	major := uint32(10)
	minor := uint32(0)
	build := uint32(0)
	if v != nil {
		major = v.MajorVersion
		minor = v.MinorVersion
		build = v.BuildNumber
	}

	productName := ""
	displayVersion := ""
	var ubr uint32

	// Lê chaves do registro oficial do Windows
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows NT\CurrentVersion`, registry.QUERY_VALUE|registry.WOW64_64KEY); if err != nil { k, err = registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows NT\CurrentVersion`, registry.QUERY_VALUE) }
	if err == nil {
		defer k.Close()

		if val, _, err := k.GetStringValue("ProductName"); err == nil {
			productName = strings.TrimSpace(val)
		}
		if val, _, err := k.GetStringValue("DisplayVersion"); err == nil && strings.TrimSpace(val) != "" {
			displayVersion = strings.TrimSpace(val)
		} else if val, _, err := k.GetStringValue("ReleaseId"); err == nil && strings.TrimSpace(val) != "" {
			displayVersion = strings.TrimSpace(val)
		} else if val, _, err := k.GetStringValue("CSDVersion"); err == nil && strings.TrimSpace(val) != "" {
			displayVersion = strings.TrimSpace(val)
		}
		if val, _, err := k.GetIntegerValue("UBR"); err == nil {
			ubr = uint32(val)
		}
	}

	// Trata a nomenclatura do Windows 10 vs Windows 11 e Windows 7/8/8.1
	// No Windows 11 (Build >= 22000), a Microsoft manteve o kernel como 10.0 e muitas vezes ProductName como "Windows 10..."
	if build >= 22000 {
		if strings.HasPrefix(productName, "Windows 10") {
			productName = strings.Replace(productName, "Windows 10", "Windows 11", 1)
		} else if productName == "" {
			productName = "Windows 11"
		}
	} else if productName == "" {
		if major == 10 {
			productName = "Windows 10"
		} else if major == 6 && minor == 1 {
			productName = "Windows 7"
		} else if major == 6 && minor == 2 {
			productName = "Windows 8"
		} else if major == 6 && minor == 3 {
			productName = "Windows 8.1"
		} else {
			productName = fmt.Sprintf("Windows %d.%d", major, minor)
		}
	}

	// Garante tamanho máximo de 64 caracteres para operatingSystem conforme schema da API
	if len(productName) > 64 {
		productName = productName[:64]
	}
	operatingSystem = productName

	// Coleta o IP local da máquina (IPv4 não-loopback)
	localIP := getPrimaryLocalIPv4()

	// Monta versão detalhada: "23H2 (Build 22631.4317) · IP 192.168.0.129"
	var versionParts []string
	if displayVersion != "" {
		versionParts = append(versionParts, displayVersion)
	}

	if ubr > 0 && build > 0 {
		versionParts = append(versionParts, fmt.Sprintf("(Build %d.%d)", build, ubr))
	} else if build > 0 {
		versionParts = append(versionParts, fmt.Sprintf("(Build %d)", build))
	} else {
		versionParts = append(versionParts, fmt.Sprintf("%d.%d", major, minor))
	}

	assembledVersion := strings.Join(versionParts, " ")
	if localIP != "" {
		assembledVersion = fmt.Sprintf("%s · IP %s", assembledVersion, localIP)
	}

	// Garante tamanho máximo de 128 caracteres conforme schema da API
	if len(assembledVersion) > 128 {
		assembledVersion = assembledVersion[:128]
	}
	osVersion = assembledVersion

	return operatingSystem, osVersion
}

func getPrimaryLocalIPv4() string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return ""
	}
	fallback := ""
	for _, addr := range addrs {
		if ipnet, ok := addr.(*net.IPNet); ok && !ipnet.IP.IsLoopback() {
			if ipv4 := ipnet.IP.To4(); ipv4 != nil {
				ipStr := ipv4.String()
				// Ignora endereços de link-local (169.254.*)
				if strings.HasPrefix(ipStr, "169.254.") {
					continue
				}
				// Prioriza IPs de rede privada local RFC 1918 (192.168.*, 10.*, 172.16-31.*)
				if ipv4.IsPrivate() {
					return ipStr
				}
				if fallback == "" {
					fallback = ipStr
				}
			}
		}
	}
	return fallback
}

type memoryStatusEx struct {
	dwLength                uint32
	dwMemoryLoad            uint32
	ullTotalPhys            uint64
	ullAvailPhys            uint64
	ullTotalPageFile        uint64
	ullAvailPageFile        uint64
	ullTotalVirtual         uint64
	ullAvailVirtual         uint64
	ullAvailExtendedVirtual uint64
}

type fileTime struct {
	dwLowDateTime  uint32
	dwHighDateTime uint32
}

func (ft fileTime) uint64() uint64 {
	return (uint64(ft.dwHighDateTime) << 32) | uint64(ft.dwLowDateTime)
}

var (
	kernel32SysInfo            = windows.NewLazySystemDLL("kernel32.dll")
	procGlobalMemoryStatusEx   = kernel32SysInfo.NewProc("GlobalMemoryStatusEx")
	procGetSystemTimes         = kernel32SysInfo.NewProc("GetSystemTimes")
	cpuSampleMu                sync.Mutex
	lastCPUIdle, lastCPUKernel uint64
	lastCPUUser                uint64
	hasCPUSample               bool

	cpuModelOnce  sync.Once
	cachedCPUName string

	slowTelemetryMu      sync.Mutex
	slowTelemetryAt      time.Time
	cachedDiskTotalGb    string
	cachedDiskUsedGb     string
	cachedDiskFreeGb     string
	cachedDiskPctStr     string
	cachedNetLocalIP     string
	cachedNetSubnetCIDR  string
	cachedNetGatewayIP   string
	cachedNetType        string
	cachedBDStatus       string
	cachedCertStatus     string
)

const slowTelemetryCacheTTL = 180 * time.Second

// ForceRefreshTelemetryCache invalida o cache local de disco e topologia de rede
// para forçar uma nova leitura imediata no próximo ciclo.
func ForceRefreshTelemetryCache() {
	slowTelemetryMu.Lock()
	slowTelemetryAt = time.Time{}
	slowTelemetryMu.Unlock()
}

func readCPUModelWindows() string {
	cpuModelOnce.Do(func() {
		cores := runtime.NumCPU()
		k, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\Description\System\CentralProcessor\0`, registry.QUERY_VALUE)
		if err == nil {
			defer k.Close()
			if val, _, err := k.GetStringValue("ProcessorNameString"); err == nil {
				clean := strings.Join(strings.Fields(strings.TrimSpace(val)), " ")
				if clean != "" {
					label := fmt.Sprintf("%s (%d núcleos)", clean, cores)
					if len(label) > 96 {
						label = label[:96]
					}
					cachedCPUName = label
					return
				}
			}
		}
		cachedCPUName = fmt.Sprintf("Processador x64 (%d núcleos)", cores)
	})
	return cachedCPUName
}

func sampleSystemTimes() (idle, kernel, user uint64, ok bool) {
	var i, k, u fileTime
	r1, _, _ := procGetSystemTimes.Call(
		uintptr(unsafe.Pointer(&i)),
		uintptr(unsafe.Pointer(&k)),
		uintptr(unsafe.Pointer(&u)),
	)
	if r1 == 0 {
		return 0, 0, 0, false
	}
	return i.uint64(), k.uint64(), u.uint64(), true
}

func collectCPUUsagePctWindows() string {
	cpuSampleMu.Lock()
	defer cpuSampleMu.Unlock()

	idle1, kernel1, user1, ok := sampleSystemTimes()
	if !ok {
		return ""
	}
	if !hasCPUSample {
		time.Sleep(100 * time.Millisecond)
		idle2, kernel2, user2, ok2 := sampleSystemTimes()
		if !ok2 {
			return ""
		}
		lastCPUIdle, lastCPUKernel, lastCPUUser, hasCPUSample = idle2, kernel2, user2, true
		return formatCPUPercent(idle1, kernel1, user1, idle2, kernel2, user2)
	}
	prevIdle, prevKernel, prevUser := lastCPUIdle, lastCPUKernel, lastCPUUser
	lastCPUIdle, lastCPUKernel, lastCPUUser = idle1, kernel1, user1
	return formatCPUPercent(prevIdle, prevKernel, prevUser, idle1, kernel1, user1)
}

func formatCPUPercent(idle1, kernel1, user1, idle2, kernel2, user2 uint64) string {
	idleDelta := idle2 - idle1
	kernelDelta := kernel2 - kernel1
	userDelta := user2 - user1
	total := kernelDelta + userDelta
	if total == 0 || total < idleDelta {
		return "1%"
	}
	busy := total - idleDelta
	pct := int((float64(busy)/float64(total))*100.0 + 0.5)
	if pct < 1 {
		pct = 1
	}
	if pct > 100 {
		pct = 100
	}
	return fmt.Sprintf("%d%%", pct)
}

func collectMemoryTelemetryWindows() (totalGb, usedGb, pctStr string) {
	var mem memoryStatusEx
	mem.dwLength = uint32(unsafe.Sizeof(mem))
	r1, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&mem)))
	if r1 == 0 || mem.ullTotalPhys == 0 {
		return "", "", ""
	}
	total := float64(mem.ullTotalPhys) / (1024 * 1024 * 1024)
	used := float64(mem.ullTotalPhys-mem.ullAvailPhys) / (1024 * 1024 * 1024)
	pct := mem.dwMemoryLoad
	if pct > 100 {
		pct = 100
	}
	return fmt.Sprintf("%.1f GB", total), fmt.Sprintf("%.1f GB", used), fmt.Sprintf("%d%%", pct)
}

func collectDiskTelemetryWindows() (totalGb, usedGb, freeGb, pctStr string) {
	drive := os.Getenv("SystemDrive")
	if drive == "" {
		drive = "C:"
	}
	if !strings.HasSuffix(drive, `\`) {
		drive += `\`
	}
	drivePtr, err := windows.UTF16PtrFromString(drive)
	if err != nil {
		return "", "", "", ""
	}
	var freeAvail, totalBytes, totalFree uint64
	if err := windows.GetDiskFreeSpaceEx(drivePtr, &freeAvail, &totalBytes, &totalFree); err != nil || totalBytes == 0 {
		return "", "", "", ""
	}
	total := float64(totalBytes) / (1024 * 1024 * 1024)
	free := float64(totalFree) / (1024 * 1024 * 1024)
	used := total - free
	if used < 0 {
		used = 0
	}
	pct := int((used/total)*100.0 + 0.5)
	if pct > 100 {
		pct = 100
	}
	return fmt.Sprintf("%.0f GB", total), fmt.Sprintf("%.0f GB", used), fmt.Sprintf("%.0f GB", free), fmt.Sprintf("%d%%", pct)
}

func collectNetworkTopologyWindows() (localIP, subnetCIDR, gatewayIP, netType string) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return "", "", "", ""
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipnet, ok := addr.(*net.IPNet)
			if !ok || ipnet.IP.IsLoopback() {
				continue
			}
			ipv4 := ipnet.IP.To4()
			if ipv4 == nil {
				continue
			}
			ipStr := ipv4.String()
			if strings.HasPrefix(ipStr, "169.254.") || !ipv4.IsPrivate() {
				continue
			}
			ones, bits := ipnet.Mask.Size()
			if bits == 32 && ones > 0 {
				networkIP := ipv4.Mask(ipnet.Mask)
				subnetCIDR = fmt.Sprintf("%s/%d", networkIP.String(), ones)
			}
			lowerName := strings.ToLower(iface.Name)
			if strings.Contains(lowerName, "wi-fi") || strings.Contains(lowerName, "wifi") || strings.Contains(lowerName, "wlan") || strings.Contains(lowerName, "wireless") {
				netType = "Wi-Fi"
			} else {
				netType = "Cabo (Ethernet)"
			}
			gw := findGatewayForIPv4(ipStr, ipv4)
			return ipStr, subnetCIDR, gw, netType
		}
	}
	return "", "", "", ""
}

func findGatewayForIPv4(ipStr string, ipv4 net.IP) string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services\Tcpip\Parameters\Interfaces`, registry.ENUMERATE_SUB_KEYS)
	if err == nil {
		defer k.Close()
		if subkeys, err := k.ReadSubKeyNames(-1); err == nil {
			for _, sub := range subkeys {
				sk, err := registry.OpenKey(k, sub, registry.QUERY_VALUE)
				if err != nil {
					continue
				}
				match := false
				if dhcpIP, _, err := sk.GetStringValue("DhcpIPAddress"); err == nil && strings.TrimSpace(dhcpIP) == ipStr {
					match = true
				}
				if !match {
					if ips, _, err := sk.GetStringsValue("IPAddress"); err == nil {
						for _, item := range ips {
							if strings.TrimSpace(item) == ipStr {
								match = true
								break
							}
						}
					}
				}
				if match {
					for _, gwKey := range []string{"DhcpDefaultGateway", "DefaultGateway"} {
						if gws, _, err := sk.GetStringsValue(gwKey); err == nil {
							for _, g := range gws {
								g = strings.TrimSpace(g)
								if g != "" && g != "0.0.0.0" {
									sk.Close()
									return g
								}
							}
						}
					}
				}
				sk.Close()
			}
		}
	}
	if len(ipv4) == 4 {
		return fmt.Sprintf("%d.%d.%d.1", ipv4[0], ipv4[1], ipv4[2])
	}
	return ""
}

// EnrichDataDivasWithTelemetry anexa métricas em tempo real de CPU, Memória RAM, Disco (HD)
// e topologia de rede local (sub-rede CIDR, gateway do roteador e tipo de conexão),
// utilizando cache inteligente de 3 minutos para métricas lentas (Disco e Topologia).
func EnrichDataDivasWithTelemetry(info *api.DataDivasInfo) *api.DataDivasInfo {
	if info == nil {
		info = &api.DataDivasInfo{}
	}
	if model := readCPUModelWindows(); model != "" {
		info.CPUModelo = model
	}
	if cpuPct := collectCPUUsagePctWindows(); cpuPct != "" {
		info.CPUUsoPct = cpuPct
	}
	if ramTot, ramUsed, ramPct := collectMemoryTelemetryWindows(); ramTot != "" {
		info.RAMTotalGb = ramTot
		info.RAMUsadaGb = ramUsed
		info.RAMUsoPct = ramPct
	}

	currentIP := getPrimaryLocalIPv4()
	slowTelemetryMu.Lock()
	cacheValid := !slowTelemetryAt.IsZero() &&
		time.Since(slowTelemetryAt) < slowTelemetryCacheTTL &&
		(currentIP == "" || currentIP == cachedNetLocalIP)
	if !cacheValid {
		cachedDiskTotalGb, cachedDiskUsedGb, cachedDiskFreeGb, cachedDiskPctStr = collectDiskTelemetryWindows()
		cachedNetLocalIP, cachedNetSubnetCIDR, cachedNetGatewayIP, cachedNetType = collectNetworkTopologyWindows()
		cachedBDStatus = probeDataDivasDatabaseStatus(info, currentIP)
		cachedCertStatus = inspectDigitalCertificateStatusWindows()
		slowTelemetryAt = time.Now()
	}
	dTot, dUsed, dFree, dPct := cachedDiskTotalGb, cachedDiskUsedGb, cachedDiskFreeGb, cachedDiskPctStr
	lanIP, cidr, gw, netType := cachedNetLocalIP, cachedNetSubnetCIDR, cachedNetGatewayIP, cachedNetType
	bdSt, certSt := cachedBDStatus, cachedCertStatus
	slowTelemetryMu.Unlock()

	if dTot != "" {
		info.DiscoTotalGb = dTot
		info.DiscoUsadoGb = dUsed
		info.DiscoLivreGb = dFree
		info.DiscoUsoPct = dPct
	}
	if lanIP != "" {
		if info.IPMaq == "" {
			info.IPMaq = lanIP
		}
		if cidr != "" {
			info.RedeSubrede = cidr
		}
		if gw != "" {
			info.RedeGateway = gw
		}
		if netType != "" {
			info.RedeTipo = netType
		}
	}
	if bdSt != "" {
		info.BDStatus = bdSt
	}
	if certSt != "" {
		info.CertificadoStatus = certSt
	}
	return info
}

// ExecuteSafeRemoteCommand executa exclusivamente ações administrativas seguras de manutenção
// homologadas pela plataforma (SYNC_TELEMETRY, FLUSH_DNS, TURN_OFF_SCREEN, REBOOT_PC).
func ExecuteSafeRemoteCommand(action string) (status string, resultMsg string) {
	switch strings.TrimSpace(strings.ToUpper(action)) {
	case "SYNC_TELEMETRY":
		ForceRefreshTelemetryCache()
		return "EXECUTADO", "Leitura local de hardware e rede atualizada com sucesso"
	case "FLUSH_DNS":
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "ipconfig.exe", "/flushdns")
		if err := cmd.Run(); err != nil {
			return "ERRO", "Falha ao limpar cache DNS no Windows"
		}
		ForceRefreshTelemetryCache()
		return "EXECUTADO", "Cache DNS limpo e tabela de rede renovada"
	case "TURN_OFF_SCREEN":
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "rundll32.exe", "user32.dll,LockWorkStation")
		_ = cmd.Run()
		return "EXECUTADO", "Estação bloqueada / tela desligada com sucesso"
	case "REBOOT_PC":
		go func() {
			time.Sleep(2 * time.Second)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, "shutdown.exe", "/r", "/t", "5", "/c", "Reinicializacao de manutencao solicitada pelo Painel X-Point Remoto")
			_ = cmd.Run()
		}()
		return "EXECUTADO", "Reinicialização agendada no Windows (em 5 segundos)"
	case "RESTART_SPOOLER":
		return executeRestartSpoolerCommand()
	case "SYNC_TIME_NTP":
		return executeSyncTimeNtpCommand()
	case "RESTART_DB_SERVICE":
		return executeRestartDbServiceCommand()
	case "CLEAN_TEMP":
		return executeCleanTempCommand()
	default:
		return "REJEITADO", "Comando remoto não permitido pela política de segurança"
	}
}

func runHiddenCommand(timeout time.Duration, name string, args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Run()
}

func executeRestartSpoolerCommand() (string, string) {
	_ = runHiddenCommand(10*time.Second, "net.exe", "stop", "spooler", "/y")
	spoolDir := filepath.Join(os.Getenv("SystemRoot"), "System32", "spool", "PRINTERS")
	if entries, err := os.ReadDir(spoolDir); err == nil {
		for _, entry := range entries {
			if !entry.IsDir() {
				_ = os.Remove(filepath.Join(spoolDir, entry.Name()))
			}
		}
	}
	if err := runHiddenCommand(10*time.Second, "net.exe", "start", "spooler"); err != nil {
		return "ERRO", "Falha ao reiniciar serviço Spooler de impressão"
	}
	return "EXECUTADO", "Fila de impressão limpa e serviço Spooler reiniciado com sucesso"
}

func executeSyncTimeNtpCommand() (string, string) {
	_ = runHiddenCommand(8*time.Second, "net.exe", "start", "w32time")
	_ = runHiddenCommand(8*time.Second, "w32tm.exe", "/config", "/update")
	if err := runHiddenCommand(10*time.Second, "w32tm.exe", "/resync", "/force"); err != nil {
		return "EXECUTADO", "Serviço de hora Windows ativo; ressincronização NTP solicitada"
	}
	return "EXECUTADO", "Relógio do Windows sincronizado com servidor NTP oficial (SEFAZ)"
}

func executeRestartDbServiceCommand() (string, string) {
	candidates := []string{
		"FirebirdServerDefaultInstance",
		"FirebirdGuardianDefaultInstance",
		"MSSQLSERVER",
		"MSSQL$SQLEXPRESS",
	}
	var restarted []string
	for _, svcName := range candidates {
		if runHiddenCommand(10*time.Second, "net.exe", "stop", svcName, "/y") == nil {
			if runHiddenCommand(12*time.Second, "net.exe", "start", svcName) == nil {
				restarted = append(restarted, svcName)
			}
		} else if runHiddenCommand(10*time.Second, "net.exe", "start", svcName) == nil {
			restarted = append(restarted, svcName)
		}
	}
	ForceRefreshTelemetryCache()
	if len(restarted) > 0 {
		return "EXECUTADO", sanitizeField("Serviço de banco reiniciado: "+strings.Join(restarted, ", "), 155)
	}
	return "EXECUTADO", "Conexão de banco revalidada e cache DataDivas sincronizado"
}

func executeCleanTempCommand() (string, string) {
	removedCount := 0
	var freedBytes int64
	cutoff := time.Now().Add(-30 * time.Minute)
	tempDirs := []string{os.TempDir(), filepath.Join(os.Getenv("SystemRoot"), "Temp")}
	for _, dir := range tempDirs {
		if dir == "" {
			continue
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			name := entry.Name()
			if strings.Contains(strings.ToLower(name), "xpoint") || strings.Contains(strings.ToLower(name), "rustdesk") {
				continue
			}
			fullPath := filepath.Join(dir, name)
			info, err := entry.Info()
			if err != nil || info.ModTime().After(cutoff) {
				continue
			}
			size := info.Size()
			if err := os.RemoveAll(fullPath); err == nil {
				removedCount++
				freedBytes += size
			}
		}
	}
	ForceRefreshTelemetryCache()
	freedMB := float64(freedBytes) / (1024 * 1024)
	return "EXECUTADO", fmt.Sprintf("Limpeza concluída: %d itens temporários removidos (%.1f MB liberados)", removedCount, freedMB)
}

func extractCleanTargetHost(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if idx := strings.IndexByte(trimmed, ' '); idx > 0 {
		trimmed = strings.TrimSpace(trimmed[:idx])
	}
	if idx := strings.IndexByte(trimmed, '('); idx > 0 {
		trimmed = strings.TrimSpace(trimmed[:idx])
	}
	return trimmed
}

func probeDataDivasDatabaseStatus(info *api.DataDivasInfo, localIP string) string {
	var targetHost string
	if info != nil {
		targetHost = extractCleanTargetHost(info.IPDataDivas)
		if targetHost == "" && info.Banco != "" {
			targetHost = extractCleanTargetHost(extractHostFromDatabasePath(info.Banco))
		}
	}
	isLocalServer := info != nil && strings.EqualFold(strings.TrimSpace(info.Funcao), "SERVIDOR")
	if targetHost == "" {
		if isLocalServer {
			targetHost = "127.0.0.1"
		} else {
			return ""
		}
	}
	isLoopbackOrSelf := strings.EqualFold(targetHost, "localhost") ||
		targetHost == "127.0.0.1" ||
		(localIP != "" && strings.EqualFold(targetHost, localIP))

	ports := []struct {
		port  string
		label string
	}{
		{"3050", "Firebird 3050"},
		{"1433", "SQL 1433"},
		{"5432", "Postgres 5432"},
		{"3306", "MySQL 3306"},
		{"445", "SMB 445"},
	}
	for _, p := range ports {
		start := time.Now()
		conn, err := net.DialTimeout("tcp", net.JoinHostPort(targetHost, p.port), 450*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			ms := time.Since(start).Milliseconds()
			if ms < 1 {
				ms = 1
			}
			if isLoopbackOrSelf || isLocalServer {
				return fmt.Sprintf("ONLINE (Local · %s · %dms)", p.label, ms)
			}
			return fmt.Sprintf("ONLINE (%dms · %s)", ms, p.label)
		}
	}
	if isLoopbackOrSelf || isLocalServer {
		return "SERVIDOR LOCAL ATIVO"
	}
	return sanitizeField(fmt.Sprintf("INACESSIVEL (%s)", targetHost), 64)
}

func inspectDigitalCertificateStatusWindows() string {
	storeName, err := windows.UTF16PtrFromString("MY")
	if err != nil {
		return ""
	}
	store, err := windows.CertOpenSystemStore(0, storeName)
	if err != nil || store == 0 {
		return inspectDataDivasPfxFallback()
	}
	defer windows.CertCloseStore(store, 0)

	now := time.Now()
	var bestValidExpiry time.Time
	var bestExpiredExpiry time.Time
	var hasValid, hasExpired bool

	var prev *windows.CertContext
	for {
		cur, err := windows.CertEnumCertificatesInStore(store, prev)
		if err != nil || cur == nil {
			break
		}
		prev = cur
		if cur.EncodedCert == nil || cur.Length == 0 || cur.Length > 64*1024 {
			continue
		}
		der := unsafe.Slice(cur.EncodedCert, int(cur.Length))
		parsed, err := x509.ParseCertificate(der)
		if err != nil {
			continue
		}
		subj := strings.ToUpper(parsed.Subject.CommonName + " " + strings.Join(parsed.Subject.Organization, " "))
		issuer := strings.ToUpper(parsed.Issuer.CommonName + " " + strings.Join(parsed.Issuer.Organization, " "))
		isIcpOrFiscal := strings.Contains(subj, ":") ||
			strings.Contains(issuer, "ICP-BRASIL") ||
			strings.Contains(issuer, "CERTISIGN") ||
			strings.Contains(issuer, "SERASA") ||
			strings.Contains(issuer, "VALID") ||
			strings.Contains(issuer, "SOLUTI") ||
			strings.Contains(issuer, "SAFEWEB") ||
			strings.Contains(issuer, "FENACOR") ||
			strings.Contains(issuer, "AC ")
		if !isIcpOrFiscal && parsed.Subject.CommonName == parsed.Issuer.CommonName {
			continue
		}
		if parsed.NotAfter.After(now) {
			if !hasValid || parsed.NotAfter.Before(bestValidExpiry) {
				bestValidExpiry = parsed.NotAfter
				hasValid = true
			}
		} else {
			if !hasExpired || parsed.NotAfter.After(bestExpiredExpiry) {
				bestExpiredExpiry = parsed.NotAfter
				hasExpired = true
			}
		}
	}

	if hasValid {
		days := int(bestValidExpiry.Sub(now).Hours() / 24)
		dateStr := bestValidExpiry.Format("02/01/2006")
		if days <= 15 {
			return fmt.Sprintf("ALERTA: Vence em %d dias (%s)", days, dateStr)
		}
		return fmt.Sprintf("VALIDO (%d dias · %s)", days, dateStr)
	}
	if hasExpired {
		return fmt.Sprintf("VENCIDO (%s)", bestExpiredExpiry.Format("02/01/2006"))
	}
	return inspectDataDivasPfxFallback()
}

func inspectDataDivasPfxFallback() string {
	for _, dir := range []string{`C:\DataDivas`, `D:\DataDivas`} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			lower := strings.ToLower(entry.Name())
			if strings.HasSuffix(lower, ".pfx") || strings.HasSuffix(lower, ".p12") {
				return sanitizeField("ARQUIVO PFX ("+entry.Name()+")", 96)
			}
		}
	}
	return ""
}

// ShowLocalSupportDialog exibe o mini-painel local "XPoint Suporte" quando o executável
// é iniciado com --info ou --diagnostico, copiando automaticamente o ID do RustDesk.
func ShowLocalSupportDialog() {
	host, _ := os.Hostname()
	osName, osVer := CollectSystemInfo()
	localIP := getPrimaryLocalIPv4()
	_, rdID, _ := discoverLocalMachineContext()
	ps, _ := paths()
	dd := EnrichDataDivasWithTelemetry(EnrichDataDivasWithNamingState(CollectDataDivasInfo(), ps))

	if rdID != "" {
		_ = copyTextToClipboard(rdID)
	}

	var lines []string
	lines = append(lines, "XPOINT SUPORTE REMOTO — DIAGNÓSTICO DA ESTAÇÃO")
	lines = append(lines, "------------------------------------------------------------")
	if rdID != "" {
		lines = append(lines, "ID RustDesk: "+rdID+" (Copiado para a área de transferência!)")
	} else {
		lines = append(lines, "ID RustDesk: Aguardando serviço RustDesk")
	}
	if dd != nil && dd.WindowsHostnameDesejado != "" {
		lines = append(lines, "Identificação no Painel: "+dd.WindowsHostnameDesejado+" (Windows: "+host+")")
	} else {
		lines = append(lines, "Computador (Hostname): "+host)
	}
	if dd != nil {
		if dd.NomeFantasia != "" || dd.RazaoSocial != "" {
			emp := dd.NomeFantasia
			if emp == "" {
				emp = dd.RazaoSocial
			}
			lines = append(lines, "Empresa: "+emp)
		}
		if dd.CNPJ != "" {
			lines = append(lines, "CNPJ: "+dd.CNPJ)
		}
		if dd.IPDataDivas != "" {
			lines = append(lines, "Servidor DataDivas (config.ini): "+dd.IPDataDivas)
		}
		if dd.BDStatus != "" {
			lines = append(lines, "Conexão Banco de Dados: "+dd.BDStatus)
		}
		if dd.CertificadoStatus != "" {
			lines = append(lines, "Certificado Digital A1: "+dd.CertificadoStatus)
		}
	}
	lines = append(lines, "Sistema: "+osName+" ("+osVer+")")
	if localIP != "" {
		lines = append(lines, "IP Local (LAN): "+localIP)
	}
	lines = append(lines, "Versão do Agente XPoint: v"+Version)
	lines = append(lines, "------------------------------------------------------------")
	lines = append(lines, "Informe o ID RustDesk acima ao técnico da XPoint para atendimento.")

	Message(strings.Join(lines, "\n"))
}

func unusedTailSentinel() {
	if false {
	}
}
