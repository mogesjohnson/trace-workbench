using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Globalization;
using System.IO;

// Public Win32/DWM and managed UIA calls. This bridge reads exact geometry and activates one pinned
// HWND/PID. Pointer operations require explicit coordinates, foreground and unobscured target.
// The controller admits them only through its job-owning supervisor and declared-input recovery.
internal static partial class Program
{
    private static int Main(string[] args) => args.Length == 1 && args[0] == "serve" ? Serve() : Execute(args);

    // Resident mode for the supervisor: one JSON argument array per line in, one receipt per line out.
    // Each verb keeps the guards of a single run. The supervisor declares keys and buttons before input
    // and balances them after the receipt; release and package activation keep a process of their own. End of input ends the process.
    private static readonly HashSet<string> ServedVerbs = ["identity", "identities", "bounds", "activate", "document", "capture", "related", "hit", "at", "tree", "root", "focus", "invoke", "setfocus", "select", "reveal", "selecttext", "finditem", "value", "click", "wheel", "drag", "keys"];
    private static int Serve()
    {
        SetProcessDpiAwarenessContext(new nint(-4));
        using var input = new StreamReader(Console.OpenStandardInput(), new System.Text.UTF8Encoding(false));
        using var reply = new StreamWriter(Console.OpenStandardOutput(), new System.Text.UTF8Encoding(false)) { AutoFlush = true };
        // The first tree and picture would otherwise pay for loading UI Automation and the PNG encoder.
        // Read-only and without a target; whatever fails here is reported by the request that needs it.
        _ = Task.Run(() =>
        {
            try
            {
                JsonSerializer.Deserialize<string[]>("[\"\"]"); JsonSerializer.Serialize(new { pid = 1u, title = "", owner = (string?)null, session = 1 });
                ProcessFacts((uint)Environment.ProcessId); JsonSerializer.Serialize(new UiaNode(), UiaJson);
                UiaCache(ScopeSubtree, UiaRuntimeId); WarmCapture();
            }
            catch { }
        });
        while (input.ReadLine() is { } line)
        {
            using var stdout = new StringWriter(CultureInfo.InvariantCulture);
            using var stderr = new StringWriter(CultureInfo.InvariantCulture);
            Console.SetOut(stdout); Console.SetError(stderr);
            var args = JsonSerializer.Deserialize<string[]>(line) ?? [];
            int exitCode;
            if (args.Length == 0 || !ServedVerbs.Contains(args[0]))
            {
                Console.Error.WriteLine(JsonSerializer.Serialize(new { error = new { code = "invalid_arguments", message = "This operation is not served by the resident bridge." } }));
                exitCode = 1;
            }
            else exitCode = Execute(args);
            reply.WriteLine(JsonSerializer.Serialize(new { exitCode, stdout = stdout.ToString(), stderr = stderr.ToString() }));
        }
        return 0;
    }

