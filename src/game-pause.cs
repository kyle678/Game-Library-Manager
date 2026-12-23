// Pauses a running game: minimizes its windows and freezes its processes, until told to go on.
//
//   glm-game-pause.exe check <game folder> [program outside it ...]    only says whether it could
//   glm-game-pause.exe pause <record file> <game folder> [program ...]
//   glm-game-pause.exe rescue <record file>
//
// A game must never stay frozen by accident. Windows' "process state change" objects (Windows 11)
// see to that: the freeze belongs to this program's handle, so however this program ends, also
// when it crashes or is killed, Windows lets the game go on. It ends when stdin closes, which
// happens when the app closes or crashes. Older Windows can't do this, so there it refuses.
//
// The windows are only minimized, never hidden: hiding its window leaves a Unity game in fullscreen
// stuck for good, also without a freeze. Their taskbar buttons are taken away, since clicking one
// makes Windows say the game isn't responding and offer to end it. Which windows these are is
// written to the record file first: "rescue" brings them back, and the app runs it when this
// program ended without doing so.
//
// Writes one line at a time:
//   ok <processes>                  (check)
//   no <reason> [detail]            it can't be paused; nothing was changed. Reasons: windows (too old),
//                                   none (not running), admin, guarded (no access), window, failed
//   paused <processes> <windows>
//   resumed <milliseconds>
//   gone                            every process has ended
// Reads: "resume", "close" (ends the game).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

static class GamePause
{
    class Proc { public uint Pid, Parent; public string Exe, Path; public long Started; public IntPtr Handle, State; }
    class Win { public IntPtr Handle; public uint Pid; public long Started; public bool Minimized, Front; }

    // Never frozen, whatever started them: Windows' own, stores, browsers and this app.
    static readonly Regex Others = new Regex(@"^(chrome|msedge|msedgewebview2|firefox|brave|opera|vivaldi|explorer|dwm|csrss|winlogon|sihost|svchost|steam|steamservice|steamwebhelper|gameoverlayui(64)?|EpicGamesLauncher|EpicWebHelper|Discord|GameBar|WerFault|Game Library Manager|glm-.*)\.exe$", RegexOptions.IgnoreCase);

    static readonly ManualResetEvent closed = new ManualResetEvent(false), asked = new ManualResetEvent(false);
    static volatile bool end, wanted;   // wanted: the user asked for the game, so it comes to the front

