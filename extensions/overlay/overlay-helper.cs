// ===================================
// Overlay helper. Built by main.js with the .NET Framework's csc.exe, so it's C# 5.
//
// Shows things around or over a running game. Every part is a separate window that never takes
// focus; nothing is hooked into the game:
//   - frame mode: the game slightly smaller than the screen, docked at the top or bottom, with
//     strips in the space left over (PC figures, your inputs, the cover)
//   - a resource monitor, a crosshair and who's in your Discord voice channel, over the game.
//     Clicks go through these. They show while the game is the window in use. In frame mode the
//     figures are in the strip already, and the voice channel moves into the side strip.
//
//   prepare <state> <name> <folder>   before a framed game starts: switch it to windowed if it's a
//                                     game this knows how to (what to put back goes in <state>)
//   run <state> <name> <folder> <look> <accent> <cover file or -> [program...]
//                                     wait for the game's window, end with the game
//   restore <state>                   put the setting back once the game isn't running
//
// <look> is "key=value;key=value": see Options.Set, and lookFor() in main.js.
//
// "run" reads lines (UTF-8) while the game runs:
//   look <look>                       change any of it
//   voice <person>\t<person>...       who's in the voice channel: id|flags|picture file|name,
//                                     flags being any of s (speaking), m (muted), d (deafened)
//   stop                              (or the end of its input) take everything away
// and writes "framed", "cropped" (borderless: most games don't scale), "unframed" and "ended".
// ===================================
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.NetworkInformation;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Microsoft.Win32;

namespace GlmOverlay
{
    static class Program
    {
        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [STAThread]
        static int Main(string[] args)
        {
            // Real pixels on every monitor. Has to come before WPF loads and picks for itself.
            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
            return Run(args);
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        static int Run(string[] args)
        {
            string command = args.Length > 0 ? args[0] : "";
            if (command == "prepare" && args.Length == 4) { WindowMode.Prepare(args[1], args[2], args[3]); return 0; }
            if (command == "restore" && args.Length == 2) { WindowMode.RestoreWhenClosed(args[1]); return 0; }
            if (command == "run" && args.Length >= 7)
            {
                var options = new Options
                {
                    State = args[1], Name = args[2], Folder = args[3],
                    Accent = ParseColor(args[5]), Cover = args[6] == "-" ? null : args[6], Programs = args.Skip(7).ToArray(),
                };
                options.Set(args[4]);
                var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
                var session = new Session(options, app.Shutdown);
                var reader = new Thread(() =>
                {
                    var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
                    string line;
                    while ((line = input.ReadLine()) != null && line != "stop")
                    {
                        string rest = line.Substring(line.IndexOf(' ') + 1);
                        if (line.StartsWith("look ")) app.Dispatcher.BeginInvoke(new Action(() => session.ChangeLook(rest)));
                        else if (line.StartsWith("voice "))
                        {
                            List<Person> people = Person.Read(rest);
                            app.Dispatcher.BeginInvoke(new Action(() => session.SetPeople(people)));
                        }
                    }
                    app.Dispatcher.BeginInvoke(new Action(session.Leave));
                }) { IsBackground = true };
                session.Begin();
                reader.Start();
                app.Run();
                WindowMode.RestoreWhenClosed(options.State);
                return 0;
            }
            Console.Error.WriteLine("Unknown command");
            return 2;
        }

        public static Color ParseColor(string hex)
        {
            try { return (Color)ColorConverter.ConvertFromString(hex); } catch (FormatException) { return Color.FromRgb(0x7C, 0xC4, 0xFF); }
        }

        public static void Say(string line) { try { Console.Out.WriteLine(line); Console.Out.Flush(); } catch (IOException) { } }
    }

    class Options
    {
        public string State, Name, Folder, Cover;
        public int Percent = 96;
        public bool Above, Inputs, ShowCover = true, Fade;
        public Color Accent;
        public Color? Border;   // none: dark, with a little of the accent
        public string[] Programs = new string[0];

        public bool Frame, Monitor, Cross, CrossOutline, Voice, VoiceNames;
        public string MonitorCorner = "tl", MonitorLayout = "list", CrossStyle = "cross", VoiceSide = "left";
        public string[] MonitorItems = new string[0];
        public double MonitorSize = 1, MonitorBack = 0.5, CrossOpacity = 1;
        public int CrossSize = 8, CrossThick = 2, CrossGap = 4;
        public Color CrossColor = Colors.Lime;

        readonly Dictionary<string, string> _all = new Dictionary<string, string>();

        public void Set(string look)
        {
            foreach (string part in look.Split(';'))
            {
                int i = part.IndexOf('=');
                if (i > 0) _all[part.Substring(0, i)] = part.Substring(i + 1);
            }
            Frame = On("frame");
            Percent = Number("percent", 70, 99, 96);
            Above = Text("strip") == "above";
            Inputs = On("inputs");
            ShowCover = On("cover");
            string border = Text("border");
            Fade = border == "fade";
            Border = Fade ? Colors.Black : border.StartsWith("#") ? Program.ParseColor(border) : (Color?)null;
            Paint.UseInkFor(Border ?? Colors.Black);
            Monitor = On("monitor");
            MonitorCorner = Text("monitorCorner");
            MonitorLayout = Text("monitorLayout");
            MonitorItems = Text("monitorItems").Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
            MonitorSize = Number("monitorSize", 50, 300, 100) / 100.0;
            MonitorBack = Number("monitorBack", 0, 100, 50) / 100.0;
            Cross = On("crosshair");
            CrossStyle = Text("crossStyle");
            CrossColor = Program.ParseColor(Text("crossColor"));
            CrossSize = Number("crossSize", 1, 200, 8);
            CrossThick = Number("crossThick", 1, 40, 2);
            CrossGap = Number("crossGap", 0, 100, 4);
            CrossOutline = On("crossOutline");
            CrossOpacity = Number("crossOpacity", 5, 100, 100) / 100.0;
            Voice = On("discord");
            VoiceSide = Text("discordSide");
            VoiceNames = On("discordNames");
        }

        /// <summary>The values of the keys starting with these, to tell whether something has to be drawn again.</summary>
        public string Of(params string[] starts)
        {
            return string.Join(";", _all.Where(p => starts.Any(p.Key.StartsWith)).OrderBy(p => p.Key, StringComparer.Ordinal).Select(p => p.Key + "=" + p.Value));
        }

        string Text(string key) { string v; return _all.TryGetValue(key, out v) ? v : ""; }
        bool On(string key) { return Text(key) == "1"; }
        int Number(string key, int min, int max, int usual) { int v; return int.TryParse(Text(key), out v) ? Math.Max(min, Math.Min(max, v)) : usual; }
    }

    // ---------------- Switching a game to windowed ----------------

    /// <summary>
    /// A game in borderless fullscreen keeps drawing at the screen's size, so its picture would be cut off. Insomniac's PC games
    /// (Marvel's Spider-Man) keep that choice in the registry: it's switched to windowed for a framed game and
    /// put back after. The state file says what to put back, in case anything closes in between.
    /// </summary>
    static class WindowMode
    {
        public static string Root = @"SOFTWARE\Insomniac Games";
        const string Setting = "Fullscreen";

        public static void Prepare(string state, string name, string folder)
        {
            Restore(state);
            using (var root = Registry.CurrentUser.OpenSubKey(Root))
            {
                if (root == null) return;
                string last = Path.GetFileName(folder.TrimEnd('\\'));
                string sub = root.GetSubKeyNames().FirstOrDefault(k => Same(k, name) || Same(k, last));
                if (sub == null) return;
                string path = Root + "\\" + sub + "\\Graphics";
                using (var key = Registry.CurrentUser.OpenSubKey(path, true))
                {
                    object old = key == null ? null : key.GetValue(Setting);
                    if (!(old is int) || (int)old == 0) return;
                    File.WriteAllLines(state, new[] { path, old.ToString(), folder });
                    key.SetValue(Setting, 0, RegistryValueKind.DWord);
                }
            }
        }

        /// <summary>Waits until no program of the game is running: it saves its own settings as it closes.</summary>
        public static void RestoreWhenClosed(string state)
        {
            string[] s = Read(state);
            if (s == null) return;
            while (Games.IsRunning(s[2], null)) Thread.Sleep(1000);
            Restore(state);
        }

        static string[] Read(string state)
        {
            if (!File.Exists(state)) return null;
            string[] s = File.ReadAllLines(state);
            int value;
            return s.Length >= 3 && s[0].StartsWith(Root + "\\", StringComparison.OrdinalIgnoreCase) && int.TryParse(s[1], out value) ? s : null;
        }

        static void Restore(string state)
        {
            string[] s = Read(state);
            if (s != null)
            {
                using (var key = Registry.CurrentUser.OpenSubKey(s[0], true))
                {
                    object now = key == null ? null : key.GetValue(Setting);
                    if (now is int && (int)now == 0) key.SetValue(Setting, int.Parse(s[1]), RegistryValueKind.DWord);   // unless it was changed in the game
                }
            }
            File.Delete(state);
        }

        static bool Same(string a, string b) { return Letters(a).Length > 0 && Letters(a) == Letters(b); }
        static string Letters(string s) { return new string(s.Where(char.IsLetterOrDigit).Select(char.ToLowerInvariant).ToArray()); }
    }

    // ---------------- Finding the game ----------------

