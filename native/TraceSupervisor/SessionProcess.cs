using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace TraceSupervisor;

// A provider is hashed once per session, through a handle that denies writes and deletion. The
// session holds that handle until it closes, so the content cannot change while it is pinned; each
// launch then confirms that the path still names the pinned file instead of hashing it again.
internal sealed class ProviderSpec(string path, string sha256) : IDisposable
{
    public string Path { get; } = path;
    public string Sha256 { get; } = sha256;
    private SafeFileHandle? pin;
    private (uint Volume, uint High, uint Low) pinned;

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation { public uint Attributes, C1, C2, A1, A2, W1, W2, Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow; }
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation information);
    private static (uint, uint, uint) FileId(SafeFileHandle file) => GetFileInformationByHandle(file, out var info)
        ? (info.Volume, info.IndexHigh, info.IndexLow) : throw new TraceError("provider_invalid", "The provider file identity is unavailable.", Marshal.GetLastWin32Error());

    private void CheckShape()
    {
        if (!System.IO.Path.IsPathFullyQualified(Path) || !File.Exists(Path)
            || (File.GetAttributes(Path) & FileAttributes.ReparsePoint) != 0
            || Sha256.Length != 64 || !Sha256.All(Uri.IsHexDigit))
            throw new TraceError("provider_invalid", "A provider needs an absolute ordinary executable path and SHA-256 identity.");
    }

    public void Pin()
    {
        if (pin is not null) throw new TraceError("provider_invalid", "A provider is pinned once per session.");
        CheckShape();
        SafeFileHandle handle;
        // FileShare.Read fails if a writer already holds the file and refuses any later writer or delete.
        try { handle = File.OpenHandle(Path, FileMode.Open, FileAccess.Read, FileShare.Read); }
        catch (IOException) { throw new TraceError("provider_integrity", "The provider is open for writing and cannot be pinned."); }
        try
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var buffer = new byte[1 << 16];
            for (long offset = 0, read; (read = RandomAccess.Read(handle, buffer, offset)) > 0; offset += read) hash.AppendData(buffer, 0, (int)read);
            if (!Convert.ToHexString(hash.GetHashAndReset()).Equals(Sha256, StringComparison.OrdinalIgnoreCase))
                throw new TraceError("provider_integrity", "Configured provider content changed.");
            pinned = FileId(handle);
            pin = handle;
        }
        catch { handle.Dispose(); throw; }
    }

    public void Verify()
    {
        if (pin is null || pin.IsClosed) throw new TraceError("provider_invalid", "The provider is not pinned for this session.");
        CheckShape();
        using var current = File.OpenHandle(Path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        if (FileId(current) != pinned) throw new TraceError("provider_integrity", "Configured provider content changed.");
    }

    public void Dispose() { pin?.Dispose(); pin = null; }
}