    private static int Execute(string[] args)
    {
        try
        {
            if (!OperatingSystem.IsWindows()) throw new BridgeException("unsupported_platform", "Windows is required.");
            if (args.Length == 1 && args[0] == "info")
            {
                Write(new { version = 1, runtime = "net10.0-windows", capabilities = new[] { "identities", "identity", "bounds", "activate", "release-left", "click", "wheel", "document", "capture", "related", "hit", "tree", "root", "focus", "invoke", "setfocus", "select", "reveal", "selecttext", "drag", "keys", "apps", "start-menu", "process", "packaged", "packaged-identities", "activate-package", "selftest" } });
                return 0;
            }
            if (args.Length == 1 && args[0] == "selftest") { PointerSelfTest(); DocumentSelfTest(); CaptureSelfTest(); RelatedSelfTest(); ApplicationSelfTest(); StartMenuSelfTest(); PackageSelfTest(); UiaSelfTest(); Write(new { passed = true, inputSent = false }); return 0; }
            if (args.Length == 1 && args[0] == "apps") { InstalledApplications(); return 0; }
            if (args.Length == 1 && args[0] == "start-menu") { StartMenuApplications(); return 0; }
            if (args.Length > 0 && args[0] == "process") { ReadProcess(args); return 0; }
            if (args.Length > 0 && args[0] == "packaged") { ResolvePackage(args); return 0; }
            if (args.Length is >= 2 and <= 101 && args[0] == "packaged-identities") { PackagedIdentities(args); return 0; }
            if (args.Length > 0 && args[0] == "activate-package") { ActivatePackage(args); return 0; }
            if (args.Length > 0 && args[0] == "capture") { CaptureWindow(args); return 0; }
            if (args.Length > 0 && args[0] == "related") { RelatedWindows(args); return 0; }
            if (args.Length > 0 && args[0] == "hit") { HitTest(args); return 0; }
            if (args.Length > 0 && args[0] == "at") { ElementsAt(args); return 0; }
            if (args.Length > 0 && args[0] == "tree") { InspectTree(args); return 0; }
            if (args.Length > 0 && args[0] == "root") { InspectRoot(args); return 0; }
            if (args.Length > 0 && args[0] == "focus") { FocusedElement(args); return 0; }
            if (args.Length > 0 && args[0] == "invoke") { InvokeElement(args); return 0; }
            if (args.Length > 0 && args[0] == "value") { SetElementValue(args); return 0; }
            if (args.Length > 0 && args[0] == "setfocus") { FocusElement(args); return 0; }
            if (args.Length > 0 && args[0] is "select" or "reveal") { SelectOrReveal(args); return 0; }
            if (args.Length > 0 && args[0] == "selecttext") { SelectText(args); return 0; }
            if (args.Length > 0 && args[0] == "finditem") { FindItem(args); return 0; }
            if (args.Length > 0 && args[0] == "document") { ReadDocument(args); return 0; }
            if (args.Length > 0 && args[0] is "click" or "wheel" or "drag") { Pointer(args); return 0; }
            if (args.Length > 0 && args[0] == "keys") { TypeKeys(args); return 0; }
            if (args.Length == 1 && args[0] == "release-left")
            {
                // Release is intentionally independent of HWND lifetime/foreground. A drag can outlive
                // its window; activating or requiring that window here could leave the global button down.
                var wasDown = (GetAsyncKeyState(1 /* VK_LBUTTON */) & 0x8000) != 0;
                if (wasDown)
                {
                    var inputs = new[] { new Input { Type = 0 /* INPUT_MOUSE */, Mouse = new MouseInput { Flags = 0x0004 /* MOUSEEVENTF_LEFTUP */ } } };
                    if (SendInput(1, inputs, Marshal.SizeOf<Input>()) != 1)
                        throw new BridgeException("input_recovery_failed", "Windows did not accept the left-button release.");
                }
                if ((GetAsyncKeyState(1) & 0x8000) != 0)
                    throw new BridgeException("input_recovery_failed", "The left button remains down after recovery.");
                Write(new { released = true, button = "left", alreadyReleased = !wasDown, method = "public-win32-sendinput" });
                return 0;
            }
            if (args.Length is >= 2 and <= 101 && args[0] == "identities")
            {
                var identities = new List<object>();
                foreach (var argument in args[1..])
                {
                    var pair = argument.Split(':');
                    if (pair.Length != 2 || !long.TryParse(pair[0], out var handle) || handle <= 0 || !uint.TryParse(pair[1], out var processId) || processId == 0)
                        throw new BridgeException("invalid_arguments", "Batch identities require exact HWND:PID pairs.");
                    try { identities.Add(ReadIdentity(new nint(handle), processId)); }
                    catch (Exception error)
                    {
                        identities.Add(new { hwnd = handle.ToString(), pid = processId,
                            identityError = new { code = error is BridgeException bridge ? bridge.Code : "window_bridge_failed" } });
                    }
                }
                Write(new { windows = identities });
                return 0;
            }
            if (args.Length != 3 || (args[0] != "identity" && args[0] != "bounds" && args[0] != "activate") ||
                !long.TryParse(args[1], out var raw) || raw <= 0 || !uint.TryParse(args[2], out var pid) || pid == 0)
                throw new BridgeException("invalid_arguments", "Usage: TraceWindowBridge info|release-left OR bounds|activate <HWND> <PID>");
            var hwnd = new nint(raw);
            SetProcessDpiAwarenessContext(new nint(-4)); // PER_MONITOR_AWARE_V2; physical pixel geometry.
            Guard(hwnd, pid);
            var (creationTime, sessionId) = ProcessFacts(pid);
            var owner = GetWindow(hwnd, 4 /* GW_OWNER */);
            if (args[0] == "identity")
            {
                // The title is read between the two guards, so it belongs to the guarded window.
                var title = Title(hwnd);
                Guard(hwnd, pid);
                Write(new { hwnd = raw.ToString(), pid, processCreationTime = creationTime, sessionId,
                    ownerWindowId = owner == 0 ? null : owner.ToInt64().ToString(), title, method = "public-win32-identity" });
                return 0;
            }
            if (args[0] == "activate") Activate(hwnd, pid);
            Guard(hwnd, pid);
            if (!GetWindowRect(hwnd, out var outer)) throw new Win32Exception(Marshal.GetLastWin32Error());
            var hr = DwmGetWindowAttribute(hwnd, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */, out var frame, Marshal.SizeOf<Rect>());
            if (hr != 0) throw new BridgeException("frame_bounds_unavailable", "DWM extended frame bounds are unavailable.");
            Guard(hwnd, pid);
            Guard(hwnd, pid);
            Write(new { hwnd = raw.ToString(), pid, processCreationTime = creationTime, sessionId,
                ownerWindowId = owner == 0 ? null : owner.ToInt64().ToString(),
                windowBounds = outer.ToBounds(), frameBounds = frame.ToBounds(), dpi = GetDpiForWindow(hwnd), dpiAwareness = DpiAwareness(hwnd), foreground = GetForegroundWindow() == hwnd, minimized = IsIconic(hwnd), enabled = IsWindowEnabled(hwnd), method = "public-win32-dwm" });
            return 0;
        }
        catch (Exception error)
        {
            var code = error is BridgeException bridge ? bridge.Code : "window_bridge_failed";
            Console.Error.WriteLine(JsonSerializer.Serialize(new { error = new { code, message = error.Message } }));
            return 1;
        }
    }

    private static void Guard(nint hwnd, uint expectedPid)
    {
        if (!IsWindow(hwnd)) throw new BridgeException("window_closed", "The selected window no longer exists.");
        GetWindowThreadProcessId(hwnd, out var actualPid);
        if (actualPid != expectedPid) throw new BridgeException("window_identity_changed", "The window no longer belongs to the selected process.");
    }

    // GetDpiForWindow returns 96 for an unaware window and the system DPI for a system-aware one, so
    // its value is the monitor scale only when the window is per-monitor aware.
    private static string? DpiAwareness(nint hwnd) =>
        GetAwarenessFromDpiAwarenessContext(GetWindowDpiAwarenessContext(hwnd)) switch { 0 => "unaware", 1 => "system", 2 => "per-monitor", _ => null };

