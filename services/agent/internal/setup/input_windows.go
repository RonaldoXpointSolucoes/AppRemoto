//go:build windows

package setup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/RonaldoXpointSolucoes/AppRemoto/services/agent/internal/rustdesk"
	"golang.org/x/sys/windows"
)

var ErrInputCancelled = errors.New("installation cancelled before changes")

const (
	wmAppDiagDone = 0x8001

	wmPaint          = 0x000F
	wmEraseBkgnd     = 0x0014
	wmDrawItem       = 0x002B
	wmCtlColorEdit   = 0x0133
	wmCtlColorBtn    = 0x0135
	wmCtlColorStatic = 0x0138

	enSetFocus  = 0x0100
	enKillFocus = 0x0200
	enChange    = 0x0300
	emLimitText = 0x00C5
	emSetSel    = 0x00B1

	bsOwnerDraw = 0x0000000B
	odsSelected = 0x0001
	odsDisabled = 0x0004

	dtCenter     = 0x0001
	dtVCenter    = 0x0004
	dtSingleLine = 0x0020
)

type winRect struct {
	Left, Top, Right, Bottom int32
}

type paintStruct struct {
	Hdc         uintptr
	Erase       int32
	RcPaint     winRect
	Restore     int32
	IncUpdate   int32
	RgbReserved [32]byte
}

type drawItemStruct struct {
	CtlType    uint32
	CtlID      uint32
	ItemID     uint32
	ItemAction uint32
	ItemState  uint32
	HwndItem   uintptr
	Hdc        uintptr
	RcItem     winRect
	ItemData   uintptr
}

type quickChipOption struct {
	ID    uint16
	Label string
	X, W  int
}

func rgb(r, g, b byte) uintptr {
	return uintptr(uint32(r) | (uint32(g) << 8) | (uint32(b) << 16))
}

// computeUIScale detects monitor DPI (100%/125%/150%/175%/200%) and work area
// so the installer window and fonts are always large, crisp and legible while
// never overflowing smaller screens.
func computeUIScale(user, gdi *windows.LazyDLL, baseW, baseH int) (func(int) int, winRect) {
	dpiScale := 1.0
	if getDC := user.NewProc("GetDC"); getDC.Find() == nil {
		if hdc, _, _ := getDC.Call(0); hdc != 0 {
			if getCaps := gdi.NewProc("GetDeviceCaps"); getCaps.Find() == nil {
				if dpiX, _, _ := getCaps.Call(hdc, 88); dpiX >= 96 { // LOGPIXELSX = 88
					dpiScale = float64(dpiX) / 96.0
				}
			}
			user.NewProc("ReleaseDC").Call(0, hdc)
		}
	}

	var workArea winRect
	spiOk, _, _ := user.NewProc("SystemParametersInfoW").Call(0x0030, 0, uintptr(unsafe.Pointer(&workArea)), 0)
	if spiOk == 0 || workArea.Right <= workArea.Left || workArea.Bottom <= workArea.Top {
		sx, _, _ := user.NewProc("GetSystemMetrics").Call(0)
		sy, _, _ := user.NewProc("GetSystemMetrics").Call(1)
		workArea = winRect{Left: 0, Top: 0, Right: int32(sx), Bottom: int32(sy)}
	}

	workW := float64(workArea.Right - workArea.Left)
	workH := float64(workArea.Bottom - workArea.Top)

	scale := dpiScale
	// Em monitores Full HD/QHD com escala 100%, amplia suavemente para manter ótima leitura
	if workW >= 1600 && workH >= 900 {
		comfortScale := math.Min(workW/1500.0, workH/860.0)
		if comfortScale > scale {
			scale = math.Min(comfortScale, dpiScale*1.25)
		}
	}

	// Garante que a janela inteira (incluindo barra de título) nunca ultrapasse a área útil
	maxScaleW := (workW - 40.0) / float64(baseW)
	maxScaleH := (workH - 72.0) / float64(baseH)
	maxFit := math.Min(maxScaleW, maxScaleH)
	if maxFit > 0.75 && scale > maxFit {
		scale = maxFit
	}
	if scale < 0.85 {
		scale = 0.85
	}

	sc := func(v int) int {
		if v == 0 {
			return 0
		}
		if v < 0 {
			return -int(math.Round(float64(-v) * scale))
		}
		return int(math.Round(float64(v) * scale))
	}
	return sc, workArea
}

func enableModernWindowFrame(hwnd uintptr) {
	dwm := windows.NewLazySystemDLL("dwmapi.dll")
	setAttr := dwm.NewProc("DwmSetWindowAttribute")
	if setAttr.Find() != nil {
		return
	}
	// DWMWA_WINDOW_CORNER_PREFERENCE (33) = DWMWCP_ROUND (2)
	cornerPref := uint32(2)
	setAttr.Call(hwnd, 33, uintptr(unsafe.Pointer(&cornerPref)), 4)
}

