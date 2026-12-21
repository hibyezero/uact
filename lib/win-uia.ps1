# Pure self-developed Windows UI Automation + Win32 native desktop worker for uact
# Protocol: NDJSON over UTF-8 stdin/stdout (1 JSON request per line -> 1 JSON response per line)
# Zero third-party binaries: uses built-in Windows .NET Framework 4.x UIAutomationClient + user32.dll
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding  = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$csCode = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;

public static class UactWinNative {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public INPUTUNION u;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT pt);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);

    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const uint PW_RENDERFULLCONTENT = 0x00000002;
    private const uint GA_ROOT = 2;

    public class WinInfo {
        public int pid;
        public long hwnd;
        public string title;
        public string app;
        public bool onScreen;
        public int x;
        public int y;
        public int width;
        public int height;
    }

    public class ElemNode {
        public int idx;
        public int depth;
        public string role;
        public string name;
        public string value;
        public string automationId;
        public string className;
        public bool enabled;
        public bool focusable;
        public bool offscreen;
        public string toggleState;
        public int x;
        public int y;
        public int width;
        public int height;
        public string runtimeId;
    }

    private static Dictionary<string, AutomationElement> _tokenMap = new Dictionary<string, AutomationElement>();
    private static int _treeRev = 0;

    public static List<WinInfo> ListWindows(string appFilter, int pidFilter, bool onScreenOnly) {
        var list = new List<WinInfo>();
        int screenW = GetSystemMetrics(0);
        int screenH = GetSystemMetrics(1);
        var procNames = new Dictionary<int, string>();

        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return true;
            var sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            string title = sb.ToString().Trim();
            if (string.IsNullOrEmpty(title)) return true;

            uint rawPid;
            GetWindowThreadProcessId(hWnd, out rawPid);
            int pid = (int)rawPid;
            if (pidFilter > 0 && pid != pidFilter) return true;

            RECT rc;
            if (!GetWindowRect(hWnd, out rc)) return true;
            int w = rc.Right - rc.Left;
            int h = rc.Bottom - rc.Top;
            if (w <= 0 || h <= 0) return true;

            bool iconic = IsIconic(hWnd);
            bool onScr = !iconic && rc.Right > 0 && rc.Bottom > 0 && rc.Left < screenW && rc.Top < screenH;
            if (onScreenOnly && !onScr) return true;

            string app = "";
            if (!procNames.TryGetValue(pid, out app)) {
                try { app = Process.GetProcessById(pid).ProcessName; } catch { app = ""; }
                procNames[pid] = app;
            }
            if (!string.IsNullOrEmpty(appFilter)) {
                string fl = appFilter.ToLowerInvariant();
                if (!app.ToLowerInvariant().Contains(fl) && !title.ToLowerInvariant().Contains(fl)) return true;
            }

            list.Add(new WinInfo {
                pid = pid,
                hwnd = hWnd.ToInt64(),
                title = title,
                app = app,
                onScreen = onScr,
                x = rc.Left,
                y = rc.Top,
                width = w,
                height = h
            });
            return true;
        }, IntPtr.Zero);
        return list;
    }

    public static Dictionary<string, object> SnapWindow(long hwndVal, int maxNodes, string screenshotPath) {
        IntPtr hwnd = new IntPtr(hwndVal);
        if (!IsWindow(hwnd)) {
            throw new Exception("window_not_found: Window handle no longer exists");
        }
        AutomationElement root = AutomationElement.FromHandle(hwnd);
        if (root == null) {
            throw new Exception("window_not_found: Cannot attach UIAutomation to window");
        }

        _treeRev++;
        int rev = _treeRev;
        _tokenMap.Clear();

        var nodes = new List<ElemNode>();
        var walker = TreeWalker.ControlViewWalker;
        int cap = Math.Max(20, Math.Min(maxNodes > 0 ? maxNodes : 400, 1200));

        var stack = new Stack<Tuple<AutomationElement, int>>();
        stack.Push(Tuple.Create(root, 0));
        var sw = Stopwatch.StartNew();
        int uiaBudgetMs = string.IsNullOrEmpty(screenshotPath) ? 5000 : 1800;

        while (stack.Count > 0 && nodes.Count < cap && sw.ElapsedMilliseconds < uiaBudgetMs) {
            var item = stack.Pop();
            var el = item.Item1;
            int depth = item.Item2;
            if (depth > 14) continue;

            string role = "Control";
            string name = "";
            string autoId = "";
            string cls = "";
            string val = "";
            string toggle = "";
            bool enabled = true;
            bool focusable = false;
            bool offscreen = false;
            int rx = 0, ry = 0, rw = 0, rh = 0;
            string rid = "";

            try {
                var ct = el.Current.ControlType;
                if (ct != null) role = ct.ProgrammaticName.Replace("ControlType.", "");
                name = el.Current.Name ?? "";
                autoId = el.Current.AutomationId ?? "";
                cls = el.Current.ClassName ?? "";
                enabled = el.Current.IsEnabled;
                focusable = el.Current.IsKeyboardFocusable;
                offscreen = el.Current.IsOffscreen;
                var rect = el.Current.BoundingRectangle;
                if (!rect.IsEmpty && !double.IsInfinity(rect.Width) && !double.IsNaN(rect.Width)) {
                    rx = (int)Math.Round(rect.X);
                    ry = (int)Math.Round(rect.Y);
                    rw = (int)Math.Round(rect.Width);
                    rh = (int)Math.Round(rect.Height);
                }
                int[] rids = el.GetRuntimeId();
                if (rids != null && rids.Length > 0) rid = string.Join(".", rids);

                object patObj;
                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out patObj)) {
                    var vp = patObj as ValuePattern;
                    if (vp != null) val = vp.Current.Value ?? "";
                }
                if (string.IsNullOrEmpty(val) && el.TryGetCurrentPattern(TextPattern.Pattern, out patObj)) {
                    var txp = patObj as TextPattern;
                    if (txp != null && txp.DocumentRange != null) val = txp.DocumentRange.GetText(200) ?? "";
                }
                if (el.TryGetCurrentPattern(TogglePattern.Pattern, out patObj)) {
                    var tp = patObj as TogglePattern;
                    if (tp != null) toggle = tp.Current.ToggleState.ToString();
                }
            } catch {
                continue;
            }

            int idx = nodes.Count + 1;
            string token = "w" + rev + ":" + idx;
            _tokenMap[token] = el;

            nodes.Add(new ElemNode {
                idx = idx,
                depth = depth,
                role = role,
                name = name,
                value = val,
                automationId = autoId,
                className = cls,
                enabled = enabled,
                focusable = focusable,
                offscreen = offscreen,
                toggleState = toggle,
                x = rx,
                y = ry,
                width = rw,
                height = rh,
                runtimeId = rid
            });

            // Collect children in reverse so stack pops in visual order
            try {
                var children = new List<AutomationElement>();
                AutomationElement child = walker.GetFirstChild(el);
                int guard = 0;
                while (child != null && guard < 200 && sw.ElapsedMilliseconds < uiaBudgetMs) {
                    children.Add(child);
                    try { child = walker.GetNextSibling(child); } catch { break; }
                    guard++;
                }
                for (int i = children.Count - 1; i >= 0; i--) {
                    stack.Push(Tuple.Create(children[i], depth + 1));
                }
            } catch {}
        }

        string shotPath = null;
        long shotBytes = 0;
        if (!string.IsNullOrEmpty(screenshotPath)) {
            shotBytes = CaptureWindowScreenshot(hwnd, screenshotPath);
            shotPath = screenshotPath;
        }

        var res = new Dictionary<string, object>();
        res["revision"] = rev;
        res["title"] = nodes.Count > 0 ? nodes[0].name : "";
        res["nodes"] = nodes;
        if (shotPath != null) {
            res["screenshotPath"] = shotPath;
            res["screenshotBytes"] = shotBytes;
        }
        return res;
    }

    private static readonly object _printLock = new object();
    private static readonly HashSet<long> _stuckPrintHwnds = new HashSet<long>();
    private static int _stuckPrintCount = 0;

    private static bool IsWindowUnoccludedOnScreen(IntPtr hwnd, RECT rc) {
        if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;
        int w = rc.Right - rc.Left;
        int h = rc.Bottom - rc.Top;
        if (w <= 4 || h <= 4) return false;
        // Always probe 5 interior points (even if foreground) so topmost overlays are never captured as target
        int[,] pts = new int[,] {
            { rc.Left + w / 2, rc.Top + h / 2 },
            { rc.Left + w / 4, rc.Top + h / 4 },
            { rc.Left + (w * 3) / 4, rc.Top + h / 4 },
            { rc.Left + w / 4, rc.Top + (h * 3) / 4 },
            { rc.Left + (w * 3) / 4, rc.Top + (h * 3) / 4 }
        };
        for (int i = 0; i < 5; i++) {
            POINT pt;
            pt.X = pts[i, 0];
            pt.Y = pts[i, 1];
            IntPtr hit = WindowFromPoint(pt);
            if (hit == IntPtr.Zero) return false;
            IntPtr root = GetAncestor(hit, GA_ROOT);
            if (root != hwnd && hit != hwnd) return false;
        }
        return true;
    }

    private static ImageFormat ImageFormatForPath(string outPath) {
        string ext = Path.GetExtension(outPath).ToLowerInvariant();
        if (ext == ".png") return ImageFormat.Png;
        if (ext == ".jpg" || ext == ".jpeg") return ImageFormat.Jpeg;
        throw new Exception("invalid_args: Desktop screenshot only supports .png, .jpg, or .jpeg");
    }

    private static bool IsMostlyBlack(Bitmap bmp) {
        int w = bmp.Width;
        int h = bmp.Height;
        if (w <= 2 || h <= 2) return true;
        for (int iy = 1; iy <= 3; iy++) {
            for (int ix = 1; ix <= 3; ix++) {
                Color c = bmp.GetPixel((w * ix) / 4, (h * iy) / 4);
                if (c.R > 3 || c.G > 3 || c.B > 3) return false;
            }
        }
        return true;
    }

    private static long CaptureViaScreenCopy(RECT rc, string outPath, ImageFormat fmt) {
        int w = Math.Max(1, rc.Right - rc.Left);
        int h = Math.Max(1, rc.Bottom - rc.Top);
        using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(bmp)) {
                g.CopyFromScreen(rc.Left, rc.Top, 0, 0, new System.Drawing.Size(w, h), CopyPixelOperation.SourceCopy);
            }
            if (IsMostlyBlack(bmp)) {
                throw new Exception("screenshot_failed: CopyFromScreen returned blank/black frame");
            }
            bmp.Save(outPath, fmt);
        }
        return new FileInfo(outPath).Length;
    }

    private static byte[] TryPrintWindowBytes(IntPtr hwnd, int w, int h, ImageFormat fmt, int timeoutMs) {
        long hwndKey = hwnd.ToInt64();
        lock (_printLock) {
            if (_stuckPrintHwnds.Contains(hwndKey) || _stuckPrintCount >= 2) {
                return null;
            }
            _stuckPrintHwnds.Add(hwndKey);
            _stuckPrintCount++;
        }

        byte[] resultBytes = null;
        var worker = new Thread(() => {
            try {
                using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
                    bool ok = false;
                    using (var g = Graphics.FromImage(bmp)) {
                        IntPtr hdc = g.GetHdc();
                        try {
                            ok = PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT);
                            if (!ok) ok = PrintWindow(hwnd, hdc, 0);
                        } finally {
                            g.ReleaseHdc(hdc);
                        }
                    }
                    if (ok && !IsMostlyBlack(bmp)) {
                        using (var ms = new MemoryStream()) {
                            bmp.Save(ms, fmt);
                            resultBytes = ms.ToArray();
                        }
                    }
                }
            } catch {} finally {
                lock (_printLock) {
                    _stuckPrintHwnds.Remove(hwndKey);
                    if (_stuckPrintCount > 0) _stuckPrintCount--;
                }
            }
        });
        worker.IsBackground = true;
        worker.Start();
        if (!worker.Join(timeoutMs)) return null;
        return resultBytes;
    }

    public static long CaptureWindowScreenshot(IntPtr hwnd, string outPath) {
        string method;
        return CaptureWindowScreenshot(hwnd, outPath, false, out method);
    }

    public static long CaptureWindowScreenshot(IntPtr hwnd, string outPath, bool foreground, out string method) {
        if (!IsWindow(hwnd)) throw new Exception("window_not_found: Window handle no longer exists");
        ImageFormat fmt = ImageFormatForPath(outPath);
        string dir = Path.GetDirectoryName(outPath);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

        if (foreground) {
            EnsureForeground(hwnd);
            Thread.Sleep(150);
        }

        RECT rc;
        if (!GetWindowRect(hwnd, out rc)) throw new Exception("screenshot_failed: GetWindowRect failed");
        int w = Math.Max(1, rc.Right - rc.Left);
        int h = Math.Max(1, rc.Bottom - rc.Top);

        // Only use CopyFromScreen when 5-point hit test proves the target window is actually unoccluded on screen
        if (IsWindowUnoccludedOnScreen(hwnd, rc)) {
            method = foreground ? "copy_from_screen_fg" : "copy_from_screen";
            return CaptureViaScreenCopy(rc, outPath, fmt);
        }

        // Occluded or minimized window: try bounded PrintWindow without stealing foreground focus
        byte[] pwBytes = TryPrintWindowBytes(hwnd, w, h, fmt, 4000);
        if (pwBytes != null && pwBytes.Length > 0) {
            File.WriteAllBytes(outPath, pwBytes);
            method = "print_window";
            return pwBytes.Length;
        }

        if (foreground) {
            throw new Exception("screenshot_failed: Window remained occluded after foreground attempt and PrintWindow failed");
        }
        throw new Exception("screenshot_failed: Occluded window could not be captured via PrintWindow (retry with --foreground)");
    }

    public static Dictionary<string, object> CaptureWindowOnly(long hwndVal, string screenshotPath, bool foreground) {
        IntPtr hwnd = new IntPtr(hwndVal);
        string method;
        long bytes = CaptureWindowScreenshot(hwnd, screenshotPath, foreground, out method);
        var res = new Dictionary<string, object>();
        res["screenshotPath"] = screenshotPath;
        res["screenshotBytes"] = bytes;
        res["method"] = method;
        return res;
    }

    private static AutomationElement ResolveElement(string token) {
        if (string.IsNullOrEmpty(token)) throw new Exception("invalid_args: elementToken is required");
        AutomationElement el;
        if (!_tokenMap.TryGetValue(token, out el) || el == null) {
            throw new Exception("stale_ref: Desktop elementToken '" + token + "' is stale or not found. Take a fresh snap.");
        }
        return el;
    }

    private static void EnsureForeground(IntPtr hwnd) {
        if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
        SetForegroundWindow(hwnd);
        Thread.Sleep(60);
    }

    // Global SendInput always lands in the CURRENT foreground window, not in hwnd.
    // Every SendInput path must pass these guards so keys/clicks never leak into the user's other windows.
    private const uint GA_ROOTOWNER = 3;

    private static IntPtr RootOwner(IntPtr h) {
        if (h == IntPtr.Zero) return IntPtr.Zero;
        IntPtr r = GetAncestor(h, GA_ROOTOWNER);
        return r == IntPtr.Zero ? h : r;
    }

    public static void AssertForeground(long hwndVal) {
        IntPtr hwnd = new IntPtr(hwndVal);
        if (!IsWindow(hwnd)) throw new Exception("window_not_found: Window handle no longer exists");
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero || RootOwner(fg) != RootOwner(hwnd)) {
            throw new Exception("foreground_mismatch: target window " + hwndVal + " is not the foreground window (foreground=" + fg.ToInt64() + "); refused to send global input. Use a UIA elementToken for background actions, or retry with --foreground.");
        }
    }

    public static void AssertPointInTarget(long hwndVal, int x, int y) {
        IntPtr hwnd = new IntPtr(hwndVal);
        POINT pt; pt.X = x; pt.Y = y;
        IntPtr hit = WindowFromPoint(pt);
        if (hit == IntPtr.Zero || RootOwner(hit) != RootOwner(hwnd)) {
            throw new Exception("hit_mismatch: point (" + x + "," + y + ") is covered by another window (hit=" + hit.ToInt64() + ", target=" + hwndVal + "); refused to send global mouse input.");
        }
    }

    private static void SendMouseClickAt(int x, int y, string button, int clickCount, bool human) {
        if (human) {
            SetCursorPos(x - 6, y - 4);
            Thread.Sleep(25);
        }
        SetCursorPos(x, y);
        Thread.Sleep(human ? 30 : 10);

        uint downFlag = MOUSEEVENTF_LEFTDOWN;
        uint upFlag = MOUSEEVENTF_LEFTUP;
        if (button == "right") { downFlag = MOUSEEVENTF_RIGHTDOWN; upFlag = MOUSEEVENTF_RIGHTUP; }
        else if (button == "middle") { downFlag = MOUSEEVENTF_MIDDLEDOWN; upFlag = MOUSEEVENTF_MIDDLEUP; }

        int cnt = Math.Max(1, Math.Min(3, clickCount));
        for (int i = 0; i < cnt; i++) {
            var inputs = new INPUT[2];
            inputs[0].type = INPUT_MOUSE; inputs[0].u.mi.dwFlags = downFlag;
            inputs[1].type = INPUT_MOUSE; inputs[1].u.mi.dwFlags = upFlag;
            SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (i < cnt - 1) Thread.Sleep(45);
        }
    }

    public static Dictionary<string, object> ClickElement(long hwndVal, string token, int coordX, int coordY, bool hasCoord, string button, int clickCount, bool foreground, bool human) {
        IntPtr hwnd = new IntPtr(hwndVal);
        if (!IsWindow(hwnd)) throw new Exception("window_not_found: Window handle no longer exists");

        if (hasCoord) {
            if (foreground) EnsureForeground(hwnd);
            AssertForeground(hwndVal);
            AssertPointInTarget(hwndVal, coordX, coordY);
            SendMouseClickAt(coordX, coordY, button, clickCount, human);
            return new Dictionary<string, object> { { "method", "coord_sendinput" }, { "x", coordX }, { "y", coordY } };
        }

        var el = ResolveElement(token);

        // Background-first via UIA Patterns for standard left single-click (zero cursor/focus hijack!)
        if (!foreground && button == "left" && clickCount == 1) {
            object patObj;
            if (el.TryGetCurrentPattern(InvokePattern.Pattern, out patObj)) {
                ((InvokePattern)patObj).Invoke();
                return new Dictionary<string, object> { { "method", "uia_invoke" } };
            }
            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj)) {
                ((SelectionItemPattern)patObj).Select();
                return new Dictionary<string, object> { { "method", "uia_select" } };
            }
            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out patObj)) {
                ((TogglePattern)patObj).Toggle();
                return new Dictionary<string, object> { { "method", "uia_toggle" } };
            }
            if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out patObj)) {
                var ec = (ExpandCollapsePattern)patObj;
                if (ec.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) ec.Expand();
                else ec.Collapse();
                return new Dictionary<string, object> { { "method", "uia_expand_collapse" } };
            }
        }

        // Fallback to physical coordinates via SendInput
        var rect = el.Current.BoundingRectangle;
        if (rect.IsEmpty || rect.Width <= 0 || rect.Height <= 0) {
            throw new Exception("element_not_clickable: Element has empty bounding rectangle");
        }
        int cx = (int)Math.Round(rect.X + rect.Width / 2.0);
        int cy = (int)Math.Round(rect.Y + rect.Height / 2.0);
        EnsureForeground(hwnd);
        AssertForeground(hwndVal);
        AssertPointInTarget(hwndVal, cx, cy);
        SendMouseClickAt(cx, cy, button, clickCount, human);
        return new Dictionary<string, object> { { "method", "foreground_sendinput" }, { "x", cx }, { "y", cy } };
    }

    public static Dictionary<string, object> SetElementValue(long hwndVal, string token, string value, bool foreground, bool human) {
        IntPtr hwnd = new IntPtr(hwndVal);
        if (!IsWindow(hwnd)) throw new Exception("window_not_found: Window handle no longer exists");
        var el = ResolveElement(token);

        // Background-first via UIA ValuePattern (zero focus hijack!)
        object patObj;
        if (!foreground && !human && el.TryGetCurrentPattern(ValuePattern.Pattern, out patObj)) {
            var vp = (ValuePattern)patObj;
            if (!vp.Current.IsReadOnly) {
                vp.SetValue(value ?? "");
                return new Dictionary<string, object> { { "method", "uia_value_pattern" } };
            }
        }

        // Focus + Ctrl+A + Backspace + Unicode SendInput
        EnsureForeground(hwnd);
        AssertForeground(hwndVal);
        try { el.SetFocus(); } catch {
            var rect = el.Current.BoundingRectangle;
            if (!rect.IsEmpty && rect.Width > 0 && rect.Height > 0) {
                int fx = (int)Math.Round(rect.X + rect.Width / 2.0);
                int fy = (int)Math.Round(rect.Y + rect.Height / 2.0);
                AssertPointInTarget(hwndVal, fx, fy);
                SendMouseClickAt(fx, fy, "left", 1, false);
            }
        }
        Thread.Sleep(40);
        AssertForeground(hwndVal);
        SendHotkey(new string[] { "Control", "a" });
        Thread.Sleep(25);
        AssertForeground(hwndVal);
        SendKey("Backspace");
        Thread.Sleep(25);
        TypeUnicodeText(value ?? "", human, hwndVal);
        return new Dictionary<string, object> { { "method", human ? "human_sendinput" : "sendinput_unicode" } };
    }

    // guardHwnd != 0: re-check the foreground before EVERY character, so if the user switches windows mid-typing we stop at once.
    public static void TypeUnicodeText(string text, bool human, long guardHwnd) {
        if (guardHwnd != 0) AssertForeground(guardHwnd);
        if (string.IsNullOrEmpty(text)) return;
        var rng = new Random();
        foreach (char ch in text) {
            if (ch == '\r') continue;
            if (guardHwnd != 0) AssertForeground(guardHwnd);
            if (ch == '\n') {
                SendKey("Enter");
                if (human) Thread.Sleep(rng.Next(20, 50));
                continue;
            }
            var inputs = new INPUT[2];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].u.ki.wScan = ch;
            inputs[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
            inputs[1].type = INPUT_KEYBOARD;
            inputs[1].u.ki.wScan = ch;
            inputs[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (human) Thread.Sleep(rng.Next(15, 45));
        }
    }

    private static ushort MapKeyToVk(string keyName) {
        if (string.IsNullOrEmpty(keyName)) return 0;
        string k = keyName.Trim().ToLowerInvariant();
        switch (k) {
            case "enter": case "return": return 0x0D;
            case "tab": return 0x09;
            case "escape": case "esc": return 0x1B;
            case "backspace": return 0x08;
            case "delete": case "del": return 0x2E;
            case "space": return 0x20;
            case "up": case "arrowup": return 0x26;
            case "down": case "arrowdown": return 0x28;
            case "left": case "arrowleft": return 0x25;
            case "right": case "arrowright": return 0x27;
            case "home": return 0x24;
            case "end": return 0x23;
            case "pageup": return 0x21;
            case "pagedown": return 0x22;
            case "ctrl": case "control": return 0x11;
            case "alt": case "menu": return 0x12;
            case "shift": return 0x10;
            case "win": case "meta": case "lwin": return 0x5B;
            case "f1": return 0x70; case "f2": return 0x71; case "f3": return 0x72; case "f4": return 0x73;
            case "f5": return 0x74; case "f6": return 0x75; case "f7": return 0x76; case "f8": return 0x77;
            case "f9": return 0x78; case "f10": return 0x79; case "f11": return 0x7A; case "f12": return 0x7B;
        }
        if (k.Length == 1) {
            char c = char.ToUpperInvariant(k[0]);
            if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
        }
        return 0;
    }

    public static void SendKey(string keyName) {
        ushort vk = MapKeyToVk(keyName);
        if (vk == 0) {
            if (!string.IsNullOrEmpty(keyName) && keyName.Length == 1) {
                TypeUnicodeText(keyName, false, 0);
                return;
            }
            throw new Exception("invalid_args: Unsupported key name: " + keyName);
        }
        var inputs = new INPUT[2];
        inputs[0].type = INPUT_KEYBOARD; inputs[0].u.ki.wVk = vk;
        inputs[1].type = INPUT_KEYBOARD; inputs[1].u.ki.wVk = vk; inputs[1].u.ki.dwFlags = KEYEVENTF_KEYUP;
        SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void SendHotkey(string[] keys) {
        if (keys == null || keys.Length < 2) throw new Exception("invalid_args: hotkey requires >= 2 keys");
        var vks = new List<ushort>();
        foreach (var k in keys) {
            ushort vk = MapKeyToVk(k);
            if (vk == 0) throw new Exception("invalid_args: Unsupported hotkey token: " + k);
            vks.Add(vk);
        }
        var inputs = new List<INPUT>();
        foreach (var vk in vks) {
            var inp = new INPUT(); inp.type = INPUT_KEYBOARD; inp.u.ki.wVk = vk;
            inputs.Add(inp);
        }
        for (int i = vks.Count - 1; i >= 0; i--) {
            var inp = new INPUT(); inp.type = INPUT_KEYBOARD; inp.u.ki.wVk = vks[i]; inp.u.ki.dwFlags = KEYEVENTF_KEYUP;
            inputs.Add(inp);
        }
        SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    }

    public static void ScrollWindow(long hwndVal, string token, int deltaY, bool foreground) {
        IntPtr hwnd = new IntPtr(hwndVal);
        if (!IsWindow(hwnd)) throw new Exception("window_not_found: Window handle no longer exists");
        if (foreground) EnsureForeground(hwnd);
        int px = 0, py = 0; bool hasPt = false;
        if (!string.IsNullOrEmpty(token)) {
            var el = ResolveElement(token);
            var rect = el.Current.BoundingRectangle;
            if (!rect.IsEmpty && rect.Width > 0 && rect.Height > 0) {
                px = (int)Math.Round(rect.X + rect.Width / 2.0); py = (int)Math.Round(rect.Y + rect.Height / 2.0); hasPt = true;
            }
        } else {
            RECT rc;
            if (GetWindowRect(hwnd, out rc)) {
                px = (rc.Left + rc.Right) / 2; py = (rc.Top + rc.Bottom) / 2; hasPt = true;
            }
        }
        if (!hasPt) throw new Exception("element_not_clickable: no scroll point for target window");
        // Wheel input goes to the window under the cursor: refuse if another window covers the point.
        AssertPointInTarget(hwndVal, px, py);
        SetCursorPos(px, py);
        int wheelDelta = deltaY == 0 ? -360 : -deltaY;
        var inputs = new INPUT[1];
        inputs[0].type = INPUT_MOUSE;
        inputs[0].u.mi.dwFlags = MOUSEEVENTF_WHEEL;
        inputs[0].u.mi.mouseData = (uint)wheelDelta;
        SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
    }
}
'@

Add-Type -TypeDefinition $csCode -ReferencedAssemblies @(
    'UIAutomationClient',
    'UIAutomationTypes',
    'WindowsBase',
    'System.Drawing',
    'System.Windows.Forms'
)

# Signal worker ready
[Console]::Out.WriteLine('{"ready":true,"version":"uact-win-uia-1.0"}')
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ([string]::IsNullOrWhiteSpace($line)) { continue }

    $id = $null
    try {
        $req = $line | ConvertFrom-Json
        $id = $req.id
        $method = [string]$req.method
        $p = $req.params
        $result = $null

        switch ($method) {
            'ping' {
                $result = @{ pong = $true }
            }
            'list_windows' {
                $appF = if ($p -and $p.app) { [string]$p.app } else { '' }
                $pidF = if ($p -and $p.pid) { [int]$p.pid } else { 0 }
                $onS  = if ($p -and $p.onScreenOnly) { [bool]$p.onScreenOnly } else { $false }
                $wins = [UactWinNative]::ListWindows($appF, $pidF, $onS)
                $result = @{ windows = @($wins) }
            }
            'snap_window' {
                $hwnd = [long]$p.windowId
                $maxN = if ($p.maxElements) { [int]$p.maxElements } else { 400 }
                $shot = if ($p.screenshotPath) { [string]$p.screenshotPath } else { '' }
                $result = [UactWinNative]::SnapWindow($hwnd, $maxN, $shot)
            }
            'capture_window' {
                $hwnd = [long]$p.windowId
                $shot = if ($p.screenshotPath) { [string]$p.screenshotPath } else { '' }
                $fg   = if ($p.foreground) { [bool]$p.foreground } else { $false }
                $result = [UactWinNative]::CaptureWindowOnly($hwnd, $shot, $fg)
            }
            'click' {
                $hwnd = [long]$p.windowId
                $tok  = if ($p.elementToken) { [string]$p.elementToken } else { '' }
                $hasC = ($null -ne $p.x) -and ($null -ne $p.y)
                $cx   = if ($hasC) { [int]$p.x } else { 0 }
                $cy   = if ($hasC) { [int]$p.y } else { 0 }
                $btn  = if ($p.button) { [string]$p.button } else { 'left' }
                $cnt  = if ($p.clickCount) { [int]$p.clickCount } else { 1 }
                $fg   = if ($p.foreground) { [bool]$p.foreground } else { $false }
                $hum  = if ($p.human) { [bool]$p.human } else { $false }
                $result = [UactWinNative]::ClickElement($hwnd, $tok, $cx, $cy, $hasC, $btn, $cnt, $fg, $hum)
            }
            'set_value' {
                $hwnd = [long]$p.windowId
                $tok  = [string]$p.elementToken
                $val  = if ($null -ne $p.value) { [string]$p.value } else { '' }
                $fg   = if ($p.foreground) { [bool]$p.foreground } else { $false }
                $hum  = if ($p.human) { [bool]$p.human } else { $false }
                $result = [UactWinNative]::SetElementValue($hwnd, $tok, $val, $fg, $hum)
            }
            'type_text' {
                $hwnd = [long]$p.windowId
                $txt  = if ($null -ne $p.text) { [string]$p.text } else { '' }
                $fg   = if ($p.foreground) { [bool]$p.foreground } else { $false }
                $hum  = if ($p.human) { [bool]$p.human } else { $false }
                if ($p.elementToken) {
                    [void][UactWinNative]::ClickElement($hwnd, [string]$p.elementToken, 0, 0, $false, 'left', 1, $true, $false)
                } elseif ($fg) {
                    [void][UactWinNative]::SetForegroundWindow([IntPtr]$hwnd)
                    Start-Sleep -Milliseconds 50
                }
                [UactWinNative]::AssertForeground($hwnd)
                [UactWinNative]::TypeUnicodeText($txt, $hum, $hwnd)
                $result = @{ method = 'sendinput_unicode' }
            }
            'press_key' {
                $hwnd = [long]$p.windowId
                if ($p.foreground) {
                    [void][UactWinNative]::SetForegroundWindow([IntPtr]$hwnd)
                    Start-Sleep -Milliseconds 50
                }
                [UactWinNative]::AssertForeground($hwnd)
                [UactWinNative]::SendKey([string]$p.key)
                $result = @{ key = [string]$p.key }
            }
            'hotkey' {
                $hwnd = [long]$p.windowId
                if ($p.foreground) {
                    [void][UactWinNative]::SetForegroundWindow([IntPtr]$hwnd)
                    Start-Sleep -Milliseconds 50
                }
                $keys = @($p.keys | ForEach-Object { [string]$_ })
                [UactWinNative]::AssertForeground($hwnd)
                [UactWinNative]::SendHotkey($keys)
                $result = @{ keys = $keys }
            }
            'scroll' {
                $hwnd = [long]$p.windowId
                $tok  = if ($p.elementToken) { [string]$p.elementToken } else { '' }
                $dy   = if ($null -ne $p.deltaY) { [int]$p.deltaY } else { 360 }
                $fg   = if ($p.foreground) { [bool]$p.foreground } else { $false }
                [UactWinNative]::ScrollWindow($hwnd, $tok, $dy, $fg)
                $result = @{ scrolled = $true }
            }
            default {
                throw "invalid_args: Unknown desktop method: $method"
            }
        }

        $resp = @{ id = $id; ok = $true; result = $result } | ConvertTo-Json -Depth 8 -Compress
        [Console]::Out.WriteLine($resp)
        [Console]::Out.Flush()
    } catch {
        $msg = $_.Exception.Message
        if ($_.Exception.InnerException) { $msg = $_.Exception.InnerException.Message }
        $resp = @{ id = $id; ok = $false; error = $msg } | ConvertTo-Json -Depth 4 -Compress
        [Console]::Out.WriteLine($resp)
        [Console]::Out.Flush()
    }
}