    static int Main(string[] args)
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        try
        {
            if (args.Length == 2 && args[0] == "rescue") { Rescue(args[1]); return 0; }
            if (args.Length >= 2 && args[0] == "check")
            {
                List<Proc> found = Open(args[1], args.Skip(2).ToArray());
                if (found != null) Say("ok " + found.Count);
                return 0;
            }
            if (args.Length >= 3 && args[0] == "pause") return Pause(args[1], args[2], args.Skip(3).ToArray());
            return 2;
        }
        catch (Exception e)
        {
            Say("no failed " + e.Message.Replace('\n', ' ').Replace('\r', ' '));
            return 1;
        }
    }

    static void Say(string line)
    {
        try { Console.Out.WriteLine(line); Console.Out.Flush(); } catch (IOException) { /* the app is gone */ }
    }

    // ---- The game's processes ----

    /// <summary>What runs from the game's folder, its command's program, and what those started.</summary>
    static List<Proc> Family(string folder, string[] programs)
    {
        string inside = Path.GetFullPath(folder).TrimEnd('\\') + "\\";
        var all = new Dictionary<uint, Proc>();
        IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
        var e = new PROCESSENTRY32 { Size = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
        for (bool more = Process32First(snapshot, ref e); more; more = Process32Next(snapshot, ref e))
        {
            if (e.Pid <= 4) continue;
            var p = new Proc { Pid = e.Pid, Parent = e.Parent, Exe = e.Exe };
            About(p);
            all[p.Pid] = p;
        }
        CloseHandle(snapshot);

        uint me = (uint)Process.GetCurrentProcess().Id;
        var safe = new HashSet<uint> { me };   // this program and what started it (the app)
        for (Proc p = all.ContainsKey(me) ? all[me] : null; p != null && all.ContainsKey(p.Parent) && safe.Add(p.Parent); p = all[p.Parent]) { }

        var ours = new Dictionary<uint, Proc>();
        Func<Proc, bool> may = p => !ours.ContainsKey(p.Pid) && !safe.Contains(p.Pid) && !Others.IsMatch(p.Exe);
        foreach (Proc p in all.Values)
        {
            if (p.Path == null || !may(p)) continue;
            if (p.Path.StartsWith(inside, StringComparison.OrdinalIgnoreCase) || programs.Any(x => string.Equals(x, p.Path, StringComparison.OrdinalIgnoreCase))) ours[p.Pid] = p;
        }
        for (int before = -1; before != ours.Count;)
        {
            before = ours.Count;
            foreach (Proc p in all.Values)
            {
                Proc parent;
                // Process ids are used again, so a parent has to be older than its child.
                if (may(p) && ours.TryGetValue(p.Parent, out parent) && p.Started >= parent.Started) ours[p.Pid] = p;
            }
        }
        return ours.Values.ToList();
    }

    static void About(Proc p)
    {
        IntPtr h = OpenProcess(0x1000, false, p.Pid);
        if (h == IntPtr.Zero) return;
        var name = new StringBuilder(1024);
        int size = name.Capacity;
        if (QueryFullProcessImageName(h, 0, name, ref size)) p.Path = name.ToString();
        long exited, kernel, user;
        GetProcessTimes(h, out p.Started, out exited, out kernel, out user);
        CloseHandle(h);
    }

    /// <summary>The game's processes, opened, or null after saying why it can't be paused.</summary>
    static List<Proc> Open(string folder, string[] programs)
    {
        if (GetProcAddress(GetModuleHandle("ntdll.dll"), "NtChangeProcessState") == IntPtr.Zero) { Say("no windows"); return null; }
        List<Proc> family = Family(folder, programs);
        if (family.Count == 0) { Say("no none"); return null; }
        bool elevated = IsElevated((uint)Process.GetCurrentProcess().Id);
        foreach (Proc p in family)
        {
            if (!elevated && IsElevated(p.Pid)) { Say("no admin " + p.Exe); return null; }
            if (OpenFor(p)) continue;
            if (Ended(p.Pid)) continue;
            Say("no guarded " + p.Exe);
            return null;
        }
        return family.Where(p => p.Handle != IntPtr.Zero).ToList();
    }

    static bool OpenFor(Proc p)
    {
        // Terminate, set quota, set information, query information, suspend and resume, wait.
        p.Handle = OpenProcess(0x1 | 0x100 | 0x200 | 0x400 | 0x800 | 0x100000, false, p.Pid);
        return p.Handle != IntPtr.Zero;
    }

    static bool Ended(uint pid)
    {
        IntPtr h = OpenProcess(0x101000, false, pid);
        if (h == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87;
        bool ended = WaitForSingleObject(h, 0) == 0;
        CloseHandle(h);
        return ended;
    }

    static bool Freeze(Proc p)
    {
        if (NtCreateProcessStateChange(out p.State, 0x1F0001, IntPtr.Zero, p.Handle, 0) != 0) { p.State = IntPtr.Zero; return false; }
        if (NtChangeProcessState(p.State, p.Handle, 0, IntPtr.Zero, IntPtr.Zero, 0) == 0) return true;
        Thaw(p);
        return false;
    }

    /// <summary>Closing the handle is what lets it go on.</summary>
    static void Thaw(Proc p)
    {
        if (p.State == IntPtr.Zero) return;
        NtChangeProcessState(p.State, p.Handle, 1, IntPtr.Zero, IntPtr.Zero, 0);
        CloseHandle(p.State);
        p.State = IntPtr.Zero;
    }

    // ---- Pausing ----

    static int Pause(string record, string folder, string[] programs)
    {
        List<Proc> game = Open(folder, programs);
        if (game == null) return 0;
        new Thread(Listen) { IsBackground = true }.Start();

        List<Win> windows = WindowsOf(game);
        Save(record, windows);
        // Minimized first: a game in exclusive fullscreen gives the screen, the mouse and its resolution back.
        // This needs the game itself, so it comes before the freeze.
        foreach (Win w in windows) if (!w.Minimized) ShowWindowAsync(w.Handle, 6);   // SW_MINIMIZE: another window gets the keyboard
        if (!Until(3000, () => windows.All(w => IsIconic(w.Handle) || !IsWindowVisible(w.Handle))))
        {
            ShowAgain(windows, record);
            Say("no window");
            return 0;
        }
        Buttons(windows, false);
        Thread.Sleep(300);   // it may let go of the sound and the like when it loses the screen

        bool all = true;
        foreach (Proc p in game) if (!Freeze(p) && !Ended(p.Pid)) all = false;
        // Anything it started meanwhile.
        for (int again = 0; all && again < 5; again++)
        {
            List<Proc> more = Family(folder, programs).Where(p => !game.Any(g => g.Pid == p.Pid && g.Started == p.Started)).ToList();
            if (more.Count == 0) break;
            foreach (Proc p in more)
            {
                if (OpenFor(p) && Freeze(p)) game.Add(p);
                else if (!Ended(p.Pid)) all = false;
            }
        }
        if (!all)
        {
            foreach (Proc p in game) Thaw(p);
            ShowAgain(windows, record);
            Say("no guarded");
            return 0;
        }
        // Its memory goes to Windows' cache and the page file, free for the next game. Coming back takes no longer.
        foreach (Proc p in game) EmptyWorkingSet(p.Handle);
        Say("paused " + game.Count + " " + windows.Count);

        while (!asked.WaitOne(500))
        {
            if (game.All(p => WaitForSingleObject(p.Handle, 0) == 0)) { Forget(record); Say("gone"); return 0; }
        }
        if (end)
        {
            foreach (Proc p in game) TerminateProcess(p.Handle, 1);
            foreach (Proc p in game) Thaw(p);
            Until(5000, () => game.All(p => WaitForSingleObject(p.Handle, 0) == 0));
            Forget(record);
            Say("gone");
            return 0;
        }
        var clock = Stopwatch.StartNew();
        foreach (Proc p in game) Thaw(p);
        ShowAgain(windows, record);
        // Back when the game itself answers again, not just when it was let go.
        foreach (Win w in windows)
        {
            IntPtr result;
            SendMessageTimeout(w.Handle, 0, IntPtr.Zero, IntPtr.Zero, 2, 5000, out result);
        }
        Say("resumed " + clock.ElapsedMilliseconds);
        return 0;
    }

    static void Listen()
    {
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            if (line == "close") { end = true; break; }
            if (line == "resume") { wanted = true; break; }
        }
        asked.Set();   // also when the app is gone
    }

    static bool Until(int ms, Func<bool> done)
    {
        for (var clock = Stopwatch.StartNew(); clock.ElapsedMilliseconds < ms; Thread.Sleep(20)) if (done()) return true;
        return done();
    }

    // ---- Windows ----

    static List<Win> WindowsOf(List<Proc> game)
    {
        var found = new List<Win>();
        IntPtr front = GetForegroundWindow();
        EnumWindows((h, _) =>
        {
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            Proc p = game.FirstOrDefault(g => g.Pid == pid);
            if (p != null && IsWindowVisible(h) && GetWindow(h, 4) == IntPtr.Zero)   // owned ones go with their owner
                found.Add(new Win { Handle = h, Pid = pid, Started = p.Started, Minimized = IsIconic(h), Front = h == front });
            return true;
        }, IntPtr.Zero);
        return found;
    }

    static void Save(string record, List<Win> windows)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(record));
        File.WriteAllLines(record, windows.Select(w => string.Join(" ", w.Handle.ToInt64(), w.Pid, w.Started, w.Minimized ? 1 : 0)).ToArray());
    }

    static void Forget(string record) { try { File.Delete(record); } catch (IOException) { } }

    static void ShowAgain(List<Win> windows, string record)
    {
        Buttons(windows, true);
        // Switching from a fullscreen game to the app has often minimized it already.
        if (wanted && windows.Count > 0 && windows.All(w => w.Minimized)) windows[0].Minimized = false;
        for (int i = windows.Count - 1; i >= 0; i--)   // the top one last
            if (!windows[i].Minimized) ShowWindowAsync(windows[i].Handle, 9);   // SW_RESTORE: maximized again if it was
        Win top = windows.FirstOrDefault(w => !w.Minimized);
        if (top != null && Until(3000, () => !IsIconic(top.Handle))) SetForegroundWindow(top.Handle);
        Forget(record);
    }

    /// <summary>Puts the taskbar buttons back, or takes them away. Explorer does this, so a frozen game isn't in the way.</summary>
    static void Buttons(List<Win> windows, bool show)
    {
        try
        {
            var bar = (ITaskbarList)new TaskbarList();
            bar.HrInit();
            foreach (Win w in windows) if (show) bar.AddTab(w.Handle); else bar.DeleteTab(w.Handle);
        }
        catch (COMException) { /* no taskbar: Alt+Tab still has it */ }
    }

    static void Rescue(string record)
    {
        if (!File.Exists(record)) return;
        var windows = new List<Win>();
        foreach (string line in File.ReadAllLines(record))
        {
            string[] s = line.Split(' ');
            long handle, started;
            uint pid, now;
            if (s.Length != 4 || !long.TryParse(s[0], out handle) || !uint.TryParse(s[1], out pid) || !long.TryParse(s[2], out started)) continue;
            // Only if that window is still the same program's: both numbers are used again.
            var p = new Proc { Pid = pid };
            About(p);
            GetWindowThreadProcessId(new IntPtr(handle), out now);
            if (now == pid && p.Started == started) windows.Add(new Win { Handle = new IntPtr(handle), Pid = pid, Minimized = s[3] == "1" });
        }
        ShowAgain(windows, record);
        Say("rescued " + windows.Count);
    }

    // ---- Windows' functions ----

    static bool IsElevated(uint pid)
    {
        IntPtr h = OpenProcess(0x1000, false, pid), token;
        if (h == IntPtr.Zero) return false;
        try
        {
            if (!OpenProcessToken(h, 8, out token)) return Marshal.GetLastWin32Error() == 5;   // it keeps even that to itself
            int on, size;
            bool ok = GetTokenInformation(token, 20, out on, 4, out size);   // TokenElevation
            CloseHandle(token);
            return ok && on != 0;
        }
        finally { CloseHandle(h); }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32
    {
        public uint Size, Usage, Pid;
        public IntPtr Heap;
        public uint Module, Threads, Parent;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Exe;
    }
    [ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090")] class TaskbarList { }
    [ComImport, Guid("56FDF342-FD6D-11d0-958A-006097C9A090"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ITaskbarList { void HrInit(); void AddTab(IntPtr hwnd); void DeleteTab(IntPtr hwnd); }
    delegate bool EnumProc(IntPtr hwnd, IntPtr l);
    [DllImport("ntdll.dll")] static extern int NtCreateProcessStateChange(out IntPtr state, uint access, IntPtr attributes, IntPtr process, ulong reserved);
    [DllImport("ntdll.dll")] static extern int NtChangeProcessState(IntPtr state, IntPtr process, int change, IntPtr info, IntPtr size, ulong reserved);
    [DllImport("kernel32.dll", CharSet = CharSet.Ansi)] static extern IntPtr GetProcAddress(IntPtr module, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("psapi.dll")] static extern bool EmptyWorkingSet(IntPtr process);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")] static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 e);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")] static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 e);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int what, out int value, int size, out int needed);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint what);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int how);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
}
