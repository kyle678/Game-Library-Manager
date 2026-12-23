// Pauses a running game: minimizes its windows and freezes its processes, until told to go on.
//
//   glm-game-pause.exe check <game folder> [program outside it ...]    only says whether it could
//   glm-game-pause.exe pause <record file> <game folder> [program ...]
//   glm-game-pause.exe rescue <record file>
//   (watch and squeeze: started by "pause" itself, see "Video memory")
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
// Once it is paused, its video memory is freed too, where that works; see "Video memory" below.
//
// Writes one line at a time:
//   ok <processes>                  (check)
//   no <reason> [detail]            it can't be paused; nothing was changed. Reasons: windows (too old),
//                                   none (not running), admin, guarded (no access), window, failed
//   paused <processes> <windows>
//   freed <MB before> <MB after>   its video memory, some seconds after "paused"
//   kept <reason>                  or that stays where it is: little (it uses hardly any), room (too little normal memory free),
//                                   refused, failed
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
    class Proc { public uint Pid, Parent; public string Exe, Path; public long Started; public IntPtr Handle, State, Job; }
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
            if (args.Length == 3 && args[0] == "watch") return Watch(args[1], uint.Parse(args[2]));
            if (args.Length == 4 && args[0] == "squeeze") return Squeezer.Run(args[1], ulong.Parse(args[2]), uint.Parse(args[3]));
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
        // Terminate, duplicate handles, set quota, set information, query information, suspend and resume, wait.
        p.Handle = OpenProcess(0x1 | 0x40 | 0x100 | 0x200 | 0x400 | 0x800 | 0x100000, false, p.Pid);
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

        var memory = new VideoMemory(game, windows, record);
        while (!asked.WaitOne(memory.Squeezing ? 100 : 500))
        {
            memory.Step();
            if (game.All(p => WaitForSingleObject(p.Handle, 0) == 0)) { memory.Stop(); Forget(record); Say("gone"); return 0; }
        }
        memory.Stop();
        if (end)
        {
            foreach (Proc p in game) TerminateProcess(p.Handle, 1);
            foreach (Proc p in game) { ThawJob(p); Thaw(p); }
            Until(5000, () => game.All(p => WaitForSingleObject(p.Handle, 0) == 0));
            Forget(record);
            Say("gone");
            return 0;
        }
        var clock = Stopwatch.StartNew();
        foreach (Proc p in game) { ThawJob(p); Thaw(p); }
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

    /// <summary>A line per window, and "job pid started" per process in the second freeze.</summary>
    static void Save(string record, List<Win> windows, List<Proc> jobs = null)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(record));
        IEnumerable<string> lines = windows.Select(w => string.Join(" ", w.Handle.ToInt64(), w.Pid, w.Started, w.Minimized ? 1 : 0));
        if (jobs != null) lines = lines.Concat(jobs.Select(p => string.Join(" ", "job", p.Pid, p.Started)));
        File.WriteAllLines(record, lines.ToArray());
    }

    static void Forget(string record) { try { File.Delete(record); } catch (IOException) { } catch (UnauthorizedAccessException) { } }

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
        string[] lines;
        try { lines = File.ReadAllLines(record); }
        catch (IOException) { return; }   // the watcher and the app can both be at it
        foreach (Proc p in Jobs(lines))
        {
            p.Job = OpenJobObject(0x1F001F, false, JobName(p));   // the game itself keeps it alive
            p.Handle = OpenProcess(0x600, false, p.Pid);
            ThawJob(p);
        }
        foreach (string line in lines)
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

    static List<Proc> Jobs(string[] lines)
    {
        var found = new List<Proc>();
        foreach (string[] s in lines.Select(l => l.Split(' ')))
        {
            var p = new Proc();
            if (s.Length == 3 && s[0] == "job" && uint.TryParse(s[1], out p.Pid) && long.TryParse(s[2], out p.Started)) found.Add(p);
        }
        return found;
    }

    // ---- Video memory ----
    //
    // Windows moves a program's video memory out only when it is frozen the way Store apps are: with
    // its job object. Then, when something else needs the room, the data goes to normal memory, and
    // from there to the page file. It comes back by itself when the game goes on.
    //
    // That freeze has a danger the first one hasn't: it stays when this program is killed. So a second
    // copy of this program ("watch") waits for this one to end, and lets the game go if it didn't.
    // This one starts it again when it is gone. If both are killed, "rescue" still can: the job has a
    // name made from the process, and the game holds a handle to it, so it exists as long as the game.

    static string JobName(Proc p) { return "Local\\glm-pause-" + p.Pid + "-" + p.Started; }

    static bool SetFrozen(IntPtr job, bool on)
    {
        var f = new FREEZE { Operation = 1, Freeze = (byte)(on ? 1 : 0), Swap = (byte)(on ? 1 : 0) };
        return NtSetInformationJobObject(job, 18, ref f, Marshal.SizeOf(typeof(FREEZE))) == 0;
    }

    static void ThawJob(Proc p)
    {
        if (p.Job == IntPtr.Zero) return;
        SetFrozen(p.Job, false);
        D3DKMTSetProcessSchedulingPriorityClass(p.Handle, 2);   // normal
        CloseHandle(p.Job);
        p.Job = IntPtr.Zero;
    }

    /// <summary>The job of one process, made at its first pause and used again later.</summary>
    static bool MakeJob(Proc p)
    {
        IntPtr job = OpenJobObject(0x1F001F, false, JobName(p));
        if (job == IntPtr.Zero)
        {
            job = CreateJobObject(IntPtr.Zero, JobName(p));
            if (job == IntPtr.Zero) return false;
            // What the game starts later stays out of it, as if there were no job.
            var limits = new LIMITS { Flags = 0x800 | 0x1000, Rest = new ulong[10] };
            IntPtr kept;
            if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(LIMITS)))
                || !DuplicateHandle(GetCurrentProcess(), job, p.Handle, out kept, 0, false, 2)
                || !AssignProcessToJobObject(job, p.Handle)) { CloseHandle(job); return false; }
        }
        p.Job = job;
        return true;
    }

    /// <summary>Frees the video memory of a frozen game, a step at a time. Whatever fails, the game just stays paused as it was.</summary>
    class VideoMemory
    {
        const double MB = 1048576;
        readonly List<Proc> game;
        readonly List<Win> windows;
        readonly string record;
        readonly Stopwatch clock = Stopwatch.StartNew();
        List<Proc> jobs = new List<Proc>();
        Process squeezer, watcher;
        double before;
        bool tried;

        public VideoMemory(List<Proc> game, List<Win> windows, string record) { this.game = game; this.windows = windows; this.record = record; }

        public bool Squeezing { get { return squeezer != null; } }

        public void Step()
        {
            try
            {
                if (!tried)
                {
                    // Windows keeps the memory of the program in front, so wait until that is another one.
                    // The app usually is by now.
                    uint front;
                    GetWindowThreadProcessId(GetForegroundWindow(), out front);
                    if (game.Any(p => p.Pid == front)) return;
                    tried = true;
                    string kept = Start();
                    if (kept != null) Say("kept " + kept);
                    return;
                }
                if (jobs.Count > 0 && (watcher == null || watcher.HasExited)) StartWatcher();
                if (squeezer == null) return;
                double now = Used(jobs);
                bool done = now < 100 * MB && now < before / 4;
                if (!done && !squeezer.HasExited && clock.ElapsedMilliseconds < 15000) return;
                EndSqueeze();
                foreach (Proc p in game) EmptyWorkingSet(p.Handle);
                Say("freed " + (long)(before / MB) + " " + (long)(now / MB));
            }
            catch (Exception)
            {
                if (!tried || Squeezing) Say("kept failed");
                tried = true;
                EndSqueeze();   // the watcher is still there for what is frozen
            }
        }

        /// <summary>Null, or why it isn't done.</summary>
        string Start()
        {
            Dictionary<string, double> cards = PerCard(game);
            string card = cards.OrderByDescending(c => c.Value).Select(c => c.Key).FirstOrDefault();
            if (card == null || cards[card] < 100 * MB) return "little";
            ulong size = Squeezer.SizeOf(card);
            if (size == 0) return "refused";
            // What fills the card counts as used memory too, and what leaves it has to go somewhere.
            ulong fill = size + (2UL << 30);
            var m = new MEMORYSTATUSEX { Length = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX)) };
            if (!GlobalMemoryStatusEx(ref m) || m.AvailCommit < fill + (4UL << 30) || m.AvailPhys < (ulong)cards[card] + (2UL << 30)) return "room";

            List<Proc> users = game.Where(p => PerCard(new List<Proc> { p }).Values.Sum() > 16 * MB).ToList();
            before = Used(users);
            // Written down and watched first, so there's no moment in which it could stay frozen.
            Save(record, windows, users);
            jobs = users.Where(MakeJob).ToList();
            if (jobs.Count == 0 || !StartWatcher())
            {
                foreach (Proc p in jobs) ThawJob(p);
                jobs.Clear();
                Save(record, windows);
                return "refused";
            }
            foreach (Proc p in jobs)
            {
                D3DKMTSetProcessSchedulingPriorityClass(p.Handle, 0);   // idle: its memory goes first
                SetFrozen(p.Job, true);
            }
            squeezer = Self("squeeze " + card + " " + fill + " " + Process.GetCurrentProcess().Id);
            clock.Restart();
            return null;
        }

        bool StartWatcher()
        {
            int me = Process.GetCurrentProcess().Id;
            using (var ready = new EventWaitHandle(false, EventResetMode.ManualReset, "Local\\glm-pause-watch-" + me))
            {
                ready.Reset();
                watcher = Self("watch \"" + record + "\" " + me);
                return ready.WaitOne(5000);
            }
        }

        /// <summary>Through the shell, so it doesn't inherit (and keep open) the pipes to the app.</summary>
        static Process Self(string arguments)
        {
            return Process.Start(new ProcessStartInfo(System.Reflection.Assembly.GetEntryAssembly().Location, arguments) { UseShellExecute = true, WindowStyle = ProcessWindowStyle.Hidden });
        }

        void EndSqueeze()
        {
            if (squeezer == null) return;
            try { squeezer.Kill(); } catch (Exception) { /* it ended */ }
            squeezer = null;
        }

        public void Stop() { EndSqueeze(); }

        static double Used(List<Proc> of) { return PerCard(of).Values.Sum(); }

        /// <summary>Video memory these processes use, by card (its LUID, as Windows' counters write it).</summary>
        static Dictionary<string, double> PerCard(List<Proc> of)
        {
            var found = new Dictionary<string, double>();
            IntPtr query, counter;
            if (PdhOpenQuery(null, IntPtr.Zero, out query) != 0) return found;
            try
            {
                foreach (Proc p in of)
                {
                    if (PdhAddEnglishCounter(query, "\\GPU Process Memory(pid_" + p.Pid + "_*)\\Dedicated Usage", IntPtr.Zero, out counter) != 0) continue;
                    PdhCollectQueryData(query);
                    uint size = 0, count = 0;
                    PdhGetFormattedCounterArray(counter, 0x200, ref size, ref count, IntPtr.Zero);
                    if (size == 0) continue;
                    IntPtr items = Marshal.AllocHGlobal((int)size);
                    if (PdhGetFormattedCounterArray(counter, 0x200, ref size, ref count, items) == 0)
                        for (int i = 0; i < count; i++)   // each: name, status, value
                        {
                            Match m = Regex.Match(Marshal.PtrToStringUni(Marshal.ReadIntPtr(items, i * 24)) ?? "", "luid_(0x[0-9a-f]+_0x[0-9a-f]+)", RegexOptions.IgnoreCase);
                            if (!m.Success) continue;
                            double had;
                            found.TryGetValue(m.Groups[1].Value, out had);
                            found[m.Groups[1].Value] = had + BitConverter.Int64BitsToDouble(Marshal.ReadInt64(items, i * 24 + 16));
                        }
                    Marshal.FreeHGlobal(items);
                }
            }
            finally { PdhCloseQuery(query); }
            return found;
        }
    }

    /// <summary>Waits for the program that paused the game to end, and sets right what it left.</summary>
    static int Watch(string record, uint pauser)
    {
        IntPtr h = OpenProcess(0x100000, false, pauser);
        if (h == IntPtr.Zero) { Rescue(record); return 0; }
        EventWaitHandle ready;
        if (EventWaitHandle.TryOpenExisting("Local\\glm-pause-watch-" + pauser, out ready)) ready.Set();
        WaitForSingleObject(h, 0xFFFFFFFF);
        Rescue(record);   // nothing to do if it left no record
        return 0;
    }

    /// <summary>Fills a card for a moment, really using it, so Windows moves out what is frozen. "pause" ends it.</summary>
    static class Squeezer
    {
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int EnumAdapters(IntPtr self, uint i, out IntPtr adapter);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetDesc(IntPtr self, out ADAPTER desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateBuffer(IntPtr self, ref BUFFER desc, IntPtr data, out IntPtr buffer);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void SetPriority(IntPtr self, uint priority);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void Copy(IntPtr self, IntPtr to, IntPtr from);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void Flush(IntPtr self);

        static T Method<T>(IntPtr o, int index) { return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(Marshal.ReadIntPtr(o), index * IntPtr.Size), typeof(T)); }

        static IntPtr Find(string luid, out ADAPTER desc)
        {
            desc = new ADAPTER();
            var id = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
            IntPtr factory, adapter;
            if (CreateDXGIFactory1(ref id, out factory) != 0) return IntPtr.Zero;
            var next = Method<EnumAdapters>(factory, 12);
            for (uint i = 0; next(factory, i, out adapter) == 0; i++)
            {
                Method<GetDesc>(adapter, 10)(adapter, out desc);
                if (string.Equals(luid, string.Format("0x{0:X8}_0x{1:X8}", desc.LuidHigh, desc.LuidLow), StringComparison.OrdinalIgnoreCase)) return adapter;
            }
            return IntPtr.Zero;
        }

        public static ulong SizeOf(string luid)
        {
            ADAPTER desc;
            return Find(luid, out desc) == IntPtr.Zero ? 0 : desc.VideoMemory.ToUInt64();
        }

        public static int Run(string luid, ulong fill, uint pauser)
        {
            IntPtr parent = OpenProcess(0x100000, false, pauser);
            if (parent == IntPtr.Zero) return 1;
            ADAPTER desc;
            IntPtr adapter = Find(luid, out desc), device, context, first = IntPtr.Zero, buffer;
            int level;
            if (adapter == IntPtr.Zero || D3D11CreateDevice(adapter, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, 7, out device, out level, out context) != 0) return 1;
            var create = Method<CreateBuffer>(device, 3);
            var copy = Method<Copy>(context, 47);
            var flush = Method<Flush>(context, 111);
            var all = new List<IntPtr>();
            var clock = Stopwatch.StartNew();
            // In case nobody ends it.
            Func<bool> on = () => clock.ElapsedMilliseconds < 16000 && WaitForSingleObject(parent, 0) != 0;
            // Small pieces: a big one only makes Windows clear a place where all of it fits.
            var piece = new BUFFER { Size = 2 << 20, Bind = 1 };
            for (ulong done = 0; done < fill && on(); done += piece.Size)
            {
                if (create(device, ref piece, IntPtr.Zero, out buffer) != 0) break;
                Method<SetPriority>(buffer, 8)(buffer, 0xC8000000);   // keep it on the card
                all.Add(buffer);
                if (first == IntPtr.Zero) first = buffer; else copy(context, buffer, first);
                if (all.Count % 64 == 0) flush(context);
            }
            for (int i = 0; all.Count > 1 && on(); i++)
            {
                copy(context, all[1 + i % (all.Count - 1)], first);
                if (i % 256 == 0) { flush(context); Thread.Sleep(5); }
            }
            return 0;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct ADAPTER
        {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Name;
            public uint Vendor, Device, SubSys, Revision;
            public UIntPtr VideoMemory, SystemMemory, SharedMemory;
            public uint LuidLow;
            public int LuidHigh;
            public uint Flags;
        }
        [StructLayout(LayoutKind.Sequential)] struct BUFFER { public uint Size, Usage, Bind, Cpu, Misc, Stride; }
        [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid id, out IntPtr factory);
        [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int type, IntPtr software, uint flags, IntPtr levels, uint count, uint sdk, out IntPtr device, out int level, out IntPtr context);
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
    [StructLayout(LayoutKind.Sequential)] struct FREEZE { public uint Operation; public byte Freeze, Swap, R1, R2; public uint High, Low; }
    [StructLayout(LayoutKind.Sequential)]
    struct LIMITS { public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinSet, MaxSet; public uint Processes; public UIntPtr Affinity; public uint Priority, Scheduling; [MarshalAs(UnmanagedType.ByValArray, SizeConst = 10)] public ulong[] Rest; }
    [StructLayout(LayoutKind.Sequential)]
    struct MEMORYSTATUSEX { public uint Length, Load; public ulong TotalPhys, AvailPhys, TotalCommit, AvailCommit, TotalVirtual, AvailVirtual, Extended; }
    delegate bool EnumProc(IntPtr hwnd, IntPtr l);
    [DllImport("ntdll.dll")] static extern int NtCreateProcessStateChange(out IntPtr state, uint access, IntPtr attributes, IntPtr process, ulong reserved);
    [DllImport("ntdll.dll")] static extern int NtChangeProcessState(IntPtr state, IntPtr process, int change, IntPtr info, IntPtr size, ulong reserved);
    [DllImport("ntdll.dll")] static extern int NtSetInformationJobObject(IntPtr job, int what, ref FREEZE info, int size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int what, ref LIMITS info, int size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool DuplicateHandle(IntPtr from, IntPtr handle, IntPtr to, out IntPtr copy, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX m);
    [DllImport("gdi32.dll")] static extern int D3DKMTSetProcessSchedulingPriorityClass(IntPtr process, int priority);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhOpenQuery(string source, IntPtr user, out IntPtr query);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhAddEnglishCounter(IntPtr query, string path, IntPtr user, out IntPtr counter);
    [DllImport("pdh.dll")] static extern int PdhCollectQueryData(IntPtr query);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhGetFormattedCounterArray(IntPtr counter, uint format, ref uint size, ref uint count, IntPtr items);
    [DllImport("pdh.dll")] static extern int PdhCloseQuery(IntPtr query);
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
