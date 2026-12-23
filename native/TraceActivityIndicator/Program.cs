using System.ComponentModel;
using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text.Json;

// Local, parent-owned activity marker. It accepts no commands and injects no input. Its windows are plain
// Win32 layered windows: Windows Forms took about 45 ms of each session's start to show one picture.
internal static class Program
{
    private const uint Rebuild = 0x8001, Stop = 0x8002; // WM_APP messages to this thread
    private static readonly List<EdgeWindow> windows = [];
    private static uint thread;
    private static bool stopping;
    public static bool Failed { get; set; }

    private static int Main(string[] args)
    {
        if (args.Length != 2 || args[0] != "--parent-pid" || !int.TryParse(args[1], out int pid) || pid <= 0) return 2;
        try
        {
            using Process parent = Process.GetProcessById(pid);
            if (parent.HasExited) return 3;
            if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) throw new Win32Exception(); // per monitor, version 2
            thread = GetCurrentThreadId();
            PeekMessage(out _, IntPtr.Zero, 0, 0, 0); // creates the queue that the posts below need
            Cover();
            parent.EnableRaisingEvents = true;
            parent.Exited += (_, _) => PostThreadMessage(thread, Stop, 0, 0);
            if (parent.HasExited) return 3;
            // The only protocol message is emitted after every screen's native window is visible.
            Console.Out.WriteLine(JsonSerializer.Serialize(new { version = 1, ready = true, pid = Environment.ProcessId, monitors = windows.Count }));
            Console.Out.Flush();
            _ = Task.Run(async () =>
            {
                try { while (await Console.In.ReadAsync(new char[128], 0, 128) != 0) { } }
                catch { }
                PostThreadMessage(thread, Stop, 0, 0);
            });
            while (GetMessage(out var message, IntPtr.Zero, 0, 0) > 0)
            {
                if (message.Window == IntPtr.Zero && message.Id == Stop) break;
                if (message.Window == IntPtr.Zero && message.Id == Rebuild) { try { Cover(); } catch { Failed = true; break; } continue; }
                DispatchMessage(ref message);
            }
            stopping = true;
            foreach (var window in windows) window.Dispose();
            return Failed ? 1 : 0;
        }
        catch (Exception error)
        {
            // Diagnostics contain a code, not screen contents, titles, or private paths.
            Console.Error.WriteLine(JsonSerializer.Serialize(new { code = "indicator_failed", kind = error.GetType().Name }));
            return 1;
        }
    }

    // One marker on every monitor. After a topology change the new ones are up before the old ones go.
    private static void Cover()
    {
        var screens = new List<Rectangle>();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr _, IntPtr _, ref NativeRect rect, IntPtr _) =>
        {
            screens.Add(Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom)); return true;
        }, IntPtr.Zero);
        if (screens.Count == 0) throw new InvalidOperationException("No interactive screen.");
        // The borders are drawn on worker threads while the windows are created.
        var drawings = screens.Select(screen => Task.Run(() => EdgeWindow.Draw(screen.Width, screen.Height))).ToArray();
        var replacements = new List<EdgeWindow>();
        try { for (int i = 0; i < screens.Count; i++) replacements.Add(new EdgeWindow(screens[i], drawings[i])); }
        catch { foreach (var window in replacements) window.Dispose(); throw; }
        var old = windows.ToArray();
        windows.Clear();
        windows.AddRange(replacements);
        foreach (var window in old) window.Dispose();
    }

    public static void ScreensChanged() { if (!stopping) PostThreadMessage(thread, Rebuild, 0, 0); }
    // A marker closed by anyone else would leave a session without its sign: end, and the owner stops it.
    public static void Lost() { if (!stopping) { Failed = true; PostThreadMessage(thread, Stop, 0, 0); } }

    [StructLayout(LayoutKind.Sequential)] internal struct NativeRect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] private struct NativeMessage { public IntPtr Window; public uint Id; public nuint W; public nint L; public uint Time; public int X, Y; public uint Private; }
    private delegate bool MonitorCallback(IntPtr monitor, IntPtr dc, ref NativeRect rect, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorCallback callback, IntPtr data);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern bool PeekMessage(out NativeMessage message, IntPtr window, uint first, uint last, uint remove);
    [DllImport("user32.dll")] private static extern int GetMessage(out NativeMessage message, IntPtr window, uint first, uint last);
    [DllImport("user32.dll")] private static extern IntPtr DispatchMessage(ref NativeMessage message);
    [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint thread, uint id, nuint w, nint l);
}

