using System.IO;
using System.Reflection.PortableExecutable;
using System.Runtime.ExceptionServices;
using System.Text.RegularExpressions;

// The Start menu's app list (shell:AppsFolder), read only. A program is listed as startable only when
// its shortcut names one local, existing EXE of the windowed kind and carries no arguments. Everything
// else is listed with the reason, so that a refused start can say why.
internal static partial class Program
{
    private static readonly Regex PackagedId = new(@"^[A-Za-z0-9.-]{3,50}_[a-z0-9]{13}![A-Za-z][A-Za-z0-9.-]{0,63}$", RegexOptions.CultureInvariant);

    // File Explorer's entry points to a shell folder ("::{...}"), not to a program. Its id is the same in every language,
    // and its program is always the Windows folder's own explorer.exe.
    private const string FileExplorerId = "Microsoft.Windows.Explorer";
    // Control Panel's entry is a shell folder too; explorer.exe shows it when given that folder (the caller holds the argument).
    private const string ControlPanelId = "Microsoft.Windows.ControlPanel", ControlPanelFolder = "::{5399E694-6CE5-4D6C-8FCE-1D8870FDCBA0}";
    private static bool IsControlPanel(string id, string? target) => id == ControlPanelId && string.Equals(target, ControlPanelFolder, StringComparison.OrdinalIgnoreCase);
    // Task Manager starts itself again as administrator, and such a window takes no input from here.
    private static readonly string TaskManager = Path.Combine(Environment.SystemDirectory, "taskmgr.exe");
    private static string? StartMenuTarget(string id, string? target) => id == FileExplorerId && (string.IsNullOrEmpty(target) || target.StartsWith("::{", StringComparison.Ordinal))
        ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe") : target;

    private static string StartMenuKind(string id, string? target, string? arguments, Func<string, bool?> windowed, out string? executable)
    {
        executable = null;
        if (PackagedId.IsMatch(id)) return "store";
        var page = IsControlPanel(id, target);
        var path = RegisteredExecutable(StartMenuTarget(page ? FileExplorerId : id, target));
        if (path is null) return "other";
        if (string.Equals(path, TaskManager, StringComparison.OrdinalIgnoreCase)) return "administrator";
        if (!string.IsNullOrWhiteSpace(arguments)) return "arguments";
        var kind = windowed(path);
        if (kind is null) return "other";
        if (kind == false) return "console";
        executable = path;
        return page ? "control-panel" : "program";
    }
    // null: missing or unreadable. false: a console program, which would open in a terminal.
    private static bool? IsWindowedProgram(string path)
    {
        try
        {
            using var file = new PEReader(File.OpenRead(path));
            return file.PEHeaders.PEHeader?.Subsystem == Subsystem.WindowsGui;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or BadImageFormatException) { return null; }
    }
    private static void StartMenuSelfTest()
    {
        static bool? gui(string _) => true;
        static bool? console(string _) => false;
        static bool? missing(string _) => null;
        if (StartMenuKind("x", "C:\\Trace fixture\\app.exe", "", gui, out var exe) != "program" || exe != "C:\\Trace fixture\\app.exe"
            || StartMenuKind("x", "C:\\Trace fixture\\app.exe", "/7", gui, out exe) != "arguments" || exe is not null
            || StartMenuKind("x", "C:\\Trace fixture\\app.exe", null, console, out exe) != "console" || exe is not null
            || StartMenuKind("x", "C:\\Trace fixture\\app.exe", null, missing, out exe) != "other" || exe is not null
            || StartMenuKind("x", "\\\\server\\app.exe", null, gui, out exe) != "other" || exe is not null
            || StartMenuKind(FileExplorerId, "::{52205FD8-5DFB-447D-801A-D0B52F2E83E1}", null, gui, out exe) != "program" || exe is null || !exe.EndsWith("\\explorer.exe", StringComparison.OrdinalIgnoreCase)
            || StartMenuKind(ControlPanelId, ControlPanelFolder, null, gui, out exe) != "control-panel" || exe is null || !exe.EndsWith("\\explorer.exe", StringComparison.OrdinalIgnoreCase)
            || StartMenuKind(ControlPanelId, "::{52205FD8-5DFB-447D-801A-D0B52F2E83E1}", null, gui, out exe) != "other" || exe is not null
            || StartMenuKind("x", TaskManager, "/7", gui, out exe) != "administrator" || exe is not null
            || StartMenuKind("Trace.Fixture.Other", "::{52205FD8-5DFB-447D-801A-D0B52F2E83E1}", null, gui, out exe) != "other" || exe is not null
            || StartMenuKind("Trace.Fixture_8wekyb3d8bbwe!App", null, null, gui, out exe) != "store" || exe is not null)
            throw new BridgeException("selftest_failed", "Start menu entries were not told apart without the shell or a launch.");
    }
    private static void StartMenuApplications()
    {
        var programs = new List<object>(); var others = new List<object>(); var issues = new List<string>();
        Exception? failure = null;
        // The shell's folder objects need a single-threaded apartment; the bridge's main thread is none.
        var reader = new Thread(() =>
        {
            try
            {
                dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application", true)!)!;
                dynamic? folder = shell.NameSpace("shell:AppsFolder");
                if (folder is null) throw new BridgeException("start_menu_unavailable", "The Start menu's app list cannot be read.");
                var scanned = 0;
                foreach (dynamic item in folder.Items())
                {
                    if (++scanned > 2000) { issues.Add("entry_limit"); break; }
                    string name = item.Name as string ?? "", id = item.Path as string ?? "";
                    if (name.Length is 0 or > 256 || id.Length is 0 or > 1000) continue;
                    var packaged = PackagedId.IsMatch(id);
                    var kind = StartMenuKind(id, packaged ? null : item.ExtendedProperty("System.Link.TargetParsingPath") as string,
                        packaged ? null : item.ExtendedProperty("System.Link.Arguments") as string, IsWindowedProgram, out string? executable);
                    if (kind == "program") programs.Add(new { name, executable, registration = "Start menu/" + id });
                    else if (kind == "control-panel") programs.Add(new { name, executable, registration = "Start menu/" + id, page = kind });
                    else others.Add(new { name, kind, aumid = kind == "store" ? id : null });
                }
            }
            catch (Exception error) { failure = error; }
        });
        reader.SetApartmentState(ApartmentState.STA); reader.Start(); reader.Join();
        if (failure is BridgeException) ExceptionDispatchInfo.Throw(failure);
        if (failure is not null) throw new BridgeException("start_menu_unavailable", "The Start menu's app list cannot be read.");
        Write(new { applications = programs, others, partial = issues.Count > 0, issues,
            coverage = "Start menu app list; windowed local EXEs without arguments, others by kind only" });
    }
}