internal sealed record InputDeclaration(int[] Keys, int[] Unicode)
{
    // Every key a "ctrl+shift+left" gesture can leave down: the button, and each modifier (Expand adds its left and right code).
    internal static int[] Gesture(string token)
    {
        var parts = token.Split('+');
        if (parts[..^1].Distinct().Count() != parts.Length - 1) throw new TraceError("invalid_arguments", "A modifier is named twice.");
        return [MouseButton(parts[^1]), .. parts[..^1].Select(name => name switch
        { "shift" => 0x10, "ctrl" => 0x11, "alt" => 0x12, _ => throw new TraceError("invalid_arguments", "Unsupported modifier.") })];
    }
    internal static int MouseButton(string button) => button switch
    { "left" => 1, "right" => 2, "middle" => 4, _ => throw new TraceError("invalid_arguments", "Unsupported click button.") };
    public static InputDeclaration For(string provider, string[] args, int[] extra, bool mutating)
    {
        if (extra.Length > 254 || extra.Any(key => key is < 1 or > 254 || key is 5 or 6))
            throw new TraceError("invalid_arguments", "Declared virtual keys must be supported codes from 1 through 254.");
        var keys = new SortedSet<int>(extra);
        var unicode = new SortedSet<int>();
        if (provider == "winapp")
        {
            if (args.Length < 3 || args[0] != "ui" || args[2] != "--json") throw new TraceError("invalid_arguments", "Only the pinned engine UI protocol is supported.");
            var verb = args[1];
            var read = new[] { "list-windows", "status", "inspect", "get-focused", "get-property", "get-value", "screenshot" }.Contains(verb);
            var write = new[] { "click", "drag", "send-keys", "scroll", "invoke", "set-value" }.Contains(verb);
            if ((!read && !write) || write != mutating) throw new TraceError("invalid_arguments", "Provider verb and mutation declaration disagree.");
            if (verb is "click" or "drag") keys.Add(1);
            if (verb == "send-keys")
            {
                // The engine may synthesize layout keys or Unicode packets. A conservative declaration
                // blocks pre-existing keyboard activity and balances any interrupted declared keyboard.
                foreach (var key in Enumerable.Range(8, 247)) keys.Add(key);
                if (args.Contains("--verbatim")) foreach (var c in args.LastOrDefault() ?? "") unicode.Add(c);
            }
        }
        else if (provider == "bridge")
        {
            var pointer = (args.Length == 7 && args[0] is "click" or "wheel" or "drag") || (args.Length is 8 or 9 && args[0] == "drag") || (args.Length == 8 && args[0] == "click" && args[7].StartsWith("in:", StringComparison.Ordinal)) || (args.Length == 5 && args[0] == "keys");
            if (args.Length == 0 || (!pointer && !new[] { "info", "identity", "identities", "bounds", "activate", "document", "capture", "related", "hit", "at", "tree", "root", "focus", "invoke", "setfocus", "select", "reveal", "selecttext", "finditem", "value", "apps", "start-menu", "process", "packaged", "packaged-identities", "activate-package" }.Contains(args[0]))
                || mutating != (args[0] is "activate" or "invoke" or "setfocus" or "select" or "reveal" or "selecttext" or "finditem" or "value" || pointer)) throw new TraceError("invalid_arguments", "Unsupported source-owned bridge operation or mutation declaration.");
            if (pointer && (!long.TryParse(args[1], out var hwnd) || hwnd <= 0 || !uint.TryParse(args[2], out var pid) || pid == 0
                || (args[0] == "keys" ? args[3] is not ("text" or "chord") || args[4].Length is 0 or > 8192 : !int.TryParse(args[3], out _) || !int.TryParse(args[4], out _)))) throw new TraceError("invalid_arguments", "Pointer target and physical coordinates are invalid.");
            if (pointer && args[0] == "wheel" && (!int.TryParse(args[5], out var dx) || !int.TryParse(args[6], out var dy)
                || dx is < -2400 or > 2400 || dy is < -2400 or > 2400 || dx % 120 != 0 || dy % 120 != 0 || (dx == 0 && dy == 0)))
                throw new TraceError("invalid_arguments", "Wheel deltas must use bounded nonzero 120-unit steps.");
            if (args[0] == "drag")
            {
                if (!int.TryParse(args[5], out _) || !int.TryParse(args[6], out _)) throw new TraceError("invalid_arguments", "Drag end coordinates are invalid.");
                keys.UnionWith(Gesture(args.Length >= 8 ? args[7] : "left"));
            }
            if (args[0] == "keys")
            {
                // Declared as widely as the engine's send-keys: layout keys or Unicode packets.
                foreach (var key in Enumerable.Range(8, 247)) keys.Add(key);
                if (args[3] == "text") foreach (var c in args[4]) unicode.Add(c);
            }
            if (pointer && args[0] == "click")
            {
                if (args[5] == "none" && args[6] == "0") return new([.. keys], [.. unicode]); // Hover presses nothing.
                var held = Gesture(args[5]);
                if (args[6] is not ("1" or "2" or "3") || (args[6] != "1" && held[0] != 1)) throw new TraceError("invalid_arguments", "Unsupported click count.");
                keys.UnionWith(held);
            }
        }
        else if (provider == "controlled")
        {
            if (!mutating || args.Length < 2 || args[0] != "provider") throw new TraceError("invalid_arguments", "Controlled input must be declared as mutating.");
            switch (args[1])
            {
                case "hold-mouse" when args.Length is 4 or 5: keys.Add(MouseButton(args.Length == 5 ? args[4] : "left")); break;
                case "hold-keys" when args.Length == 3: keys.UnionWith(TraceSupervisor.Keys.Parse(args[2])); break;
                case "type-hold" when args.Length == 3:
                    foreach (var key in Enumerable.Range(8, 247)) keys.Add(key);
                    foreach (var c in args[2]) unicode.Add(c);
                    break;
                default: throw new TraceError("invalid_arguments", "Unknown controlled input mode.");
            }
        }
        else throw new TraceError("provider_invalid", "Only explicitly configured TRACE providers are supported.");
        return new(InputState.Expand(keys).ToArray(), unicode.ToArray());
    }
}