    // For another process's window GetWindowText reads the stored caption and sends no message, so a
    // hung target cannot block it. A longer caption is cut at 32,767 characters.
    private static string Title(nint hwnd)
    {
        var text = new char[32768];
        return new string(text, 0, Math.Clamp(GetWindowText(hwnd, text, text.Length), 0, text.Length - 1));
    }

    // Creation time and session of one process. Process.SessionId reads the list of every process on
    // the PC for the same number, about 3 ms on each identity and bounds check.
    private static (string Created, int Session) ProcessFacts(uint pid)
    {
        var handle = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
        if (handle == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            if (!GetProcessTimes(handle, out var created, out _, out _, out _) || !ProcessIdToSessionId(pid, out var session))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return (created.ToString(CultureInfo.InvariantCulture), (int)session);
        }
        finally { CloseHandle(handle); }
    }

    // Which window lies over the point and which part of the target it hides, as far as Windows tells.
    // The same facts are in the window listing; without them the caller only knows that something is there.
    private static string Cover(nint hit, Rect target)
    {
        var top = hit == 0 ? 0 : GetAncestor(hit, 2 /* GA_ROOT */);
        if (top == 0 || GetWindowThreadProcessId(top, out var pid) == 0) return "";
        var name = "unknown";
        try { using var process = Process.GetProcessById((int)pid); name = process.ProcessName; } catch (Exception) { }
        if (!GetWindowRect(top, out var rect)) return $" ({name}, window {top})";
        int left = Math.Max(rect.Left, target.Left), up = Math.Max(rect.Top, target.Top);
        return $" ({name}, window {top}, over x {left - target.Left}, y {up - target.Top}, width {Math.Min(rect.Right, target.Right) - left}, height {Math.Min(rect.Bottom, target.Bottom) - up} of the target)";
    }

    private static object ReadIdentity(nint hwnd, uint pid)
    {
        Guard(hwnd, pid);
        using var process = Process.GetProcessById((int)pid);
        var (created, session) = ProcessFacts(pid);
        var owner = GetWindow(hwnd, 4 /* GW_OWNER */);
        string? executable = null; try { executable = process.MainModule?.FileName; } catch (Exception error) when (error is System.ComponentModel.Win32Exception or InvalidOperationException) { }
        Guard(hwnd, pid);
        return new { hwnd = hwnd.ToInt64().ToString(), pid, processCreationTime = created, sessionId = session,
            ownerWindowId = owner == 0 ? null : owner.ToInt64().ToString(), executable, method = "public-win32-identity" };
    }

    private static void Activate(nint hwnd, uint pid)
    {
        GuardEnabled(hwnd, pid);
        // A minimized window can remain the foreground window; it still needs SW_RESTORE.
        if (GetForegroundWindow() == hwnd && !IsIconic(hwnd)) return;
        var current = GetCurrentThreadId();
        var target = GetWindowThreadProcessId(hwnd, out _);
        var foreground = GetWindowThreadProcessId(GetForegroundWindow(), out _);
        // AttachThreadInput needs a message queue on each attached thread; PeekMessage creates ours.
        PeekMessage(out _, nint.Zero, 0, 0, 0);
        var attachedForeground = false;
        var attachedTarget = false;
        try
        {
            if (foreground != 0 && foreground != current) attachedForeground = AttachThreadInput(current, foreground, true);
            if (target != 0 && target != current && target != foreground) attachedTarget = AttachThreadInput(current, target, true);
            GuardEnabled(hwnd, pid);
            if (IsIconic(hwnd)) ShowWindow(hwnd, 9 /* SW_RESTORE */);
            GuardEnabled(hwnd, pid);
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
            SetActiveWindow(hwnd);
            Guard(hwnd, pid);
        }
        finally
        {
            if (attachedTarget) AttachThreadInput(current, target, false);
            if (attachedForeground) AttachThreadInput(current, foreground, false);
        }
        // SetForegroundWindow is subject to Windows foreground policy; failure never becomes success.
        if (GetForegroundWindow() != hwnd) throw new BridgeException("foreground_not_target", "Windows refused activation of the selected window.");
    }

    private static void GuardEnabled(nint hwnd, uint pid)
    {
        Guard(hwnd, pid);
        if (!IsWindowEnabled(hwnd)) throw new BridgeException("window_blocked", "The selected window is disabled, for example by an owned modal dialog. Select the enabled dialog explicitly.");
    }