    static class Games
    {
        static bool Belongs(string path, string folder, string[] programs)
        {
            if (path == null) return false;
            return path.StartsWith(folder.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)
                || (programs != null && programs.Any(p => string.Equals(p, path, StringComparison.OrdinalIgnoreCase)));
        }

        public static bool IsRunning(string folder, string[] programs)
        {
            foreach (var p in Process.GetProcesses())
                using (p) if (Belongs(PathOf((uint)p.Id), folder, programs)) return true;
            return false;
        }

        /// <summary>The largest visible top-level window of one of the game's programs.</summary>
        public static IntPtr FindWindow(string folder, string[] programs)
        {
            IntPtr best = IntPtr.Zero;
            long bestArea = 0;
            var known = new Dictionary<uint, bool>();
            Win32.EnumWindows((h, _) =>
            {
                Win32.RECT r;
                if (!Win32.IsWindowVisible(h) || Win32.GetWindow(h, Win32.GW_OWNER) != IntPtr.Zero || !Win32.GetWindowRect(h, out r)) return true;
                long area = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
                if (area < 200 * 200 && !Win32.IsIconic(h)) return true;
                uint pid;
                Win32.GetWindowThreadProcessId(h, out pid);
                bool ours;
                if (!known.TryGetValue(pid, out ours)) known[pid] = ours = Belongs(PathOf(pid), folder, programs);
                if (ours && area > bestArea) { best = h; bestArea = area; }
                return true;
            }, IntPtr.Zero);
            return best;
        }

        static string PathOf(uint pid)
        {
            IntPtr h = Win32.OpenProcess(0x1000, false, pid);   // PROCESS_QUERY_LIMITED_INFORMATION
            if (h == IntPtr.Zero) return null;
            try
            {
                var sb = new StringBuilder(1024);
                int size = sb.Capacity;
                return Win32.QueryFullProcessImageName(h, 0, sb, ref size) ? sb.ToString() : null;
            }
            finally { Win32.CloseHandle(h); }
        }
    }

    // ---------------- Framing it ----------------

    class Session
    {
        const int Frame = Win32.WS_CAPTION | Win32.WS_THICKFRAME | Win32.WS_SYSMENU | Win32.WS_MINIMIZEBOX | Win32.WS_MAXIMIZEBOX;

        public static Func<IntPtr, Int32Rect> ScreenOf = Win32.ScreenOf;
        public static Func<IntPtr> Foreground = Win32.GetForegroundWindow;

        readonly Options _o;
        readonly Action _done;
        readonly DispatcherTimer _timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(250) };
        readonly DateTime _started = DateTime.Now;
        readonly SystemStats _stats = new SystemStats();
        public readonly List<Strip> Strips = new List<Strip>();
        public BottomStrip Bottom;
        public MonitorPanel Monitor;
        public CrosshairWindow Cross;
        public VoicePanel Voice;
        public IntPtr Window;
        List<Person> _people = new List<Person>();
        DateTime _foundAt, _lostAt = DateTime.MinValue, _statsAt;
        int _oldStyle, _ticks;
        string _frameLook;
        Win32.RECT _oldRect;
        Int32Rect _target;
        Int32Rect _screen;
        Sample _sample;
        bool _framed, _shown = true, _ended, _cropped, _raised, _wasTopmost;

        public Session(Options o, Action done) { _o = o; _done = done; }

        public void Begin()
        {
            _timer.Tick += (s, e) => Step();
            _timer.Start();
        }

        /// <summary>Takes everything away: a framed game gets its own size and title bar back.</summary>
        public void Leave()
        {
            if (_ended) return;
            Unframe();
            End();
        }

        void Unframe()
        {
            if (!_framed) return;
            if (Win32.IsWindow(Window))
            {
                Raise(false);
                Win32.SetWindowLong(Window, Win32.GWL_STYLE, _oldStyle);
                Win32.SetWindowPos(Window, IntPtr.Zero, _oldRect.Left, _oldRect.Top, _oldRect.Right - _oldRect.Left, _oldRect.Bottom - _oldRect.Top, Win32.SWP_FRAMECHANGED | Win32.SWP_NOZORDER | Win32.SWP_NOACTIVATE);
            }
            _framed = false;
            CloseStrips();
            Program.Say("unframed");
        }

        public void ChangeLook(string look)
        {
            _o.Set(look);
            if (_ended) return;
            if (_framed && _o.Frame && FrameLook() != _frameLook && Win32.IsWindow(Window))
            {
                bool shown = _shown;
                Aim();
                if (!Win32.IsIconic(Window)) Place();
                BuildStrips(_screen);
                Show(shown);
            }
            Step();
        }

        string FrameLook() { return _o.Of("percent", "strip", "inputs", "cover", "border"); }

        public void SetPeople(List<Person> people)
        {
            _people = people;
            if (Voice != null) Voice.Update(people);
        }

        void End()
        {
            if (_ended) return;
            _ended = true;
            _timer.Stop();
            CloseStrips();
            CloseOverlays();
            Program.Say("ended");
            _done();
        }

        void CloseStrips()
        {
            foreach (var s in Enumerable.Reverse(Strips)) s.Close();   // the ones on top first
            Strips.Clear();
            Bottom = null;
        }

        void Step()
        {
            if (_ended) return;
            if (Window != IntPtr.Zero && !Win32.IsWindow(Window))
            {
                // Everything goes at once. Games often swap a splash window for the real one, so look again for a while.
                Window = IntPtr.Zero;
                _lostAt = DateTime.Now;
                Lost();
            }
            if (Window == IntPtr.Zero)
            {
                bool lost = _lostAt != DateTime.MinValue;
                double waited = (DateTime.Now - (lost ? _lostAt : _started)).TotalSeconds;
                // Closed for good once none of its programs run (a launcher may take a moment to hand over).
                if (waited > (lost ? 20 : 180) || lost && waited > 3 && !Games.IsRunning(_o.Folder, _o.Programs)) { End(); return; }
                Window = Games.FindWindow(_o.Folder, _o.Programs);
                if (Window != IntPtr.Zero) { _foundAt = DateTime.Now; _lostAt = DateTime.MinValue; }
                return;
            }
            if ((DateTime.Now - _foundAt).TotalSeconds < 4) return;   // let it settle (splash screens, going fullscreen)

            if (Win32.IsIconic(Window)) { Show(false); CloseOverlays(); return; }   // minimized
            if (_ticks++ % 4 == 0)
            {
                IntPtr better = Games.FindWindow(_o.Folder, _o.Programs);   // a launcher's window replaced by the game's
                if (better != IntPtr.Zero && better != Window) { Window = better; _foundAt = DateTime.Now; Lost(); return; }
            }

            if (_framed && !_o.Frame) Unframe();
            else if (_framed) { Show(true); Keep(); }
            else if (_o.Frame) FrameIt();
            bool inUse = Win32.SameProgram(Foreground(), Window);
            if (_framed) Raise(inUse);

            if ((Bottom != null || _o.Monitor) && (DateTime.Now - _statsAt).TotalMilliseconds > 950)
            {
                _statsAt = DateTime.Now;
                _sample = _stats.Read();
                if (Bottom != null) Bottom.Update(_sample);
                if (Monitor != null) Monitor.Update(_sample);
            }
            PlaceOverlays(inUse);
        }

        /// <summary>The window is gone (or another one took over): nothing of it is left to put back.</summary>
        void Lost()
        {
            _framed = false;
            CloseStrips();
            CloseOverlays();
        }

        // ---- Over the game ----

        void PlaceOverlays(bool inUse)
        {
            Int32Rect game = Win32.ClientOf(Window);
            Put(ref Monitor, _o.Monitor && !_framed && _o.MonitorItems.Length > 0, inUse, _o.Of("monitor"),
                () => { var m = new MonitorPanel(_o); m.Update(_sample); return m; },
                m => m.InCorner(game, _o.MonitorCorner));
            Put(ref Cross, _o.Cross, inUse, _o.Of("cross"), () => new CrosshairWindow(_o), c => c.InMiddle(game));

            // In frame mode the voice channel goes beside the game, if there's room for the pictures.
            int side = _framed ? _screen.X + _screen.Width - _target.X - _target.Width : 0;
            bool beside = side >= 40;
            Put(ref Voice, _o.Voice && _people.Count > 0, inUse || beside && _shown, _o.Of("discord") + (beside ? "|" + side : ""),
                () => { var v = new VoicePanel(_o, beside ? side : 0); v.Update(_people); return v; },
                v => beside ? v.InMiddleOf(new Int32Rect(_target.X + _target.Width, _target.Y, side, _target.Height)) : v.AtSide(game, _o.VoiceSide));
        }

        static void Put<T>(ref T window, bool wanted, bool show, string look, Func<T> make, Func<T, Int32Rect> place) where T : Overlay
        {
            if (window != null && (!wanted || window.Look != look)) { window.Close(); window = null; }
            if (!wanted || window == null && !show) return;
            if (window == null)
            {
                window = make();
                window.Look = look;
                window.Open(new Int32Rect(-30000, -30000, 10, 10));
                window.SetShown(false);
            }
            window.MoveTo(place(window));
            window.SetShown(show);
        }

        void CloseOverlays()
        {
            foreach (Overlay o in new Overlay[] { Monitor, Cross, Voice }) if (o != null) o.Close();
            Monitor = null; Cross = null; Voice = null;
        }

        // ---- Frame mode ----