func discoverLocalMachineContext() (deviceUUID string, rustdeskID string, currentHost string) {
	currentHost, _ = os.Hostname()
	if ps, err := paths(); err == nil {
		cleanupNonSystemIdentityDir(ps.Agent)
		if raw, readErr := readIdentityUUIDReadOnly(filepath.Join(ps.Agent, "identity.json")); readErr == nil {
			deviceUUID = raw
		}
	}
	if rdPath, err := findInstalledRustDesk(); err == nil {
		if rd, err := rustdesk.NewClient(nil, rustdesk.Options{ExecutablePath: rdPath, CommandTimeout: 5 * time.Second}); err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			if info, err := rd.Discover(ctx); err == nil {
				rustdeskID = info.ID
			}
			cancel()
		}
	}
	return deviceUUID, rustdeskID, currentHost
}

func promptInstallation(report *Report, _ GenericProvisioning) (*InstallationInput, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	user := windows.NewLazySystemDLL("user32.dll")
	kernel := windows.NewLazySystemDLL("kernel32.dll")
	gdi := windows.NewLazySystemDLL("gdi32.dll")

	if dpiProc := user.NewProc("SetProcessDPIAware"); dpiProc.Find() == nil {
		dpiProc.Call()
	}

	const baseW, baseH = 860, 620
	sc, workArea := computeUIScale(user, gdi, baseW, baseH)

	create := user.NewProc("CreateWindowExW")
	def := user.NewProc("DefWindowProcW")
	send := user.NewProc("SendMessageW")
	invalidate := user.NewProc("InvalidateRect")

	// Leitura 100% silenciosa em segundo plano (nunca exibida na tela do instalador)
	dataDivas := CollectDataDivasInfo()
	silentCnpj := ""
	silentRazao := ""
	silentFantasia := ""
	if dataDivas != nil {
		if d := NormalizeCnpjDigits(dataDivas.CNPJ); IsValidCnpj14(d) {
			silentCnpj = d
		}
		silentRazao = strings.TrimSpace(dataDivas.RazaoSocial)
		silentFantasia = strings.TrimSpace(dataDivas.NomeFantasia)
	}
	if ps, err := paths(); err == nil {
		if savedState, err := LoadNamingState(ps); err == nil {
			if silentCnpj == "" && IsValidCnpj14(savedState.Cnpj) {
				silentCnpj = NormalizeCnpjDigits(savedState.Cnpj)
			}
			if silentRazao == "" && savedState.RazaoSocial != "" {
				silentRazao = savedState.RazaoSocial
			}
			if silentFantasia == "" && savedState.NomeFantasia != "" {
				silentFantasia = savedState.NomeFantasia
			}
		}
	}

	// Paleta SaaS Premium de Alto Contraste & Legibilidade
	colCanvasBg := rgb(241, 245, 249)       // #F1F5F9 Cool Slate Canvas
	colHeaderBg := rgb(15, 23, 42)          // #0F172A Deep Navy Slate Header
	colHeaderAccent := rgb(16, 185, 129)    // #10B981 Emerald Top Stripe
	colMonogramBg := rgb(30, 41, 59)        // #1E293B Brand Monogram Surface
	colMonogramBrd := rgb(16, 185, 129)     // #10B981 Brand Monogram Border
	colBadgeBg := rgb(6, 78, 59)            // #064E3B Dark Emerald Pill
	colBadgeBorder := rgb(16, 185, 129)     // #10B981 Emerald Pill Border
	colCardShadow := rgb(226, 232, 240)     // #E2E8F0 Soft Elevation Shadow
	colCardBg := rgb(255, 255, 255)         // #FFFFFF Pure White Card
	colCardBorder := rgb(203, 213, 225)     // #CBD5E1 Card Border
	colInputBg := rgb(255, 255, 255)        // #FFFFFF Input Interior
	colInputBorder := rgb(148, 163, 184)    // #94A3B8 Resting Input Border
	colInputFocus := rgb(2, 132, 199)       // #0284C7 Active Focus Ring
	colPreviewWaitBg := rgb(240, 249, 255)  // #F0F9FF Waiting Info Pill
	colPreviewWaitBrd := rgb(125, 211, 252) // #7DD3FC Waiting Info Border
	colPreviewOkBg := rgb(236, 253, 245)    // #ECFDF5 Ready Emerald Pill
	colPreviewOkBrd := rgb(110, 231, 183)   // #6EE7B7 Ready Emerald Border

	createSolidBrush := gdi.NewProc("CreateSolidBrush")
	deleteObject := gdi.NewProc("DeleteObject")

	brushCanvas, _, _ := createSolidBrush.Call(colCanvasBg)
	brushHeader, _, _ := createSolidBrush.Call(colHeaderBg)
	brushHeaderAccent, _, _ := createSolidBrush.Call(colHeaderAccent)
	brushMonogram, _, _ := createSolidBrush.Call(colMonogramBg)
	brushBadge, _, _ := createSolidBrush.Call(colBadgeBg)
	brushCardShadow, _, _ := createSolidBrush.Call(colCardShadow)
	brushCard, _, _ := createSolidBrush.Call(colCardBg)
	brushInput, _, _ := createSolidBrush.Call(colInputBg)
	brushPreviewWait, _, _ := createSolidBrush.Call(colPreviewWaitBg)
	brushPreviewOk, _, _ := createSolidBrush.Call(colPreviewOkBg)

	for _, b := range []uintptr{
		brushCanvas, brushHeader, brushHeaderAccent, brushMonogram, brushBadge,
		brushCardShadow, brushCard, brushInput, brushPreviewWait, brushPreviewOk,
	} {
		if b != 0 {
			defer deleteObject.Call(b)
		}
	}

	chips := []quickChipOption{
		{ID: 21, Label: "Caixa 01", X: 60, W: 116},
		{ID: 22, Label: "Caixa 02", X: 188, W: 116},
		{ID: 23, Label: "Servidor", X: 316, W: 116},
		{ID: 24, Label: "Balcão", X: 444, W: 108},
		{ID: 25, Label: "Financeiro", X: 564, W: 132},
	}
	chipHandles := make([]uintptr, len(chips))

	var (
		brandMonoCtrl                  uintptr
		headerTitleCtrl, headerSubCtrl uintptr
		badgeTitleCtrl, badgeSubCtrl   uintptr
		lblCompany, hintCompany        uintptr
		lblMachine, hintMachine        uintptr
		companyEdit, machineEdit       uintptr
		previewCtrl, statusLabel       uintptr
		footerCtrl                     uintptr
		checkBtn, logBtn               uintptr
		installBtn, cancelBtn          uintptr
	)

	var (
		busy          atomic.Bool
		selected      *InstallationInput
		focusedEditID uint16
		previewReady  bool
		statusTone    int // 0=neutral, 1=ok, 2=warn/error
		primaryFont   uintptr
		secondaryFont uintptr
		chipFont      uintptr
	)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	setText := func(ctrl uintptr, text string) {
		if ctrl == 0 {
			return
		}
		user.NewProc("SetWindowTextW").Call(ctrl, uintptr(unsafe.Pointer(ptr(text))))
		invalidate.Call(ctrl, 0, 1)
	}

	updateLivePreview := func(hwnd uintptr) {
		comp := cleanHumanLabel(readControlText(user, companyEdit))
		mach := cleanHumanLabel(readControlText(user, machineEdit))
		wasReady := previewReady
		if comp != "" && mach != "" {
			previewReady = true
			composed := ComposeInstallerDisplayName(comp, mach)
			setText(previewCtrl, "✓  Aparecerá no painel do suporte como:   "+composed)
		} else if comp != "" {
			previewReady = false
			setText(previewCtrl, "💡 Agora digite o nome deste computador (ou clique em uma opção rápida acima).")
		} else if mach != "" {
			previewReady = false
			setText(previewCtrl, "💡 Falta apenas informar o nome da sua empresa no primeiro campo.")
		} else {
			previewReady = false
			setText(previewCtrl, "💡 Digite o nome da empresa e do computador para concluir em segundos.")
		}
		if wasReady != previewReady && hwnd != 0 {
			rc := winRect{Left: int32(sc(54)), Top: int32(sc(440)), Right: int32(sc(806)), Bottom: int32(sc(498))}
			invalidate.Call(hwnd, uintptr(unsafe.Pointer(&rc)), 0)
		}
		for _, ch := range chipHandles {
			if ch != 0 {
				invalidate.Call(ch, 0, 0)
			}
		}
	}

	procedure := syscall.NewCallback(func(hwnd uintptr, msg uint32, wparam, lparam uintptr) uintptr {
		switch msg {
		case wmEraseBkgnd:
			var rc winRect
			user.NewProc("GetClientRect").Call(hwnd, uintptr(unsafe.Pointer(&rc)))
			user.NewProc("FillRect").Call(wparam, uintptr(unsafe.Pointer(&rc)), brushCanvas)
			return 1

		case wmPaint:
			var ps paintStruct
			hdc, _, _ := user.NewProc("BeginPaint").Call(hwnd, uintptr(unsafe.Pointer(&ps)))
			if hdc != 0 {
				var rc winRect
				user.NewProc("GetClientRect").Call(hwnd, uintptr(unsafe.Pointer(&rc)))
				user.NewProc("FillRect").Call(hdc, uintptr(unsafe.Pointer(&rc)), brushCanvas)

				headerRect := winRect{Left: 0, Top: 0, Right: rc.Right, Bottom: int32(sc(112))}
				user.NewProc("FillRect").Call(hdc, uintptr(unsafe.Pointer(&headerRect)), brushHeader)
				accentRect := winRect{Left: 0, Top: 0, Right: rc.Right, Bottom: int32(sc(5))}
				user.NewProc("FillRect").Call(hdc, uintptr(unsafe.Pointer(&accentRect)), brushHeaderAccent)

				createPen := gdi.NewProc("CreatePen")
				selectObj := gdi.NewProc("SelectObject")
				roundRect := gdi.NewProc("RoundRect")

				drawRoundedBox := func(left, top, right, bottom, radius int, borderCol uintptr, borderWidth int, fillBrush uintptr) {
					bw := borderWidth
					if bw > 1 {
						bw = sc(borderWidth)
						if bw < 2 {
							bw = 2
						}
					}
					pen, _, _ := createPen.Call(0, uintptr(bw), borderCol)
					oldPen, _, _ := selectObj.Call(hdc, pen)
					oldBrush, _, _ := selectObj.Call(hdc, fillBrush)
					r := uintptr(sc(radius))
					roundRect.Call(hdc, uintptr(sc(left)), uintptr(sc(top)), uintptr(sc(right)), uintptr(sc(bottom)), r, r)
					selectObj.Call(hdc, oldBrush)
					selectObj.Call(hdc, oldPen)
					deleteObject.Call(pen)
				}

				// Brand Monogram Box (XP) + Right Security Pill
				drawRoundedBox(32, 29, 86, 83, 14, colMonogramBrd, 1, brushMonogram)
				drawRoundedBox(578, 24, 828, 88, 16, colBadgeBorder, 1, brushBadge)

				// Soft Card Elevation Shadow + Main Pure White Card
				drawRoundedBox(34, 136, 830, 512, 22, colCardShadow, 1, brushCardShadow)
				drawRoundedBox(32, 132, 828, 508, 22, colCardBorder, 1, brushCard)

				// Input 1 Rounded Frame (Nome da sua Empresa)
				if focusedEditID == 11 {
					drawRoundedBox(60, 210, 800, 262, 12, colInputFocus, 2, brushInput)
				} else {
					drawRoundedBox(60, 210, 800, 262, 12, colInputBorder, 1, brushInput)
				}

				// Input 2 Rounded Frame (Nome deste Computador)
				if focusedEditID == 12 {
					drawRoundedBox(60, 336, 800, 388, 12, colInputFocus, 2, brushInput)
				} else {
					drawRoundedBox(60, 336, 800, 388, 12, colInputBorder, 1, brushInput)
				}

				// Live Preview Banner
				if previewReady {
					drawRoundedBox(60, 446, 800, 492, 14, colPreviewOkBrd, 1, brushPreviewOk)
				} else {
					drawRoundedBox(60, 446, 800, 492, 14, colPreviewWaitBrd, 1, brushPreviewWait)
				}

				user.NewProc("EndPaint").Call(hwnd, uintptr(unsafe.Pointer(&ps)))
			}
			return 0

		case wmDrawItem:
			dis := (*drawItemStruct)(unsafe.Pointer(lparam))
			if dis != nil && dis.CtlType == 4 { // ODT_BUTTON
				isPressed := (dis.ItemState & odsSelected) != 0
				isDisabled := (dis.ItemState & odsDisabled) != 0

				var bgCol, borderCol, textCol uintptr
				radius := sc(14)
				useFont := secondaryFont

				switch {
				case dis.CtlID == 1: // Botão Primário: Confirmar e Instalar
					useFont = primaryFont
					if isDisabled {
						bgCol = rgb(167, 243, 208)
						borderCol = rgb(167, 243, 208)
						textCol = rgb(255, 255, 255)
					} else if isPressed {
						bgCol = rgb(4, 120, 87)
						borderCol = rgb(4, 120, 87)
						textCol = rgb(255, 255, 255)
					} else {
						bgCol = rgb(5, 150, 105)
						borderCol = rgb(4, 120, 87)
						textCol = rgb(255, 255, 255)
					}
				case dis.CtlID >= 21 && dis.CtlID <= 25: // Pílulas rápidas de nome do PC
					radius = sc(18)
					useFont = chipFont
					btnLabel := readControlText(user, dis.HwndItem)
					curMach := cleanHumanLabel(readControlText(user, machineEdit))
					isActiveChip := curMach != "" && strings.EqualFold(curMach, btnLabel)
					if isDisabled {
						bgCol = rgb(248, 250, 252)
						borderCol = rgb(226, 232, 240)
						textCol = rgb(148, 163, 184)
					} else if isActiveChip || isPressed {
						bgCol = rgb(224, 242, 254)
						borderCol = rgb(2, 132, 199)
						textCol = rgb(3, 105, 161)
					} else {
						bgCol = rgb(248, 250, 252)
						borderCol = rgb(148, 163, 184)
						textCol = rgb(30, 41, 59)
					}
				default: // Botões Secundários (Testar Rede, Ver Log, Cancelar)
					if isDisabled {
						bgCol = rgb(241, 245, 249)
						borderCol = rgb(226, 232, 240)
						textCol = rgb(148, 163, 184)
					} else if isPressed {
						bgCol = rgb(226, 232, 240)
						borderCol = rgb(148, 163, 184)
						textCol = rgb(15, 23, 42)
					} else {
						bgCol = rgb(255, 255, 255)
						borderCol = rgb(148, 163, 184)
						textCol = rgb(30, 41, 59)
					}
				}

				parentBrush := brushCanvas
				if dis.CtlID >= 21 && dis.CtlID <= 25 {
					parentBrush = brushCard
				}
				user.NewProc("FillRect").Call(dis.Hdc, uintptr(unsafe.Pointer(&dis.RcItem)), parentBrush)

				btnBrush, _, _ := createSolidBrush.Call(bgCol)
				btnPen, _, _ := gdi.NewProc("CreatePen").Call(0, 1, borderCol)
				oldPen, _, _ := gdi.NewProc("SelectObject").Call(dis.Hdc, btnPen)
				oldBrush, _, _ := gdi.NewProc("SelectObject").Call(dis.Hdc, btnBrush)
				gdi.NewProc("RoundRect").Call(
					dis.Hdc,
					uintptr(dis.RcItem.Left),
					uintptr(dis.RcItem.Top),
					uintptr(dis.RcItem.Right),
					uintptr(dis.RcItem.Bottom),
					uintptr(radius),
					uintptr(radius),
				)
				gdi.NewProc("SelectObject").Call(dis.Hdc, oldBrush)
				gdi.NewProc("SelectObject").Call(dis.Hdc, oldPen)
				deleteObject.Call(btnPen)
				deleteObject.Call(btnBrush)

				btnText := readControlText(user, dis.HwndItem)
				gdi.NewProc("SetBkMode").Call(dis.Hdc, 1) // TRANSPARENT
				gdi.NewProc("SetTextColor").Call(dis.Hdc, textCol)
				var oldFont uintptr
				if useFont != 0 {
					oldFont, _, _ = gdi.NewProc("SelectObject").Call(dis.Hdc, useFont)
				}
				tr := dis.RcItem
				user.NewProc("DrawTextW").Call(
					dis.Hdc,
					uintptr(unsafe.Pointer(ptr(btnText))),
					^uintptr(0),
					uintptr(unsafe.Pointer(&tr)),
					dtCenter|dtVCenter|dtSingleLine,
				)
				if oldFont != 0 {
					gdi.NewProc("SelectObject").Call(dis.Hdc, oldFont)
				}
				return 1
			}

		case wmCtlColorStatic:
			gdi.NewProc("SetBkMode").Call(wparam, 2) // OPAQUE
			setTextColor := gdi.NewProc("SetTextColor")
			setBkColor := gdi.NewProc("SetBkColor")
			switch lparam {
			case brandMonoCtrl:
				setTextColor.Call(wparam, rgb(52, 211, 153))
				setBkColor.Call(wparam, colMonogramBg)
				return brushMonogram
			case headerTitleCtrl:
				setTextColor.Call(wparam, rgb(255, 255, 255))
				setBkColor.Call(wparam, colHeaderBg)
				return brushHeader
			case headerSubCtrl:
				setTextColor.Call(wparam, rgb(203, 213, 225))
				setBkColor.Call(wparam, colHeaderBg)
				return brushHeader
			case badgeTitleCtrl:
				setTextColor.Call(wparam, rgb(52, 211, 153))
				setBkColor.Call(wparam, colBadgeBg)
				return brushBadge
			case badgeSubCtrl:
				setTextColor.Call(wparam, rgb(209, 250, 229))
				setBkColor.Call(wparam, colBadgeBg)
				return brushBadge
			case lblCompany, lblMachine:
				setTextColor.Call(wparam, rgb(15, 23, 42))
				setBkColor.Call(wparam, colCardBg)
				return brushCard
			case hintCompany, hintMachine:
				setTextColor.Call(wparam, rgb(71, 85, 105))
				setBkColor.Call(wparam, colCardBg)
				return brushCard
			case previewCtrl:
				if previewReady {
					setTextColor.Call(wparam, rgb(6, 95, 70))
					setBkColor.Call(wparam, colPreviewOkBg)
					return brushPreviewOk
				}
				setTextColor.Call(wparam, rgb(3, 105, 161))
				setBkColor.Call(wparam, colPreviewWaitBg)
				return brushPreviewWait
			case statusLabel:
				switch statusTone {
				case 1:
					setTextColor.Call(wparam, rgb(5, 150, 105))
				case 2:
					setTextColor.Call(wparam, rgb(185, 28, 28))
				default:
					setTextColor.Call(wparam, rgb(51, 65, 85))
				}
				setBkColor.Call(wparam, colCanvasBg)
				return brushCanvas
			case footerCtrl:
				setTextColor.Call(wparam, rgb(100, 116, 139))
				setBkColor.Call(wparam, colCanvasBg)
				return brushCanvas
			default:
				setTextColor.Call(wparam, rgb(15, 23, 42))
				setBkColor.Call(wparam, colCardBg)
				return brushCard
			}

		case wmCtlColorEdit:
			gdi.NewProc("SetBkMode").Call(wparam, 2)
			gdi.NewProc("SetBkColor").Call(wparam, colInputBg)
			gdi.NewProc("SetTextColor").Call(wparam, rgb(15, 23, 42))
			return brushInput

		case wmCtlColorBtn:
			gdi.NewProc("SetBkMode").Call(wparam, 1)
			return brushCanvas

		case 0x0111: // WM_COMMAND
			id := uint16(wparam & 0xFFFF)
			notif := uint16((wparam >> 16) & 0xFFFF)

			if id == 11 || id == 12 {
				switch notif {
				case enSetFocus:
					focusedEditID = id
					rc := winRect{Left: int32(sc(54)), Top: int32(sc(204)), Right: int32(sc(806)), Bottom: int32(sc(394))}
					invalidate.Call(hwnd, uintptr(unsafe.Pointer(&rc)), 0)
					return 0
				case enKillFocus:
					if focusedEditID == id {
						focusedEditID = 0
						rc := winRect{Left: int32(sc(54)), Top: int32(sc(204)), Right: int32(sc(806)), Bottom: int32(sc(394))}
						invalidate.Call(hwnd, uintptr(unsafe.Pointer(&rc)), 0)
					}
					return 0
				case enChange:
					if statusTone == 2 {
						statusTone = 0
						setText(statusLabel, "")
					}
					updateLivePreview(hwnd)
					return 0
				}
			}

			// Chips rápidos de sugestão de nome do PC
			if id >= 21 && id <= 25 && notif == 0 {
				for _, chip := range chips {
					if chip.ID == id {
						setText(machineEdit, chip.Label)
						n := uintptr(len([]rune(chip.Label)))
						user.NewProc("SetFocus").Call(machineEdit)
						send.Call(machineEdit, emSetSel, n, n)
						updateLivePreview(hwnd)
						break
					}
				}
				return 0
			}

			switch id {
			case 1: // Confirmar e Instalar
				if notif != 0 || busy.Load() {
					return 0
				}
				companyText := cleanHumanLabel(readControlText(user, companyEdit))
				machineText := cleanHumanLabel(readControlText(user, machineEdit))

				if companyText == "" {
					statusTone = 2
					setText(statusLabel, "⚠️ Digite o nome da sua empresa para continuar.")
					user.NewProc("SetFocus").Call(companyEdit)
					return 0
				}
				if machineText == "" {
					statusTone = 2
					setText(statusLabel, "⚠️ Digite o nome deste computador (ou clique em uma opção rápida acima).")
					user.NewProc("SetFocus").Call(machineEdit)
					return 0
				}

				displayName := ComposeInstallerDisplayName(companyText, machineText)
				if !validInstallationName(companyText) || !validInstallationName(displayName) {
					statusTone = 2
					setText(statusLabel, "⚠️ Use nomes simples sem caracteres especiais de controle.")
					return 0
				}

				razao := silentRazao
				if razao == "" {
					razao = companyText
				}
				fantasia := silentFantasia
				if fantasia == "" {
					fantasia = companyText
				}
				desiredHost := NormalizeWindowsHostname(machineText)
				if desiredHost == "" {
					desiredHost = NormalizeWindowsHostname(companyText)
				}

				selected = &InstallationInput{
					CompanyName:       companyText,
					DeviceDisplayName: displayName,
					Cnpj:              silentCnpj,
					RazaoSocial:       razao,
					NomeFantasia:      fantasia,
					Role:              InferRoleFromName(machineText),
					DesiredHostname:   desiredHost,
					OperationMode:     "NEW_INSTALL",
					RenameWindows:     false,
					ReservationID:     "",
				}
				cancel()
				user.NewProc("DestroyWindow").Call(hwnd)
				return 0

			case 2: // Cancelar
				if notif != 0 {
					return 0
				}
				cancel()
				user.NewProc("DestroyWindow").Call(hwnd)
				return 0

			case 3: // Testar Rede
				if notif != 0 || !busy.CompareAndSwap(false, true) {
					return 0
				}
				user.NewProc("EnableWindow").Call(checkBtn, 0)
				statusTone = 0
				setText(statusLabel, "🔄 Testando comunicação criptografada com os servidores XPoint…")
				go func() {
					failed := runDiagnostics(ctx, report)
					code := uintptr(0)
					if failed {
						code = 1
					}
					user.NewProc("PostMessageW").Call(hwnd, wmAppDiagDone, code, 0)
				}()
				return 0

			case 4: // Ver Log
				if notif != 0 {
					return 0
				}
				OpenLog(report)
				return 0
			}

		case wmAppDiagDone:
			busy.Store(false)
			user.NewProc("EnableWindow").Call(checkBtn, 1)
			if wparam == 0 {
				statusTone = 1
				setText(statusLabel, "✅ Conexão verificada com sucesso! Internet e servidores XPoint acessíveis.")
			} else {
				statusTone = 2
				setText(statusLabel, "⚠️ Falha em um dos testes de conexão. Verifique a internet ou consulte Ver Log.")
			}
			return 0

		case 0x0010: // WM_CLOSE
			cancel()
			user.NewProc("DestroyWindow").Call(hwnd)
			return 0

		case 0x0002: // WM_DESTROY
			user.NewProc("PostQuitMessage").Call(0)
			return 0
		}
		r, _, _ := def.Call(hwnd, uintptr(msg), wparam, lparam)
		return r
	})

	instance, _, _ := kernel.NewProc("GetModuleHandleW").Call(0)
	icon, _, _ := user.NewProc("LoadIconW").Call(instance, 1)
	if icon == 0 {
		icon, _, _ = user.NewProc("LoadIconW").Call(0, 32512)
	}
	name := ptr("XPointRemoteSetupInputV2")
	wc := windowClass{
		Size:       uint32(unsafe.Sizeof(windowClass{})),
		Procedure:  procedure,
		Instance:   instance,
		Icon:       icon,
		SmallIcon:  icon,
		Background: brushCanvas,
		Name:       name,
	}
	if atom, _, _ := user.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&wc))); atom == 0 {
		return nil, errors.New("input window unavailable")
	}
	defer user.NewProc("UnregisterClassW").Call(uintptr(unsafe.Pointer(name)), instance)

	style := uint32(0x10C80000) // WS_VISIBLE | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX
	desiredClient := winRect{Left: 0, Top: 0, Right: int32(sc(baseW)), Bottom: int32(sc(baseH))}
	user.NewProc("AdjustWindowRectEx").Call(uintptr(unsafe.Pointer(&desiredClient)), uintptr(style), 0, 0)
	winW := int(desiredClient.Right - desiredClient.Left)
	winH := int(desiredClient.Bottom - desiredClient.Top)

	posX := int(workArea.Left) + (int(workArea.Right-workArea.Left)-winW)/2
	posY := int(workArea.Top) + (int(workArea.Bottom-workArea.Top)-winH)/2
	if posX < int(workArea.Left) {
		posX = int(workArea.Left)
	}
	if posY < int(workArea.Top) {
		posY = int(workArea.Top)
	}

	hwnd, _, _ := create.Call(
		0,
		uintptr(unsafe.Pointer(name)),
		uintptr(unsafe.Pointer(ptr("XPoint Remote — Ativar Suporte Remoto (v"+Version+")"))),
		uintptr(style),
		uintptr(posX),
		uintptr(posY),
		uintptr(winW),
		uintptr(winH),
		0,
		0,
		instance,
		0,
	)
	if hwnd == 0 {
		return nil, errors.New("input window unavailable")
	}
	enableModernWindowFrame(hwnd)
	if icon != 0 {
		send.Call(hwnd, 0x80, 1, icon)
		send.Call(hwnd, 0x80, 0, icon)
	}

	makeFont := func(logicalPx int, weight uintptr) uintptr {
		f, _, _ := gdi.NewProc("CreateFontW").Call(
			uintptr(int32ToPtr(int32(sc(logicalPx)))),
			0, 0, 0, weight, 0, 0, 0, 1, 0, 0, 5, 0,
			uintptr(unsafe.Pointer(ptr("Segoe UI"))),
		)
		return f
	}

	headerFont := makeFont(-26, 700)
	headerSubFont := makeFont(-15, 400)
	monoBrandFont := makeFont(-20, 800)
	badgeTitleFont := makeFont(-14, 700)
	badgeSubFont := makeFont(-13, 500)
	labelFont := makeFont(-18, 700)
	hintFont := makeFont(-15, 400)
	inputFont := makeFont(-20, 600)
	previewFont := makeFont(-15, 700)
	primaryFont = makeFont(-16, 700)
	secondaryFont = makeFont(-15, 600)
	chipFont = makeFont(-15, 600)
	statusFont := makeFont(-14, 700)
	footerFont := makeFont(-13, 400)

	for _, f := range []uintptr{
		headerFont, headerSubFont, monoBrandFont, badgeTitleFont, badgeSubFont,
		labelFont, hintFont, inputFont, previewFont, primaryFont, secondaryFont,
		chipFont, statusFont, footerFont,
	} {
		if f != 0 {
			defer deleteObject.Call(f)
		}
	}

	controlScaled := func(class, text string, x, y, w, h int, id uintptr, extra uint32, f uintptr) uintptr {
		styleFlags := uint32(0x50000000) | extra
		if class == "STATIC" {
			styleFlags |= 0x00000080 // SS_NOPREFIX
		}
		value, _, _ := create.Call(
			0,
			uintptr(unsafe.Pointer(ptr(class))),
			uintptr(unsafe.Pointer(ptr(text))),
			uintptr(styleFlags),
			uintptr(sc(x)),
			uintptr(sc(y)),
			uintptr(sc(w)),
			uintptr(sc(h)),
			hwnd,
			id,
			instance,
			0,
		)
		if f != 0 && value != 0 {
			send.Call(value, 0x30, f, 0)
		}
		return value
	}

	// 1. Cabeçalho Amplo Dark Slate + Selo de Conexão Segura
	brandMonoCtrl = controlScaled("STATIC", "XP", 38, 43, 42, 28, 0, dtCenter, monoBrandFont)
	headerTitleCtrl = controlScaled("STATIC", "Ativar Suporte Remoto", 104, 23, 460, 36, 0, 0, headerFont)
	headerSubCtrl = controlScaled("STATIC", "Identifique sua empresa e este PC em segundos", 104, 63, 464, 24, 0, 0, headerSubFont)

	badgeTitleCtrl = controlScaled("STATIC", "● CONEXÃO SEGURA", 598, 34, 214, 21, 0, 0, badgeTitleFont)
	badgeSubCtrl = controlScaled("STATIC", "Criptografia TLS Ativa", 598, 57, 214, 20, 0, 0, badgeSubFont)

	// 2. Card Principal Amplo & Legível (Apenas Empresa + Nome do Computador)
	lblCompany = controlScaled("STATIC", "Nome da sua Empresa", 60, 154, 740, 26, 0, 0, labelFont)
	hintCompany = controlScaled("STATIC", "Ex.: Padaria Estrela, Mercado Central, Clínica Vida", 60, 182, 740, 22, 0, 0, hintFont)
	companyEdit = controlScaled("EDIT", "", 76, 221, 708, 30, 11, 0x00010080, inputFont)
	send.Call(companyEdit, emLimitText, 60, 0)

	lblMachine = controlScaled("STATIC", "Nome deste Computador (PC)", 60, 280, 740, 26, 0, 0, labelFont)
	hintMachine = controlScaled("STATIC", "Digite livremente ou clique em uma opção rápida abaixo:", 60, 308, 740, 22, 0, 0, hintFont)
	machineEdit = controlScaled("EDIT", "", 76, 347, 708, 30, 12, 0x00010080, inputFont)
	send.Call(machineEdit, emLimitText, 60, 0)

	for i, chip := range chips {
		chipHandles[i] = controlScaled("BUTTON", chip.Label, chip.X, 400, chip.W, 36, uintptr(chip.ID), bsOwnerDraw, chipFont)
	}

	previewCtrl = controlScaled(
		"STATIC",
		"💡 Digite o nome da empresa e do computador para concluir em segundos.",
		78,
		457,
		704,
		24,
		0,
		0,
		previewFont,
	)

	// 3. Status Inline + Barra de Ações Ampla + Rodapé
	statusLabel = controlScaled("STATIC", "", 34, 515, 792, 22, 0, 0, statusFont)

	checkBtn = controlScaled("BUTTON", "Testar Rede", 32, 542, 148, 48, 3, 0x00010000|bsOwnerDraw, secondaryFont)
	logBtn = controlScaled("BUTTON", "Ver Log", 192, 542, 118, 48, 4, 0x00010000|bsOwnerDraw, secondaryFont)
	_ = logBtn
	cancelBtn = controlScaled("BUTTON", "Cancelar", 416, 542, 134, 48, 2, 0x00010000|bsOwnerDraw, secondaryFont)
	_ = cancelBtn
	installBtn = controlScaled("BUTTON", "✓  Confirmar e Instalar", 562, 542, 266, 48, 1, 0x00010000|bsOwnerDraw, primaryFont)
	_ = installBtn

	footerCtrl = controlScaled(
		"STATIC",
		"XPoint Remote v"+Version+"  •  Acesso Remoto Protegido Ponta a Ponta  •  XPoint Soluções",
		32,
		597,
		796,
		19,
		0,
		0,
		footerFont,
	)

	invalidate.Call(hwnd, 0, 1)
	user.NewProc("SetFocus").Call(companyEdit)
	user.NewProc("UpdateWindow").Call(hwnd)

	var message windowMessage
	for {
		value, _, _ := user.NewProc("GetMessageW").Call(uintptr(unsafe.Pointer(&message)), 0, 0, 0)
		if value == 0 || int32(value) == -1 {
			break
		}
		dialog, _, _ := user.NewProc("IsDialogMessageW").Call(hwnd, uintptr(unsafe.Pointer(&message)))
		if dialog == 0 {
			user.NewProc("TranslateMessage").Call(uintptr(unsafe.Pointer(&message)))
			user.NewProc("DispatchMessageW").Call(uintptr(unsafe.Pointer(&message)))
		}
	}
	if selected == nil {
		return nil, ErrInputCancelled
	}
	return selected, nil
}

