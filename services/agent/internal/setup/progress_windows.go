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

		const baseW, baseH = 860, 560
		sc, workArea := computeUIScale(user, gdi, baseW, baseH)

		def := user.NewProc("DefWindowProcW")
		destroy := user.NewProc("DestroyWindow")
		createSolidBrush := gdi.NewProc("CreateSolidBrush")
		deleteObject := gdi.NewProc("DeleteObject")

		colCanvas := rgb(241, 245, 249)     // #F1F5F9 Cool Slate Canvas
		colHeader := rgb(15, 23, 42)        // #0F172A Deep Navy Slate Header
		colAccent := rgb(16, 185, 129)      // #10B981 Emerald Accent
		colMonogramBg := rgb(30, 41, 59)    // #1E293B Monogram Surface
		colBadgeBg := rgb(6, 78, 59)        // #064E3B Dark Emerald Pill
		colBadgeBrd := rgb(16, 185, 129)    // #10B981 Emerald Pill Border
		colCardShadow := rgb(226, 232, 240) // #E2E8F0 Soft Elevation
		colCard := rgb(255, 255, 255)       // #FFFFFF Pure White Card
		colCardBrd := rgb(203, 213, 225)    // #CBD5E1 Card Border
		colTrackBg := rgb(226, 232, 240)    // #E2E8F0 Progress Track
		colFillBg := rgb(16, 185, 129)      // #10B981 Progress Fill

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

					headerRect := winRect{Left: 0, Top: 0, Right: rc.Right, Bottom: int32(sc(112))}
					user.NewProc("FillRect").Call(hdc, uintptr(unsafe.Pointer(&headerRect)), brushHeader)
					accentRect := winRect{Left: 0, Top: 0, Right: rc.Right, Bottom: int32(sc(5))}
					user.NewProc("FillRect").Call(hdc, uintptr(unsafe.Pointer(&accentRect)), brushAccent)

					createPen := gdi.NewProc("CreatePen")
					selectObj := gdi.NewProc("SelectObject")
					roundRect := gdi.NewProc("RoundRect")

					drawBox := func(left, top, right, bottom, radius int, brd uintptr, fill uintptr) {
						pen, _, _ := createPen.Call(0, 1, brd)
						oldPen, _, _ := selectObj.Call(hdc, pen)
						oldBrush, _, _ := selectObj.Call(hdc, fill)
						r := uintptr(sc(radius))
						roundRect.Call(hdc, uintptr(sc(left)), uintptr(sc(top)), uintptr(sc(right)), uintptr(sc(bottom)), r, r)
						selectObj.Call(hdc, oldBrush)
						selectObj.Call(hdc, oldPen)
						deleteObject.Call(pen)
					}

					// Monogram + Security Pill
					drawBox(32, 29, 86, 83, 14, colAccent, brushMonogram)
					drawBox(578, 24, 828, 88, 16, colBadgeBrd, brushBadge)

					// Progress Card Shadow + White Surface
					drawBox(34, 136, 830, 518, 22, colCardShadow, brushCardShadow)
					drawBox(32, 132, 828, 514, 22, colCardBrd, brushCard)

					// Visual Progress Bar Track (logical x: 60..800, y: 192..212)
					trackLeft, trackTop, trackRight, trackBottom := 60, 192, 800, 212
					drawBox(trackLeft, trackTop, trackRight, trackBottom, 10, colTrackBg, brushTrack)

					pct := currentPct
					if pct < 6 {
						pct = 6
					}
					if pct > 100 {
						pct = 100
					}
					fillRight := trackLeft + ((trackRight-trackLeft)*pct)/100
					if fillRight < trackLeft+24 {
						fillRight = trackLeft + 24
					}
					drawBox(trackLeft, trackTop, fillRight, trackBottom, 10, colFillBg, brushFill)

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
					setTextColor.Call(wparam, rgb(203, 213, 225))
					setBkColor.Call(wparam, colHeader)
					return brushHeader
				case badgeTitleCtrl:
					setTextColor.Call(wparam, rgb(52, 211, 153))
					setBkColor.Call(wparam, colBadgeBg)
					return brushBadge
				case badgeSubCtrl:
					setTextColor.Call(wparam, rgb(209, 250, 229))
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
					setTextColor.Call(wparam, rgb(100, 116, 139))
					setBkColor.Call(wparam, colCanvas)
					return brushCanvas
				default:
					setTextColor.Call(wparam, rgb(30, 41, 59))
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

		create := user.NewProc("CreateWindowExW")
		hwnd, _, _ := create.Call(
			0,
			uintptr(unsafe.Pointer(name)),
			uintptr(unsafe.Pointer(ptr("XPoint Remote — Ativando Suporte Remoto (v"+Version+")"))),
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
			ready <- errors.New("progress window unavailable")
			return
		}
		enableModernWindowFrame(hwnd)
		if icon != 0 {
			user.NewProc("SendMessageW").Call(hwnd, 0x80, 1, icon)
			user.NewProc("SendMessageW").Call(hwnd, 0x80, 0, icon)
		}
		defer destroy.Call(hwnd)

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
		cardHeadFont := makeFont(-19, 700)
		bodyFont := makeFont(-17, 500)
		footerFont := makeFont(-13, 400)
		for _, f := range []uintptr{headerFont, headerSubFont, monoBrandFont, badgeTitleFont, badgeSubFont, cardHeadFont, bodyFont, footerFont} {
			if f != 0 {
				defer deleteObject.Call(f)
			}
		}

		addStatic := func(text string, x, y, w, h int, extra uint32, f uintptr) uintptr {
			ctrl, _, _ := create.Call(0, uintptr(unsafe.Pointer(ptr("STATIC"))), uintptr(unsafe.Pointer(ptr(text))), uintptr(uint32(0x50000080)|extra), uintptr(sc(x)), uintptr(sc(y)), uintptr(sc(w)), uintptr(sc(h)), hwnd, 0, instance, 0)
			if f != 0 && ctrl != 0 {
				user.NewProc("SendMessageW").Call(ctrl, 0x30, f, 0)
			}
			return ctrl
		}

		brandMonoCtrl = addStatic("XP", 38, 43, 42, 28, dtCenter, monoBrandFont)
		headerTitleCtrl = addStatic("Finalizando Configuração", 104, 23, 460, 36, 0, headerFont)
		headerSubCtrl = addStatic("Preparando acesso remoto seguro e registrando no painel", 104, 63, 464, 24, 0, headerSubFont)
		badgeTitleCtrl = addStatic("● EM ANDAMENTO", 598, 34, 214, 21, 0, badgeTitleFont)
		badgeSubCtrl = addStatic("Aguarde alguns segundos", 598, 57, 214, 20, 0, badgeSubFont)

		currentPct = report.ProgressPercent()
		cardTitleCtrl = addStatic("Progresso da Ativação Automática", 60, 154, 610, 28, 0, cardHeadFont)
		pctCtrl = addStatic(fmt.Sprintf("%d%%", currentPct), 690, 154, 110, 28, 0x00000002, cardHeadFont) // SS_RIGHT = 0x2
		label = addStatic(report.ProgressText(), 60, 228, 740, 266, 0, bodyFont)
		if label == 0 {
			ready <- errors.New("progress text unavailable")
			return
		}
		footerCtrl = addStatic("🔒 Credenciais protegidas com Windows DPAPI • Fechar esta janela apenas oculta o progresso", 32, 528, 796, 20, 0, footerFont)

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
				barRect := winRect{Left: int32(sc(56)), Top: int32(sc(188)), Right: int32(sc(804)), Bottom: int32(sc(216))}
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