        void FrameIt()
        {
            Int32Rect screen = _screen = ScreenOf(Window);
            Aim();
            _raised = false;
            _wasTopmost = (Win32.GetWindowLong(Window, Win32.GWL_EXSTYLE) & Win32.WS_EX_TOPMOST) != 0;
            Win32.GetWindowRect(Window, out _oldRect);
            _oldStyle = Win32.GetWindowLong(Window, Win32.GWL_STYLE);
            if (Win32.IsZoomed(Window)) Win32.ShowWindow(Window, Win32.SW_RESTORE);
            Place();
            _framed = true;

            // It was filling the screen without a title bar: borderless or fullscreen, which most games don't scale.
            bool fills = _oldRect.Left <= screen.X && _oldRect.Top <= screen.Y && _oldRect.Right >= screen.X + screen.Width && _oldRect.Bottom >= screen.Y + screen.Height;
            _cropped = fills && !HasTitleBar(_oldStyle);
            BuildStrips(screen);
            Program.Say(_cropped ? "cropped" : "framed");
        }

        /// <summary>Works out where the game goes.</summary>
        void Aim()
        {
            int w = (int)Math.Round(_screen.Width * _o.Percent / 100.0), h = (int)Math.Round(_screen.Height * _o.Percent / 100.0);
            _target = new Int32Rect(_screen.X + (_screen.Width - w) / 2, _o.Above ? _screen.Y + _screen.Height - h : _screen.Y, w, h);
        }

        /// <summary>
        /// The taskbar only makes way for a game that fills the screen, so a framed one that reaches it is kept
        /// above it, while it's the window in use.
        /// </summary>
        void Raise(bool inUse)
        {
            if (_wasTopmost) return;
            bool raise = inUse && Win32.ReachesTaskbar(Window, _target);
            if (raise == _raised) return;
            _raised = raise;
            CloseOverlays();   // drawn again right away, above the game
            Win32.SetWindowPos(Window, new IntPtr(raise ? -1 : -2), 0, 0, 0, 0, Win32.SWP_NOMOVE | Win32.SWP_NOSIZE | Win32.SWP_NOACTIVATE);
        }

        static bool HasTitleBar(int style) { return (style & Win32.WS_CAPTION) == Win32.WS_CAPTION; }

        void Place()
        {
            Win32.SetWindowLong(Window, Win32.GWL_STYLE, Win32.GetWindowLong(Window, Win32.GWL_STYLE) & ~Frame);
            Win32.SetWindowPos(Window, IntPtr.Zero, _target.X, _target.Y, _target.Width, _target.Height, Win32.SWP_FRAMECHANGED | Win32.SWP_NOZORDER | Win32.SWP_NOACTIVATE);
        }

        /// <summary>Puts the game back if it resized itself (some do when they finish loading).</summary>
        void Keep()
        {
            Win32.RECT r;
            if (!Win32.GetWindowRect(Window, out r)) return;
            if (Math.Abs(r.Left - _target.X) <= 2 && Math.Abs(r.Top - _target.Y) <= 2 && Math.Abs(r.Right - r.Left - _target.Width) <= 2 && Math.Abs(r.Bottom - r.Top - _target.Height) <= 2) return;
            if (HasTitleBar(Win32.GetWindowLong(Window, Win32.GWL_STYLE))) _cropped = false;   // now windowed
            if (Bottom != null) Bottom.Warn(_cropped);
            Place();
        }

        void BuildStrips(Int32Rect screen)
        {
            CloseStrips();
            _shown = true;
            _frameLook = FrameLook();
            int left = screen.Height - _target.Height, side = _target.X - screen.X;
            if (left > 8)
            {
                var area = new Int32Rect(screen.X, _o.Above ? screen.Y : _target.Y + _target.Height, screen.Width, left);
                FadeStrip under = _o.Fade ? AddFade(area) : null;
                Bottom = new BottomStrip(_o, _started, () => { _o.Set("frame=0"); Step(); }) { Owner = under };   // an owned window stays on top of its owner
                Bottom.Open(area);
                Bottom.Warn(_cropped);
                Bottom.Update(_sample);
                Strips.Add(Bottom);
            }
            if (side > 8)
            {
                var areas = new[]
                {
                    new Int32Rect(screen.X, _target.Y, side, _target.Height),
                    new Int32Rect(_target.X + _target.Width, _target.Y, screen.X + screen.Width - _target.X - _target.Width, _target.Height),
                };
                for (int i = 0; i < 2; i++)
                {
                    if (_o.Fade) { AddFade(areas[i]); continue; }
                    var strip = new SideStrip(_o, i == 0 && _o.ShowCover ? _o.Cover : null);
                    strip.Open(areas[i]);
                    Strips.Add(strip);
                }
            }
        }

        FadeStrip AddFade(Int32Rect area)
        {
            var strip = new FadeStrip(_o);
            strip.Open(area);
            strip.Continue(Window, _target, area);
            Strips.Add(strip);
            return strip;
        }

        void Show(bool show)
        {
            if (_shown == show) return;
            _shown = show;
            foreach (var s in Strips) s.SetShown(show);
        }
    }

    // ---------------- The strips ----------------

    /// <summary>A borderless window that never takes focus, placed in screen pixels.</summary>
    class Strip : Window
    {
        protected readonly Brush Muted = Paint.Ink(0xA8);

        protected Strip(Options o, bool seeThrough)
        {
            AllowsTransparency = seeThrough;
            WindowStyle = WindowStyle.None; ResizeMode = ResizeMode.NoResize; ShowInTaskbar = false; ShowActivated = false; Topmost = true;
            Color back = o.Border ?? Color.FromRgb(0x08, 0x0A, 0x10);
            Background = seeThrough ? Brushes.Transparent : Paint.Solid(0xFF, back.R, back.G, back.B);
            FontFamily = new FontFamily("Segoe UI Variable Text, Segoe UI");
            Foreground = Paint.Ink(0xFF);
            Title = "Frame";
        }

        protected virtual int ExtraStyle { get { return 0; } }

        public void Open(Int32Rect r)
        {
            Left = -30000; Top = -30000; Width = 10; Height = 10;
            Show();
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            Win32.SetWindowLong(hwnd, Win32.GWL_EXSTYLE, Win32.GetWindowLong(hwnd, Win32.GWL_EXSTYLE) | Win32.WS_EX_NOACTIVATE | Win32.WS_EX_TOOLWINDOW | ExtraStyle);
            Win32.SetWindowPos(hwnd, new IntPtr(-1), r.X, r.Y, r.Width, r.Height, Win32.SWP_NOACTIVATE);
        }

        public virtual void SetShown(bool show)
        {
            Win32.ShowWindow(new WindowInteropHelper(this).Handle, show ? Win32.SW_SHOWNOACTIVATE : Win32.SW_HIDE);
        }

        protected static Border Glow(Options o)
        {
            return new Border { Background = o.Border != null ? null : Paint.Solid(0x1C, o.Accent.R, o.Accent.G, o.Accent.B), IsHitTestVisible = false };
        }
    }

    /// <summary>
    /// Black, with the outermost pixels of the game stretched into it and fading out. Windows draws them (live
    /// thumbnails of the game's window), so no picture of the game is read or kept.
    /// </summary>
    class FadeStrip : Strip
    {
        const int Steps = 26, Edge = 1;
        readonly List<IntPtr> _parts = new List<IntPtr>();

        public FadeStrip(Options o) : base(o, false) { }

        /// <summary>The fade is made of rings around the game, each a bit dimmer. Every strip shows the parts of them inside its area.</summary>
        public void Continue(IntPtr game, Int32Rect g, Int32Rect area)
        {
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            bool across = area.Width > g.Width, above = area.Y < g.Y;
            int right = g.X + g.Width, bottom = g.Y + g.Height, depth = Math.Min(g.X - ScreenLeft(area, g), across ? area.Height : int.MaxValue);
            int st = above ? 0 : g.Height - Edge, sb = st + Edge;   // the game's row of pixels next to this strip
            for (int i = 0; i < Steps; i++)
            {
                int near = depth * i / Steps, far = depth * (i + 1) / Steps;
                if (far == near) continue;
                byte opacity = (byte)Math.Round(255 * Math.Pow(1 - (i + 0.5) / Steps, 2.2));
                if (across)
                {
                    int t = above ? g.Y - far : bottom, b = above ? g.Y : bottom + far;
                    Add(hwnd, game, area, opacity, g.X - near, above ? t : bottom + near, right + near, above ? g.Y - near : b, 0, st, g.Width, sb);
                    Add(hwnd, game, area, opacity, g.X - far, t, g.X - near, b, 0, st, Edge, sb);
                    Add(hwnd, game, area, opacity, right + near, t, right + far, b, g.Width - Edge, st, g.Width, sb);
                }
                else if (area.X < g.X) Add(hwnd, game, area, opacity, g.X - far, g.Y, g.X - near, bottom, 0, 0, Edge, g.Height);
                else Add(hwnd, game, area, opacity, right + near, g.Y, right + far, bottom, g.Width - Edge, 0, g.Width, g.Height);
            }
        }

        static int ScreenLeft(Int32Rect area, Int32Rect g) { return area.X < g.X ? area.X : g.X - area.Width; }

