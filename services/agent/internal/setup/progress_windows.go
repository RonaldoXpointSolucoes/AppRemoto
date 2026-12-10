//go:build windows

package setup

import (
	"errors"
	"fmt"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type windowClass struct {
	Size, Style                        uint32
	Procedure                          uintptr
	ClassExtra, WindowExtra            int32
	Instance, Icon, Cursor, Background uintptr
	Menu, Name                         *uint16
	SmallIcon                          uintptr
}
type windowMessage struct {
	Window         uintptr
	Message        uint32
	WParam, LParam uintptr
	Time           uint32
	X, Y           int32
	Private        uint32
}

// ShowProgress keeps a modeless status window responsive during installation.
// Closing only hides progress; installation and its final notification continue.
func ShowProgress(report *Report) (func(), error) {
	ready := make(chan error, 1)
	done := make(chan struct{})
	closed := make(chan struct{})
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(closed)

		user := windows.NewLazySystemDLL("user32.dll")
		kernel := windows.NewLazySystemDLL("kernel32.dll")
		gdi := windows.NewLazySystemDLL("gdi32.dll")

		if dpiProc := user.NewProc("SetProcessDPIAware"); dpiProc.Find() == nil {
			dpiProc.Call()
		}

		def := user.NewProc("DefWindowProcW")
		destroy := user.NewProc("DestroyWindow")
		createSolidBrush := gdi.NewProc("CreateSolidBrush")
		deleteObject := gdi.NewProc("DeleteObject")

		colCanvas := rgb(244, 246, 250)      // #F4F6FA Cool Slate Canvas
		colHeader := rgb(15, 23, 42)         // #0F172A Deep Navy Slate Header
		colAccent := rgb(16, 185, 129)       // #10B981 Emerald Accent
		colMonogramBg := rgb(30, 41, 59)     // #1E293B Monogram Surface
		colBadgeBg := rgb(6, 78, 59)         // #064E3B Dark Emerald Pill
		colBadgeBrd := rgb(5, 150, 105)      // #059669 Emerald Pill Border
		colCardShadow := rgb(226, 232, 240)  // #E2E8F0 Soft Elevation
		colCard := rgb(255, 255, 255)        // #FFFFFF Pure White Card
		colCardBrd := rgb(203, 213, 225)     // #CBD5E1 Card Border
		colTrackBg := rgb(226, 232, 240)     // #E2E8F0 Progress Track
		colFillBg := rgb(16, 185, 129)       // #10B981 Progress Fill

		brushCanvas, _, _ := createSolidBrush.Call(colCanvas)
		brushHeader, _, _ := createSolidBrush.Call(colHeader)
		brushAccent, _, _ := createSolidBrush.Call(colAccent)
		brushMonogram, _, _ := createSolidBrush.Call(colMonogramBg)
		brushBadge, _, _ := createSolidBrush.Call(colBadgeBg)
		brushCardShadow, _, _ := createSolidBrush.Call(colCardShadow)
		brushCard, _, _ := createSolidBrush.Call(colCard)
		brushTrack, _, _ := createSolidBrush.Call(colTrackBg)
		brushFill, _, _ := createSolidBrush.Call(colFillBg)

		for _, b := range []uintptr{brushCanvas, brushHeader, brushAccent, brushMonogram, brushBadge, brushCardShadow, brushCard, brushTrack, brushFill} {
			if b != 0 {
				defer deleteObject.Call(b)
			}
		}

		var (
			brandMonoCtrl                  uintptr
			headerTitleCtrl, headerSubCtrl uintptr
			badgeTitleCtrl, badgeSubCtrl   uintptr
			cardTitleCtrl, pctCtrl, label  uintptr
			footerCtrl                     uintptr
			currentPct                     = 8
		)

		procedure := syscall.NewCallback(func(hwnd uintptr, msg uint32, wparam, lparam uintptr) uintptr {
			switch msg {
			case 0x10: // WM_CLOSE
				user.NewProc("ShowWindow").Call(hwnd, 0) // SW_HIDE; never cancels enrollment.
				return 0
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

					headerRect := winRect{Left: 0, Top: 0, Right: rc.Right, Bottom: 88}
					user.NewProc("FillRect").Call(hdc, uintptr(unsafe.Pointer(&headerRect)), brushHeader)
					accentRect := winRect{Left: 0, Top: 0, Right: rc.Right, Bottom: 4}
					user.NewProc("FillRect").Call(hdc, uintptr(unsafe.Pointer(&accentRect)), brushAccent)

					createPen := gdi.NewProc("CreatePen")
					selectObj := gdi.NewProc("SelectObject")
					roundRect := gdi.NewProc("RoundRect")

					drawBox := func(left, top, right, bottom, radius int, brd uintptr, fill uintptr) {
						pen, _, _ := createPen.Call(0, 1, brd)
						oldPen, _, _ := selectObj.Call(hdc, pen)
						oldBrush, _, _ := selectObj.Call(hdc, fill)
						roundRect.Call(hdc, uintptr(left), uintptr(top), uintptr(right), uintptr(bottom), uintptr(radius), uintptr(radius))
						selectObj.Call(hdc, oldBrush)
						selectObj.Call(hdc, oldPen)
						deleteObject.Call(pen)
					}

					// Monogram + Security Pill
					drawBox(24, 24, 66, 66, 12, colAccent, brushMonogram)
					drawBox(434, 20, 616, 68, 14, colBadgeBrd, brushBadge)

					// Progress Card Shadow + White Surface
					drawBox(25, 107, 617, 397, 20, colCardShadow, brushCardShadow)
					drawBox(24, 104, 616, 394, 20, colCardBrd, brushCard)

					// Visual Progress Bar Track (x: 46..594, y: 148..162)
					trackLeft, trackTop, trackRight, trackBottom := 46, 148, 594, 162
					drawBox(trackLeft, trackTop, trackRight, trackBottom, 8, colTrackBg, brushTrack)

					pct := currentPct
					if pct < 6 {
						pct = 6
					}
					if pct > 100 {
						pct = 100
					}
					fillRight := trackLeft + ((trackRight-trackLeft)*pct)/100
					if fillRight < trackLeft+16 {
						fillRight = trackLeft + 16
					}
					drawBox(trackLeft, trackTop, fillRight, trackBottom, 8, colFillBg, brushFill)

					user.NewProc("EndPaint").Call(hwnd, uintptr(unsafe.Pointer(&ps)))
				}
				return 0
			case wmCtlColorStatic:
				gdi.NewProc("SetBkMode").Call(wparam, 2) // OPAQUE
				setBkColor := gdi.NewProc("SetBkColor")
				setTextColor := gdi.NewProc("SetTextColor")
				switch lparam {
				case brandMonoCtrl:
					setTextColor.Call(wparam, rgb(52, 211, 153))
					setBkColor.Call(wparam, colMonogramBg)
					return brushMonogram
				case headerTitleCtrl:
					setTextColor.Call(wparam, rgb(255, 255, 255))
					setBkColor.Call(wparam, colHeader)
					return brushHeader
				case headerSubCtrl:
					setTextColor.Call(wparam, rgb(148, 163, 184))
					setBkColor.Call(wparam, colHeader)
					return brushHeader
				case badgeTitleCtrl:
					setTextColor.Call(wparam, rgb(52, 211, 153))
					setBkColor.Call(wparam, colBadgeBg)
					return brushBadge
				case badgeSubCtrl:
					setTextColor.Call(wparam, rgb(167, 243, 208))
					setBkColor.Call(wparam, colBadgeBg)
					return brushBadge
				case cardTitleCtrl:
					setTextColor.Call(wparam, rgb(15, 23, 42))
					setBkColor.Call(wparam, colCard)
					return brushCard
				case pctCtrl:
					setTextColor.Call(wparam, rgb(5, 150, 105))
					setBkColor.Call(wparam, colCard)
					return brushCard
				case footerCtrl:
					setTextColor.Call(wparam, rgb(148, 163, 184))
					setBkColor.Call(wparam, colCanvas)
					return brushCanvas
				default:
					setTextColor.Call(wparam, rgb(51, 65, 85))
					setBkColor.Call(wparam, colCard)
					return brushCard
				}
			}
			r, _, _ := def.Call(hwnd, uintptr(msg), wparam, lparam)
			return r
		})

		instance, _, _ := kernel.NewProc("GetModuleHandleW").Call(0)
		icon, _, _ := user.NewProc("LoadIconW").Call(instance, 1)
		if icon == 0 {
			icon, _, _ = user.NewProc("LoadIconW").Call(0, 32512)
		}
		name := ptr("XPointRemoteSetupProgressV2")
		wc := windowClass{
			Size:       uint32(unsafe.Sizeof(windowClass{})),
			Procedure:  procedure,
			Instance:   instance,
			Icon:       icon,
			SmallIcon:  icon,
			Background: brushCanvas,
			Name:       name,
		}
		atom, _, _ := user.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&wc)))
		if atom == 0 {
			ready <- errors.New("progress window unavailable")
			return
		}
		defer user.NewProc("UnregisterClassW").Call(uintptr(unsafe.Pointer(name)), instance)

		style := uint32(0x10C80000)
		desiredClient := winRect{Left: 0, Top: 0, Right: 640, Bottom: 436}
		user.NewProc("AdjustWindowRectEx").Call(uintptr(unsafe.Pointer(&desiredClient)), uintptr(style), 0, 0)
		winW := int(desiredClient.Right - desiredClient.Left)
		winH := int(desiredClient.Bottom - desiredClient.Top)

		screenX, _, _ := user.NewProc("GetSystemMetrics").Call(0)
		screenY, _, _ := user.NewProc("GetSystemMetrics").Call(1)
		create := user.NewProc("CreateWindowExW")
		hwnd, _, _ := create.Call(
			0,
			uintptr(unsafe.Pointer(name)),
			uintptr(unsafe.Pointer(ptr("XPoint Remote — Ativando Suporte Remoto (v"+Version+")"))),
			uintptr(style),
			(screenX-uintptr(winW))/2,
			(screenY-uintptr(winH))/2,
			uintptr(winW),
			uintptr(winH),
			0,
			0,
			instance,
			0,
		)
		if hwnd == 0 {
			ready <- errors.New("progress window unavailable")
			return
		}
		enableModernWindowFrame(hwnd)
		if icon != 0 {
			user.NewProc("SendMessageW").Call(hwnd, 0x80, 1, icon)
			user.NewProc("SendMessageW").Call(hwnd, 0x80, 0, icon)
		}
		defer destroy.Call(hwnd)

		headerFont, _, _ := gdi.NewProc("CreateFontW").Call(uintptr(int32ToPtr(-20)), 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(ptr("Segoe UI"))))
		monoBrandFont, _, _ := gdi.NewProc("CreateFontW").Call(uintptr(int32ToPtr(-16)), 0, 0, 0, 800, 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(ptr("Segoe UI"))))
		cardHeadFont, _, _ := gdi.NewProc("CreateFontW").Call(uintptr(int32ToPtr(-14)), 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(ptr("Segoe UI"))))
		boldSmallFont, _, _ := gdi.NewProc("CreateFontW").Call(uintptr(int32ToPtr(-11)), 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(ptr("Segoe UI"))))
		bodyFont, _, _ := gdi.NewProc("CreateFontW").Call(uintptr(int32ToPtr(-14)), 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(ptr("Segoe UI"))))
		smallFont, _, _ := gdi.NewProc("CreateFontW").Call(uintptr(int32ToPtr(-12)), 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(ptr("Segoe UI"))))
		for _, f := range []uintptr{headerFont, monoBrandFont, cardHeadFont, boldSmallFont, bodyFont, smallFont} {
			if f != 0 {
				defer deleteObject.Call(f)
			}
		}

		addStatic := func(text string, x, y, w, h int, extra uint32, f uintptr) uintptr {
			ctrl, _, _ := create.Call(0, uintptr(unsafe.Pointer(ptr("STATIC"))), uintptr(unsafe.Pointer(ptr(text))), uintptr(uint32(0x50000080)|extra), uintptr(x), uintptr(y), uintptr(w), uintptr(h), hwnd, 0, instance, 0)
			if f != 0 && ctrl != 0 {
				user.NewProc("SendMessageW").Call(ctrl, 0x30, f, 0)
			}
			return ctrl
		}

		brandMonoCtrl = addStatic("XP", 29, 34, 32, 22, dtCenter, monoBrandFont)
		headerTitleCtrl = addStatic("Finalizando Configuração", 80, 20, 340, 26, 0, headerFont)
		headerSubCtrl = addStatic("Preparando acesso remoto seguro e registrando no painel", 80, 48, 348, 18, 0, smallFont)
		badgeTitleCtrl = addStatic("● EM ANDAMENTO", 448, 27, 156, 16, 0, boldSmallFont)
		badgeSubCtrl = addStatic("Aguarde alguns segundos", 448, 44, 156, 16, 0, smallFont)

		currentPct = report.ProgressPercent()
		cardTitleCtrl = addStatic("Progresso da Ativação Automática", 46, 120, 460, 20, 0, cardHeadFont)
		pctCtrl = addStatic(fmt.Sprintf("%d%%", currentPct), 530, 120, 64, 20, 0x00000002, cardHeadFont) // SS_RIGHT = 0x2
		label = addStatic(report.ProgressText(), 46, 176, 548, 204, 0, bodyFont)
		if label == 0 {
			ready <- errors.New("progress text unavailable")
			return
		}
		footerCtrl = addStatic("🔒 Credenciais protegidas com Windows DPAPI • Fechar esta janela apenas oculta o progresso", 24, 408, 592, 18, 0, smallFont)

		invalidate := user.NewProc("InvalidateRect")
		invalidate.Call(hwnd, 0, 1)
		user.NewProc("UpdateWindow").Call(hwnd)
		ready <- nil
		peek := user.NewProc("PeekMessageW")
		translate := user.NewProc("TranslateMessage")
		dispatch := user.NewProc("DispatchMessageW")
		lastText := ""
		lastPct := currentPct
		for {
			select {
			case <-done:
				return
			default:
			}
			if pct := report.ProgressPercent(); pct != lastPct {
				currentPct = pct
				lastPct = pct
				user.NewProc("SetWindowTextW").Call(pctCtrl, uintptr(unsafe.Pointer(ptr(fmt.Sprintf("%d%%", pct)))))
				invalidate.Call(pctCtrl, 0, 1)
				barRect := winRect{Left: 44, Top: 146, Right: 596, Bottom: 164}
				invalidate.Call(hwnd, uintptr(unsafe.Pointer(&barRect)), 0)
			}
			if text := report.ProgressText(); text != lastText {
				user.NewProc("SetWindowTextW").Call(label, uintptr(unsafe.Pointer(ptr(text))))
				invalidate.Call(label, 0, 1)
				lastText = text
			}
			var m windowMessage
			for {
				ok, _, _ := peek.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0, 1)
				if ok == 0 {
					break
				}
				translate.Call(uintptr(unsafe.Pointer(&m)))
				dispatch.Call(uintptr(unsafe.Pointer(&m)))
			}
			time.Sleep(25 * time.Millisecond)
		}
	}()
	if e := <-ready; e != nil {
		<-closed
		return nil, e
	}
	var once sync.Once
	return func() { once.Do(func() { close(done); <-closed }) }, nil
}
