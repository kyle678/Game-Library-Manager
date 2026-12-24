// Keeps a store's own windows tidy while a game is being installed from the app. It only
// moves, raises and closes windows: it never reads what is in them, and never clicks.
//
//   glm-store-window.exe <app window> <process name> <main window title> <dialogs|main>
//
// "dialogs": the store shows a small install window of its own (Steam). It is placed over the
//   app and stays with it, and the store's main window is kept behind the app.
// "main": the install steps are in the store's main window (Epic), which is placed over the app.
//
// Writes "ready" once it knows which windows were open already: those are never touched. In
// "main" a minimized one doesn't count: the store's link brings it back, for this install.
// Writes "gone" when the last small window has gone (the app then says what's next: it can't
// be told from here whether the user went on, is asked something else, or stopped), and "left"
// when the user closed the main window. Reads from stdin:
//   show    the store asks something in its main window: put that over the app
//   close   done: close the main window (to the tray, which both stores do) and end
//   minimize  done: minimize it and end, for a store that closing would stop
// Ends too when stdin closes.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class StoreWindow
{
    delegate bool EnumProc(IntPtr hwnd, IntPtr l);
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MONITORINFO { public int Size; public RECT Monitor, Work; public uint Flags; }
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int command);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO i);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);

    const uint NOSIZE = 1, NOMOVE = 2, NOZORDER = 4, NOACTIVATE = 0x10, ASYNC = 0x4000, WM_CLOSE = 0x10;
    const int MINIMIZE = 6, THICKFRAME = 0x40000, SYSMENU = 0x80000;
    const int IDLE_SECONDS = 90, LIMIT_MINUTES = 15;

    static IntPtr app;
    static string process, mainTitle;
    static readonly Dictionary<uint, bool> ours = new Dictionary<uint, bool>();
    static volatile bool closeAsked, minimizeAsked, showAsked, ended;

    static bool OfStore(IntPtr h)
    {
        uint pid;
        GetWindowThreadProcessId(h, out pid);
        bool yes;
        if (!ours.TryGetValue(pid, out yes))
        {
            try { using (var p = Process.GetProcessById((int)pid)) yes = string.Equals(p.ProcessName, process, StringComparison.OrdinalIgnoreCase); }
            catch { yes = false; }
            ours[pid] = yes;
        }
        return yes;
    }

    static string Title(IntPtr h) { var s = new StringBuilder(256); GetWindowText(h, s, 256); return s.ToString(); }
    static bool IsMain(IntPtr h) { return Title(h) == mainTitle && (GetWindowLong(h, -16) & THICKFRAME) != 0; }
    static bool IsDialog(IntPtr h)
    {
        RECT r;
        int style = GetWindowLong(h, -16);
        // Fixed size, with a title bar; big enough not to be a notification or a menu.
        return (style & THICKFRAME) == 0 && (style & SYSMENU) != 0 && GetWindowRect(h, out r) && r.Right - r.Left >= 300 && r.Bottom - r.Top >= 200;
    }

    static List<IntPtr> Visible()
    {
        var list = new List<IntPtr>();
        EnumWindows((h, l) => { if (IsWindowVisible(h) && OfStore(h)) list.Add(h); return true; }, IntPtr.Zero);
        return list;
    }

    /// Centers a window over the app, inside the monitor's work area.
    static void Center(IntPtr h)
    {
        RECT a, r;
        if (IsIconic(app) || !IsWindowVisible(app) || !GetWindowRect(app, out a) || !GetWindowRect(h, out r)) return;
        var m = new MONITORINFO(); m.Size = Marshal.SizeOf(typeof(MONITORINFO));
        GetMonitorInfo(MonitorFromWindow(app, 2), ref m);
        int w = r.Right - r.Left, t = r.Bottom - r.Top;
        int x = a.Left + (a.Right - a.Left - w) / 2, y = a.Top + (a.Bottom - a.Top - t) / 2;
        x = Math.Max(m.Work.Left, Math.Min(x, m.Work.Right - w));
        y = Math.Max(m.Work.Top, Math.Min(y, m.Work.Bottom - t));
        SetWindowPos(h, IntPtr.Zero, x, y, 0, 0, NOSIZE | NOACTIVATE | ASYNC);
    }

    static void Say(string word) { Console.Out.WriteLine(word); Console.Out.Flush(); }

    static void MinimizeAll(HashSet<IntPtr> mains)
    {
        foreach (var h in mains) if (IsWindow(h) && IsWindowVisible(h)) ShowWindowAsync(h, MINIMIZE);
    }

    static void CloseAll(HashSet<IntPtr> mains)
    {
        foreach (var h in mains) if (IsWindow(h) && IsWindowVisible(h)) PostMessage(h, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
    }

    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length != 4) return 2;
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
        app = new IntPtr(long.Parse(args[0]));
        process = args[1];
        mainTitle = args[2];
        bool dialogs = args[3] == "dialogs";

        var before = new HashSet<IntPtr>(Visible());
        if (!dialogs) before.RemoveWhere(IsIconic);
        var input = new Thread(() =>
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                if (line.Trim() == "close") closeAsked = true;
                if (line.Trim() == "minimize") minimizeAsked = true;
                if (line.Trim() == "show") showAsked = true;
            }
            ended = true;
        });
        input.IsBackground = true;
        input.Start();
        Say("ready");

        var mains = new HashSet<IntPtr>();       // opened since, by this install
        var placed = new Dictionary<IntPtr, int>(); // window over the app -> its size when placed
        var started = DateTime.UtcNow;
        var lastSeen = started;                   // when a small window was last open
        bool hadDialog = false, saidGone = false, saidLeft = false, shown = false;
        RECT appWas = new RECT();
        GetWindowRect(app, out appWas);

        while (!ended && IsWindow(app) && DateTime.UtcNow - started < TimeSpan.FromMinutes(LIMIT_MINUTES))
        {
            var now = DateTime.UtcNow;
            RECT a;
            GetWindowRect(app, out a);
            bool moved = a.Left != appWas.Left || a.Top != appWas.Top || a.Right != appWas.Right || a.Bottom != appWas.Bottom;
            appWas = a;
            bool appInFront = GetForegroundWindow() == app;
            bool dialogOpen = false;

            foreach (var h in Visible())
            {
                if (before.Contains(h) || (!dialogs && IsIconic(h))) continue;
                bool main = IsMain(h);
                bool over = dialogs ? !main && IsDialog(h) : main;
                if (main && mains.Add(h) && dialogs && !shown) SetWindowPos(h, app, 0, 0, 0, 0, NOSIZE | NOMOVE | NOACTIVATE | ASYNC);
                if (!over) continue;
                if (dialogs) dialogOpen = true;
                RECT r;
                GetWindowRect(h, out r);
                int size = (r.Right - r.Left) * 10000 + (r.Bottom - r.Top);
                int old;
                // Where the user drags it, it stays, until the app's window moves.
                if (!placed.TryGetValue(h, out old) || (dialogs && old != size) || (moved && !IsZoomed(h))) { placed[h] = size; Center(h); }
                // A click on the app must not bury the steps still to do.
                else if (appInFront && dialogs) SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, NOSIZE | NOMOVE | NOACTIVATE | ASYNC);
            }

            if (dialogOpen) { hadDialog = true; lastSeen = now; saidGone = false; }
            // A moment's wait: a second step (an agreement) can follow the first.
            if (hadDialog && !dialogOpen && !saidGone && now - lastSeen > TimeSpan.FromSeconds(1)) { Say("gone"); saidGone = true; }
            if (showAsked && !shown && !dialogOpen)
            {
                shown = true;
                foreach (var h in mains)
                {
                    if (!IsWindow(h) || !IsWindowVisible(h)) continue;
                    if (!IsZoomed(h)) Center(h);
                    SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, NOSIZE | NOMOVE | ASYNC);
                    SetForegroundWindow(h);
                }
            }
            if (mains.Count > 0 && !saidLeft)
            {
                bool any = false;
                foreach (var h in mains) if (IsWindow(h) && IsWindowVisible(h)) any = true;
                if (!any && !dialogOpen) { Say("left"); saidLeft = true; }
            }
            if (dialogs && !hadDialog && now - started > TimeSpan.FromSeconds(IDLE_SECONDS)) break;
            if (closeAsked) { CloseAll(mains); break; }
            if (minimizeAsked) { MinimizeAll(mains); break; }
            Thread.Sleep(dialogOpen || now - started > TimeSpan.FromSeconds(20) ? 100 : 30);
        }
        return 0;
    }
}