        void Add(IntPtr hwnd, IntPtr game, Int32Rect area, byte opacity, int l, int t, int r, int b, int sl, int st, int sr, int sb)
        {
            IntPtr part;
            if (Win32.DwmRegisterThumbnail(hwnd, game, out part) != 0) return;   // stays black
            _parts.Add(part);
            var p = new Win32.ThumbnailProperties
            {
                Flags = 0x1F, Opacity = opacity, Visible = true, ClientOnly = true,
                Destination = new Win32.RECT { Left = l - area.X, Top = t - area.Y, Right = r - area.X, Bottom = b - area.Y },
                Source = new Win32.RECT { Left = sl, Top = st, Right = sr, Bottom = sb },
            };
            Win32.DwmUpdateThumbnailProperties(part, ref p);
        }

        protected override void OnClosed(EventArgs e)
        {
            foreach (IntPtr part in _parts) Win32.DwmUnregisterThumbnail(part);
            _parts.Clear();
            base.OnClosed(e);
        }
    }

    class SideStrip : Strip
    {
        public SideStrip(Options o, string cover) : base(o, false)
        {
            var grid = new Grid();
            grid.Children.Add(Glow(o));
            BitmapImage image = cover == null ? null : Load(cover, 200);
            if (image != null) grid.Children.Add(new Image { Source = image, Stretch = Stretch.Uniform, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(6, 10, 6, 0) });
            Content = grid;
        }

        public static BitmapImage Load(string file, int width)
        {
            try
            {
                var b = new BitmapImage();
                b.BeginInit();
                b.CacheOption = BitmapCacheOption.OnLoad;
                b.DecodePixelWidth = width;
                b.UriSource = new Uri(file);
                b.EndInit();
                b.Freeze();
                return b;
            }
            catch (Exception) { return null; }   // no picture, or a format Windows can't read
        }
    }