internal sealed class EdgeWindow : IDisposable
{
    private const uint ExTopmost = 0x8, ExTransparent = 0x20, ExToolWindow = 0x80, ExLayered = 0x80000, ExNoActivate = 0x8000000, Popup = 0x80000000;
    private const string ClassName = "TraceActivityIndicator";
    private static readonly WindowProcedure procedure = Handle; // kept alive for the class
    private static readonly HashSet<IntPtr> expected = [];
    private static bool registered;
    private IntPtr window;

    public EdgeWindow(Rectangle bounds, Task<IntPtr> drawing)
    {
        if (!registered)
        {
            var type = new WindowClass { Size = Marshal.SizeOf<WindowClass>(), Procedure = Marshal.GetFunctionPointerForDelegate(procedure), Instance = GetModuleHandle(null), Name = ClassName };
            if (RegisterClassEx(ref type) == 0) throw new Win32Exception();
            registered = true;
        }
        IntPtr screen = IntPtr.Zero, memory = IntPtr.Zero, image = IntPtr.Zero, previous = IntPtr.Zero;
        try
        {
            window = CreateWindowEx(ExTopmost | ExTransparent | ExToolWindow | ExLayered | ExNoActivate, ClassName, "TRACE activity indicator", Popup,
                bounds.X, bounds.Y, bounds.Width, bounds.Height, IntPtr.Zero, IntPtr.Zero, GetModuleHandle(null), IntPtr.Zero);
            if (window == IntPtr.Zero) throw new Win32Exception();
            image = drawing.GetAwaiter().GetResult();
            screen = GetDC(IntPtr.Zero);
            memory = CreateCompatibleDC(screen);
            previous = SelectObject(memory, image);
            var point = new NativePoint(bounds.X, bounds.Y); var origin = new NativePoint(0, 0); var size = new NativeSize(bounds.Width, bounds.Height);
            var blend = new BlendFunction { SourceConstantAlpha = 255, AlphaFormat = 1 };
            if (!UpdateLayeredWindow(window, screen, ref point, ref size, memory, ref origin, 0, ref blend, 2)) throw new Win32Exception();
            // Above normal app windows without activation, focus, or keyboard ownership; exact physical bounds.
            if (!SetWindowPos(window, new IntPtr(-1), bounds.X, bounds.Y, bounds.Width, bounds.Height, 0x10 | 0x40)) throw new Win32Exception();
            if (!IsWindowVisible(window) || !GetWindowRect(window, out var shown) || Rectangle.FromLTRB(shown.Left, shown.Top, shown.Right, shown.Bottom) != bounds)
                throw new InvalidOperationException("Indicator did not become visible.");
        }
        catch { Dispose(); throw; }
        finally
        {
            if (previous != IntPtr.Zero && memory != IntPtr.Zero) SelectObject(memory, previous);
            if (image != IntPtr.Zero) DeleteObject(image);
            if (memory != IntPtr.Zero) DeleteDC(memory);
            if (screen != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screen);
        }
    }