func int32ToPtr(n int32) uintptr { return uintptr(int64(n)) }

func readControlText(user *windows.LazyDLL, control uintptr) string {
	buf := make([]uint16, 258)
	n, _, _ := user.NewProc("GetWindowTextW").Call(control, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n >= uintptr(len(buf)-1) {
		return ""
	}
	return windows.UTF16ToString(buf)
}

func OpenLog(report *Report) {
	if report == nil {
		return
	}
	if err := windows.ShellExecute(0, ptr("open"), ptr(report.Path()), nil, nil, 1); err != nil {
		Message("Não foi possível abrir o log automaticamente. Arquivo: " + report.Path())
	}
}

func runDiagnostics(ctx context.Context, report *Report) bool {
	failed := false
	check := func(operation string, probe func(context.Context) error) {
		report.Record(0, operation, "START", nil)
		bounded, cancel := context.WithTimeout(ctx, 6*time.Second)
		defer cancel()
		if err := probe(bounded); err != nil {
			failed = true
			report.Record(0, operation, "ERROR", err)
		} else {
			report.Record(0, operation, "OK", nil)
		}
	}
	check("DIAGNOSTIC_API_HTTPS", func(c context.Context) error {
		req, err := http.NewRequestWithContext(c, http.MethodGet, APIURL+"/health", nil)
		if err != nil {
			return err
		}
		response, err := preparationHTTPClient().Do(req)
		if err != nil {
			return err
		}
		defer response.Body.Close()
		data, err := io.ReadAll(io.LimitReader(response.Body, 256))
		if err != nil {
			return err
		}
		if response.StatusCode != 200 || string(data) != "{\"status\":\"ok\"}" {
			return errors.New("health check failed")
		}
		return nil
	})
	for i, address := range []string{IDServer, RelayServer} {
		check(fmt.Sprintf("DIAGNOSTIC_TCP_%d", i+1), func(c context.Context) error {
			dialer := net.Dialer{}
			conn, err := dialer.DialContext(c, "tcp", address)
			if err != nil {
				return err
			}
			return conn.Close()
		})
	}
	report.Record(0, "DIAGNOSTIC_RUSTDESK_INSTALLED", "START", nil)
	if _, err := findInstalledRustDesk(); err != nil {
		report.Record(0, "DIAGNOSTIC_RUSTDESK_WILL_INSTALL", "OK", nil)
	} else {
		report.Record(0, "DIAGNOSTIC_RUSTDESK_INSTALLED", "OK", nil)
	}
	return failed
}