    class BottomStrip : Strip
    {
        readonly DateTime _started;
        readonly TextBlock _time = new TextBlock { FontSize = 12 };
        readonly TextBlock _clock = new TextBlock { FontSize = 18, FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center };
        public readonly TextBlock Warning = new TextBlock
        {
            Text = "Picture cut off? Set the game to Windowed in its display settings.", FontSize = 12, TextWrapping = TextWrapping.Wrap,
            Width = 220, Margin = new Thickness(12, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center, Visibility = Visibility.Collapsed,
            Foreground = Paint.LightBorder ? Paint.Solid(0xFF, 0x9A, 0x45, 0x00) : Paint.Solid(0xFF, 0xFF, 0xB8, 0x6B),
        };
        public readonly InputDisplay Inputs;
        readonly Brush _accent;
        readonly StackPanel _stats = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        readonly Dictionary<string, Tuple<FrameworkElement, TextBlock, Border>> _chips = new Dictionary<string, Tuple<FrameworkElement, TextBlock, Border>>();

        public BottomStrip(Options o, DateTime started, Action leave) : base(o, o.Fade)
        {
            _time.Foreground = Muted;
            _started = started;
            _accent = Paint.Solid(0xFF, o.Accent.R, o.Accent.G, o.Accent.B);
            var left = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Width = 260 };
            left.Children.Add(new TextBlock { Text = o.Name, FontWeight = FontWeights.SemiBold, FontSize = 15, TextTrimming = TextTrimming.CharacterEllipsis });
            left.Children.Add(_time);

            var x = new TextBlock { Text = "✕", FontSize = 12, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
            var close = new Border
            {
                Width = 26, Height = 26, CornerRadius = new CornerRadius(13), Margin = new Thickness(12, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center,
                Background = Paint.Ink(0x26), Cursor = Cursors.Hand, ToolTip = "Leave frame mode (the game goes back to how it was)", Child = x,
            };
            System.Windows.Automation.AutomationProperties.SetName(close, "Leave frame mode");
            close.MouseEnter += (s, e) => close.Background = Paint.Ink(0x50);
            close.MouseLeave += (s, e) => close.Background = Paint.Ink(0x26);
            close.MouseLeftButtonUp += (s, e) => leave();

            var dock = new DockPanel { Margin = new Thickness(16, 0, 10, 0) };
            Add(dock, left, Dock.Left);
            Add(dock, Warning, Dock.Left);
            Add(dock, close, Dock.Right);
            Add(dock, _clock, Dock.Right);
            if (o.Inputs)
            {
                Inputs = new InputDisplay(_accent, null);
                Add(dock, new Viewbox { Child = Inputs, Margin = new Thickness(0, 4, 16, 4), VerticalAlignment = VerticalAlignment.Center, MaxHeight = 64 }, Dock.Right);
                Loaded += (s, e) => Inputs.Start(this);
                Closed += (s, e) => Inputs.Stop();
            }
            foreach (string key in new[] { "CPU", "GPU", "GPU temp", "VRAM", "Memory", "Network" }) _stats.Children.Add(Chip(key));
            dock.Children.Add(_stats);

            var grid = new Grid();
            grid.Children.Add(Glow(o));
            grid.Children.Add(dock);
            Content = grid;
            Update(null);
        }

        static void Add(DockPanel dock, UIElement child, Dock side) { DockPanel.SetDock(child, side); dock.Children.Add(child); }

        FrameworkElement Chip(string label)
        {
            var value = new TextBlock { Text = "–", FontSize = 17, FontWeight = FontWeights.SemiBold };
            var bar = new Border { Height = 3, CornerRadius = new CornerRadius(1.5), HorizontalAlignment = HorizontalAlignment.Left, Width = 0, Background = _accent };
            var track = new Grid { Margin = new Thickness(0, 3, 0, 0) };
            track.Children.Add(new Border { Height = 3, CornerRadius = new CornerRadius(1.5), Background = Paint.Ink(0x26) });
            track.Children.Add(bar);
            var chip = new StackPanel { Width = 110, Margin = new Thickness(14, 0, 14, 0) };
            chip.Children.Add(new TextBlock { Text = label, FontSize = 11, Foreground = Muted });
            chip.Children.Add(value);
            chip.Children.Add(track);
            _chips[label] = Tuple.Create((FrameworkElement)chip, value, bar);
            return chip;
        }

        public void Warn(bool cropped) { Warning.Visibility = cropped ? Visibility.Visible : Visibility.Collapsed; }

        public override void SetShown(bool show)
        {
            base.SetShown(show);
            if (Inputs != null) Inputs.Pause(!show);
        }

        public void Update(Sample s)
        {
            TimeSpan played = DateTime.Now - _started;
            _time.Text = "Playing for " + (played.TotalHours >= 1 ? (int)played.TotalHours + " h " + played.Minutes + " min" : played.Minutes + " min");
            _clock.Text = DateTime.Now.ToString("t");
            if (s == null) return;
            Set("CPU", string.Format("{0:0}%", s.Cpu * 100), s.Cpu);
            Set("Memory", string.Format("{0:0.0} GB", s.MemoryUsedGb), s.Memory);
            Set("Network", string.Format("{0:0.0} Mb/s", s.DownMbps), s.DownMbps / 1000);
            foreach (string key in new[] { "GPU", "GPU temp", "VRAM" }) _chips[key].Item1.Visibility = s.HasGpu ? Visibility.Visible : Visibility.Collapsed;
            if (!s.HasGpu) return;
            Set("GPU", string.Format("{0:0}%", s.Gpu * 100), s.Gpu);
            Set("GPU temp", string.Format("{0}°C", s.GpuTemp), s.GpuTemp / 100.0);
            Set("VRAM", string.Format("{0:0.0} GB", s.VramUsedGb), s.Vram);
        }

        void Set(string key, string text, double part)
        {
            _chips[key].Item2.Text = text;
            _chips[key].Item3.Width = 110 * Math.Max(0, Math.Min(1, part));
        }
    }

    static class Paint
    {
        public static Brush Solid(byte a, byte r, byte g, byte b) { var x = new SolidColorBrush(Color.FromArgb(a, r, g, b)); x.Freeze(); return x; }

        /// <summary>What's written on the border: white, or black on a light one.</summary>
        public static Brush Ink(byte a) { byte c = LightBorder ? (byte)0 : (byte)255; return Solid(a, c, c, c); }
        public static Pen Line(byte a, double width) { var p = new Pen(Ink(a), width); p.Freeze(); return p; }
        public static bool LightBorder { get; private set; }
        public static void UseInkFor(Color border) { LightBorder = (0.299 * border.R + 0.587 * border.G + 0.114 * border.B) > 150; }
    }

    // ---------------- Over the game ----------------

    /// <summary>A see-through window the mouse can't touch, as big as what's in it.</summary>
    abstract class Overlay : Strip
    {
        public string Look;
        Int32Rect _at;
        bool _shown = true;

        protected Overlay(Options o) : base(o, true) { IsHitTestVisible = false; Foreground = Brushes.White; }

        protected override int ExtraStyle { get { return Win32.WS_EX_TRANSPARENT; } }
        protected double Scale { get { return PresentationSource.FromVisual(this).CompositionTarget.TransformToDevice.M11; } }

        protected virtual Size Pixels()
        {
            var c = (FrameworkElement)Content;
            c.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
            return new Size(Math.Ceiling(c.DesiredSize.Width * Scale), Math.Ceiling(c.DesiredSize.Height * Scale));
        }

        protected Int32Rect At(double x, double y, Size s) { return new Int32Rect((int)x, (int)y, (int)s.Width, (int)s.Height); }

        public void MoveTo(Int32Rect r)
        {
            if (r.Equals(_at) || r.Width < 1 || r.Height < 1) return;
            _at = r;
            Win32.SetWindowPos(new WindowInteropHelper(this).Handle, new IntPtr(-1), r.X, r.Y, r.Width, r.Height, Win32.SWP_NOACTIVATE);
        }

        public override void SetShown(bool show)
        {
            if (_shown == show) return;
            _shown = show;
            base.SetShown(show);
            // A game that keeps itself on top may have gone above it meanwhile.
            if (show) Win32.SetWindowPos(new WindowInteropHelper(this).Handle, new IntPtr(-1), 0, 0, 0, 0, Win32.SWP_NOMOVE | Win32.SWP_NOSIZE | Win32.SWP_NOACTIVATE);
        }
    }

    /// <summary>PC figures in a corner of the game: a list, or one line.</summary>
    class MonitorPanel : Overlay
    {
        static readonly Dictionary<string, string> Names = new Dictionary<string, string>
        {
            { "cpu", "CPU" }, { "gpu", "GPU" }, { "temp", "GPU temp" }, { "vram", "VRAM" }, { "memory", "Memory" }, { "network", "Network" }, { "clock", "Time" },
        };
        readonly Dictionary<string, Tuple<FrameworkElement, TextBlock>> _rows = new Dictionary<string, Tuple<FrameworkElement, TextBlock>>();

        public MonitorPanel(Options o) : base(o)
        {
            bool line = o.MonitorLayout == "line";
            var rows = new StackPanel { Orientation = line ? Orientation.Horizontal : Orientation.Vertical };
            foreach (string item in o.MonitorItems)
            {
                if (!Names.ContainsKey(item) || _rows.ContainsKey(item)) continue;
                var value = new TextBlock { Text = "–", FontSize = 13, FontWeight = FontWeights.SemiBold, TextAlignment = TextAlignment.Right, MinWidth = line ? 0 : 74 };
                var row = new DockPanel { Margin = line ? new Thickness(7, 0, 7, 0) : new Thickness(0, 1, 0, 1) };
                var label = new TextBlock { Text = Names[item], FontSize = 12, Foreground = Paint.Solid(0xB8, 255, 255, 255), Margin = new Thickness(0, 0, line ? 6 : 14, 0), VerticalAlignment = VerticalAlignment.Center };
                DockPanel.SetDock(label, Dock.Left);
                row.Children.Add(label);
                row.Children.Add(value);
                rows.Children.Add(row);
                _rows[item] = Tuple.Create((FrameworkElement)row, value);
            }
            Content = new Border
            {
                Background = Paint.Solid((byte)(255 * o.MonitorBack), 8, 10, 16), CornerRadius = new CornerRadius(7), Child = rows,
                Padding = line ? new Thickness(5, 5, 5, 6) : new Thickness(11, 7, 11, 8), LayoutTransform = new ScaleTransform(o.MonitorSize, o.MonitorSize),
                HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top,
            };
        }

        public void Update(Sample s)
        {
            Set("clock", DateTime.Now.ToString("t"));
            if (s == null) return;
            Set("cpu", string.Format("{0:0}%", s.Cpu * 100));
            Set("memory", string.Format("{0:0.0} GB", s.MemoryUsedGb));
            Set("network", string.Format("{0:0.0} Mb/s", s.DownMbps));
            foreach (string key in new[] { "gpu", "temp", "vram" }) if (_rows.ContainsKey(key)) _rows[key].Item1.Visibility = s.HasGpu ? Visibility.Visible : Visibility.Collapsed;
            Set("gpu", string.Format("{0:0}%", s.Gpu * 100));
            Set("temp", string.Format("{0}°C", s.GpuTemp));
            Set("vram", string.Format("{0:0.0} GB", s.VramUsedGb));
        }

        void Set(string item, string text) { if (_rows.ContainsKey(item)) _rows[item].Item2.Text = text; }

        public Int32Rect InCorner(Int32Rect game, string corner)
        {
            Size s = Pixels();
            double gap = 12 * Scale;
            return At(corner.EndsWith("r") ? game.X + game.Width - s.Width - gap : game.X + gap, corner.StartsWith("b") ? game.Y + game.Height - s.Height - gap : game.Y + gap, s);
        }
    }

    /// <summary>Drawn in the screen's own pixels, so thin lines stay sharp. renderer.js draws the same for the preview.</summary>
    class CrosshairWindow : Overlay
    {
        readonly int _reach, _size;

        public CrosshairWindow(Options o) : base(o)
        {
            _reach = o.CrossGap + o.CrossSize + o.CrossThick + 2;
            _size = 2 * _reach + (o.CrossThick & 1);   // an odd line sits on the middle pixel, an even one on both sides of the middle
            Content = new Drawing(o, _reach);
        }

        protected override Size Pixels() { return new Size(_size, _size); }

        public Int32Rect InMiddle(Int32Rect game) { return At(game.X + game.Width / 2 - _reach, game.Y + game.Height / 2 - _reach, Pixels()); }

        class Drawing : FrameworkElement
        {
            readonly Options _o;
            readonly int _reach;
            readonly Brush _color;

            public Drawing(Options o, int reach)
            {
                _o = o; _reach = reach;
                _color = Paint.Solid(255, o.CrossColor.R, o.CrossColor.G, o.CrossColor.B);
                Opacity = o.CrossOpacity;
                if (!o.CrossStyle.StartsWith("circle") && o.CrossStyle != "dot") RenderOptions.SetEdgeMode(this, EdgeMode.Aliased);
            }

            protected override void OnRender(DrawingContext dc)
            {
                double scale = PresentationSource.FromVisual(this).CompositionTarget.TransformToDevice.M11;
                dc.PushTransform(new ScaleTransform(1 / scale, 1 / scale));
                int t = _o.CrossThick, gap = _o.CrossGap, size = _o.CrossSize, line = _reach - t / 2, near = _reach - gap - size, far = _reach + (t & 1) + gap;
                double middle = _reach + (t & 1) / 2.0;
                var bars = new List<Rect>();
                if (_o.CrossStyle.StartsWith("cross") || _o.CrossStyle == "tee")
                {
                    if (_o.CrossStyle != "tee") bars.Add(new Rect(line, near, t, size));
                    bars.Add(new Rect(line, far, t, size));
                    bars.Add(new Rect(near, line, size, t));
                    bars.Add(new Rect(far, line, size, t));
                }
                if (_o.CrossStyle.EndsWith("-dot")) bars.Add(new Rect(line, line, t, t));
                if (_o.CrossOutline) foreach (Rect b in bars) dc.DrawRectangle(Brushes.Black, null, new Rect(b.X - 1, b.Y - 1, b.Width + 2, b.Height + 2));
                foreach (Rect b in bars) dc.DrawRectangle(_color, null, b);

                var center = new Point(middle, middle);
                if (_o.CrossStyle == "dot")
                {
                    if (_o.CrossOutline) dc.DrawEllipse(Brushes.Black, null, center, size / 2.0 + 1, size / 2.0 + 1);
                    dc.DrawEllipse(_color, null, center, size / 2.0, size / 2.0);
                }
                if (_o.CrossStyle.StartsWith("circle"))
                {
                    double r = gap + size / 2.0;
                    if (_o.CrossOutline) dc.DrawEllipse(null, new Pen(Brushes.Black, t + 2), center, r, r);
                    dc.DrawEllipse(null, new Pen(_color, t), center, r, r);
                }
                dc.Pop();
            }
        }
    }

    class Person
    {
        public string Flags, Picture, Name;

        public static List<Person> Read(string line)
        {
            return line.Split(new[] { '\t' }, StringSplitOptions.RemoveEmptyEntries).Select(p => p.Split(new[] { '|' }, 4)).Where(p => p.Length == 4)
                .Select(p => new Person { Flags = p[1], Picture = p[2], Name = p[3] }).ToList();
        }
    }

    /// <summary>The people in your Discord voice channel, lit up while they talk.</summary>
    class VoicePanel : Overlay
    {
        static readonly Brush Talking = Paint.Solid(255, 0x3B, 0xD6, 0x71), Muted = Paint.Solid(255, 0xE0, 0x48, 0x4E), Pill = Paint.Solid(0x90, 8, 10, 16);
        static readonly Dictionary<string, ImageSource> Pictures = new Dictionary<string, ImageSource>();
        readonly StackPanel _list = new StackPanel { HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top };
        readonly bool _names, _right;
        readonly int _room;

        /// <param name="room">the width of the side strip it goes in, in pixels, or 0 over the game</param>
        public VoicePanel(Options o, int room) : base(o)
        {
            _room = room;
            _names = o.VoiceNames && room == 0;
            _right = o.VoiceSide == "right";
            Content = _list;
        }

        public void Update(List<Person> people)
        {
            double size = 36;
            if (_room > 0) size = Math.Min(40, _room / Win32.SystemScale() - 10);
            _list.Children.Clear();
            foreach (Person p in people.Take(12))
            {
                bool talking = p.Flags.Contains("s"), quiet = p.Flags.Contains("m") || p.Flags.Contains("d");
                var circle = new System.Windows.Shapes.Ellipse
                {
                    Width = size, Height = size, StrokeThickness = 3, Stroke = talking ? Talking : Brushes.Transparent,
                    Fill = Picture(p.Picture), Opacity = talking ? 1 : quiet ? 0.45 : 0.75,
                };
                var face = new Grid { Width = size, Height = size };
                face.Children.Add(circle);
                if (quiet) face.Children.Add(new System.Windows.Shapes.Ellipse { Width = 11, Height = 11, Fill = Muted, Stroke = Brushes.Black, StrokeThickness = 1.5, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Bottom });
                var row = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(3), HorizontalAlignment = _right ? HorizontalAlignment.Right : HorizontalAlignment.Left };
                row.Children.Add(face);
                if (_names)
                {
                    var name = new Border
                    {
                        Background = Pill, CornerRadius = new CornerRadius(5), Padding = new Thickness(7, 2, 7, 3), Margin = new Thickness(6, 0, 6, 0), VerticalAlignment = VerticalAlignment.Center,
                        Opacity = talking ? 1 : 0.75, Child = new TextBlock { Text = p.Name, FontSize = 13, MaxWidth = 160, TextTrimming = TextTrimming.CharacterEllipsis },
                    };
                    row.Children.Insert(_right ? 0 : 1, name);
                }
                _list.Children.Add(row);
            }
        }

        static Brush Picture(string file)
        {
            ImageSource image;
            if (!Pictures.TryGetValue(file, out image)) { image = SideStrip.Load(file, 96); if (image != null) Pictures[file] = image; }
            return image == null ? Paint.Solid(255, 0x58, 0x65, 0xF2) : new ImageBrush(image) { Stretch = Stretch.UniformToFill };
        }

        public Int32Rect AtSide(Int32Rect game, string side)
        {
            Size s = Pixels();
            double gap = 8 * Scale;
            return At(side == "right" ? game.X + game.Width - s.Width - gap : game.X + gap, game.Y + (game.Height - s.Height) / 2, s);
        }

        public Int32Rect InMiddleOf(Int32Rect strip)
        {
            Size s = Pixels();
            return At(strip.X + (strip.Width - s.Width) / 2, strip.Y + (strip.Height - s.Height) / 2, s);
        }
    }