// The supervisor remains outside this kill-on-close job. A child is suspended, assigned, durably
// identified, and only then resumed. No mutating instruction can race ahead of job ownership.
internal sealed class OperationProcess : IDisposable
{
    public nint Job { get; private set; }
    public nint Handle { get; private set; }
    private nint thread;
    public ProcessIdentity Identity { get; private set; } = null!;
    private StreamReader? output, errors;
    private StreamWriter? input;
    public Task<string> Output { get; private set; } = Task.FromResult("");
    public Task<string> Errors { get; private set; } = Task.FromResult("");
    public bool Started { get; private set; }
    public bool Exited => Handle != 0 && Native.WaitForSingleObject(Handle, 0) == 0;

    public static string Quote(string value)
    {
        if (value.Length > 0 && !value.Any(c => char.IsWhiteSpace(c) || c == '"')) return value;
        var result = new StringBuilder("\"");
        var slashes = 0;
        foreach (var c in value)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { result.Append('\\', slashes * 2 + 1).Append(c); slashes = 0; continue; }
            result.Append('\\', slashes).Append(c); slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    public static OperationProcess Create(ProviderSpec provider, string[] args, bool resident = false)
    {
        provider.Verify();
        var owned = new OperationProcess();
        nint outRead = 0, outWrite = 0, errRead = 0, errWrite = 0, inRead = 0, inWrite = 0;
        try
        {
            owned.Job = Native.CreateJobObject(0, null);
            if (owned.Job == 0) throw new TraceError("job_unavailable", "The operation job could not be created.");
            var limits = new Native.JobExtendedLimits { Basic = new Native.JobBasicLimits { LimitFlags = Native.JobKillOnClose | Native.JobDieOnUnhandledException } };
            if (!Native.SetInformationJobObject(owned.Job, 9, ref limits, Marshal.SizeOf<Native.JobExtendedLimits>()))
                throw new TraceError("job_unavailable", "The operation job could not be configured.");
            var attributes = new Native.SecurityAttributes { Length = Marshal.SizeOf<Native.SecurityAttributes>(), Inherit = true };
            if (!Native.CreatePipe(out outRead, out outWrite, ref attributes, 0)
                || !Native.CreatePipe(out errRead, out errWrite, ref attributes, 0)
                || !Native.CreatePipe(out inRead, out inWrite, ref attributes, 0))
                throw new TraceError("pipe_unavailable", "Private operation pipes could not be created.");
            foreach (var handle in new[] { outRead, errRead, inWrite })
                if (!Native.SetHandleInformation(handle, 1, 0)) throw new TraceError("pipe_unavailable", "Private operation handles could not be protected.");
            var startup = new Native.StartupInfo { Size = Marshal.SizeOf<Native.StartupInfo>(), Flags = 0x100 /* STARTF_USESTDHANDLES */,
                StdInput = inRead, StdOutput = outWrite, StdError = errWrite };
            var command = new StringBuilder(string.Join(" ", new[] { provider.Path }.Concat(args).Select(Quote)));
            if (!Native.CreateProcess(provider.Path, command, 0, 0, true, Native.CreateSuspended | Native.DetachedProcess, 0,
                Path.GetDirectoryName(provider.Path), ref startup, out var created)) throw new TraceError("child_start_failed", "The configured operation provider could not start.");
            owned.Handle = created.Process; owned.thread = created.Thread;
            if (!Native.AssignProcessToJobObject(owned.Job, owned.Handle)) throw new TraceError("job_assignment_failed", "The suspended input process could not enter its operation job.");
            using (var process = Process.GetProcessById((int)created.ProcessId)) owned.Identity = ProcessIdentity.Read(process);
            owned.output = new StreamReader(new FileStream(new SafeFileHandle(outRead, true), FileAccess.Read, 4096, false), Encoding.UTF8); outRead = 0;
            owned.errors = new StreamReader(new FileStream(new SafeFileHandle(errRead, true), FileAccess.Read, 4096, false), Encoding.UTF8); errRead = 0;
            if (resident) { owned.input = new StreamWriter(new FileStream(new SafeFileHandle(inWrite, true), FileAccess.Write, 4096, false), new UTF8Encoding(false)) { AutoFlush = true }; inWrite = 0; }
            return owned;
        }
        catch { owned.Dispose(); throw; }
        finally { foreach (var handle in new[] { outRead, outWrite, errRead, errWrite, inRead, inWrite }) if (handle != 0) Native.CloseHandle(handle); }
    }

    private static async Task<string> ReadBounded(StreamReader reader)
    {
        var text = new StringBuilder(); var buffer = new char[4096];
        while (true)
        {
            var count = await reader.ReadAsync(buffer);
            if (count == 0) return text.ToString();
            if (text.Length + count > 4 * 1024 * 1024) throw new TraceError("output_limit", "Operation output exceeded its bound.");
            text.Append(buffer, 0, count);
        }
    }

    // One request line, one receipt line. A resident answers in order; the caller sends one at a time.
    public async Task<string> Exchange(string line, CancellationToken cancellation)
    {
        await input!.WriteLineAsync(line.AsMemory(), cancellation);
        var reply = await output!.ReadLineAsync(cancellation) ?? throw new TraceError("resident_exited", "The resident window bridge ended without a receipt.");
        return reply.Length <= 4 * 1024 * 1024 ? reply : throw new TraceError("output_limit", "Operation output exceeded its bound.");
    }
    // End of input asks the resident to exit; a resident that stays is terminated with its job.
    public bool Finish(int milliseconds = 1000)
    {
        try { input?.Dispose(); } catch (IOException) { }
        input = null;
        var clock = Stopwatch.StartNew();
        while (Started && clock.ElapsedMilliseconds < milliseconds) { if (Drained()) return true; Thread.Sleep(5); }
        return KillAndConfirm();
    }

    public void Resume()
    {
        if (input is null) Output = ReadBounded(output!);
        Errors = ReadBounded(errors!);
        if (Native.ResumeThread(thread) == uint.MaxValue) throw new TraceError("child_resume_failed", "The owned operation could not resume.");
        Started = true;
        Native.CloseHandle(thread); thread = 0;
    }

    // Returns as soon as the job is drained, or after about `milliseconds`. Task.Delay(10) rounds up to
    // the 15.6 ms system timer, which cost every one of the ~15 calls of an action one more tick.
    public Task<bool> WaitDrained(int milliseconds) => Task.Run(() =>
    {
        if (!Exited) Native.WaitForSingleObject(Handle, (uint)milliseconds);
        for (var spin = 0; spin < 5 && Exited && !Drained(); spin++) Thread.Sleep(1);
        return Drained();
    });

    public bool Drained()
    {
        return Exited && Native.QueryInformationJobObject(Job, 1 /* JobObjectBasicAccountingInformation */, out var info,
            Marshal.SizeOf<Native.JobAccounting>(), out _) && info.ActiveProcesses == 0;
    }
    public bool KillAndConfirm(int milliseconds = 3000)
    {
        Native.TerminateJobObject(Job, 1);
        var clock = Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < milliseconds) { if (Drained()) return true; Thread.Sleep(10); }
        return Drained();
    }
    public int ExitCode()
    {
        if (!Native.GetExitCodeProcess(Handle, out var code) || code == 259) throw new TraceError("process_exit_unconfirmed", "Operation exit could not be confirmed.");
        return unchecked((int)code);
    }
    public void Dispose()
    {
        if (Handle != 0 && !Exited) Native.TerminateProcess(Handle, 1);
        if (Job != 0) Native.CloseHandle(Job);
        if (thread != 0) Native.CloseHandle(thread);
        if (Handle != 0) Native.CloseHandle(Handle);
        try { input?.Dispose(); } catch (IOException) { }
        output?.Dispose(); errors?.Dispose();
        Handle = Job = thread = 0;
    }
}
