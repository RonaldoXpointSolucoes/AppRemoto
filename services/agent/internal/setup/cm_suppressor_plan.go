package setup

import (
	"path/filepath"
	"strings"
)

// parseWindowsCommandLineArgs tokenizes a Windows command line following the
// CreateProcess/CommandLineToArgvW quoting rules without requiring Win32 FFI.
func parseWindowsCommandLineArgs(cmdLine string) []string {
	var args []string
	var cur strings.Builder
	inArg := false
	inQuotes := false
	backslashes := 0

	flushBackslashes := func(count int) {
		for i := 0; i < count; i++ {
			cur.WriteByte('\\')
		}
	}

	for i := 0; i < len(cmdLine); i++ {
		ch := cmdLine[i]
		if ch == '\\' {
			backslashes++
			inArg = true
			continue
		}
		if ch == '"' {
			flushBackslashes(backslashes / 2)
			escaped := backslashes%2 == 1
			backslashes = 0
			inArg = true
			if escaped {
				cur.WriteByte('"')
				continue
			}
			// Doubled closing quotes inside quoted mode emit a literal quote on Windows.
			if inQuotes && i+1 < len(cmdLine) && cmdLine[i+1] == '"' {
				cur.WriteByte('"')
				i++
				continue
			}
			inQuotes = !inQuotes
			continue
		}
		if backslashes > 0 {
			flushBackslashes(backslashes)
			backslashes = 0
		}
		if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') && !inQuotes {
			if inArg {
				args = append(args, cur.String())
				cur.Reset()
				inArg = false
			}
			continue
		}
		inArg = true
		cur.WriteByte(ch)
	}
	if backslashes > 0 {
		flushBackslashes(backslashes)
	}
	if inArg {
		args = append(args, cur.String())
	}
	return args
}

// isRustDeskCMCommandLine matches only RustDesk Connection Manager helper
// processes (--cm / --cm-no-ui) so main viewer, tray and service UI are never hidden.
func isRustDeskCMCommandLine(exePath, cmdLine string) bool {
	base := strings.TrimSpace(filepath.Base(strings.Trim(strings.TrimSpace(exePath), `"`)))
	if !strings.EqualFold(base, "rustdesk.exe") {
		return false
	}
	args := parseWindowsCommandLineArgs(cmdLine)
	if len(args) < 2 {
		return false
	}
	for _, arg := range args[1:] {
		trimmed := strings.TrimSpace(arg)
		if trimmed == "--cm" || trimmed == "--cm-no-ui" {
			return true
		}
	}
	return false
}