    // ---------------- PC figures ----------------

    class Sample
    {
        public double Cpu, Memory, MemoryUsedGb, DownMbps, Gpu, Vram, VramUsedGb;
        public int GpuTemp;
        public bool HasGpu;
    }

    /// <summary>CPU, memory and network from Windows, the graphics card from NVIDIA's driver (left out on other cards).</summary>
    class SystemStats
    {
        long _idle, _total, _bytes;
        DateTime _at;
        IntPtr _gpu;
        bool _hasGpu;

        public SystemStats()
        {
            try { _hasGpu = nvmlInit_v2() == 0 && nvmlDeviceGetHandleByIndex_v2(0, out _gpu) == 0; }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
            Read();
        }

        public Sample Read()
        {
            var s = new Sample();
            long idle, kernel, user;
            if (GetSystemTimes(out idle, out kernel, out user))
            {
                long total = kernel + user;   // kernel time includes idle time
                if (total > _total) s.Cpu = 1 - (idle - _idle) / (double)(total - _total);
                _idle = idle; _total = total;
            }
            var m = new MemoryStatus { Length = (uint)Marshal.SizeOf(typeof(MemoryStatus)) };
            if (GlobalMemoryStatusEx(ref m) && m.Total > 0)
            {
                s.MemoryUsedGb = (m.Total - m.Free) / 1073741824.0;
                s.Memory = (m.Total - m.Free) / (double)m.Total;
            }
            long bytes = 0;
            try
            {
                foreach (var n in NetworkInterface.GetAllNetworkInterfaces())
                    if (n.OperationalStatus == OperationalStatus.Up && (n.NetworkInterfaceType == NetworkInterfaceType.Ethernet || n.NetworkInterfaceType == NetworkInterfaceType.Wireless80211) && n.GetIPProperties().GatewayAddresses.Count > 0)
                        bytes += n.GetIPStatistics().BytesReceived;
            }
            catch (NetworkInformationException) { }
            double seconds = (DateTime.UtcNow - _at).TotalSeconds;
            if (_bytes > 0 && bytes >= _bytes && seconds > 0) s.DownMbps = (bytes - _bytes) * 8 / 1e6 / seconds;
            _bytes = bytes; _at = DateTime.UtcNow;

            Utilization u; GpuMemory v; uint t;
            if (_hasGpu && nvmlDeviceGetUtilizationRates(_gpu, out u) == 0 && nvmlDeviceGetMemoryInfo(_gpu, out v) == 0 && nvmlDeviceGetTemperature(_gpu, 0, out t) == 0)
            {
                s.HasGpu = true;
                s.Gpu = u.Gpu / 100.0; s.GpuTemp = (int)t;
                s.VramUsedGb = v.Used / 1073741824.0; s.Vram = v.Total > 0 ? v.Used / (double)v.Total : 0;
            }
            return s;
        }