    // "ctrl+shift+left": the button is last, the modifiers held around it come first, each at most once.
    private static (uint Down, int[] Held) Gesture(string token)
    {
        var parts = token.Split('+');
        var down = parts[^1] switch { "left" => 0x0002u, "right" => 0x0008u, "middle" => 0x0020u, _ => 0u };
        var held = parts[..^1].Select(name => name switch { "ctrl" => 0x11, "shift" => 0x10, "alt" => 0x12, _ => 0 }).ToArray();
        if (down == 0 || held.Contains(0) || held.Distinct().Count() != held.Length) throw new BridgeException("invalid_arguments", "Unsupported pointer button or modifiers.");
        return (down, held);
    }
    private static Input[] PointerInputs(string verb, string first, string second)
    {
        Input Event(uint flags, int data = 0) => new() { Type = 0, Mouse = new MouseInput { Flags = flags, MouseData = unchecked((uint)data) } };
        if (verb == "click" && first == "none" && second == "0") return []; // Hover: the cursor is placed, nothing is pressed.
        if (verb == "click" && int.TryParse(second, out var count) && count is >= 1 and <= 3)
        {
            var (down, held) = Gesture(first);
            if (count == 1 || down == 0x0002)
                return held.Select(vk => KeyInput(vk, 0, 0)).Concat(Enumerable.Range(0, count).SelectMany(_ => new[] { Event(down), Event(down << 1) }))
                    .Concat(held.Reverse().Select(vk => KeyInput(vk, 0, 2))).ToArray();
        }
        if (verb == "wheel" && int.TryParse(first, out var dx) && int.TryParse(second, out var dy)
            && dx is >= -2400 and <= 2400 && dy is >= -2400 and <= 2400 && dx % 120 == 0 && dy % 120 == 0 && (dx != 0 || dy != 0))
        {
            var events = new List<Input>();
            if (dy != 0) events.Add(Event(0x0800, -dy)); // Public positive Y means down.
            if (dx != 0) events.Add(Event(0x1000, dx)); // Public positive X means right.
            return events.ToArray();
        }
        throw new BridgeException("invalid_arguments", "Unsupported pointer button/count or wheel units.");
    }
    private static void Pointer(string[] args)
    {
        if ((args.Length != 7 && !(args.Length is 8 or 9 && args[0] == "drag") && !(args.Length == 8 && args[0] == "click" && args[7].StartsWith("in:", StringComparison.Ordinal))) || !long.TryParse(args[1], out var raw) || raw <= 0 || !uint.TryParse(args[2], out var pid) || pid == 0
            || !int.TryParse(args[3], out var x) || !int.TryParse(args[4], out var y))
            throw new BridgeException("invalid_arguments", "Pointer operation requires HWND PID physicalX physicalY and two bounded gesture arguments.");
        var drag = args[0] == "drag";
        int toX = 0, toY = 0;
        if (drag && (!int.TryParse(args[5], out toX) || !int.TryParse(args[6], out toY)))
            throw new BridgeException("invalid_arguments", "Drag requires physical end coordinates.");
        var inputs = drag ? [] : PointerInputs(args[0], args[5], args[6]);
        var (button, modifiers) = Gesture(drag && args.Length >= 8 ? args[7] : "left");
        var path = args.Length == 9 ? PathPoints(args[8]) : [];
        var hwnd = new nint(raw);
        // "in:<HWND>": the popup of an open drop-down list or menu that the clicked item lies in. It is in the same process, or its owner
        // chain leads to the target: a Store app's frame belongs to ApplicationFrameHost, its lists to the app itself.
        nint popup = 0;
        if (!drag && args.Length == 8)
        {
            if (!long.TryParse(args[7][3..], out var inside) || inside <= 0) throw new BridgeException("invalid_arguments", "The popup must be a window handle.");
            popup = new nint(inside);
            if (GetWindowThreadProcessId(popup, out var owner) == 0 || (owner != pid && !OwnedBy(popup, hwnd))) throw new BridgeException("target_occluded", "The open list is gone or not a window of the target. Observe again.");
        }
        SetProcessDpiAwarenessContext(new nint(-4));
        void Ready()
        {
            GuardEnabled(hwnd, pid);
            if (IsIconic(hwnd) || GetForegroundWindow() != hwnd) throw new BridgeException("foreground_not_target", "Pointer target must be foreground and restored.");
            // An item of an open menu may lie beyond the window's edge; its own popup bounds it then.
            if (!GetWindowRect(popup == 0 ? hwnd : popup, out var rect) || x < rect.Left || x >= rect.Right || y < rect.Top || y >= rect.Bottom)
                throw new BridgeException("invalid_coordinates", "Pointer must remain inside the exact target window.");
            if (drag && (toX < rect.Left || toX >= rect.Right || toY < rect.Top || toY >= rect.Bottom))
                throw new BridgeException("invalid_coordinates", "Drag must end inside the exact target window.");
            if (path.Any(point => point.X < rect.Left || point.X >= rect.Right || point.Y < rect.Top || point.Y >= rect.Bottom))
                throw new BridgeException("invalid_coordinates", "Every drag point must be inside the exact target window.");
            var hit = WindowFromPoint(new Point { X = x, Y = y });
            if (hit == 0 || GetAncestor(hit, 2 /* GA_ROOT */) is var over && over != hwnd && (popup == 0 || over != popup)) throw new BridgeException("target_occluded", $"Another window covers the requested point{Cover(hit, rect)}. Move it, or use an action without the pointer: invoke, set_value, or accessibility_action focus and then keys.");
        }
        Ready();
        if (!SetCursorPos(x, y) || !GetCursorPos(out var cursor) || cursor.X != x || cursor.Y != y)
            throw new BridgeException("pointer_not_positioned", "Windows did not position the cursor at the requested physical point.");
        Ready();
        if (drag) { Drag(hwnd, pid, x, y, [.. path, new Point { X = toX, Y = toY }], button, modifiers); return; }
        if (inputs.Length == 0) { Hover(raw, pid, x, y); return; }
        // One insertion batches both axes or the complete native down/up double-click sequence.
        // Partial insertion is uncertain; the supervising owner balances the declared button after exit.
        if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<Input>()) != inputs.Length)
            throw new BridgeException("input_rejected", "Windows accepted only part or none of the pointer sequence.");
        Write(new { hwnd = raw.ToString(), pid, performed = true, operation = args[0], inputEvents = inputs.Length, method = "public-win32-sendinput" });
    }
    private const int HoverMoves = 4;
    // Placing the cursor is not enough: File Explorer shows its tips only after real move events. One pixel
    // aside and back, twice, all inside the window; the cursor ends on the exact point.
    private static void Hover(long raw, uint pid, int x, int y)
    {
        var hwnd = new nint(raw);
        var aside = GetWindowRect(hwnd, out var rect) && x + 1 < rect.Right ? x + 1 : x - 1;
        for (var i = 0; i < HoverMoves; i++)
        {
            if (SendInput(1, [MoveInput(i % 2 == 0 ? aside : x, y)], Marshal.SizeOf<Input>()) != 1) throw new BridgeException("input_rejected", "Windows did not accept the hover.");
            Thread.Sleep(10);
        }
        if (!SetCursorPos(x, y)) throw new BridgeException("pointer_not_positioned", "Windows did not position the cursor at the requested physical point.");
        Write(new { hwnd = raw.ToString(), pid, performed = true, operation = "click", inputEvents = HoverMoves, method = "public-win32-sendinput" });
    }
    private static Input MoveInput(int px, int py)
    {
        int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
        int Scale(int value, int origin, int size) => Math.Clamp((int)Math.Round((value - origin) * 65535.0 / Math.Max(size - 1, 1)), 0, 65535);
        return new() { Type = 0, Mouse = new MouseInput { X = Scale(px, left, width), Y = Scale(py, top, height), Flags = 0xC001 /* MOVE | VIRTUALDESK | ABSOLUTE */ } };
    }
    // The pinned engine's gesture, press, 20 moves and release, with shorter rests: 25 ms before and after
    // the press, 5 ms between moves, 40 ms over the end. Windows' timer runs at 15.6 ms unless asked for 1.
    // "x,y;x,y": 1 to 32 physical points between the start and the end of a drag.
    private static Point[] PathPoints(string value)
    {
        var points = value.Split(';').Select(item => item.Split(',')).Select(pair => pair.Length == 2 && int.TryParse(pair[0], out var x) && int.TryParse(pair[1], out var y)
            ? new Point { X = x, Y = y } : throw new BridgeException("invalid_arguments", "Drag path points must be physical x,y pairs.")).ToArray();
        return points.Length <= 32 ? points : throw new BridgeException("invalid_arguments", "A drag path holds at most 32 points.");
    }
    // A straight drag moves in 20 steps; a path shares them out, with at least 4 for each leg.
    private static void Drag(nint hwnd, uint pid, int x, int y, Point[] stops, uint button, int[] modifiers)
    {
        var steps = Math.Max(4, (20 + stops.Length - 1) / stops.Length);
        void Hold(uint flags)
        {
            if (modifiers.Length == 0) return;
            var keys = modifiers.Select(vk => KeyInput(vk, 0, flags)).ToArray();
            if (SendInput((uint)keys.Length, keys, Marshal.SizeOf<Input>()) != keys.Length) throw new BridgeException("input_rejected", "Windows did not accept the complete drag.");
        }
        void Send(Input input)
        {
            if (SendInput(1, [input], Marshal.SizeOf<Input>()) != 1) throw new BridgeException("input_rejected", "Windows did not accept the complete drag.");
        }
        void Mouse(uint flags) => Send(new() { Type = 0, Mouse = new MouseInput { Flags = flags } });
        void Move(int px, int py) => Send(MoveInput(px, py));
        TimeBeginPeriod(1);
        Move(x, y); Thread.Sleep(25);
        try
        {
            Hold(0);
            Mouse(button);
            Thread.Sleep(25);
            foreach (var stop in stops)
            {
                for (var i = 1; i <= steps; i++)
                {
                    Move(x + (int)Math.Round((stop.X - x) * (i / (double)steps)), y + (int)Math.Round((stop.Y - y) * (i / (double)steps)));
                    Thread.Sleep(5);
                }
                (x, y) = (stop.X, stop.Y);
            }
            Thread.Sleep(40);
        }
        finally { try { Mouse(button << 1); } finally { Hold(2); TimeEndPeriod(1); } }
        Write(new { hwnd = hwnd.ToString(), pid, performed = true, operation = "drag", inputEvents = 3 + steps * stops.Length + 2 * modifiers.Length, method = "public-win32-sendinput" });
    }

    private static readonly Dictionary<string, int> NamedKeys = new()
    {
        ["enter"] = 0x0D, ["tab"] = 0x09, ["esc"] = 0x1B, ["escape"] = 0x1B, ["space"] = 0x20, ["backspace"] = 0x08, ["delete"] = 0x2E, ["insert"] = 0x2D,
        ["home"] = 0x24, ["end"] = 0x23, ["pageup"] = 0x21, ["pagedown"] = 0x22, ["up"] = 0x26, ["down"] = 0x28, ["left"] = 0x25, ["right"] = 0x27
    };
    private static Input KeyInput(int vk, int scan, uint flags) => new() { Type = 1, Mouse = new MouseInput { X = vk | scan << 16, Y = (int)flags } }; // KEYBDINPUT shares the union.
    private static BridgeException KeysNotServed(string reason) => new("input_not_served", reason);

    // The same events as the pinned engine: layout keys where the layout has them, else Unicode packets.
    // Caps Lock swaps the letters of layout keys. It is the person's key and stays as it is: the Shift that
    // gives the wanted character under Caps Lock is used, and a Unicode packet where neither gives it.
    private static void AppendChar(List<Input> events, char value, nint layout, bool capsLock = false)
    {
        var scan = VkKeyScanEx(value, layout);
        int vk = scan & 0xFF, shift = scan >> 8 & 0xFF;
        if (capsLock && value >= ' ' && scan != -1 && vk != 0xFF && (shift & 6) == 0 && !Gives(value, vk, shift, layout))
        {
            if (Gives(value, vk, shift ^ 1, layout)) shift ^= 1; else scan = -1;
        }
        if (scan == -1 || vk == 0xFF || (shift & 6) != 0) { events.Add(KeyInput(0, value, 4)); events.Add(KeyInput(0, value, 6)); return; }
        if ((shift & 1) != 0) events.Add(KeyInput(0x10, 0, 0));
        events.Add(KeyInput(vk, 0, 0)); events.Add(KeyInput(vk, 0, 2));
        if ((shift & 1) != 0) events.Add(KeyInput(0x10, 0, 2));
    }

    // The character of a key while Caps Lock is on; flag 4 leaves the keyboard state of Windows alone.
    private static bool Gives(char value, int vk, int shift, nint layout)
    {
        var state = new byte[256];
        state[0x14] = 1; if ((shift & 1) != 0) state[0x10] = 0x80;
        var text = new char[8];
        return ToUnicodeEx((uint)vk, 0, state, text, text.Length, 4, layout) == 1 && text[0] == value;
    }

    // Alt chords and modified Escape stay with the engine, which owns the refusal of system combinations.
    private static List<Input> ChordEvents(string chord, nint layout)
    {
        var parts = chord.Split('+');
        var events = new List<Input>();
        var name = parts[^1];
        var modifiers = parts[..^1].Select(part => part switch { "ctrl" => 0x11, "shift" => 0x10, _ => throw KeysNotServed("The modifier is not served.") }).ToArray();
        if (name.Length == 1 && char.IsAsciiLetterOrDigit(name[0]) && modifiers.Length == 0) { AppendChar(events, name[0], layout); return events; }
        int vk;
        if (NamedKeys.TryGetValue(name, out var named)) vk = named;
        else if (name.Length == 1 && char.IsAsciiLetterOrDigit(name[0]) && VkKeyScanEx(name[0], layout) is var scan && scan != -1) vk = scan & 0xFF;
        else if (name.StartsWith('f') && int.TryParse(name[1..], out var number) && number is >= 1 and <= 16) vk = 0x6F + number;
        else if (name.StartsWith("vk=0x") && int.TryParse(name[5..], NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var raw) && raw is (>= 0x60 and <= 0x6E) or (>= 0xBA and <= 0xDE)) vk = raw;
        else throw KeysNotServed("The key is not served.");
        if (vk == 0x1B && modifiers.Length > 0) throw KeysNotServed("Modified Escape is not served.");
        var extended = vk is >= 0x21 and <= 0x28 or 0x2D or 0x2E ? 1u : 0u;
        foreach (var modifier in modifiers) events.Add(KeyInput(modifier, 0, 0));
        events.Add(KeyInput(vk, 0, extended)); events.Add(KeyInput(vk, 0, extended | 2));
        foreach (var modifier in modifiers.Reverse()) events.Add(KeyInput(modifier, 0, 2));
        return events;
    }

    // Notepad's text control loses letters of a burst although SendInput accepts them all; one character
    // per call, 15 ms apart, arrives whole (the finding and the pace are Freefall's, MIT, public #939).
    // A text too long for the time limit of one call keeps the bursts; the text check after input tells a loss.
    private const int PacedText = 800;
    private static bool DropsBursts(nint hwnd)
    {
        var gui = new GuiThreadInfo { Size = Marshal.SizeOf<GuiThreadInfo>() };
        return GetGUIThreadInfo(GetWindowThreadProcessId(hwnd, out _), ref gui) && gui.Focus != 0 && ClassName(gui.Focus) == "RichEditD2DPT";
    }
    private static List<string> TextChunks(string text, bool paced)
    {
        text = text.Replace("\r\n", "\r").Replace('\n', '\r');
        var size = paced && text.Length <= PacedText ? 1 : 16;
        var chunks = new List<string>();
        for (var at = 0; at < text.Length;)
        {
            var length = Math.Min(size, text.Length - at);
            // Both halves of a character outside the basic plane go in one call.
            if (at + length < text.Length && char.IsSurrogatePair(text[at + length - 1], text[at + length])) length += 1;
            chunks.Add(text.Substring(at, length)); at += length;
        }
        return chunks;
    }

    private static void TypeKeys(string[] args)
    {
        if (args.Length != 5 || !long.TryParse(args[1], out var raw) || raw <= 0 || !uint.TryParse(args[2], out var pid) || pid == 0
            || args[3] is not ("text" or "chord") || args[4].Length is 0 or > 8192)
            throw new BridgeException("invalid_arguments", "Key input requires HWND PID text|chord and bounded content.");
        var hwnd = new nint(raw);
        GuardEnabled(hwnd, pid);
        var layout = GetKeyboardLayout(GetWindowThreadProcessId(hwnd, out _));
        var capsLock = (GetKeyState(0x14) & 1) != 0;
        var batches = new List<List<Input>>();
        if (args[3] == "chord") batches.Add(ChordEvents(args[4], layout));
        else foreach (var chunk in TextChunks(args[4], DropsBursts(hwnd)))
        {
            var events = new List<Input>();
            foreach (var value in chunk) AppendChar(events, value, layout, capsLock);
            batches.Add(events);
        }
        // Nothing has been sent yet, so the engine may still apply its own foreground rules.
        if (GetForegroundWindow() != hwnd) throw KeysNotServed("The exact window is not in the foreground.");
        var sent = 0;
        foreach (var batch in batches)
        {
            if (sent > 0)
            {
                TimeBeginPeriod(1);
                try { Thread.Sleep(15); } finally { TimeEndPeriod(1); }
                if (GetForegroundWindow() is var front && front != hwnd)
                {
                    GetWindowThreadProcessId(front, out var frontPid);
                    throw new BridgeException("foreground_lost", $"The window lost the foreground while text was being sent; part of it was delivered. In front now: {(front == 0 ? "no window" : $"{ClassName(front)} of process {frontPid}")}.");
                }
            }
            if (SendInput((uint)batch.Count, batch.ToArray(), Marshal.SizeOf<Input>()) != batch.Count)
                throw new BridgeException("input_rejected", "Windows accepted only part or none of the key sequence.");
            sent += batch.Count;
        }
        Write(new { hwnd = raw.ToString(), pid, performed = true, operation = "keys", inputEvents = sent, method = "public-win32-sendinput" });
    }
    private static void KeysSelfTest()
    {
        void Require(bool value) { if (!value) throw new BridgeException("selftest_failed", "Key contract check failed without input."); }
        int[] Keys(string chord) => ChordEvents(chord, 0).Select(e => (e.Mouse.X & 0xFFFF) | e.Mouse.Y << 16).ToArray();
        Require(Keys("ctrl+shift+enter").SequenceEqual([0x11, 0x10, 0x0D, 0x2000D, 0x20010, 0x20011]));
        Require(Keys("left").SequenceEqual([0x10025, 0x30025]) && Keys("f16").SequenceEqual([0x7F, 0x2007F]) && Keys("vk=0xbb").SequenceEqual([0xBB, 0x200BB]));
        foreach (var refused in new[] { "alt+f4", "alt+tab", "ctrl+esc", "ctrl+shift+escape", "win+l", "win", "printscreen", "ctrl+alt+delete", "vk=0x5b", "vk=0x2c", "f17", "" })
        {
            var rejected = false;
            try { ChordEvents(refused, 0); } catch (BridgeException error) { rejected = error.Code == "input_not_served"; }
            Require(rejected);
        }
        Require(TextChunks("a\r\nb\ud83d\ude00c", true).SequenceEqual(["a", "\r", "b", "\ud83d\ude00", "c"]));
        Require(TextChunks(new string('a', 33), false).Select(chunk => chunk.Length).SequenceEqual([16, 16, 1]) && TextChunks(new string('a', PacedText + 1), true)[0].Length == 16);
        // Under Caps Lock a letter gets the other Shift, a digit and a line end stay as they are.
        var layout = GetKeyboardLayout(0);
        int[] Typed(char value, bool capsLock) { var events = new List<Input>(); AppendChar(events, value, layout, capsLock); return events.Select(e => (e.Mouse.X & 0xFFFF) | e.Mouse.Y << 16).ToArray(); }
        if (VkKeyScanEx('a', layout) == 0x41 && VkKeyScanEx('A', layout) == 0x141 && Gives('A', 0x41, 0, layout))
            Require(Typed('a', true).SequenceEqual(Typed('A', false)) && Typed('A', true).SequenceEqual(Typed('a', false)));
        Require(Typed('\r', true).SequenceEqual(Typed('\r', false)) && Typed(' ', true).SequenceEqual(Typed(' ', false)));
        var unicode = new List<Input>(); AppendChar(unicode, '\u6f22', 0);
        Require(unicode.Count == 2 && unicode[0].Mouse.X == 0x6f22 << 16 && unicode[0].Mouse.Y == 4 && unicode[1].Mouse.Y == 6);
    }
    private static void PointerSelfTest()
    {
        KeysSelfTest();
        void Require(bool value) { if (!value) throw new BridgeException("selftest_failed", "Pointer contract check failed without input."); }
        Require(Marshal.SizeOf<Input>() == 40);
        foreach (var pair in new[] { ("left", 2u), ("right", 8u), ("middle", 32u) })
        {
            var events = PointerInputs("click", pair.Item1, "1");
            Require(events.Length == 2 && events[0].Mouse.Flags == pair.Item2 && events[1].Mouse.Flags == pair.Item2 * 2);
        }
        Require(PointerInputs("click", "none", "0").Length == 0 && PointerInputs("click", "left", "3").Length == 6);
        // Modifiers go down before the button and come up after it, in reverse order.
        var held = PointerInputs("click", "ctrl+shift+left", "1");
        Require(held.Select(e => e.Type).SequenceEqual(new uint[] { 1, 1, 0, 0, 1, 1 }) && held.Where(e => e.Type == 1).Select(e => (e.Mouse.X, e.Mouse.Y)).SequenceEqual(new[] { (0x11, 0), (0x10, 0), (0x10, 2), (0x11, 2) }));
        Require(PointerInputs("click", "left", "2").Select(e => e.Mouse.Flags).SequenceEqual(new uint[] { 2, 4, 2, 4 }));
        var wheel = PointerInputs("wheel", "-120", "240");
        Require(wheel.Length == 2 && wheel[0].Mouse.Flags == 0x0800 && unchecked((int)wheel[0].Mouse.MouseData) == -240
            && wheel[1].Mouse.Flags == 0x1000 && unchecked((int)wheel[1].Mouse.MouseData) == -120);
        foreach (var invalid in new[] { ("click", "middle", "2"), ("click", "left", "4"), ("click", "left", "0"), ("click", "none", "1"), ("click", "ctrl", "1"), ("click", "ctrl+ctrl+left", "1"), ("click", "win+left", "1"), ("click", "ctrl+right", "2"), ("wheel", "1", "0"), ("wheel", "0", "0"), ("wheel", "2520", "0") })
        {
            var rejected = false;
            try { PointerInputs(invalid.Item1, invalid.Item2, invalid.Item3); } catch (BridgeException) { rejected = true; }
            Require(rejected);
        }
    }

    private static (string text, bool truncated) BoundedText(Func<int, string> read, int limit)
    {
        var value = read(limit + 1) ?? throw new BridgeException("invalid_native_response", "TextPattern returned no string.");
        var length = Math.Min(value.Length, limit);
        if (length > 0 && length < value.Length && char.IsHighSurrogate(value[length - 1])) length--;
        return (value[..length], value.Length > length);
    }
    private static void DocumentSelfTest()
    {
        var requested = 0;
        var value = BoundedText(n => { requested = n; return "12345"; }, 4);
        if (requested != 5 || value.text != "1234" || !value.truncated
            || BoundedText(_ => "", 4).truncated || BoundedText(_ => "ab😀", 3).text != "ab")
            throw new BridgeException("selftest_failed", "Bounded text planning failed without UIA calls.");
    }
    private static void ReadDocument(string[] args)
    {
        if (args.Length != 10 || !long.TryParse(args[1], out var raw) || raw <= 0 || !uint.TryParse(args[2], out var pid) || pid == 0
            || args[3].Length is < 1 or > 512 || args[4].Length > 64 || args[5].Length > 512)
            throw new BridgeException("invalid_arguments", "Document read requires an exact window and observed automation identity/bounds.");
        var numbers = args[6..].Select(value => double.Parse(value, NumberStyles.Float, CultureInfo.InvariantCulture)).ToArray();
        if (numbers.Any(value => !double.IsFinite(value)) || numbers[2] <= 0 || numbers[3] <= 0)
            throw new BridgeException("invalid_arguments", "Invalid document bounds.");
        var hwnd = new nint(raw); Guard(hwnd, pid); SetProcessDpiAwarenessContext(new nint(-4));
        var (document, selection) = Uia(() => ReadText(hwnd, pid, args[3], args[4], args[5], numbers));
        Guard(hwnd, pid);
        Write(new { hwnd = raw.ToString(), pid, method = "public-uia-textpattern", document, selection });
    }

    private static void Write(object value) => Console.WriteLine(JsonSerializer.Serialize(value));
    private sealed class BridgeException(string code, string message) : Exception(message) { public string Code { get; } = code; }
    [StructLayout(LayoutKind.Sequential)] private struct Rect
    {
        public int Left, Top, Right, Bottom;
        public object ToBounds()
        {
            if (Right <= Left || Bottom <= Top) throw new BridgeException("invalid_bounds", "The selected window has no positive visible bounds.");
            return new { x = Left, y = Top, width = Right - Left, height = Bottom - Top };
        }
    }
    [StructLayout(LayoutKind.Sequential)] private struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] private struct MouseInput { public int X, Y; public uint MouseData, Flags, Time; public nuint ExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] private struct Input { public uint Type; public MouseInput Mouse; }
    [StructLayout(LayoutKind.Sequential)] private struct Message { public nint Hwnd; public uint Id; public nuint WParam; public nint LParam; public uint Time; public Point Point; public uint Private; }
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool IsWindow(nint hwnd);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool IsWindowEnabled(nint hwnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(nint hwnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(nint hwnd, [Out] char[] text, int count);
    [DllImport("user32.dll")] private static extern nint GetWindow(nint hwnd, uint command);
    [DllImport("user32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetWindowRect(nint hwnd, out Rect rect);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(nint hwnd, uint attribute, out Rect value, int size);
    [DllImport("user32.dll")] private static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] private static extern nint GetKeyboardLayout(uint thread);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern short VkKeyScanEx(char value, nint layout);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool SetForegroundWindow(nint hwnd);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool BringWindowToTop(nint hwnd);
    [DllImport("user32.dll")] private static extern nint SetActiveWindow(nint hwnd);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool IsIconic(nint hwnd);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ShowWindow(nint hwnd, int command);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("winmm.dll", EntryPoint = "timeBeginPeriod")] private static extern uint TimeBeginPeriod(uint milliseconds);
    [DllImport("winmm.dll", EntryPoint = "timeEndPeriod")] private static extern uint TimeEndPeriod(uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetProcessTimes(nint process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [DllImport("user32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool AttachThreadInput(uint from, uint to, [MarshalAs(UnmanagedType.Bool)] bool attach);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool PeekMessage(out Message message, nint hwnd, uint min, uint max, uint remove);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool SetProcessDpiAwarenessContext(nint context);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(nint hwnd);
    [DllImport("user32.dll")] private static extern nint GetWindowDpiAwarenessContext(nint hwnd);
    [DllImport("user32.dll")] private static extern int GetAwarenessFromDpiAwarenessContext(nint context);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern short GetKeyState(int key);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int ToUnicodeEx(uint key, uint scan, byte[] state, [Out] char[] text, int size, uint flags, nint layout);
    [DllImport("user32.dll")] private static extern nint WindowFromPoint(Point point);
    [DllImport("user32.dll", EntryPoint = "PostMessageW", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool PostMessage(nint hwnd, uint message, nint wide, nint place);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ScreenToClient(nint hwnd, ref Point point);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetClientRect(nint hwnd, out Rect rect);
    [DllImport("user32.dll")] private static extern nint GetAncestor(nint hwnd, uint flags);
    [DllImport("user32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, [In] Input[] inputs, int size);
}