    // Drawn straight into the section Windows shows. It starts zeroed (transparent), so only the pages of
    // the border are touched; a cleared bitmap and its GDI copy cost 40 ms on a 4K screen.
    public static IntPtr Draw(int width, int height)
    {
        var header = new BitmapHeader { Size = 40, Width = width, Height = -height, Planes = 1, BitCount = 32 };
        IntPtr section = CreateDIBSection(IntPtr.Zero, ref header, 0, out var pixels, IntPtr.Zero, 0);
        if (section == IntPtr.Zero || pixels == IntPtr.Zero) throw new Win32Exception();
        try
        {
            using var bitmap = new Bitmap(width, height, width * 4, PixelFormat.Format32bppPArgb, pixels);
            using (Graphics graphics = Graphics.FromImage(bitmap))
            {
                graphics.SmoothingMode = SmoothingMode.AntiAlias;
                int spread = Math.Min(14, Math.Min(width, height) / 4);
                for (int inset = spread; inset >= 0; inset--)
                {
                    int alpha = 20 + (spread - inset) * 8;
                    using var brush = new LinearGradientBrush(new Rectangle(0, 0, width, height), Color.FromArgb(alpha, 76, 220, 255), Color.FromArgb(alpha, 160, 112, 255), 40f);
                    using var pen = new Pen(brush, 2);
                    graphics.DrawRectangle(pen, inset + 1, inset + 1, width - inset * 2 - 3, height - inset * 2 - 3);
                }
            }
            GdiFlush();
            return section;
        }
        catch { DeleteObject(section); throw; }
    }

    private static IntPtr Handle(IntPtr window, uint message, IntPtr w, IntPtr l)
    {
        switch (message)
        {
            case 0x84: return new IntPtr(-1); // WM_NCHITTEST: HTTRANSPARENT
            case 0x21: return new IntPtr(3);  // WM_MOUSEACTIVATE: MA_NOACTIVATE
            case 0x7E: Program.ScreensChanged(); return IntPtr.Zero; // WM_DISPLAYCHANGE
            case 0x02: if (!expected.Remove(window)) Program.Lost(); return IntPtr.Zero; // WM_DESTROY
            default: return DefWindowProc(window, message, w, l);
        }
    }

    public void Dispose()
    {
        if (window == IntPtr.Zero) return;
        expected.Add(window);
        DestroyWindow(window);
        window = IntPtr.Zero;
    }

    private delegate IntPtr WindowProcedure(IntPtr window, uint message, IntPtr w, IntPtr l);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct WindowClass
    { public int Size; public uint Style; public IntPtr Procedure; public int ClassExtra, WindowExtra; public IntPtr Instance, Icon, Cursor, Background; public string? Menu; public string Name; public IntPtr SmallIcon; }
    [StructLayout(LayoutKind.Sequential)] private struct NativePoint(int x, int y) { public int X = x, Y = y; }
    [StructLayout(LayoutKind.Sequential)] private struct NativeSize(int width, int height) { public int Width = width, Height = height; }
    [StructLayout(LayoutKind.Sequential, Pack = 1)] private struct BlendFunction { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }
    [StructLayout(LayoutKind.Sequential)] private struct BitmapHeader { public int Size, Width, Height; public short Planes, BitCount; public int Compression, SizeImage, XPelsPerMeter, YPelsPerMeter, ClrUsed, ClrImportant; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string? name);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern ushort RegisterClassEx(ref WindowClass type);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateWindowEx(uint exStyle, string type, string title, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr DefWindowProc(IntPtr window, uint message, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] private static extern bool DestroyWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out Program.NativeRect rect);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr CreateDIBSection(IntPtr dc, ref BitmapHeader header, uint usage, out IntPtr bits, IntPtr mapping, uint offset);
    [DllImport("gdi32.dll")] private static extern bool GdiFlush();
    [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr dc, IntPtr value);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr value);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool UpdateLayeredWindow(IntPtr window, IntPtr destinationDc, ref NativePoint destination, ref NativeSize size, IntPtr sourceDc, ref NativePoint source, int colorKey, ref BlendFunction blend, int flags);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
}