        [StructLayout(LayoutKind.Sequential)] struct MemoryStatus { public uint Length, Load; public ulong Total, Free, PageTotal, PageFree, VirtualTotal, VirtualFree, Extended; }
        [StructLayout(LayoutKind.Sequential)] struct Utilization { public uint Gpu, Memory; }
        [StructLayout(LayoutKind.Sequential)] struct GpuMemory { public ulong Total, Free, Used; }
        [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
        [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx(ref MemoryStatus m);
        [DllImport("nvml.dll")] static extern int nvmlInit_v2();
        [DllImport("nvml.dll")] static extern int nvmlDeviceGetHandleByIndex_v2(uint index, out IntPtr device);
        [DllImport("nvml.dll")] static extern int nvmlDeviceGetUtilizationRates(IntPtr device, out Utilization u);
        [DllImport("nvml.dll")] static extern int nvmlDeviceGetMemoryInfo(IntPtr device, out GpuMemory m);
        [DllImport("nvml.dll")] static extern int nvmlDeviceGetTemperature(IntPtr device, int sensor, out uint celsius);
    }

    // ---------------- Your inputs ----------------

    [Flags]
    enum PadButtons
    {
        None = 0, Up = 1, Down = 2, Left = 4, Right = 8, South = 16, East = 32, West = 64, North = 128,
        L1 = 256, R1 = 512, L3 = 1024, R3 = 2048, Back = 4096, Start = 8192, Home = 16384,
    }

    /// <summary>What's held on a controller. Sticks go from -1 to 1 (down and right are positive), triggers from 0 to 1.</summary>
    struct PadState
    {
        public PadButtons Buttons;
        public double LX, LY, RX, RY, LT, RT;
        public bool InUse { get { return Buttons != 0 || LT > 0.1 || RT > 0.1 || new[] { LX, LY, RX, RY }.Any(v => Math.Abs(v) > 0.3); } }

        public static PadState FromXInput(InputDisplay.XGamepad g)
        {
            var p = new PadState { LX = Stick(g.LX), LY = -Stick(g.LY), RX = Stick(g.RX), RY = -Stick(g.RY), LT = g.LT / 255.0, RT = g.RT / 255.0 };
            var map = new Dictionary<int, PadButtons>
            {
                { 0x1, PadButtons.Up }, { 0x2, PadButtons.Down }, { 0x4, PadButtons.Left }, { 0x8, PadButtons.Right }, { 0x10, PadButtons.Start }, { 0x20, PadButtons.Back },
                { 0x40, PadButtons.L3 }, { 0x80, PadButtons.R3 }, { 0x100, PadButtons.L1 }, { 0x200, PadButtons.R1 },
                { 0x1000, PadButtons.South }, { 0x2000, PadButtons.East }, { 0x4000, PadButtons.West }, { 0x8000, PadButtons.North },
            };
            foreach (var m in map) if ((g.Buttons & m.Key) != 0) p.Buttons |= m.Value;
            return p;
        }

        static double Stick(short v) { return Math.Max(-1, v / 32767.0); }
        static double Stick(byte v) { return Math.Max(-1, (v - 128) / 127.0); }

        /// <summary>A DualShock 4 or DualSense report (USB or Bluetooth) at r[o], or null if it isn't one.</summary>
        public static PadState? FromPlayStation(int product, byte[] r, int o, int length)
        {
            bool dualSense = product == 0x0CE6 || product == 0x0DF2;
            if (!dualSense && product != 0x05C4 && product != 0x09CC && product != 0x0BA0) return null;
            if (length < 10) return null;
            int sticks, buttons, triggers;
            if (dualSense && r[o] == 0x31) { sticks = 2; buttons = 9; triggers = 6; }                       // DualSense, Bluetooth
            else if (dualSense && r[o] == 0x01 && length >= 32) { sticks = 1; buttons = 8; triggers = 5; }  // DualSense, USB
            else if (r[o] == 0x01) { sticks = 1; buttons = 5; triggers = 8; }                               // DualShock 4 (USB), or either one's short Bluetooth report
            else if (!dualSense && r[o] >= 0x11 && r[o] <= 0x19) { sticks = 3; buttons = 7; triggers = 10; } // DualShock 4, Bluetooth
            else return null;
            if (length < Math.Max(buttons + 3, triggers + 2)) return null;

            byte a = r[o + buttons], c = r[o + buttons + 1];
            var p = new PadState { LX = Stick(r[o + sticks]), LY = Stick(r[o + sticks + 1]), RX = Stick(r[o + sticks + 2]), RY = Stick(r[o + sticks + 3]), LT = r[o + triggers] / 255.0, RT = r[o + triggers + 1] / 255.0 };
            int d = a & 15;   // the D-pad: 0 is up, then clockwise in eighths; 8 is let go
            if (d == 7 || d <= 1) p.Buttons |= PadButtons.Up;
            if (d >= 1 && d <= 3) p.Buttons |= PadButtons.Right;
            if (d >= 3 && d <= 5) p.Buttons |= PadButtons.Down;
            if (d >= 5 && d <= 7) p.Buttons |= PadButtons.Left;
            var face = new[] { PadButtons.West, PadButtons.South, PadButtons.East, PadButtons.North };
            for (int i = 0; i < 4; i++) if ((a & (16 << i)) != 0) p.Buttons |= face[i];
            var rest = new[] { PadButtons.L1, PadButtons.R1, PadButtons.None, PadButtons.None, PadButtons.Back, PadButtons.Start, PadButtons.L3, PadButtons.R3 };
            for (int i = 0; i < 8; i++) if ((c & (1 << i)) != 0) p.Buttons |= rest[i];
            if ((r[o + buttons + 2] & 1) != 0) p.Buttons |= PadButtons.Home;
            return p;
        }
    }

    /// <summary>
    /// A small keyboard and mouse, or a controller, that lights up with what you press: whichever you used last.
    /// It looks at the state of the keys it draws and nothing else, only while it's on screen, and keeps nothing.
    /// PlayStation controllers are read directly (raw input), Xbox ones through XInput.
    /// </summary>
    class InputDisplay : FrameworkElement
    {
        class Key { public int Code; public string Label; public double X, Y, W; }

        const double KeyH = 15, Gap = 2, FullW = 190, FullH = 49;
        const int MouseLeft = 1, MouseRight = 2, MouseMiddle = 4;
        static readonly List<Key> Keys = BuildKeys();
        static readonly int[] Codes = Keys.Select(k => k.Code).Concat(new[] { MouseLeft, MouseRight, MouseMiddle }).ToArray();
        static readonly Brush Dark = Paint.Solid(0xFF, 8, 10, 16);
        readonly Brush Off = Paint.Ink(0x1E), Dim = Paint.Ink(0xA0);
        readonly Pen Edge = Paint.Line(0x50, 1);
        static readonly Typeface Face = new Typeface(new FontFamily("Segoe UI Variable Text, Segoe UI"), FontStyles.Normal, FontWeights.SemiBold, FontStretches.Normal);

        readonly DispatcherTimer _timer = new DispatcherTimer(DispatcherPriority.Render) { Interval = TimeSpan.FromMilliseconds(16) };
        readonly Func<int, bool> _down;
        readonly Brush _on;
        readonly bool[] _slots = new bool[4];
        readonly Dictionary<IntPtr, int> _devices = new Dictionary<IntPtr, int>();
        DateTime _slotsAt = DateTime.MinValue;
        HwndSource _source;
        byte[] _buffer = new byte[256];
        bool _playStation;
        PadState _pad;
        public PadState RawPad;
        public DateTime RawAt = DateTime.MinValue;
        public readonly HashSet<int> Held = new HashSet<int>();
        public bool ShowsPad;

        public InputDisplay(Brush on, Func<int, bool> down)
        {
            _on = on;
            _down = down ?? (code => (GetAsyncKeyState(code) & 0x8000) != 0);
            Width = FullW; Height = FullH;
            IsHitTestVisible = false;
            _timer.Tick += (s, e) => Poll();
        }

        /// <summary>Starts reading. The window gets the controller's reports while the game has the focus.</summary>
        public void Start(Window window)
        {
            _source = HwndSource.FromHwnd(new WindowInteropHelper(window).Handle);
            _source.AddHook(Hook);
            Register(0x100, _source.Handle);   // RIDEV_INPUTSINK
            _timer.Start();
        }

        public void Pause(bool pause) { if (pause) _timer.Stop(); else _timer.Start(); }

        public void Stop()
        {
            _timer.Stop();
            if (_source == null) return;
            _source.RemoveHook(Hook);
            _source = null;
            Register(1, IntPtr.Zero);          // RIDEV_REMOVE
        }

        public void Poll()
        {
            bool changed = false, pressed = false;
            foreach (int code in Codes)
            {
                bool on = _down(code);
                if (on == Held.Contains(code)) continue;
                changed = true;
                if (on) { Held.Add(code); pressed = true; } else Held.Remove(code);
            }
            // A PlayStation controller may also show up as an Xbox one (DS4Windows): its own reports win.
            bool raw = (DateTime.UtcNow - RawAt).TotalSeconds < 2;
            PadState pad = raw ? RawPad : ReadXInput();
            bool inUse = pad.InUse, show = inUse || (ShowsPad && !pressed);
            if (inUse && raw != _playStation) { _playStation = raw; changed = true; }
            if (show != ShowsPad) { ShowsPad = show; changed = true; }
            if (!pad.Equals(_pad)) { _pad = pad; changed |= ShowsPad; }
            if (changed) InvalidateVisual();
        }

        PadState ReadXInput()
        {
            // Asking about an empty slot is slow, so those are only looked at every two seconds.
            bool look = (DateTime.UtcNow - _slotsAt).TotalSeconds >= 2;
            if (look) _slotsAt = DateTime.UtcNow;
            var idle = new PadState();
            for (int i = 0; i < 4; i++)
            {
                if (!_slots[i] && !look) continue;
                XState s;
                _slots[i] = XInputGetState(i, out s) == 0;
                if (!_slots[i]) continue;
                PadState p = PadState.FromXInput(s.Pad);
                if (p.InUse) return p;
                idle = p;
            }
            return idle;
        }

        IntPtr Hook(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (msg != 0x00FF) return IntPtr.Zero;   // WM_INPUT
            int header = 8 + 2 * IntPtr.Size;
            uint size = 0;
            GetRawInputData(lParam, 0x10000003, null, ref size, (uint)header);
            if (size == 0 || size > 65536) return IntPtr.Zero;
            if (_buffer.Length < size) _buffer = new byte[size];
            if (GetRawInputData(lParam, 0x10000003, _buffer, ref size, (uint)header) != size || BitConverter.ToInt32(_buffer, 0) != 2) return IntPtr.Zero;
            var device = IntPtr.Size == 8 ? new IntPtr(BitConverter.ToInt64(_buffer, 8)) : new IntPtr(BitConverter.ToInt32(_buffer, 8));
            int product;
            if (!_devices.TryGetValue(device, out product)) _devices[device] = product = SonyProduct(device);
            if (product == 0) return IntPtr.Zero;
            int length = BitConverter.ToInt32(_buffer, header), count = BitConverter.ToInt32(_buffer, header + 4);
            int last = header + 8 + length * (count - 1);   // the newest report
            if (length <= 0 || count <= 0 || last + length > size) return IntPtr.Zero;
            PadState? p = PadState.FromPlayStation(product, _buffer, last, length);
            if (p != null) { RawPad = p.Value; RawAt = DateTime.UtcNow; }
            return IntPtr.Zero;
        }

        static int SonyProduct(IntPtr device)
        {
            var info = new int[8];
            info[0] = 32;
            uint size = 32;
            if (GetRawInputDeviceInfo(device, 0x2000000B, info, ref size) <= 0 || info[1] != 2) return 0;
            return info[2] == 0x054C ? info[3] : 0;
        }

        static void Register(uint flags, IntPtr hwnd)
        {
            var d = new[] { new RawDevice { Page = 1, Usage = 5, Flags = flags, Target = hwnd }, new RawDevice { Page = 1, Usage = 4, Flags = flags, Target = hwnd } };
            RegisterRawInputDevices(d, (uint)d.Length, (uint)Marshal.SizeOf(typeof(RawDevice)));
        }

        // ---- Drawing ----

        static List<Key> BuildKeys()
        {
            var keys = new List<Key>();
            Action<int, object[]> row = (r, items) =>
            {
                double x = 0;
                for (int i = 0; i < items.Length; i += 3)
                {
                    double w = Convert.ToDouble(items[i + 2]);
                    keys.Add(new Key { Code = Convert.ToInt32(items[i]), Label = (string)items[i + 1], X = x, Y = r * (KeyH + Gap), W = w });
                    x += w + Gap;
                }
            };
            row(0, new object[] { 0x09, "Tab", 23, 'Q', "Q", 15, 'W', "W", 15, 'E', "E", 15, 'R', "R", 15, 'T', "T", 15 });
            row(1, new object[] { 0x10, "Shift", 27, 'A', "A", 15, 'S', "S", 15, 'D', "D", 15, 'F', "F", 15, 'G', "G", 15 });
            row(2, new object[] { 0x11, "Ctrl", 23, 'Z', "Z", 15, 'X', "X", 15, 'C', "C", 15, 0x20, "Space", 36 });
            keys.Add(new Key { Code = 0x26, Label = "↑", X = 138, Y = KeyH + Gap, W = 13 });
            keys.Add(new Key { Code = 0x25, Label = "←", X = 123, Y = 2 * (KeyH + Gap), W = 13 });
            keys.Add(new Key { Code = 0x28, Label = "↓", X = 138, Y = 2 * (KeyH + Gap), W = 13 });
            keys.Add(new Key { Code = 0x27, Label = "→", X = 153, Y = 2 * (KeyH + Gap), W = 13 });
            return keys;
        }

        protected override void OnRender(DrawingContext dc)
        {
            dc.DrawRectangle(Brushes.Transparent, null, new Rect(0, 0, FullW, FullH));
            if (ShowsPad) DrawPad(dc); else DrawKeyboard(dc);
        }

        void DrawKeyboard(DrawingContext dc)
        {
            foreach (Key k in Keys)
            {
                bool on = Held.Contains(k.Code);
                dc.DrawRoundedRectangle(on ? _on : Off, null, new Rect(k.X, k.Y, k.W, KeyH), 3, 3);
                Label(dc, k.Label, k.X + k.W / 2, k.Y + KeyH / 2, k.Label.Length > 1 ? 7 : 8.5, on ? Dark : Dim);
            }
            const double x = 168, w = 22;
            dc.DrawRoundedRectangle(null, Edge, new Rect(x + .5, 6.5, w - 1, 36), 10, 10);
            dc.PushClip(new RectangleGeometry(new Rect(x + 1.5, 7.5, w - 3, 34), 9, 9));
            dc.DrawRectangle(Held.Contains(MouseLeft) ? _on : Off, null, new Rect(x, 6, w / 2 - .5, 15));
            dc.DrawRectangle(Held.Contains(MouseRight) ? _on : Off, null, new Rect(x + w / 2 + .5, 6, w / 2, 15));
            dc.Pop();
            dc.DrawRoundedRectangle(Held.Contains(MouseMiddle) ? _on : Dim, null, new Rect(x + w / 2 - 1.5, 11, 3, 8), 1.5, 1.5);
        }

        Brush Lit(PadButtons b) { return (_pad.Buttons & b) != 0 ? _on : Off; }

        void DrawPad(DrawingContext dc)
        {
            dc.PushTransform(new TranslateTransform((FullW - 120) / 2, 0));
            Bar(dc, 14, 0, 5, Off, 1); Bar(dc, 82, 0, 5, Off, 1);          // the triggers fill up as they're pulled
            Bar(dc, 14, 0, 5, _on, _pad.LT); Bar(dc, 82, 0, 5, _on, _pad.RT);
            Bar(dc, 14, 6.5, 4, Lit(PadButtons.L1), 1); Bar(dc, 82, 6.5, 4, Lit(PadButtons.R1), 1);
            dc.DrawRoundedRectangle(null, Edge, new Rect(4.5, 12.5, 111, 36), 15, 15);
            Arm(dc, PadButtons.Up, 20.5, 16); Arm(dc, PadButtons.Down, 20.5, 28); Arm(dc, PadButtons.Left, 14.5, 22); Arm(dc, PadButtons.Right, 26.5, 22);
            Button(dc, PadButtons.North, "△", "Y", 97, 18.2); Button(dc, PadButtons.South, "✕", "A", 97, 31.8);
            Button(dc, PadButtons.West, "□", "X", 88.5, 25); Button(dc, PadButtons.East, "○", "B", 105.5, 25);
            Stick(dc, PadButtons.L3, 44, _pad.LX, _pad.LY); Stick(dc, PadButtons.R3, 76, _pad.RX, _pad.RY);
            dc.DrawEllipse(Lit(PadButtons.Back), null, new Point(47, 19), 2.4, 2.4);
            dc.DrawEllipse(Lit(PadButtons.Start), null, new Point(73, 19), 2.4, 2.4);
            dc.DrawEllipse(Lit(PadButtons.Home), null, new Point(60, 26), 3, 3);
            dc.Pop();
        }

        static void Bar(DrawingContext dc, double x, double y, double h, Brush brush, double part)
        {
            if (part > 0.02) dc.DrawRoundedRectangle(brush, null, new Rect(x, y, 24 * part, h), 2, 2);
        }

        void Arm(DrawingContext dc, PadButtons b, double x, double y) { dc.DrawRoundedRectangle(Lit(b), null, new Rect(x, y, 5.5, 5.5), 1.2, 1.2); }

        void Button(DrawingContext dc, PadButtons b, string playStation, string xbox, double x, double y)
        {
            dc.DrawEllipse(Lit(b), null, new Point(x, y), 4.6, 4.6);
            Label(dc, _playStation ? playStation : xbox, x, y, 6.3, (_pad.Buttons & b) != 0 ? Dark : Dim);
        }

        void Stick(DrawingContext dc, PadButtons press, double x, double dx, double dy)
        {
            bool pressed = (_pad.Buttons & press) != 0, moved = Math.Abs(dx) > 0.15 || Math.Abs(dy) > 0.15;
            double r = pressed ? 4.6 : 3.6;
            dc.DrawEllipse(null, Edge, new Point(x, 37), 7.5, 7.5);
            dc.DrawEllipse(pressed || moved ? _on : Dim, null, new Point(x + dx * 3.5, 37 + dy * 3.5), r, r);
        }

        static void Label(DrawingContext dc, string text, double x, double y, double size, Brush brush)
        {
            var t = new FormattedText(text, System.Globalization.CultureInfo.InvariantCulture, FlowDirection.LeftToRight, Face, size, brush);
            dc.DrawText(t, new Point(x - t.Width / 2, y - t.Height / 2));
        }

        [StructLayout(LayoutKind.Sequential)] struct RawDevice { public ushort Page, Usage; public uint Flags; public IntPtr Target; }
        [StructLayout(LayoutKind.Sequential)] public struct XGamepad { public ushort Buttons; public byte LT, RT; public short LX, LY, RX, RY; }
        [StructLayout(LayoutKind.Sequential)] struct XState { public uint Packet; public XGamepad Pad; }
        [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll")] static extern bool RegisterRawInputDevices(RawDevice[] devices, uint count, uint size);
        [DllImport("user32.dll")] static extern uint GetRawInputData(IntPtr input, uint command, byte[] data, ref uint size, uint headerSize);
        [DllImport("user32.dll")] static extern int GetRawInputDeviceInfo(IntPtr device, uint command, int[] data, ref uint size);
        [DllImport("xinput1_4.dll")] static extern int XInputGetState(int index, out XState state);
    }

    static class Win32
    {
        public const int GWL_STYLE = -16, GWL_EXSTYLE = -20;
        public const int WS_CAPTION = 0x00C00000, WS_THICKFRAME = 0x00040000, WS_SYSMENU = 0x00080000, WS_MINIMIZEBOX = 0x00020000, WS_MAXIMIZEBOX = 0x00010000;
        public const int WS_EX_NOACTIVATE = 0x08000000, WS_EX_TOOLWINDOW = 0x00000080, WS_EX_TOPMOST = 8, WS_EX_TRANSPARENT = 0x20;
        public const uint SWP_NOSIZE = 1, SWP_NOMOVE = 2, SWP_NOZORDER = 4, SWP_NOACTIVATE = 0x10, SWP_FRAMECHANGED = 0x20, GW_OWNER = 4;
        public const int SW_HIDE = 0, SW_SHOWNOACTIVATE = 4, SW_RESTORE = 9;

        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] struct MonitorInfo { public int Size; public RECT Monitor, Work; public uint Flags; }
        [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
        [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hWnd, ref POINT p);
        [DllImport("user32.dll")] static extern uint GetDpiForSystem();
        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        static MonitorInfo MonitorOf(IntPtr hwnd)
        {
            var m = new MonitorInfo { Size = Marshal.SizeOf(typeof(MonitorInfo)) };
            GetMonitorInfo(MonitorFromWindow(hwnd, 2), ref m);
            return m;
        }

        /// <summary>The part of a window a program draws in, in screen pixels.</summary>
        public static Int32Rect ClientOf(IntPtr hwnd)
        {
            RECT r;
            var p = new POINT();
            if (!GetClientRect(hwnd, out r) || !ClientToScreen(hwnd, ref p)) return new Int32Rect();
            return new Int32Rect(p.X, p.Y, r.Right, r.Bottom);
        }

        public static bool SameProgram(IntPtr a, IntPtr b)
        {
            uint pa, pb;
            GetWindowThreadProcessId(a, out pa);
            GetWindowThreadProcessId(b, out pb);
            return a == b || pa != 0 && pa == pb;
        }

        public static double SystemScale() { return GetDpiForSystem() / 96.0; }

        public static bool ReachesTaskbar(IntPtr hwnd, Int32Rect r)
        {
            RECT work = MonitorOf(hwnd).Work;
            return r.X < work.Left || r.Y < work.Top || r.X + r.Width > work.Right || r.Y + r.Height > work.Bottom;
        }

        public static Int32Rect ScreenOf(IntPtr hwnd)
        {
            MonitorInfo m = MonitorOf(hwnd);
            return new Int32Rect(m.Monitor.Left, m.Monitor.Top, m.Monitor.Right - m.Monitor.Left, m.Monitor.Bottom - m.Monitor.Top);
        }

        [StructLayout(LayoutKind.Sequential)] public struct ThumbnailProperties
        {
            public uint Flags; public RECT Destination, Source; public byte Opacity;
            [MarshalAs(UnmanagedType.Bool)] public bool Visible;
            [MarshalAs(UnmanagedType.Bool)] public bool ClientOnly;
        }
        [DllImport("dwmapi.dll")] public static extern int DwmRegisterThumbnail(IntPtr destination, IntPtr source, out IntPtr thumbnail);
        [DllImport("dwmapi.dll")] public static extern int DwmUpdateThumbnailProperties(IntPtr thumbnail, ref ThumbnailProperties p);
        [DllImport("dwmapi.dll")] public static extern int DwmUnregisterThumbnail(IntPtr thumbnail);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);
        [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
        [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);
        [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int index, int value);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
        [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder name, ref int size);
    }
}
