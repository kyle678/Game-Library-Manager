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
//   prepare <state> <name> <folder>   before a framed game starts: switch it to windowed if it's made
//                                     with something this knows (what to put back goes in <state>)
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
using System.Text.RegularExpressions;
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
        public double FadeBlur, FadeLength = 1, FadePower = 2.2;
        public Color Accent;
        public Color? Border;   // none: dark, with a little of the accent
        public string[] Programs = new string[0];

        public bool Frame, Monitor, Cross, CrossOutline, Voice, VoiceNames;
        public string MonitorCorner = "tl", MonitorLayout = "list", CrossStyle = "cross", VoiceSide = "left";
        public string[] MonitorItems = new string[0], StripItems = new string[0], StripControls = new string[0];
        public double MonitorSize = 1, MonitorBack = 0.5, CrossOpacity = 1;
        public int CrossSize = 8, CrossThick = 2, CrossGap = 4;
        public Color CrossColor = Colors.Lime, MonitorText = Colors.White;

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
            FadeBlur = Number("fadeBlur", 0, 100, 40) / 100.0;
            FadeLength = Number("fadeLength", 25, 300, 100) / 100.0;
            FadePower = 2.2 * Math.Pow(2, (Number("fadeSpeed", 1, 10, 5) - 5) / 2.0);
            Border = Fade ? Colors.Black : border.StartsWith("#") ? Program.ParseColor(border) : (Color?)null;
            Paint.UseInkFor(Border ?? Colors.Black, Text("text").StartsWith("#") ? Program.ParseColor(Text("text")) : (Color?)null);
            MonitorText = Text("monitorText").StartsWith("#") ? Program.ParseColor(Text("monitorText")) : Colors.White;
            Monitor = On("monitor");
            MonitorCorner = Text("monitorCorner");
            MonitorLayout = Text("monitorLayout");
            StripItems = Text("stripItems").Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
            StripControls = Text("stripControls").Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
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

        public string Text(string key) { string v; return _all.TryGetValue(key, out v) ? v : ""; }
        bool On(string key) { return Text(key) == "1"; }
        int Number(string key, int min, int max, int usual) { int v; return int.TryParse(Text(key), out v) ? Math.Max(min, Math.Min(max, v)) : usual; }
    }

    // ---------------- Switching a game to windowed ----------------

    /// <summary>
    /// A game in borderless fullscreen keeps drawing at the screen's size, so its picture would be cut off. Where a game keeps
    /// that choice depends on what it's made with, not on who starts it, so this works behind any launcher:
    ///   Unreal Engine     FullscreenMode in %LOCALAPPDATA%\(project)\Saved\Config\...\GameUserSettings.ini
    ///   Unity             "Screenmanager ..." in HKCU\Software\(company)\(product)
    ///   Insomniac's games "Fullscreen" in HKCU\SOFTWARE\Insomniac Games\(game)\Graphics
    /// It's switched to windowed for a framed game and put back after. The state file says what to put back, in case
    /// anything closes in between: the game's folder, then a line per value: kind, place, name, old value, value set.
    /// </summary>
    static class WindowMode
    {
        public static string Software = @"SOFTWARE";
        public static string LocalData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        const string Mark = "v2";
        static readonly string[] UnrealKeys = { "FullscreenMode", "LastConfirmedFullscreenMode" };

        public static void Prepare(string state, string name, string folder)
        {
            Restore(state);
            var changes = new List<string[]>();
            foreach (Action<List<string[]>> find in new Action<List<string[]>>[] { c => Insomniac(c, name, folder), c => Unity(c, folder), c => Unreal(c, folder) })
            {
                try { find(changes); }
                catch (Exception e) { if (!(e is IOException || e is UnauthorizedAccessException || e is System.Security.SecurityException)) throw; }
            }
            if (changes.Count == 0) return;
            File.WriteAllLines(state, new[] { Mark, folder }.Concat(changes.Select(c => string.Join("\t", c))));   // first, in case this is cut short
            foreach (string[] c in changes) Apply(c, c[3], c[4]);
        }

        static void Insomniac(List<string[]> changes, string name, string folder)
        {
            string root = Software + @"\Insomniac Games";
            using (var key = Registry.CurrentUser.OpenSubKey(root))
            {
                if (key == null) return;
                string last = Path.GetFileName(folder.TrimEnd('\\'));
                string sub = key.GetSubKeyNames().FirstOrDefault(k => Same(k, name) || Same(k, last));
                if (sub != null) Number(changes, root + "\\" + sub + "\\Graphics", "Fullscreen", 0);
            }
        }

        static void Unity(List<string[]> changes, string folder)
        {
            foreach (string data in Folders(folder, 2).Where(d => d.EndsWith("_Data", StringComparison.OrdinalIgnoreCase)))
            {
                string info = Path.Combine(data, "app.info");   // the company, then the game
                string[] who = File.Exists(info) ? File.ReadAllLines(info) : new string[0];
                if (who.Length < 2 || who[0].Trim() == "" || who[1].Trim() == "" || (who[0] + who[1]).Contains("\t")) continue;
                string path = Software + "\\" + who[0].Trim() + "\\" + who[1].Trim();
                Number(changes, path, "Screenmanager Fullscreen mode_h3630240806", 3);
                Number(changes, path, "Screenmanager Is Fullscreen mode_h3981298716", 0);   // before Unity 2018
            }
        }

        static void Number(List<string[]> changes, string path, string name, int windowed)
        {
            using (var key = Registry.CurrentUser.OpenSubKey(path))
            {
                object old = key == null ? null : key.GetValue(name);
                if (old is int && (int)old != windowed) changes.Add(new[] { "reg", path, name, old.ToString(), windowed.ToString() });
            }
        }

        static void Unreal(List<string[]> changes, string folder)
        {
            // The project's name is the folder its content is in, and usually its program's.
            var projects = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string dir in Folders(folder, 3))
            {
                if (Directory.Exists(Path.Combine(dir, @"Content\Paks"))) projects.Add(Path.GetFileName(dir));
                foreach (string exe in Directory.GetFiles(dir, "*-Win*-Shipping.exe")) projects.Add(Path.GetFileName(exe).Split('-')[0]);
            }
            projects.Remove("Engine");
            foreach (string project in projects)
            {
                string config = Path.Combine(LocalData, project, @"Saved\Config");
                if (!Directory.Exists(config)) continue;
                foreach (string platform in Directory.GetDirectories(config))
                {
                    string file = Path.Combine(platform, "GameUserSettings.ini");
                    if (!File.Exists(file)) continue;
                    foreach (string line in File.ReadAllLines(file))
                        foreach (string key in UnrealKeys)
                            if (line.StartsWith(key + "=") && line.Length == key.Length + 2 && "01".IndexOf(line[line.Length - 1]) >= 0 && !changes.Any(c => c[1] == file && c[2] == key))
                                changes.Add(new[] { "ini", file, key, line.Substring(line.Length - 1), "2" });
                }
            }
        }

        static IEnumerable<string> Folders(string folder, int depth)
        {
            yield return folder;
            if (depth == 0) yield break;
            string[] inside;
            try { inside = Directory.GetDirectories(folder); }
            catch (Exception e) { if (e is IOException || e is UnauthorizedAccessException) yield break; throw; }
            foreach (string sub in inside) foreach (string dir in Folders(sub, depth - 1)) yield return dir;
        }

        /// <summary>Changes a value, if it still is what's expected.</summary>
        static void Apply(string[] change, string from, string to)
        {
            try { Write(change, from, to); }
            catch (Exception e) { if (!(e is IOException || e is UnauthorizedAccessException || e is System.Security.SecurityException)) throw; }   // read-only, or in use
        }

        static void Write(string[] change, string from, string to)
        {
            if (change[0] == "reg")
            {
                using (var key = Registry.CurrentUser.OpenSubKey(change[1], true))
                {
                    object now = key == null ? null : key.GetValue(change[2]);
                    if (now is int && now.ToString() == from) key.SetValue(change[2], int.Parse(to), RegistryValueKind.DWord);
                }
                return;
            }
            if (!File.Exists(change[1])) return;
            string text;
            Encoding encoding;
            using (var reader = new StreamReader(change[1], new UTF8Encoding(false), true)) { text = reader.ReadToEnd(); encoding = reader.CurrentEncoding; }
            string changed = Regex.Replace(text, "(?m)^" + change[2] + "=" + from + "(?=\r?$)", change[2] + "=" + to);
            if (changed != text) File.WriteAllText(change[1], changed, encoding);
        }

        /// <summary>Waits until no program of the game is running: it saves its own settings as it closes.</summary>
        public static void RestoreWhenClosed(string state)
        {
            string folder;
            if (Read(state, out folder).Count == 0) return;
            // Not running for a while: between a launcher and its game, nothing may run for a moment.
            for (int quiet = 0; quiet < 3; Thread.Sleep(1000)) quiet = Family.IsRunning(folder) ? 0 : quiet + 1;
            Restore(state);
        }

        static List<string[]> Read(string state, out string folder)
        {
            folder = null;
            var changes = new List<string[]>();
            string[] s = File.Exists(state) ? File.ReadAllLines(state) : new string[0];
            if (s.Length >= 3 && s[0] == Mark)
            {
                folder = s[1];
                changes.AddRange(s.Skip(2).Select(line => line.Split('\t')));
            }
            else if (s.Length >= 3)   // written by 1.6.91 or before
            {
                folder = s[2];
                changes.Add(new[] { "reg", s[0], "Fullscreen", s[1], "0" });
            }
            changes.RemoveAll(c => !Known(c));
            return changes;
        }

        /// <summary>Only the values above are ever written, whatever is in the state file.</summary>
        static bool Known(string[] c)
        {
            int number;
            if (c.Length != 5 || !int.TryParse(c[3], out number) || !int.TryParse(c[4], out number)) return false;
            if (c[0] == "ini") return c[1].StartsWith(LocalData + "\\", StringComparison.OrdinalIgnoreCase) && !c[1].Contains("..") && Path.GetFileName(c[1]) == "GameUserSettings.ini" && UnrealKeys.Contains(c[2]);
            return c[0] == "reg" && c[1].StartsWith(Software + "\\", StringComparison.OrdinalIgnoreCase)
                && (c[2].StartsWith("Screenmanager ") || c[2] == "Fullscreen" && c[1].StartsWith(Software + @"\Insomniac Games\", StringComparison.OrdinalIgnoreCase));
        }

        static void Restore(string state)
        {
            string folder;
            foreach (string[] c in Read(state, out folder)) Apply(c, c[4], c[3]);   // unless it was changed in the game
            File.Delete(state);
        }

        static bool Same(string a, string b) { return Letters(a).Length > 0 && Letters(a) == Letters(b); }
        static string Letters(string s) { return new string(s.Where(char.IsLetterOrDigit).Select(char.ToLowerInvariant).ToArray()); }
    }

    // ---------------- Finding the game ----------------

    /// <summary>
    /// The game's programs: everything run from its folder, its custom command's program, and whatever those start, also
    /// from another folder (a launcher in one place, its games in another).
    /// </summary>
    class Family
    {
        class Member { public uint Parent; public string Exe; public long Started; public bool Inside, Ours; }

        // A launcher may open these too, but what they show or start isn't the game.
        static readonly Regex Others = new Regex(@"^(chrome|msedge|msedgewebview2|firefox|brave|opera|vivaldi|explorer|steam|steamwebhelper|EpicGamesLauncher|Discord|GameBar|WerFault)\.exe$", RegexOptions.IgnoreCase);

        readonly string _folder;
        readonly string[] _programs;
        readonly Dictionary<uint, Member> _all = new Dictionary<uint, Member>();   // those that ended stay, for what they started
        DateTime _read;

        public Family(string folder, string[] programs) { _folder = folder; _programs = programs; }

        /// <summary>Whether something from the game's own folder is running.</summary>
        public bool Running { get; private set; }

        public bool Has(uint pid) { Member m; return _all.TryGetValue(pid, out m) && m.Ours; }
        /// <summary>The game's programs that this one started, and those started by them.</summary>
        public List<uint> StartedBy(uint pid)
        {
            var found = new HashSet<uint> { pid };
            for (int before = 0; before != found.Count;)
            {
                before = found.Count;
                foreach (var m in _all) if (m.Value.Ours && found.Contains(m.Value.Parent) && m.Value.Started >= _all[m.Value.Parent].Started) found.Add(m.Key);
            }
            found.Remove(pid);
            var running = new HashSet<uint>(Win32.Processes().Where(p => _all.ContainsKey(p.Pid) && _all[p.Pid].Exe == p.Exe && _all[p.Pid].Parent == p.Parent).Select(p => p.Pid));
            return found.Where(running.Contains).ToList();   // an id of one that ended may be another program's by now
        }

        public HashSet<uint> Pids() { return new HashSet<uint>(_all.Where(m => m.Value.Ours).Select(m => m.Key)); }
        public string NameOf(uint pid) { Member m; return _all.TryGetValue(pid, out m) ? m.Exe : ""; }

        public void Read()
        {
            if ((DateTime.Now - _read).TotalMilliseconds < 900) return;
            _read = DateTime.Now;
            bool running = false;
            var added = new List<Member>();
            foreach (var p in Win32.Processes())
            {
                Member m;
                if (!_all.TryGetValue(p.Pid, out m) || m.Parent != p.Parent || m.Exe != p.Exe)
                {
                    string path;
                    m = new Member { Parent = p.Parent, Exe = p.Exe };
                    Win32.About(p.Pid, out path, out m.Started);
                    m.Inside = m.Ours = Belongs(path, _folder, _programs);
                    _all[p.Pid] = m;
                    added.Add(m);
                }
                running |= m.Inside;
            }
            // A process id is used again later, so a parent has to be older than its child.
            for (bool more = true; more;)
            {
                more = false;
                foreach (Member m in added)
                {
                    Member parent;
                    if (m.Ours || Others.IsMatch(m.Exe) || !_all.TryGetValue(m.Parent, out parent) || !parent.Ours || m.Started < parent.Started) continue;
                    m.Ours = more = true;
                }
            }
            Running = running;
        }

        static bool Belongs(string path, string folder, string[] programs)
        {
            if (path == null) return false;
            return path.StartsWith(folder.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)
                || (programs != null && programs.Any(p => string.Equals(p, path, StringComparison.OrdinalIgnoreCase)));
        }

        public static bool IsRunning(string folder)
        {
            var family = new Family(folder, null);
            family.Read();
            return family.Running;
        }
    }

    /// <summary>
    /// Tells the game's window from its launcher's (and splash screens, settings windows and the like), for any game:
    /// by filling the screen, what the window is made with, the program's name, and how much the program draws.
    /// </summary>
    class GameFinder
    {
        // Windows made by game engines and libraries.
        static readonly string[] Engines =
        {
            "UnityWndClass", "UnrealWindow", "LaunchUnrealUWindowsClient", "SDL_app", "GLFW", "Valve001", "SDL_Window", "YYGameMakerYY", "grcWindow",
            "CryENGINE", "RiotWindowClass", "IW", "Godot", "LWJGL", "OgreD3D", "UE4",
        };
        // Made for programs with buttons and pages. Emulators use some of them too, so drawing a lot still counts.
        static readonly string[] Toolkits = { "Chrome_", "Cef", "Qt", "HwndWrapper", "WindowsForms", "Avalonia", "MozillaWindow", "wxWindow", "TForm", "TMain", "Tk", "GDI+", "AutoIt" };
        static readonly string[] Pages = { "Chrome_", "Cef", "MozillaWindow" };   // web pages: their videos and animations draw all the time too
        static readonly string[] Never = { "#32770", "ConsoleWindowClass", "CASCADIA_HOSTING_WINDOW_CLASS", "CabinetWClass", "SplashScreenClass", "Shell_TrayWnd", "tooltips_class32" };
        static readonly Regex LauncherName = new Regex("launch|bootstrap|setup|install|updat|patch|config|setting|crash|helper|subprocess|protected_game|anticheat", RegexOptions.IgnoreCase);

        readonly Family _family;
        readonly HashSet<IntPtr> _games = new HashSet<IntPtr>();
        readonly Dictionary<IntPtr, DateTime> _seen = new Dictionary<IntPtr, DateTime>();
        readonly GpuUse _gpu = new GpuUse();

        public GameFinder(Family family) { _family = family; }

        /// <summary>The largest window that's the game's, or with any = true the largest that could be.</summary>
        public IntPtr Find(bool any)
        {
            IntPtr best = IntPtr.Zero;
            long bestArea = 0;
            bool unsure = false, found = false;
            Win32.EnumWindows((h, _) =>
            {
                Win32.RECT r;
                uint pid;
                Win32.GetWindowThreadProcessId(h, out pid);
                if (!_family.Has(pid) || !Win32.IsWindowVisible(h) || Win32.GetWindow(h, Win32.GW_OWNER) != IntPtr.Zero || !Win32.GetWindowRect(h, out r)) return true;
                long area = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
                if (area < 200 * 200 && !Win32.IsIconic(h)) return true;
                bool? game = _games.Contains(h) ? true : IsGame(h, pid, r);
                if (game == true) { _games.Add(h); found = true; }
                if (game == null) unsure = true;
                if (game != true && !(any && !StartsWith(Win32.ClassOf(h), Never))) return true;
                if (area > bestArea) { best = h; bestArea = area; }
                return true;
            }, IntPtr.Zero);
            if (found)
            {
                foreach (Drawing d in _drawing.Values) d.Frames.Stop();
                _drawing.Clear();
            }
            _gpu.Watch(unsure && !found);   // not while the game is up, with its launcher still behind it
            return best;
        }

        /// <summary>null: can't tell yet.</summary>
        bool? IsGame(IntPtr h, uint pid, Win32.RECT r)
        {
            string made = Win32.ClassOf(h);
            if (StartsWith(made, Never)) return false;
            if (Win32.IsIconic(h)) return null;
            Int32Rect screen = Session.ScreenOf(h);
            bool title = (Win32.GetWindowLong(h, Win32.GWL_STYLE) & Win32.WS_CAPTION) == Win32.WS_CAPTION;
            if (!title && r.Left <= screen.X && r.Top <= screen.Y && r.Right >= screen.X + screen.Width && r.Bottom >= screen.Y + screen.Height) return true;

            if (!_seen.ContainsKey(h)) _seen[h] = DateTime.Now;
            bool launcher = LauncherName.IsMatch(Path.GetFileNameWithoutExtension(_family.NameOf(pid)));
            if (!launcher && StartsWith(made, Engines)) return true;
            // What's left draws a game only if it keeps the graphics card busy. A launcher waiting for a click hardly does.
            double least = launcher ? 30 : StartsWith(made, Toolkits) ? 8 : 1;
            // A light game (2D, or an old one) hardly does either, but draws all the time.
            if (!launcher && !StartsWith(made, Pages) && DrawsAllTheTime(pid)) return true;
            if (_gpu.Missing) return !launcher && least == 1 && (DateTime.Now - _seen[h]).TotalSeconds > 15 ? true : (bool?)null;
            return _gpu.Steady(pid, least) ? true : (bool?)null;
        }

        class Drawing { public FrameCounter Frames = new FrameCounter(); public DateTime At, Since; }
        readonly Dictionary<uint, Drawing> _drawing = new Dictionary<uint, Drawing>();

        /// <summary>At least 20 frames a second for 6 seconds.</summary>
        bool DrawsAllTheTime(uint pid)
        {
            Drawing d;
            DateTime now = DateTime.Now;
            if (!_drawing.TryGetValue(pid, out d))
            {
                _drawing[pid] = d = new Drawing { At = now, Since = now };
                d.Frames.Follow(pid);
                return false;
            }
            if ((now - d.At).TotalMilliseconds > 900)
            {
                d.At = now;
                var s = new Sample();
                d.Frames.Read(s, false);
                if (s.Fps < 20) d.Since = now;
            }
            return (now - d.Since).TotalSeconds > 6;
        }

        static bool StartsWith(string s, string[] starts) { return starts.Any(x => s.StartsWith(x, StringComparison.OrdinalIgnoreCase)); }
    }

    /// <summary>How busy each program keeps the graphics card, from Windows' own counters (any make of card). Only read while asked to.</summary>
    class GpuUse
    {
        const int Needed = 3;   // readings in a row, over a second apart
        volatile bool _watch, _missing;
        Thread _thread;
        readonly Dictionary<uint, List<double>> _last = new Dictionary<uint, List<double>>();

        public bool Missing { get { return _missing; } }

        public void Watch(bool on)
        {
            _watch = on;
            if (!on || _missing || _thread != null && _thread.IsAlive) return;
            _thread = new Thread(Read) { IsBackground = true, Priority = ThreadPriority.BelowNormal };
            _thread.Start();
        }

        public bool Steady(uint pid, double percent)
        {
            lock (_last) { List<double> l; return _last.TryGetValue(pid, out l) && l.Count >= Needed && l.All(v => v >= percent); }
        }

        void Read()
        {
            try
            {
                var category = new PerformanceCounterCategory("GPU Engine");
                var before = new Dictionary<string, CounterSample>();
                while (_watch)
                {
                    var now = new Dictionary<string, CounterSample>();
                    var use = new Dictionary<uint, double>();
                    var data = category.ReadCategory()["Utilization Percentage"];
                    foreach (InstanceData d in data == null ? new InstanceData[0] : data.Values.Cast<InstanceData>())
                    {
                        string name = d.InstanceName;   // pid_1234_luid_..._engtype_3D
                        uint pid;
                        if (!name.EndsWith("engtype_3d", StringComparison.OrdinalIgnoreCase) || !uint.TryParse(name.Split('_')[1], out pid)) continue;
                        now[name] = d.Sample;
                        CounterSample old;
                        if (!before.TryGetValue(name, out old)) continue;
                        double v, sum;
                        v = CounterSample.Calculate(old, d.Sample);
                        use.TryGetValue(pid, out sum);
                        use[pid] = sum + v;
                    }
                    lock (_last)
                    {
                        foreach (uint gone in _last.Keys.Where(k => !use.ContainsKey(k)).ToList()) _last.Remove(gone);
                        foreach (var u in use)
                        {
                            List<double> l;
                            if (!_last.TryGetValue(u.Key, out l)) _last[u.Key] = l = new List<double>();
                            l.Add(u.Value);
                            if (l.Count > Needed) l.RemoveAt(0);
                        }
                    }
                    before = now;
                    Thread.Sleep(1200);
                }
            }
            catch (Exception e)
            {
                if (!(e is InvalidOperationException || e is System.ComponentModel.Win32Exception || e is UnauthorizedAccessException)) throw;
                _missing = true;   // no such counters on this PC
            }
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
        readonly FrameCounter _frames = new FrameCounter();
        readonly List<Strip> _oldStrips = new List<Strip>();
        Panel _panel;   // open now: settings, or the question before force closing
        bool _toldHidden;
        DateTime _hintUntil;
        Controls _controls;
        public readonly List<Strip> Strips = new List<Strip>();
        public BottomStrip Bottom;
        public MonitorPanel Monitor;
        public CrosshairWindow Cross;
        public VoicePanel Voice;
        public IntPtr Window;
        List<Person> _people = new List<Person>();
        readonly Family _family;
        readonly GameFinder _finder;
        DateTime _foundAt, _aliveAt = DateTime.Now, _statsAt;
        TimeSpan _patience = Handover;
        bool _any;   // the user asked for the frame with this window up, whatever it looks like
        int _oldStyle, _ticks;
        string _frameLook;
        Win32.RECT _oldRect;
        Int32Rect _target;
        Int32Rect _screen;
        Sample _sample;
        bool _framed, _shown = true, _ended, _cropped, _raised, _wasTopmost, _wasInUse;

        // How long nothing of the game may run: a launcher that closes may take a while to start its game (updates, sign-ins).
        static readonly TimeSpan Handover = TimeSpan.FromMinutes(3), Restart = TimeSpan.FromSeconds(30), Closed = TimeSpan.FromSeconds(3);

        public Session(Options o, Action done)
        {
            _o = o; _done = done;
            _family = new Family(o.Folder, o.Programs);
            _finder = new GameFinder(_family);
        }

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
            if (Win32.IsWindow(Window) && !Win32.IsHungAppWindow(Window))
            {
                Raise(false);
                Win32.SetWindowLong(Window, Win32.GWL_STYLE, _oldStyle);
                Win32.SetWindowPos(Window, IntPtr.Zero, _oldRect.Left, _oldRect.Top, _oldRect.Right - _oldRect.Left, _oldRect.Bottom - _oldRect.Top, Win32.SWP_FRAMECHANGED | Win32.SWP_NOZORDER | Win32.SWP_NOACTIVATE);
            }
            _framed = false;
            CloseStrips();
            StopControls();
            Program.Say("unframed");
        }

        public void ChangeLook(string look)
        {
            bool wanted = _o.Frame;
            _o.Set(look);
            if (_ended) return;
            if (_o.Frame && !wanted) _any = true;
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

        string FrameLook() { return _o.Of("percent", "strip", "inputs", "cover", "border", "fade", "text"); }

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
            _frames.Stop();
            HidePanel();
            CloseStrips();
            CloseOverlays();
            StopControls();
            Program.Say("ended");
            _done();
        }

        void CloseStrips()
        {
            CloseOldStrips();
            foreach (var s in Enumerable.Reverse(Strips)) s.Close();   // the ones on top first
            Strips.Clear();
            Bottom = null;
        }

        void CloseOldStrips()
        {
            foreach (var s in Enumerable.Reverse(_oldStrips)) s.Close();
            _oldStrips.Clear();
        }

        void StopControls()
        {
            if (_controls != null) _controls.Stop();
            _controls = null;
        }

        /// <summary>A picture of the game, without the frame, in the user's Screenshots folder.</summary>
        void Shoot(Action<bool> done)
        {
            bool wait = _panel != null;
            HidePanel();   // it's over the game
            var soon = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(wait ? 200 : 1) };
            soon.Tick += (s, e) =>
            {
                soon.Stop();
                try
                {
                    string folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyPictures), "Screenshots");
                    Directory.CreateDirectory(folder);
                    string name = string.Join("", _o.Name.Split(Path.GetInvalidFileNameChars())).Trim(' ', '.');
                    var picture = new PngBitmapEncoder();
                    picture.Frames.Add(BitmapFrame.Create(Win32.Picture(_target)));
                    using (var file = new FileStream(Path.Combine(folder, name + " " + DateTime.Now.ToString("yyyy-MM-dd HH.mm.ss.fff") + ".png"), FileMode.CreateNew)) picture.Save(file);
                    done(true);
                }
                catch (Exception err) { Program.Say("No screenshot: " + err.Message); done(false); }
            };
            soon.Start();
        }

        // ---- The settings panel ----

        void ToggleSettings() { Toggle(() => new SettingsPanel(_o, ApplyFromPanel, HidePanel)); }
        void AskToEnd() { Toggle(() => new ClosePanel(_o, EndGame, HidePanel)); }

        void Toggle<T>(Func<T> make) where T : Panel
        {
            bool same = _panel is T;
            HidePanel();
            if (same) return;
            _panel = make();
            _panel.Open(new Int32Rect(-30000, -30000, 10, 10));
            PlacePanel();
        }

        void HidePanel()
        {
            if (_panel != null) _panel.Close();
            _panel = null;
        }

        /// <summary>
        /// Ends the game's own program and what it started, not its launcher. Returns what went wrong, or null.
        /// For one that runs as administrator, Windows asks the user first.
        /// </summary>
        string EndGame()
        {
            uint pid;
            Win32.GetWindowThreadProcessId(Window, out pid);
            if (!Win32.IsWindow(Window) || !_family.Has(pid)) return null;   // it's gone already
            Program.Say("force close");
            List<uint> all = _family.StartedBy(pid);
            if (Win32.Terminate(pid))
            {
                foreach (uint child in all) Win32.Terminate(child);
                return null;
            }
            if (!Win32.IsElevated(pid)) return "Windows didn't let the overlay close it. Try Task Manager (Ctrl+Shift+Esc).";
            try
            {
                string taskkill = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "taskkill.exe");
                Process.Start(new ProcessStartInfo(taskkill, "/F /T /PID " + pid) { UseShellExecute = true, Verb = "runas", WindowStyle = ProcessWindowStyle.Hidden });
                return null;
            }
            catch (System.ComponentModel.Win32Exception) { return "The game runs as administrator, so Windows has to be allowed to close it."; }   // answered No
        }

        void PlacePanel()
        {
            if (_panel == null) return;
            _panel.Place(_screen, _target, _o.Above);
        }

        void ApplyFromPanel(string look)
        {
            ChangeLook(look);
            PlacePanel();
        }

        void Step()
        {
            if (_ended) return;
            _family.Read();
            if (Window != IntPtr.Zero && !Win32.IsWindow(Window))
            {
                // Everything goes at once. A window that was only up for a moment may come back (a splash screen, a restart).
                _patience = (DateTime.Now - _foundAt).TotalSeconds < 60 ? Restart : Closed;
                _aliveAt = DateTime.Now;
                Window = IntPtr.Zero;
                _any = false;
                Lost();
            }
            if (Window == IntPtr.Zero)
            {
                // While anything from its folder runs (a launcher, still or again), the game may come.
                if (_family.Running) _aliveAt = DateTime.Now;
                else if (DateTime.Now - _aliveAt > _patience) { End(); return; }
                Window = _finder.Find(_any);
                if (Window != IntPtr.Zero) _foundAt = DateTime.Now;
                return;
            }
            if ((DateTime.Now - _foundAt).TotalSeconds < 4) return;   // let it settle (splash screens, going fullscreen)

            if (Win32.IsIconic(Window)) { Show(false); CloseOverlays(); return; }   // minimized
            if (_ticks++ % 4 == 0)
            {
                IntPtr better = _finder.Find(false);   // the game's own window, after a launcher's or a smaller one
                if (better != IntPtr.Zero && better != Window)
                {
                    Unframe();
                    Lost();
                    Window = better;
                    _foundAt = DateTime.Now;
                    return;
                }
            }

            if (_framed && !_o.Frame) { HidePanel(); Unframe(); }
            else if (_framed) { Show(true); Keep(); }
            else if (_o.Frame) FrameIt();
            bool inUse = Win32.SameProgram(Foreground(), Window);
            if (inUse && !_wasInUse) foreach (var strip in Enumerable.Reverse(Strips)) strip.ToTop();   // a game kept on top comes up above them
            if (inUse && !_wasInUse && _panel != null) _panel.ToTop();
            _wasInUse = inUse;
            if (_framed) Raise(inUse);

            if ((Bottom != null || _o.Monitor) && (DateTime.Now - _statsAt).TotalMilliseconds > 950)
            {
                _statsAt = DateTime.Now;
                _sample = _stats.Read();
                string[] shown = Bottom != null ? _o.StripItems : _o.MonitorItems;
                uint pid = 0;
                if (shown.Any(i => i == "fps" || i == "low" || i == "frametime")) Win32.GetWindowThreadProcessId(Window, out pid);
                _frames.Follow(pid);
                _frames.Read(_sample, shown.Contains("low"));
                if (_sample.FpsHidden && !_toldHidden) { _toldHidden = true; Program.Say(_sample.Admin ? "FPS hidden: runs as administrator" : "FPS hidden: guarded"); }
                if (_controls != null) _controls.Game.Pids = _family.Pids();
                if (Bottom != null) Bottom.Update(_sample);
                if (Monitor != null) Monitor.Update(_sample);
            }
            PlaceOverlays(inUse);
        }

        /// <summary>The window is gone (or another one took over): nothing of it is left to put back.</summary>
        void Lost()
        {
            _frames.Stop();
            _sample = null;
            _framed = false;
            HidePanel();
            CloseStrips();
            StopControls();
            CloseOverlays();
        }

        // ---- Over the game ----

        void PlaceOverlays(bool inUse)
        {
            Int32Rect game = Win32.ClientOf(Window);
            Put(ref Monitor, _o.Monitor && !_framed && _o.MonitorItems.Length > 0, inUse, _o.Of("monitor"),
                () =>
                {
                    if (_hintUntil == DateTime.MinValue) _hintUntil = DateTime.Now.AddSeconds(12);
                    var m = new MonitorPanel(_o, _hintUntil);
                    m.Update(_sample);
                    return m;
                },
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
            if (Win32.IsHungAppWindow(Window)) return;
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
            // In steps of 8 pixels: games draw in blocks, and can leave the last few pixels unfinished at other sizes.
            int w = (int)Math.Round(_screen.Width * _o.Percent / 800.0) * 8, h = (int)Math.Round(_screen.Height * _o.Percent / 800.0) * 8;
            _target = new Int32Rect(_screen.X + (_screen.Width - w) / 2, _o.Above ? _screen.Y + _screen.Height - h : _screen.Y, w, h);
        }

        /// <summary>
        /// The taskbar only makes way for a game that fills the screen, so a framed one that reaches it is kept
        /// above it, while it's the window in use.
        /// </summary>
        void Raise(bool inUse)
        {
            if (_wasTopmost || Win32.IsHungAppWindow(Window)) return;
            bool raise = inUse && Win32.ReachesTaskbar(Window, _target);
            if (raise == _raised) return;
            _raised = raise;
            CloseOverlays();   // drawn again right away, above the game
            Win32.SetWindowPos(Window, new IntPtr(raise ? -1 : -2), 0, 0, 0, 0, Win32.SWP_NOMOVE | Win32.SWP_NOSIZE | Win32.SWP_NOACTIVATE | (raise ? 0 : Win32.SWP_ASYNCWINDOWPOS));   // one that has just frozen isn't waited for
            _wasInUse = false;   // the strips go above it again
        }

        static bool HasTitleBar(int style) { return (style & Win32.WS_CAPTION) == Win32.WS_CAPTION; }

        void Place()
        {
            if (Win32.IsHungAppWindow(Window)) return;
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
            // The old ones stay under the new ones until those are drawn, so the desktop doesn't flash through.
            CloseOldStrips();
            _oldStrips.AddRange(Strips);
            Strips.Clear();
            Bottom = null;
            if (_oldStrips.Count > 0)
            {
                var soon = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(150) };
                var old = _oldStrips.ToList();
                soon.Tick += (s, e) =>
                {
                    soon.Stop();
                    foreach (var strip in Enumerable.Reverse(old)) if (_oldStrips.Remove(strip)) strip.Close();
                };
                soon.Start();
            }
            _shown = true;
            _frameLook = FrameLook();
            int left = screen.Height - _target.Height, side = _target.X - screen.X;
            // The fading border starts a little inside the game: the outermost pixels flicker in some games (the last ones
            // at the right and the bottom above all), and the fade would spread that over the whole border.
            int inset = _o.Fade ? FadeStrip.Inset : 0;
            var game = new Int32Rect(_target.X + (side > 8 ? inset : 0), _target.Y + (_o.Above ? inset : 0), _target.Width - (side > 8 ? 2 * inset : 0), _target.Height - inset);
            if (left > 8) left += inset;
            if (side > 8) side += inset;
            if (left > 8)
            {
                var area = new Int32Rect(screen.X, _o.Above ? screen.Y : game.Y + game.Height, screen.Width, left);
                if (_controls == null && _o.StripControls.Length > 0) _controls = new Controls(_o.StripControls, _family.Pids());
                if (_controls != null) _controls.Wanted = _o.StripControls;
                Strip under = _o.Fade ? AddFade(area, game) : null;
                Bottom = new BottomStrip(_o, _started, () => { _o.Set("frame=0"); Step(); }, ToggleSettings, AskToEnd, _controls, Shoot, screen.Width / Win32.SystemScale() >= 2200) { Owner = under };   // an owned window stays on top of its owner
                Bottom.Open(area);
                Bottom.Warn(_cropped);
                Bottom.Update(_sample);
                Strips.Add(Bottom);
            }
            if (side > 8)
            {
                var areas = new[]
                {
                    new Int32Rect(screen.X, game.Y, side, game.Height),
                    new Int32Rect(game.X + game.Width, game.Y, screen.X + screen.Width - game.X - game.Width, game.Height),
                };
                for (int i = 0; i < 2; i++)
                {
                    if (_o.Fade) { AddFade(areas[i], game); continue; }
                    var strip = new SideStrip(_o, i == 0 && _o.ShowCover ? _o.Cover : null);
                    strip.Open(areas[i]);
                    Strips.Add(strip);
                }
            }
        }

        /// <summary>Returns the window on top.</summary>
        Strip AddFade(Int32Rect area, Int32Rect game)
        {
            int side = game.X - _screen.X, rest = _screen.Height - game.Height;
            double reach = Math.Max(2, (side > 8 ? Math.Min(side, rest) : rest) * _o.FadeLength);
            var strip = new FadeStrip(_o);
            strip.Open(area);
            Int32Rect all = Win32.ClientOf(Window);
            strip.Continue(Window, game, area, game.X - all.X, game.Y - all.Y, _o.FadeBlur * _screen.Height * 0.025);
            Strips.Add(strip);
            var shade = new Shade(_o) { Owner = strip };   // an owned window stays on top of its owner
            shade.Draw(game, area, reach, _o.FadePower);
            shade.Open(area);
            Strips.Add(shade);
            return shade;
        }

        void Show(bool show)
        {
            if (_shown == show) return;
            _shown = show;
            foreach (var s in Strips) s.SetShown(show);
            if (_panel != null) _panel.SetShown(show);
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

        public void ToTop()
        {
            Win32.SetWindowPos(new WindowInteropHelper(this).Handle, new IntPtr(-1), 0, 0, 0, 0, Win32.SWP_NOMOVE | Win32.SWP_NOSIZE | Win32.SWP_NOACTIVATE);
        }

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
        public const int Inset = 4;
        const int Beyond = 3000;
        readonly List<IntPtr> _parts = new List<IntPtr>();
        IntPtr _hwnd, _game;
        Int32Rect _area;

        public FadeStrip(Options o) : base(o, false) { }

        /// <summary>
        /// Stretches the edge of the game (g, on the screen) over the strip. To blur it along the edge, copies moved along
        /// it are averaged, each drawn over the ones before. (x, y): where g starts in the game's window. Shade darkens it.
        /// </summary>
        public void Continue(IntPtr game, Int32Rect g, Int32Rect area, int x, int y, double blur)
        {
            _hwnd = new WindowInteropHelper(this).Handle;
            _game = game;
            _area = area;
            bool across = area.Width > g.Width, first = across ? area.Y < g.Y : area.X < g.X;   // above or left of the game
            int length = across ? g.Width : g.Height;
            int start = across ? g.X : g.Y, from = across ? area.X : area.Y, to = from + (across ? area.Width : area.Height);
            int side = across ? (first ? g.Y : g.Y + g.Height) : (first ? g.X : g.X + g.Width);
            int row = first ? 0 : (across ? g.Height : g.Width) - 1;
            // Far past the strip: a stretched pixel is mixed with the ones beside it toward its ends.
            int d1 = first ? side - Beyond : side, d2 = first ? side : side + Beyond;
            // Few copies: Windows draws each of them again for every frame of the game.
            int half = blur < 1 ? 0 : (int)Math.Min(9, Math.Ceiling(blur / 3));
            double sum = 0;
            for (int n = 2 * half; n >= 0; n--)
            {
                int k = (n + 1) / 2;   // the farthest ones first, so the last ones weigh enough to be exact
                int move = half == 0 ? 0 : (int)Math.Round(blur * k / half) * (n % 2 == 0 ? 1 : -1);
                double weight = half == 0 ? 1 : Math.Exp(-2.0 * k * k / half / half);
                sum += weight;
                byte opacity = (byte)Math.Round(255 * weight / sum);
                int a = Math.Max(from, start + move), b = Math.Min(to, start + length + move);
                Add(across, opacity, from, a, d1, d2, 0, 1, row, x, y);
                Add(across, opacity, a, b, d1, d2, a - start - move, b - start - move, row, x, y);
                Add(across, opacity, b, to, d1, d2, length - 1, length, row, x, y);
            }
        }

        /// <summary>Shows one line of the game's pixels, from s1 to s2, between a and b along the edge and d1 and d2 away from it.</summary>
        void Add(bool across, byte opacity, int a, int b, int d1, int d2, int s1, int s2, int row, int x, int y)
        {
            IntPtr part;
            if (b <= a || s2 <= s1 || Win32.DwmRegisterThumbnail(_hwnd, _game, out part) != 0) return;   // stays black
            _parts.Add(part);
            var p = new Win32.ThumbnailProperties
            {
                Flags = 0x1F, Opacity = opacity, Visible = true, ClientOnly = true,
                Destination = across ? Rect(a - _area.X, d1 - _area.Y, b - _area.X, d2 - _area.Y) : Rect(d1 - _area.X, a - _area.Y, d2 - _area.X, b - _area.Y),
                Source = across ? Rect(x + s1, y + row, x + s2, y + row + 1) : Rect(x + row, y + s1, x + row + 1, y + s2),
            };
            Win32.DwmUpdateThumbnailProperties(part, ref p);
        }

        static Win32.RECT Rect(int l, int t, int r, int b) { return new Win32.RECT { Left = l, Top = t, Right = r, Bottom = b }; }

        protected override void OnClosed(EventArgs e)
        {
            foreach (IntPtr part in _parts) Win32.DwmUnregisterThumbnail(part);
            _parts.Clear();
            base.OnClosed(e);
        }
    }

    /// <summary>The darkness over a FadeStrip: none at the game, black at the end. Drawn once.</summary>
    class Shade : Strip
    {
        public Shade(Options o) : base(o, true) { IsHitTestVisible = false; }

        protected override int ExtraStyle { get { return Win32.WS_EX_TRANSPARENT; } }

        public void Draw(Int32Rect g, Int32Rect area, double reach, double power)
        {
            var alpha = new double[(int)Math.Ceiling(reach) * 4 + 1];
            for (int i = 0; i < alpha.Length; i++) alpha[i] = 255 * (1 - Math.Pow(Math.Max(0, 1 - i / 4.0 / reach), power));
            var pixels = new byte[area.Width * area.Height * 4];
            var random = new Random(1);
            for (int y = 0, at = 3; y < area.Height; y++)
            {
                int sy = area.Y + y, dy = Math.Max(0, Math.Max(g.Y - sy, sy - (g.Y + g.Height - 1)));
                for (int x = 0; x < area.Width; x++, at += 4)
                {
                    int sx = area.X + x, dx = Math.Max(0, Math.Max(g.X - sx, sx - (g.X + g.Width - 1)));
                    double far = dx == 0 ? dy : dy == 0 ? dx : Math.Sqrt(dx * dx + dy * dy);   // round corners
                    double v = alpha[Math.Min(alpha.Length - 1, (int)(far * 4))];
                    pixels[at] = (byte)Math.Min(255, v + (v < 254 ? random.NextDouble() : 1));   // a little noise, against visible steps
                }
            }
            var picture = BitmapSource.Create(area.Width, area.Height, 96, 96, PixelFormats.Pbgra32, null, pixels, area.Width * 4);
            picture.Freeze();
            Content = new Image { Source = picture, Stretch = Stretch.Fill };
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
            FontSize = 12, TextWrapping = TextWrapping.Wrap,
            Width = 220, Margin = new Thickness(12, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center, Visibility = Visibility.Collapsed,
            Foreground = Paint.LightBorder ? Paint.Solid(0xFF, 0x9A, 0x45, 0x00) : Paint.Solid(0xFF, 0xFF, 0xB8, 0x6B),
        };
        public readonly InputDisplay Inputs;
        bool _cropped;
        Sample _hidden;
        readonly Brush _accent;
        readonly StackPanel _stats = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        readonly Dictionary<string, Tuple<FrameworkElement, TextBlock, Border>> _chips = new Dictionary<string, Tuple<FrameworkElement, TextBlock, Border>>();

        public BottomStrip(Options o, DateTime started, Action leave, Action settings, Action end, Controls controls, Action<Action<bool>> shoot, bool wide) : base(o, o.Fade)
        {
            _time.Foreground = Muted;
            _started = started;
            _accent = Paint.Solid(0xFF, o.Accent.R, o.Accent.G, o.Accent.B);
            var left = new StackPanel { VerticalAlignment = VerticalAlignment.Center, MinWidth = wide ? 200 : 120, MaxWidth = 260 };
            left.Children.Add(new TextBlock { Text = o.Name, FontWeight = FontWeights.SemiBold, FontSize = 15, TextTrimming = TextTrimming.CharacterEllipsis });
            left.Children.Add(_time);

            Border close = Round("✕", null, "Leave frame mode (the game goes back to how it was)", leave), gear = Round("\uE713", "Segoe Fluent Icons, Segoe MDL2 Assets", "Settings", settings);

            var dock = new DockPanel { Margin = new Thickness(16, 0, 10, 0) };
            Add(dock, left, Dock.Left);
            Add(dock, Warning, Dock.Left);
            Add(dock, close, Dock.Right);
            Add(dock, gear, Dock.Right);
            Border power = Round("\uE7E8", Icons, "Force close the game (asks first)", end);
            power.Margin = new Thickness(12, 0, 0, 0);
            gear.Margin = new Thickness(6, 0, 0, 0);
            Add(dock, power, Dock.Right);
            Add(dock, _clock, Dock.Right);
            if (controls != null) AddControls(dock, o, controls, shoot, wide);
            if (o.Inputs)
            {
                Inputs = new InputDisplay(_accent, null);
                Add(dock, new Viewbox { Child = Inputs, Margin = new Thickness(0, 4, 16, 4), VerticalAlignment = VerticalAlignment.Center, MaxHeight = 64 }, Dock.Right);
                Loaded += (s, e) => Inputs.Start(this);
                Closed += (s, e) => Inputs.Stop();
            }
            foreach (Figure f in Figure.All) if (o.StripItems.Contains(f.Id)) _stats.Children.Add(Chip(f));
            dock.Children.Add(new Viewbox { Child = _stats, StretchDirection = StretchDirection.DownOnly });   // smaller if there are many

            var grid = new Grid();
            grid.Children.Add(Glow(o));
            grid.Children.Add(dock);
            Content = grid;
            Update(null);
        }

        const string Icons = "Segoe Fluent Icons, Segoe MDL2 Assets";
        static readonly Brush Off = Paint.Solid(0xFF, 0xE8, 0x5D, 0x5D);

        void AddControls(DockPanel dock, Options o, Controls c, Action<Action<bool>> shoot, bool wide)
        {
            Action show = () => { };
            if (o.StripControls.Contains("shot"))
            {
                Border shot = null;
                shot = Round("\uE722", Icons, "Take a screenshot of the game", () => shoot(ok =>
                {
                    Sign(shot, ok ? "\uE73E" : "\uE711", ok ? null : Off);
                    var back = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1.5) };
                    back.Tick += (s, e) => { back.Stop(); Sign(shot, "\uE722", null); };
                    back.Start();
                }));
                shot.Margin = new Thickness(6, 0, 14, 0);
                Add(dock, shot, Dock.Right);
            }
            if (o.StripControls.Contains("mic"))
            {
                Border mic = Round("\uE720", Icons, "Microphone", c.ToggleMic);
                mic.Margin = new Thickness(6, 0, 0, 0);
                show += () =>
                {
                    mic.Visibility = c.HasMic ? Visibility.Visible : Visibility.Collapsed;
                    Sign(mic, c.MicMuted ? "\uEC54" : "\uE720", c.MicMuted ? Off : null);
                    mic.ToolTip = c.MicMuted ? "Your microphone is muted: click to turn it on" : "Mute your microphone (it's turned on again after the game)";
                };
                Add(dock, mic, Dock.Right);
            }
            if (o.StripControls.Contains("volume"))
            {
                var number = new TextBlock { Width = 28, FontSize = 12, TextAlignment = TextAlignment.Right, VerticalAlignment = VerticalAlignment.Center };
                var group = Group(Volume(c, c.Game, "gameVolume", "Mute the game", wide ? 120 : 80, number, ref show));
                group.ToolTip = "The game's own volume (the same as in Windows' volume mixer)";
                show += () =>
                {
                    group.Opacity = c.Game.Has ? 1 : 0.4;   // nothing to set until the game has made a sound
                    group.IsHitTestVisible = c.Game.Has;
                };
                Add(dock, group, Dock.Right);
            }
            if (o.StripControls.Contains("music"))
            {
                Border back = Round("\uE892", Icons, "Previous song", c.Previous), play = Round("\uE768", Icons, "Play or pause", c.PlayPause), next = Round("\uE893", Icons, "Next song", c.Next);
                back.Margin = new Thickness(0); play.Margin = next.Margin = new Thickness(4, 0, 0, 0);
                var row = new StackPanel { Orientation = Orientation.Horizontal };
                row.Children.Add(back); row.Children.Add(play); row.Children.Add(next);
                var song = new TextBlock { FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis };
                var artist = new TextBlock { FontSize = 11, TextTrimming = TextTrimming.CharacterEllipsis, Foreground = Muted };
                var both = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(10, 0, 4, 0), MaxWidth = wide ? 170 : 72 };
                var time = new TextBlock { FontSize = 11, Foreground = Muted, Margin = new Thickness(wide ? 8 : 0, 0, 0, 0) };
                var line = new ProgressLine(_accent, Paint.Ink(0x38)) { Height = 9 };
                line.Clicked += c.Jump;
                var under = new DockPanel();
                Add(under, time, Dock.Right);
                under.Children.Add(artist);
                if (wide) both.Children.Add(song);
                else artist.Width = 0;
                both.Children.Add(under); both.Children.Add(line);
                row.Children.Add(both);
                Action tick = () =>
                {
                    Controls.Progress t = c.Time;
                    time.Visibility = line.Visibility = t != null ? Visibility.Visible : Visibility.Collapsed;
                    both.MinWidth = t == null ? 0 : wide ? 130 : 72;
                    if (t == null) return;
                    time.Text = Clock(t.Now) + (wide ? " / " : "/") + Clock(t.Length);
                    line.Set(t.Now.TotalSeconds / t.Length.TotalSeconds, t.CanJump);
                };
                var ticks = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(500) };
                ticks.Tick += (s, e) => tick();
                ticks.Start();
                Closed += (s, e) => ticks.Stop();
                show += tick;
                StackPanel volume = Volume(c, c.Player, "musicVolume", "Mute what's playing", wide ? 80 : 56, null, ref show);
                volume.Margin = new Thickness(wide ? 6 : 10, 0, 0, 0);
                volume.ToolTip = "The volume of the program that plays this (for a browser, everything in it)";
                row.Children.Add(volume);
                show += () => volume.Visibility = c.Player.Has ? Visibility.Visible : Visibility.Collapsed;
                var group = Group(row);
                show += () =>
                {
                    group.Visibility = c.HasMusic ? Visibility.Visible : Visibility.Collapsed;
                    Sign(play, c.Playing ? "\uE769" : "\uE768", null);
                    song.Text = c.Song; artist.Text = c.Artist;
                    artist.Visibility = c.Artist != "" ? Visibility.Visible : Visibility.Collapsed;
                    both.Visibility = wide && c.Song != "" || c.Time != null ? Visibility.Visible : Visibility.Collapsed;
                    group.ToolTip = c.Song != "" ? c.Song + (c.Artist != "" ? "\n" + c.Artist : "") : null;
                };
                Add(dock, group, Dock.Left);
            }
            Action later = () => Dispatcher.BeginInvoke(show);
            c.Changed += later;
            Closed += (s, e) => c.Changed -= later;
            show();
        }

        static string Clock(TimeSpan t) { return t.TotalHours >= 1 ? t.ToString(@"h\:mm\:ss") : t.ToString(@"m\:ss"); }

        /// <summary>A button to mute and a slider, which the mouse wheel moves too.</summary>
        StackPanel Volume(Controls c, Controls.Sound sound, string name, string muteName, double width, TextBlock number, ref Action show)
        {
            var bar = new SliderBar(0, 100, 100, _accent, Paint.Ink(0x38)) { Width = width, Height = 26, Name = name };
            Action<int> write = v => { if (number != null) number.Text = sound.Has ? v.ToString() : "–"; };
            bar.Moved += v => { write(v); c.SetVolume(sound, v); };
            Border mute = Round("\uE767", Icons, muteName, () => c.Toggle(sound));
            mute.Margin = new Thickness(0, 0, 2, 0);
            var row = new StackPanel { Orientation = Orientation.Horizontal, Background = Paint.Ink(1) };
            row.Children.Add(mute); row.Children.Add(bar);
            if (number != null) row.Children.Add(number);
            row.MouseWheel += (s, e) =>
            {
                if (!sound.Has) return;
                c.SetVolume(sound, Math.Max(0, Math.Min(100, sound.Volume + (e.Delta > 0 ? 5 : -5))));
                bar.Follow(sound.Volume);
                write(sound.Volume);
            };
            show += () =>
            {
                Sign(mute, sound.Muted ? "\uE74F" : "\uE767", sound.Muted ? Off : null);
                if (!bar.Held) { bar.Follow(sound.Volume); write(sound.Volume); }
            };
            return row;
        }

        /// <summary>A rounded back: with the see-through border, only what's drawn can be clicked.</summary>
        static Border Group(UIElement what)
        {
            return new Border { Child = what, Background = Paint.Ink(0x14), CornerRadius = new CornerRadius(16), Padding = new Thickness(3, 3, 8, 3), Margin = new Thickness(12, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };
        }

        static void Sign(Border round, string sign, Brush color)
        {
            var x = (TextBlock)round.Child;
            x.Text = sign;
            x.Foreground = color ?? Paint.Ink(0xFF);
        }

        static Border Round(string sign, string font, string name, Action click)
        {
            var x = new TextBlock { Text = sign, FontSize = 12, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
            if (font != null) x.FontFamily = new FontFamily(font);
            var b = new Border
            {
                Width = 26, Height = 26, CornerRadius = new CornerRadius(13), Margin = new Thickness(font == null ? 6 : 12, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center,
                Background = Paint.Ink(0x26), Cursor = Cursors.Hand, ToolTip = name, Child = x,
            };
            System.Windows.Automation.AutomationProperties.SetName(b, name);
            b.MouseEnter += (s, e) => b.Background = Paint.Ink(0x50);
            b.MouseLeave += (s, e) => b.Background = Paint.Ink(0x26);
            b.MouseLeftButtonUp += (s, e) => click();
            return b;
        }

        static void Add(DockPanel dock, UIElement child, Dock side) { DockPanel.SetDock(child, side); dock.Children.Add(child); }

        FrameworkElement Chip(Figure f)
        {
            var value = new TextBlock { Text = "–", FontSize = 17, FontWeight = FontWeights.SemiBold };
            var bar = new Border { Height = 3, CornerRadius = new CornerRadius(1.5), HorizontalAlignment = HorizontalAlignment.Left, Width = 0, Background = _accent };
            var track = new Grid { Margin = new Thickness(0, 3, 0, 0) };
            track.Children.Add(new Border { Height = 3, CornerRadius = new CornerRadius(1.5), Background = Paint.Ink(0x26) });
            track.Children.Add(bar);
            var chip = new StackPanel { Width = 110, Margin = new Thickness(14, 0, 14, 0) };
            chip.Children.Add(new TextBlock { Text = f.Label, FontSize = 11, Foreground = Muted });
            chip.Children.Add(value);
            chip.Children.Add(track);
            _chips[f.Id] = Tuple.Create((FrameworkElement)chip, value, bar);
            return chip;
        }

        public void Warn(bool cropped) { _cropped = cropped; ShowWarning(); }

        void ShowWarning()
        {
            // Both at once take turns.
            Warning.Text = _cropped && (_hidden == null || DateTime.Now.Second % 20 < 10) ? "Picture cut off? Set the game to Windowed in its display settings."
                : _hidden == null ? "" : _hidden.Admin ? "FPS is hidden: the game runs as administrator." : "FPS is hidden: the game doesn't let it be read.";
            Warning.Visibility = Warning.Text != "" ? Visibility.Visible : Visibility.Collapsed;
        }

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
            _hidden = s.FpsHidden ? s : null;
            ShowWarning();
            foreach (Figure f in Figure.All)
            {
                Tuple<FrameworkElement, TextBlock, Border> chip;
                if (!_chips.TryGetValue(f.Id, out chip)) continue;
                chip.Item1.Visibility = s.HasGpu || !f.Gpu ? Visibility.Visible : Visibility.Collapsed;
                chip.Item2.Text = f.Text(s);
                chip.Item3.Width = 110 * Math.Max(0, Math.Min(1, f.Part(s)));
            }
        }
    }

    /// <summary>Something to click over the game, as big as what's in it.</summary>
    class Panel : Strip
    {
        protected Panel(Options o) : base(o, true) { }

        /// <summary>Beside the strip, at the right.</summary>
        public void Place(Int32Rect screen, Int32Rect game, bool above)
        {
            double scale = PresentationSource.FromVisual(this).CompositionTarget.TransformToDevice.M11, gap = 14 * scale;
            var c = (FrameworkElement)Content;
            c.LayoutTransform = Transform.Identity;
            c.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
            double fit = Math.Min(1, (game.Height - 2 * gap) / (c.DesiredSize.Height * scale));   // smaller on a low screen
            if (fit < 1) { c.LayoutTransform = new ScaleTransform(fit, fit); c.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity)); }
            int w = (int)Math.Ceiling(c.DesiredSize.Width * scale), h = (int)Math.Ceiling(c.DesiredSize.Height * scale);
            Win32.SetWindowPos(new WindowInteropHelper(this).Handle, new IntPtr(-1), (int)(screen.X + screen.Width - w - gap), (int)(above ? game.Y + gap : game.Y + game.Height - h - gap), w, h, Win32.SWP_NOACTIVATE);
        }
    }

    /// <summary>Asks before the game is ended. The button for it isn't where the one that opened this is, so a double click can't do it.</summary>
    class ClosePanel : Panel
    {
        readonly TextBlock _text = new TextBlock { FontSize = 13, TextWrapping = TextWrapping.Wrap, Foreground = Paint.Solid(0xC8, 255, 255, 255), Margin = new Thickness(0, 6, 0, 14) };
        readonly StackPanel _buttons = new StackPanel { Orientation = Orientation.Horizontal };

        /// <summary>end: ends the game, and gives what went wrong, or null.</summary>
        public ClosePanel(Options o, Func<string> end, Action close) : base(o)
        {
            Title = "Force close";
            Foreground = Brushes.White;
            _text.Text = "It ends at once, without saving. Anything since your last save is lost.";
            Border keep = Button("Keep playing", Paint.Solid(0x26, 255, 255, 255), close), yes = null;
            yes = Button("Force close", Paint.Solid(0xFF, 0xC9, 0x3A, 0x3A), () =>
            {
                string wrong = end();
                if (wrong == null) { close(); return; }
                _text.Text = wrong;
                _buttons.Children.Remove(yes);
                ((TextBlock)keep.Child).Text = "OK";
            });
            _buttons.Children.Add(keep);
            _buttons.Children.Add(yes);
            var rows = new StackPanel();
            rows.Children.Add(new TextBlock { Text = "Force close " + o.Name + "?", FontSize = 16, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
            rows.Children.Add(_text);
            rows.Children.Add(_buttons);
            Content = new Border
            {
                Width = 340, Padding = new Thickness(18, 16, 18, 16), CornerRadius = new CornerRadius(12), Background = Paint.Solid(0xF4, 15, 17, 24), BorderBrush = Paint.Solid(0x38, 255, 255, 255), BorderThickness = new Thickness(1),
                Child = rows, HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top,
            };
        }

        static Border Button(string text, Brush back, Action click)
        {
            var b = new Border { Background = back, CornerRadius = new CornerRadius(7), Padding = new Thickness(14, 7, 14, 8), Margin = new Thickness(0, 0, 8, 0), Cursor = Cursors.Hand, Child = new TextBlock { Text = text, FontSize = 13 } };
            System.Windows.Automation.AutomationProperties.SetName(b, text);
            b.MouseEnter += (s, e) => b.Opacity = 0.85;
            b.MouseLeave += (s, e) => b.Opacity = 1;
            b.MouseLeftButtonUp += (s, e) => click();
            return b;
        }
    }

    /// <summary>
    /// Settings over the game. It never takes the focus, so the game stays the window in use, and there's nothing to type.
    /// A change is drawn at once and told to the app ("set key=value;...", or "item key=0|1" for just this game), which keeps it.
    /// </summary>
    class SettingsPanel : Panel
    {
        const double Wide = 560;
        static readonly string[] Swatches =
        {
            "#ffffff", "#c8ccd4", "#8b909c", "#4a4f5c", "#101820", "#000000", "#ff5a5a", "#ff9f43", "#ffd84d", "#5dd662", "#00ff66", "#2fd6c3", "#4db2ff", "#5b6cff", "#b04dff", "#ff5fc4",
        };
        static readonly Brush White = Paint.Solid(0xFF, 255, 255, 255), Soft = Paint.Solid(0xA8, 255, 255, 255), Low = Paint.Solid(0x1E, 255, 255, 255), Lower = Paint.Solid(0x38, 255, 255, 255);

        readonly Options _o;
        readonly Action<string> _apply;
        readonly Action _close;
        readonly Brush _accent, _onAccent;
        readonly DispatcherTimer _soon = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(120) };
        string _waiting;
        StackPanel _rows;
        int _tab;

        public SettingsPanel(Options o, Action<string> apply, Action close) : base(o)
        {
            _o = o; _apply = apply; _close = close;
            Title = "Overlay settings";
            Foreground = White;
            _accent = Paint.Solid(0xFF, o.Accent.R, o.Accent.G, o.Accent.B);
            _onAccent = 0.299 * o.Accent.R + 0.587 * o.Accent.G + 0.114 * o.Accent.B > 150 ? Brushes.Black : White;
            _soon.Tick += (s, e) => { _soon.Stop(); Flush(); };
            Closed += (s, e) => _soon.Stop();
            Fill();
        }

        // ---- Changes ----

        /// <summary>look: for the helper's own options, when they differ from the setting.</summary>
        void Change(string key, string value, string look = null, bool item = false)
        {
            Flush();
            Program.Say((item ? "item " : "set ") + key + "=" + value);
            _apply(look ?? key + "=" + value);
            Fill();
            _apply("");   // placed again: it may be another size now
        }

        void Flush()
        {
            string look = _waiting;
            _waiting = null;
            if (look != null) _apply(look);
        }

        // ---- What's in it ----

        void Fill()
        {
            _rows = new StackPanel();
            var head = new DockPanel { Margin = new Thickness(0, 0, 0, 10) };
            Border x = Pill("✕", false, _close);
            DockPanel.SetDock(x, Dock.Right);
            head.Children.Add(x);
            var tabs = new StackPanel { Orientation = Orientation.Horizontal };
            tabs.Children.Add(Pill("Frame", _tab == 0, () => Show(0)));
            tabs.Children.Add(Pill("Overlays", _tab == 1, () => Show(1)));
            head.Children.Add(tabs);
            _rows.Children.Add(head);
            if (_tab == 0) FillFrame(); else FillOthers();
            _rows.Children.Add(new TextBlock { Text = "Changes are saved as you make them. The rest is in the app, under Settings, Extensions, Overlay.", FontSize = 11, Foreground = Soft, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 10, 0, 0) });
            Content = new Border
            {
                Width = Wide, Padding = new Thickness(16, 14, 16, 14), CornerRadius = new CornerRadius(12), Background = Paint.Solid(0xF4, 15, 17, 24), BorderBrush = Lower, BorderThickness = new Thickness(1),
                Child = _rows, HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top,
            };
        }

        void Show(int tab) { _tab = tab; Flush(); Fill(); _apply(""); }

        void FillFrame()
        {
            Choice("Game size", "percent", new[] { "98", "97", "96", "95", "94", "92", "90" }, new[] { "98%", "97%", "96%", "95%", "94%", "92%", "90%" });
            Choice("Position", "strip", new[] { "below", "above" }, new[] { "Stats below", "Stats above" });

            string border = _o.Text("border"), kind = border == "#000000" ? "black" : border.StartsWith("#") ? "color" : border;
            var kinds = new WrapPanel();
            foreach (string k in new[] { "tint", "black", "color", "fade" })
            {
                string value = k;
                kinds.Children.Add(Pill(k == "tint" ? "Dark" : k == "black" ? "Black" : k == "color" ? "A color" : "Fading edges", k == kind,
                    () => Change("border", value, "border=" + (value == "black" ? "#000000" : value == "color" ? _o.Text("borderColor") : value))));
            }
            Row("Border", kinds);
            if (kind == "color") Colored("", "color", border, c => "border=" + c + ";borderColor=" + c, null);
            if (kind == "fade")
            {
                Slider("Blur", "fadeBlur", 0, 100, "%");
                Slider("Reach", "fadeLength", 25, 300, "%");
                Slider("Fade speed", "fadeSpeed", 1, 10, "");
            }
            Colored("Text color", "textColor", _o.Text("text"), c => "text=" + c, Pill("Automatic", !_o.Text("text").StartsWith("#"), () => Change("text", "auto")));
            Switch("Inputs", "inputs", "Show your keys or controller", false);

            string[] parts = { "volume", "music", "mic", "shot" }, names = { "Game volume", "Music", "Microphone", "Screenshot" };
            var controls = new WrapPanel();
            for (int i = 0; i < parts.Length; i++)
            {
                string part = parts[i];
                controls.Children.Add(Pill(names[i], _o.StripControls.Contains(part), () =>
                    Change("stripControls", string.Join(",", parts.Where(a => _o.StripControls.Contains(a) != (a == part))))));
            }
            Row("Controls", controls);

            var figures = new WrapPanel();
            foreach (Figure f in Figure.All)
            {
                if (f.Id == "clock") continue;
                string id = f.Id;
                figures.Children.Add(Pill(f.Label, _o.StripItems.Contains(id), () =>
                    Change("stripItems", string.Join(",", Figure.All.Select(a => a.Id).Where(a => _o.StripItems.Contains(a) != (a == id))))));
            }
            Row("Figures", figures);
        }

        void FillOthers()
        {
            Switch("Monitor", "monitor", "Show the resource monitor in this game without the frame", true);
            Switch("Crosshair", "crosshair", "Show it in this game", true);
            Choice("Shape", "crossStyle", new[] { "cross", "cross-dot", "tee", "dot", "circle", "circle-dot" }, new[] { "Cross", "Cross and dot", "T", "Dot", "Circle", "Circle and dot" });
            Colored("Color", "crossColor", _o.Text("crossColor"), c => "crossColor=" + c, null);
            Slider("Size", "crossSize", 1, 60, "");
            Slider("Thickness", "crossThick", 1, 12, "");
            Slider("Gap", "crossGap", 0, 40, "");
            Slider("Opacity", "crossOpacity", 20, 100, "%");
            Switch("", "crossOutline", "Dark outline", false);
            Switch("Discord", "discord", "Show your voice channel in this game", true);
            Switch("", "discordNames", "Show names", false);
        }

        // ---- Controls ----

        void Row(string label, UIElement control)
        {
            var row = new DockPanel { Margin = new Thickness(0, 4, 0, 4) };
            var text = new TextBlock { Text = label, Width = 92, FontSize = 13, Foreground = Soft, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, 7, 0, 0) };
            DockPanel.SetDock(text, Dock.Left);
            row.Children.Add(text);
            row.Children.Add(control);
            _rows.Children.Add(row);
        }

        Border Pill(string text, bool on, Action click)
        {
            var b = new Border
            {
                Background = on ? _accent : Low, CornerRadius = new CornerRadius(7), Padding = new Thickness(10, 5, 10, 6), Margin = new Thickness(0, 2, 5, 3), Cursor = Cursors.Hand,
                Child = new TextBlock { Text = text, FontSize = 12.5, Foreground = on ? _onAccent : White },
            };
            System.Windows.Automation.AutomationProperties.SetName(b, text);
            b.MouseEnter += (s, e) => { if (!on) b.Background = Lower; };
            b.MouseLeave += (s, e) => { if (!on) b.Background = Low; };
            b.MouseLeftButtonUp += (s, e) => click();
            return b;
        }

        void Choice(string label, string key, string[] values, string[] names)
        {
            var all = new WrapPanel();
            for (int i = 0; i < values.Length; i++)
            {
                string value = values[i];
                all.Children.Add(Pill(names[i], _o.Text(key) == value, () => Change(key, value)));
            }
            Row(label, all);
        }

        void Switch(string label, string key, string text, bool item)
        {
            bool on = _o.Text(key) == "1";
            var all = new WrapPanel();
            all.Children.Add(Pill((on ? "✓  " : "") + text, on, () => Change(key, on ? "0" : "1", null, item)));
            Row(label, all);
        }

        void Colored(string label, string key, string now, Func<string, string> look, Border first)
        {
            var all = new WrapPanel();
            if (first != null) all.Children.Add(first);
            foreach (string c in Swatches)
            {
                string color = c;
                bool on = string.Equals(c, now, StringComparison.OrdinalIgnoreCase);
                Color fill = Program.ParseColor(c);
                var b = new Border
                {
                    Width = 24, Height = 24, CornerRadius = new CornerRadius(12), Margin = new Thickness(0, 3, 5, 3), Cursor = Cursors.Hand, Background = Paint.Solid(0xFF, fill.R, fill.G, fill.B),
                    BorderBrush = on ? _accent : Lower, BorderThickness = new Thickness(on ? 3 : 1),
                };
                System.Windows.Automation.AutomationProperties.SetName(b, key + " " + c);
                b.MouseLeftButtonUp += (s, e) => Change(key, color + (key == "textColor" ? ";text=color" : ""), look(color));
                all.Children.Add(b);
            }
            Row(label, all);
        }

        void Slider(string label, string key, int min, int max, string unit)
        {
            int value;
            if (!int.TryParse(_o.Text(key), out value)) value = min;
            var text = new TextBlock { Width = 46, FontSize = 12.5, TextAlignment = TextAlignment.Right, VerticalAlignment = VerticalAlignment.Center, Text = value + unit };
            var bar = new SliderBar(min, max, value, _accent, Lower) { Height = 26, Name = key };
            bar.Moved += v =>
            {
                text.Text = v + unit;
                _waiting = key + "=" + v;
                if (!_soon.IsEnabled) _soon.Start();
            };
            bar.Done += v => { Flush(); Program.Say("set " + key + "=" + v); };   // told once, when let go
            var both = new DockPanel();
            DockPanel.SetDock(text, Dock.Right);
            both.Children.Add(text);
            both.Children.Add(bar);
            Row(label, both);
        }
    }

    /// <summary>How far the song is. A click jumps there, if the player allows it.</summary>
    class ProgressLine : FrameworkElement
    {
        readonly Brush _accent, _track;
        double _part;
        bool _canJump;
        public event Action<double> Clicked = p => { };

        public ProgressLine(Brush accent, Brush track) { _accent = accent; _track = track; Name = "songTime"; }

        public void Set(double part, bool canJump)
        {
            _canJump = canJump;
            Cursor = canJump ? Cursors.Hand : null;
            if (Math.Abs(part - _part) * ActualWidth < 0.3) return;
            _part = part;
            InvalidateVisual();
        }

        public void ClickAt(double x) { if (_canJump && ActualWidth > 0) Clicked(x / ActualWidth); }
        protected override void OnMouseLeftButtonUp(MouseButtonEventArgs e) { ClickAt(e.GetPosition(this).X); }

        protected override void OnRender(DrawingContext d)
        {
            d.DrawRectangle(Paint.Ink(1), null, new Rect(0, 0, ActualWidth, ActualHeight));   // to be clicked anywhere
            double y = ActualHeight - 4;
            d.DrawRoundedRectangle(_track, null, new Rect(0, y, ActualWidth, 3), 1.5, 1.5);
            d.DrawRoundedRectangle(_accent, null, new Rect(0, y, ActualWidth * Math.Max(0, Math.Min(1, _part)), 3), 1.5, 1.5);
        }
    }

    class SliderBar : FrameworkElement
    {
        readonly int _min, _max;
        readonly Brush _accent, _track;
        int _value;
        bool _held;
        public event Action<int> Moved, Done;
        public bool Held { get { return _held; } }
        public void Follow(int value) { if (value == _value) return; _value = value; InvalidateVisual(); }

        public SliderBar(int min, int max, int value, Brush accent, Brush track)
        {
            _min = min; _max = max; _accent = accent; _track = track; _value = Math.Max(min, Math.Min(max, value));
            Cursor = Cursors.Hand;
        }

        public void MoveTo(double x)
        {
            int v = (int)Math.Round(_min + (_max - _min) * Math.Max(0, Math.Min(1, (x - 8) / Math.Max(1, ActualWidth - 16))));
            if (v == _value) return;
            _value = v;
            InvalidateVisual();
            if (Moved != null) Moved(v);
        }

        protected override void OnMouseLeftButtonDown(MouseButtonEventArgs e) { _held = true; CaptureMouse(); MoveTo(e.GetPosition(this).X); }
        protected override void OnMouseMove(MouseEventArgs e) { if (_held) MoveTo(e.GetPosition(this).X); }
        protected override void OnMouseLeftButtonUp(MouseButtonEventArgs e) { if (_held) ReleaseMouseCapture(); }
        protected override void OnLostMouseCapture(MouseEventArgs e) { if (!_held) return; _held = false; if (Done != null) Done(_value); }

        protected override void OnRender(DrawingContext d)
        {
            double y = ActualHeight / 2, x = 8 + (ActualWidth - 16) * (_value - _min) / Math.Max(1, _max - _min);
            d.DrawRectangle(Brushes.Transparent, null, new Rect(0, 0, ActualWidth, ActualHeight));   // to be clicked anywhere
            d.DrawRoundedRectangle(_track, null, new Rect(8, y - 2, Math.Max(0, ActualWidth - 16), 4), 2, 2);
            d.DrawRoundedRectangle(_accent, null, new Rect(8, y - 2, Math.Max(0, x - 8), 4), 2, 2);
            d.DrawEllipse(_accent, null, new Point(x, y), 8, 8);
        }
    }

    static class Paint
    {
        public static Brush Solid(byte a, byte r, byte g, byte b) { var x = new SolidColorBrush(Color.FromArgb(a, r, g, b)); x.Freeze(); return x; }

        /// <summary>What's written on the border: in the color picked for it, else white, or black on a light border.</summary>
        public static Brush Ink(byte a) { return Solid(a, _ink.R, _ink.G, _ink.B); }
        static Color _ink = Colors.White;
        public static Pen Line(byte a, double width) { var p = new Pen(Ink(a), width); p.Freeze(); return p; }
        public static bool LightBorder { get; private set; }
        public static void UseInkFor(Color border, Color? picked)
        {
            LightBorder = (0.299 * border.R + 0.587 * border.G + 0.114 * border.B) > 150;
            _ink = picked ?? (LightBorder ? Colors.Black : Colors.White);
        }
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
            if (show) ToTop();
        }
    }

    /// <summary>PC figures in a corner of the game: a list, or one line.</summary>
    class MonitorPanel : Overlay
    {
        readonly Dictionary<string, Tuple<FrameworkElement, TextBlock>> _rows = new Dictionary<string, Tuple<FrameworkElement, TextBlock>>();

        readonly TextBlock _note;
        readonly string _keys;
        readonly DateTime _hintUntil;

        public MonitorPanel(Options o, DateTime hintUntil) : base(o)
        {
            _keys = o.Text("monitorHint");
            _hintUntil = hintUntil;
            Foreground = Paint.Solid(0xFF, o.MonitorText.R, o.MonitorText.G, o.MonitorText.B);
            bool line = o.MonitorLayout == "line";
            var rows = new StackPanel { Orientation = line ? Orientation.Horizontal : Orientation.Vertical };
            foreach (Figure f in Figure.All)
            {
                if (!o.MonitorItems.Contains(f.Id)) continue;
                var value = new TextBlock { Text = "–", FontSize = 13, FontWeight = FontWeights.SemiBold, TextAlignment = TextAlignment.Right, MinWidth = line ? 0 : 74 };
                var row = new DockPanel { Margin = line ? new Thickness(7, 0, 7, 0) : new Thickness(0, 1, 0, 1) };
                var label = new TextBlock { Text = f.Label, FontSize = 12, Foreground = Paint.Solid(0xB8, o.MonitorText.R, o.MonitorText.G, o.MonitorText.B), Margin = new Thickness(0, 0, line ? 6 : 14, 0), VerticalAlignment = VerticalAlignment.Center };
                DockPanel.SetDock(label, Dock.Left);
                row.Children.Add(label);
                row.Children.Add(value);
                rows.Children.Add(row);
                _rows[f.Id] = Tuple.Create((FrameworkElement)row, value);
            }
            _note = new TextBlock { FontSize = 11, Foreground = Paint.Solid(0xB8, o.MonitorText.R, o.MonitorText.G, o.MonitorText.B), Margin = line ? new Thickness(7, 0, 7, 0) : new Thickness(0, 4, 0, 0), VerticalAlignment = VerticalAlignment.Center, Visibility = Visibility.Collapsed };
            rows.Children.Add(_note);
            Content = new Border
            {
                Background = Paint.Solid((byte)(255 * o.MonitorBack), 8, 10, 16), CornerRadius = new CornerRadius(7), Child = rows,
                Padding = line ? new Thickness(5, 5, 5, 6) : new Thickness(11, 7, 11, 8), LayoutTransform = new ScaleTransform(o.MonitorSize, o.MonitorSize),
                HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top,
            };
        }

        public void Update(Sample s)
        {
            foreach (Figure f in Figure.All)
            {
                Tuple<FrameworkElement, TextBlock> row;
                if (!_rows.TryGetValue(f.Id, out row) || s == null && f.Id != "clock") continue;
                row.Item1.Visibility = !f.Gpu || s.HasGpu ? Visibility.Visible : Visibility.Collapsed;
                row.Item2.Text = f.Text(s);
            }
            var notes = new List<string>();
            if (s != null && s.FpsHidden) notes.Add(s.Admin ? "FPS is hidden: the game\nruns as administrator" : "FPS is hidden: the game\ndoesn't let it be read");
            if (_keys != "" && DateTime.Now < _hintUntil) notes.Add(_keys + " hides this");
            _note.Text = string.Join("\n", notes);
            _note.Visibility = notes.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        }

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
        public bool FpsHidden, Admin;   // Windows won't let the helper read the game's frames, because it runs as administrator
        public double Cpu, Memory, MemoryUsedGb, DownMbps, Gpu, Vram, VramUsedGb;
        public double GpuWatts, GpuWattsPart, GpuMhz, GpuMhzPart, GpuFan = -1;
        public double Fps, FrameMs, LowFps;   // 0: not known
        public int GpuTemp;
        public bool HasGpu;
    }

    /// <summary>
    /// What the buttons in the strip work on: the game's volume and the microphone (Windows' Core Audio), and whatever plays
    /// music (Windows' media controls). All of it on a thread of its own, since any of these can take a moment to answer.
    /// </summary>
    class Controls
    {
        /// <summary>The volume of some programs, together.</summary>
        public class Sound
        {
            public volatile bool Has, Muted;
            public volatile int Volume = 100;
            public volatile HashSet<uint> Pids = new HashSet<uint>();
            public int ToSet = -1;   // -1: nothing
        }

        public readonly Sound Game = new Sound(), Player = new Sound();
        public volatile bool HasMic, MicMuted, HasMusic, Playing;
        public volatile string Song = "", Artist = "";
        public volatile Progress Time;   // null: the player doesn't say

        /// <summary>How far the song is. Players tell it now and then, so the seconds since are counted here.</summary>
        public class Progress
        {
            public TimeSpan Start, Length, Position;
            public DateTimeOffset At;
            public double Rate;   // 0: paused
            public bool CanJump;

            public TimeSpan Now
            {
                get
                {
                    double seconds = Position.TotalSeconds + Math.Max(0, (DateTimeOffset.Now - At).TotalSeconds) * Rate;
                    return TimeSpan.FromSeconds(Math.Max(0, Math.Min(Length.TotalSeconds, seconds)));
                }
            }
        }

        volatile Progress _jumped;

        /// <summary>After a jump Windows can go on telling the old time for some seconds, until the player gives it a new one.</summary>
        Progress AfterJump(Progress told)
        {
            Progress j = _jumped;
            if (j == null || told == null || told.At >= j.At || told.Length != j.Length || (DateTimeOffset.Now - j.At).TotalSeconds > 8) { _jumped = null; return told; }
            if (told.Rate != j.Rate) _jumped = j = new Progress { Start = j.Start, Length = j.Length, Position = j.Now, At = DateTimeOffset.Now, Rate = told.Rate, CanJump = true };   // paused or resumed since
            return j;
        }

        /// <summary>part: 0 the start, 1 the end.</summary>
        public void Jump(double part)
        {
            Progress t = Time;
            if (t == null || !t.CanJump) return;
            var to = TimeSpan.FromSeconds(t.Length.TotalSeconds * Math.Max(0, Math.Min(1, part)));
            Time = _jumped = new Progress { Start = t.Start, Length = t.Length, Position = to, At = DateTimeOffset.Now, Rate = t.Rate, CanJump = true };
            Changed();
            Do(() => Press("TryChangePlaybackPositionAsync", (t.Start + to).Ticks));
        }
        public volatile string[] Wanted;
        public event Action Changed = () => { };

        readonly Queue<Action> _todo = new Queue<Action>();
        readonly AutoResetEvent _wake = new AutoResetEvent(false);
        readonly Thread _thread;
        volatile bool _stop;
        bool _micByUs;
        Guid _context = Guid.Empty;

        public Controls(string[] wanted, HashSet<uint> pids)
        {
            Wanted = wanted; Game.Pids = pids;
            _thread = new Thread(Work) { IsBackground = true, Name = "Controls" };
            _thread.SetApartmentState(ApartmentState.MTA);
            _thread.Start();
        }

        /// <summary>A microphone muted here is turned on again: the button to do it with is gone.</summary>
        public void Stop()
        {
            _stop = true;
            _wake.Set();
            _thread.Join(1500);
        }

        public void SetVolume(Sound of, int v) { of.Volume = v; Interlocked.Exchange(ref of.ToSet, v); _wake.Set(); }
        public void Toggle(Sound of) { bool mute = of.Muted = !of.Muted; Changed(); Do(() => EachSession(of, s => s.SetMute(mute, ref _context))); }
        public void ToggleMic() { bool mute = MicMuted = !MicMuted; Changed(); Do(() => SetMic(mute)); }
        public void Previous() { Do(() => Press("TrySkipPreviousAsync")); }
        public void Next() { Do(() => Press("TrySkipNextAsync")); }
        public void PlayPause() { Playing = !Playing; Changed(); Do(() => Press("TryTogglePlayPauseAsync")); }

        void Do(Action what) { lock (_todo) _todo.Enqueue(what); _wake.Set(); }

        void Work()
        {
            while (!_stop)
            {
                Try(Look);
                Changed();
                // Look again in a second. What's asked for is done at once, and what it changed is seen a little later.
                for (int wait = 1000; !_stop && _wake.WaitOne(wait); wait = 300)
                {
                    foreach (Sound sound in new[] { Game, Player })
                    {
                        Sound of = sound;
                        int volume = Interlocked.Exchange(ref of.ToSet, -1);
                        if (volume >= 0) Try(() => EachSession(of, s => s.SetMasterVolume(volume / 100f, ref _context)));
                    }
                    while (true)
                    {
                        Action what;
                        lock (_todo) { if (_todo.Count == 0) break; what = _todo.Dequeue(); }
                        Try(what);
                    }
                }
            }
            if (_micByUs) Try(() => SetMic(false));
        }

        /// <summary>A device can be unplugged, or a player closed, in the middle of anything.</summary>
        static void Try(Action what) { try { what(); } catch (Exception) { } }

        void Look()
        {
            string[] wanted = Wanted;
            if (wanted.Contains("volume")) LookAt(Game);
            if (wanted.Contains("mic"))
            {
                bool has = false, off = false;
                Try(() => { var mic = Mic(); mic.GetMute(out off); has = true; Marshal.ReleaseComObject(mic); });
                HasMic = has; MicMuted = off;
                if (!off) _micByUs = false;   // turned on somewhere else
            }
            if (wanted.Contains("music")) try { LookAtMusic(); } catch (Exception) { HasMusic = false; }
        }

        void LookAt(Sound of)
        {
            float loudest = -1;
            bool muted = true;
            if (of.Pids.Count > 0) Try(() => EachSession(of, s =>
            {
                float v; bool m;
                s.GetMasterVolume(out v); s.GetMute(out m);
                loudest = Math.Max(loudest, v);
                muted &= m;
            }));
            of.Has = loudest >= 0;
            if (of.Has && Thread.VolatileRead(ref of.ToSet) < 0) { of.Volume = (int)Math.Round(loudest * 100); of.Muted = muted; }
        }

        // ---- Sound ----

        /// <summary>The programs' sounds, on whichever speakers or headphones they play them.</summary>
        static void EachSession(Sound of, Action<ISimpleAudioVolume> act)
        {
            HashSet<uint> pids = of.Pids;
            var devices = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            IMMDeviceCollection all;
            uint count;
            devices.EnumAudioEndpoints(0, 1, out all);   // eRender, DEVICE_STATE_ACTIVE
            all.GetCount(out count);
            for (uint i = 0; i < count; i++)
            {
                IMMDevice device;
                object manager;
                IAudioSessionEnumerator sessions;
                int n;
                all.Item(i, out device);
                Guid id = typeof(IAudioSessionManager2).GUID;
                device.Activate(ref id, 23, IntPtr.Zero, out manager);
                ((IAudioSessionManager2)manager).GetSessionEnumerator(out sessions);
                sessions.GetCount(out n);
                for (int k = 0; k < n; k++)
                {
                    object session;
                    uint pid;
                    sessions.GetSession(k, out session);
                    if (((IAudioSessionControl2)session).GetProcessId(out pid) >= 0 && pid != 0 && pids.Contains(pid)) act((ISimpleAudioVolume)session);
                    Marshal.ReleaseComObject(session);
                }
                foreach (object o in new object[] { sessions, manager, device }) Marshal.ReleaseComObject(o);
            }
            Marshal.ReleaseComObject(all);
            Marshal.ReleaseComObject(devices);
        }

        /// <summary>The microphone used for talking.</summary>
        static IAudioEndpointVolume Mic()
        {
            var devices = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            IMMDevice device;
            object volume;
            devices.GetDefaultAudioEndpoint(1, 2, out device);   // eCapture, eCommunications
            Guid id = typeof(IAudioEndpointVolume).GUID;
            device.Activate(ref id, 23, IntPtr.Zero, out volume);
            Marshal.ReleaseComObject(device);
            Marshal.ReleaseComObject(devices);
            return (IAudioEndpointVolume)volume;
        }

        void SetMic(bool mute)
        {
            var mic = Mic();
            mic.SetMute(mute, ref _context);
            _micByUs = mute;
            Marshal.ReleaseComObject(mic);
        }

        // ---- Music: by name, so the helper can be built without Windows' own type files, and runs without them ----

        const string Media = "Windows.Media.Control.GlobalSystemMediaTransportControls";
        object _manager;

        static Type Winrt(string name, string from) { return Type.GetType(name + ", " + from + ", ContentType=WindowsRuntime", true); }

        static object Wait(object operation, string result)
        {
            Type info = Winrt("Windows.Foundation.IAsyncInfo", "Windows.Foundation");
            int status = 0;
            for (int i = 0; i < 100 && (status = Convert.ToInt32(info.GetProperty("Status").GetValue(operation, null))) == 0; i++) Thread.Sleep(10);
            if (status != 1) throw new InvalidOperationException("No answer");
            Type of = result == null ? typeof(bool) : Winrt(Media + result, "Windows.Media.Control");
            return Winrt("Windows.Foundation.IAsyncOperation`1", "Windows.Foundation").MakeGenericType(of).GetMethod("GetResults").Invoke(operation, null);
        }

        object Current()
        {
            Type type = Winrt(Media + "SessionManager", "Windows.Media.Control");
            if (_manager == null) _manager = Wait(type.GetMethod("RequestAsync").Invoke(null, null), "SessionManager");
            return type.GetMethod("GetCurrentSession").Invoke(_manager, null);
        }

        static object Get(object of, string type, string name) { return Winrt(Media + type, "Windows.Media.Control").GetProperty(name).GetValue(of, null); }

        void LookAtMusic()
        {
            object player = Current();
            if (player == null) { HasMusic = false; return; }
            Type session = Winrt(Media + "Session", "Windows.Media.Control");
            object now = session.GetMethod("GetPlaybackInfo").Invoke(player, null);
            Playing = Convert.ToInt32(Get(now, "SessionPlaybackInfo", "PlaybackStatus")) == 4;
            try { Time = AfterJump(ProgressOf(session.GetMethod("GetTimelineProperties").Invoke(player, null), now)); } catch (Exception) { Time = null; }
            object song = Wait(session.GetMethod("TryGetMediaPropertiesAsync").Invoke(player, null), "SessionMediaProperties");
            FindPlayer((string)Get(player, "Session", "SourceAppUserModelId") ?? "");
            LookAt(Player);
            Song = (string)Get(song, "SessionMediaProperties", "Title") ?? "";
            Artist = (string)Get(song, "SessionMediaProperties", "Artist") ?? "";
            HasMusic = true;
        }

        Progress ProgressOf(object line, object playback)
        {
            const string Line = "SessionTimelineProperties";
            TimeSpan start = (TimeSpan)Get(line, Line, "StartTime"), length = (TimeSpan)Get(line, Line, "EndTime") - start;
            if (length.TotalSeconds < 1 || length.TotalHours > 24) return null;   // not told, or a live stream
            object rate = Get(playback, "SessionPlaybackInfo", "PlaybackRate");
            return new Progress
            {
                Start = start, Length = length, Position = (TimeSpan)Get(line, Line, "Position") - start, At = (DateTimeOffset)Get(line, Line, "LastUpdatedTime"),
                Rate = !Playing ? 0 : rate is double && (double)rate > 0 ? (double)rate : 1,
                CanJump = (bool)Get(Get(playback, "SessionPlaybackInfo", "Controls"), "SessionPlaybackControls", "IsPlaybackPositionEnabled"),
            };
        }

        // ---- Which program plays it ----

        string _player;
        DateTime _playerAt;

        /// <summary>
        /// Windows names the player by its app id: a program's name, a Store app's id, or one the program picked for its
        /// windows. Its sound can come from the program itself or from one it started, as browsers do.
        /// </summary>
        void FindPlayer(string id)
        {
            if (id == _player && (DateTime.Now - _playerAt).TotalSeconds < 5) return;
            if (id != _player) Player.Pids = new HashSet<uint>();
            _player = id;
            _playerAt = DateTime.Now;
            var all = Win32.Processes();
            string name = id == "308046B0AF4A39CB" ? "firefox" : id.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? Path.GetFileNameWithoutExtension(id) : id;
            var found = new HashSet<uint>(all.Where(p => string.Equals(Path.GetFileNameWithoutExtension(p.Exe), name, StringComparison.OrdinalIgnoreCase)).Select(p => p.Pid));
            if (found.Count == 0 && id.Contains("!")) found.UnionWith(all.Where(p => string.Equals(Win32.StoreId(p.Pid), id, StringComparison.OrdinalIgnoreCase)).Select(p => p.Pid));
            if (found.Count == 0) found = Win32.OwnersOf(id);
            // Everything of the same program (not the browser part other apps share), and what those started.
            var names = new HashSet<string>(all.Where(p => found.Contains(p.Pid) && !p.Exe.StartsWith("msedgewebview2", StringComparison.OrdinalIgnoreCase)).Select(p => p.Exe), StringComparer.OrdinalIgnoreCase);
            found.UnionWith(all.Where(p => names.Contains(p.Exe)).Select(p => p.Pid));
            for (int before = -1; before != found.Count;)
            {
                before = found.Count;
                found.UnionWith(all.Where(p => p.Parent != 0 && found.Contains(p.Parent) && !names.Contains("explorer.exe")).Select(p => p.Pid).ToList());
            }
            found.ExceptWith(Game.Pids);   // the game has its own slider
            Player.Pids = found;
        }

        void Press(string button, params object[] with)
        {
            object player = Current();
            if (player != null) Wait(Winrt(Media + "Session", "Windows.Media.Control").GetMethod(button).Invoke(player, with), null);
        }

        // ---- Core Audio ----

        [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator { }

        [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMMDeviceEnumerator
        {
            void EnumAudioEndpoints(int flow, int states, out IMMDeviceCollection devices);
            void GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
        }

        [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMMDeviceCollection
        {
            void GetCount(out uint count);
            void Item(uint i, out IMMDevice device);
        }

        [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMMDevice
        {
            void Activate(ref Guid id, int context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object made);
        }

        [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IAudioSessionManager2
        {
            void GetAudioSessionControl(IntPtr id, int flags, out IntPtr control);
            void GetSimpleAudioVolume(IntPtr id, int flags, out IntPtr volume);
            void GetSessionEnumerator(out IAudioSessionEnumerator sessions);
        }

        [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IAudioSessionEnumerator
        {
            void GetCount(out int count);
            void GetSession(int i, [MarshalAs(UnmanagedType.IUnknown)] out object session);
        }

        [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IAudioSessionControl2
        {
            void GetState(); void GetDisplayName(); void SetDisplayName(); void GetIconPath(); void SetIconPath();
            void GetGroupingParam(); void SetGroupingParam(); void RegisterNotification(); void UnregisterNotification();
            void GetSessionIdentifier(); void GetSessionInstanceIdentifier();
            [PreserveSig] int GetProcessId(out uint pid);
        }

        [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface ISimpleAudioVolume
        {
            void SetMasterVolume(float level, ref Guid context);
            void GetMasterVolume(out float level);
            void SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
            void GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
        }

        [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IAudioEndpointVolume
        {
            void RegisterControlChangeNotify(); void UnregisterControlChangeNotify(); void GetChannelCount();
            void SetMasterVolumeLevel(); void SetMasterVolumeLevelScalar(); void GetMasterVolumeLevel(); void GetMasterVolumeLevelScalar();
            void SetChannelVolumeLevel(); void SetChannelVolumeLevelScalar(); void GetChannelVolumeLevel(); void GetChannelVolumeLevelScalar();
            void SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
            void GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
        }
    }

    /// <summary>What the strip and the resource monitor can show. main.js and renderer.js list the same ids.</summary>
    class Figure
    {
        public string Id, Label;
        public bool Gpu;
        public Func<Sample, string> Text;
        public Func<Sample, double> Part;   // how full its bar is, 0 to 1

        Figure(string id, string label, bool gpu, Func<Sample, string> text, Func<Sample, double> part) { Id = id; Label = label; Gpu = gpu; Text = text; Part = part; }

        public static readonly Figure[] All =
        {
            new Figure("fps", "FPS", false, s => s.Fps > 0 ? s.Fps.ToString("0") : s.FpsHidden ? "hidden" : "–", s => s.Fps / Win32.RefreshRate),
            new Figure("low", "1% low", false, s => s.LowFps > 0 ? s.LowFps.ToString("0") : "–", s => s.LowFps / Win32.RefreshRate),
            new Figure("frametime", "Frame time", false, s => s.FrameMs > 0 ? s.FrameMs.ToString("0.0") + " ms" : "–", s => s.FrameMs / 33.3),
            new Figure("cpu", "CPU", false, s => string.Format("{0:0}%", s.Cpu * 100), s => s.Cpu),
            new Figure("gpu", "GPU", true, s => string.Format("{0:0}%", s.Gpu * 100), s => s.Gpu),
            new Figure("temp", "GPU temp", true, s => s.GpuTemp + "°C", s => s.GpuTemp / 100.0),
            new Figure("power", "GPU power", true, s => string.Format("{0:0} W", s.GpuWatts), s => s.GpuWattsPart),
            new Figure("gpuclock", "GPU clock", true, s => string.Format("{0:0} MHz", s.GpuMhz), s => s.GpuMhzPart),
            new Figure("fan", "GPU fan", true, s => s.GpuFan >= 0 ? string.Format("{0:0}%", s.GpuFan) : "–", s => s.GpuFan / 100),
            new Figure("vram", "VRAM", true, s => string.Format("{0:0.0} GB", s.VramUsedGb), s => s.Vram),
            new Figure("memory", "Memory", false, s => string.Format("{0:0.0} GB", s.MemoryUsedGb), s => s.Memory),
            new Figure("network", "Network", false, s => string.Format("{0:0.0} Mb/s", s.DownMbps), s => s.DownMbps / 1000),
            new Figure("clock", "Time", false, s => DateTime.Now.ToString("t"), s => 0),
        };
    }

    /// <summary>
    /// The frames a program shows, from the count Windows' graphics kernel keeps for each program: nothing goes into the
    /// game, and no administrator rights. Works for any graphics API. A game whose anti-cheat refuses even questions about
    /// it, or one run as administrator, stays unknown.
    /// </summary>
    class FrameCounter
    {
        class Source { public long Adapter; public int Id; public uint Last; }

        const double Span = 30;   // seconds the 1% low looks back
        readonly List<Source> _sources = new List<Source>();
        readonly Stopwatch _clock = Stopwatch.StartNew();
        readonly Queue<KeyValuePair<double, double>> _gaps = new Queue<KeyValuePair<double, double>>();   // when, how long (seconds)
        readonly object _lock = new object();
        IntPtr _process;
        uint _pid;
        bool _hidden, _admin;
        double _at;
        Thread _watcher;
        volatile bool _watch;

        public void Follow(uint pid)
        {
            if (pid == _pid) return;
            Stop();
            _pid = pid;
            _process = pid == 0 ? IntPtr.Zero : Win32.OpenProcess(0x400, false, pid);   // PROCESS_QUERY_INFORMATION
            _hidden = false;
            if (_process == IntPtr.Zero)
            {
                // It's there, but not for reading: it runs as administrator, or something like an anti-cheat guards it.
                IntPtr there = pid == 0 ? IntPtr.Zero : Win32.OpenProcess(0x1000, false, pid);   // PROCESS_QUERY_LIMITED_INFORMATION
                if (there == IntPtr.Zero) return;
                Win32.CloseHandle(there);
                _hidden = true;
                _admin = Win32.IsElevated(pid);
                return;
            }
            var list = new Adapters { Count = 16, Items = Marshal.AllocHGlobal(16 * 20) };
            try
            {
                if (D3DKMTEnumAdapters2(ref list) != 0) return;
                for (int i = 0; i < list.Count; i++)
                {
                    int handle = Marshal.ReadInt32(list.Items, i * 20);
                    D3DKMTCloseAdapter(ref handle);
                    for (int id = 0; id < Math.Max(1, Math.Min(16, Marshal.ReadInt32(list.Items, i * 20 + 12))); id++)
                    {
                        var s = new Source { Adapter = Marshal.ReadInt64(list.Items, i * 20 + 4), Id = id };
                        if (Count(s, out s.Last)) _sources.Add(s);
                    }
                }
            }
            finally { Marshal.FreeHGlobal(list.Items); }
            _at = _clock.Elapsed.TotalSeconds;
        }

        public void Stop()
        {
            _watch = false;
            if (_watcher != null) _watcher.Join();
            _watcher = null;
            _sources.Clear();
            _gaps.Clear();
            if (_process != IntPtr.Zero) Win32.CloseHandle(_process);
            _process = IntPtr.Zero;
            _pid = 0;
        }

        public void Read(Sample s, bool low)
        {
            double now = _clock.Elapsed.TotalSeconds, seconds = now - _at;
            _at = now;
            Source busiest = null;
            uint most = 0;
            foreach (var source in _sources)
            {
                uint count;
                if (!Count(source, out count)) continue;
                uint more = unchecked(count - source.Last);
                source.Last = count;
                if (more > most && more < 100000) { most = more; busiest = source; }   // on two graphics cards at once, both count the same frames
            }
            s.FpsHidden = _hidden;
            s.Admin = _hidden && _admin;
            if (most == 0 || seconds <= 0) return;
            s.Fps = most / seconds;
            s.FrameMs = 1000 / s.Fps;
            if (!low) { _watch = false; return; }
            if (_watcher == null || !_watcher.IsAlive)
            {
                _watch = true;
                _watcher = new Thread(() => Watch(busiest)) { IsBackground = true, Priority = ThreadPriority.AboveNormal };
                _watcher.Start();
            }
            lock (_lock)
            {
                if (_gaps.Count < 100) return;
                var worst = _gaps.Select(g => g.Value).OrderByDescending(g => g).Take(Math.Max(1, _gaps.Count / 100)).ToList();
                s.LowFps = Math.Min(s.Fps * 1.5, 1 / worst.Average());
            }
        }

        /// <summary>Times each frame, by looking at the count about every half millisecond.</summary>
        void Watch(Source source)
        {
            IntPtr timer = CreateWaitableTimerEx(IntPtr.Zero, null, 2, 0x1F0003);   // high resolution
            if (timer == IntPtr.Zero) return;
            try
            {
                double before = 0, frame = 0;
                uint last = 0;
                bool first = true;
                while (_watch)
                {
                    long due = -5000;
                    SetWaitableTimer(timer, ref due, 0, IntPtr.Zero, IntPtr.Zero, false);
                    WaitForSingleObject(timer, 100);
                    uint count;
                    if (!Count(source, out count)) return;
                    double now = _clock.Elapsed.TotalSeconds;
                    if (first) { first = false; last = count; }
                    else if (count != last)
                    {
                        double middle = (before + now) / 2;   // it came somewhere between the two looks
                        uint frames = unchecked(count - last);
                        last = count;
                        if (frame > 0 && middle - frame < 1)   // longer is a loading screen, or the game out of sight
                            lock (_lock)
                            {
                                for (uint i = 0; i < Math.Min(frames, 50); i++) _gaps.Enqueue(new KeyValuePair<double, double>(now, (middle - frame) / frames));
                                while (_gaps.Count > 0 && now - _gaps.Peek().Key > Span) _gaps.Dequeue();
                            }
                        frame = middle;
                    }
                    before = now;
                }
            }
            finally { Win32.CloseHandle(timer); }
        }

        [ThreadStatic] static byte[] _query;

        /// <summary>D3DKMT_QUERYSTATISTICS for a program and a display output: the first number of the answer is its frames.</summary>
        bool Count(Source s, out uint frames)
        {
            byte[] q = _query ?? (_query = new byte[808]);
            Array.Clear(q, 0, q.Length);
            q[0] = 8;   // D3DKMT_QUERYSTATISTICS_PROCESS_VIDPNSOURCE
            Buffer.BlockCopy(BitConverter.GetBytes(s.Adapter), 0, q, 4, 8);
            Buffer.BlockCopy(BitConverter.GetBytes(_process.ToInt64()), 0, q, 16, 8);
            q[800] = (byte)s.Id;
            bool ok = D3DKMTQueryStatistics(q) == 0;
            frames = ok ? BitConverter.ToUInt32(q, 24) : 0;
            return ok;
        }

        [StructLayout(LayoutKind.Sequential)] struct Adapters { public int Count; public IntPtr Items; }
        [DllImport("gdi32.dll")] static extern int D3DKMTEnumAdapters2(ref Adapters list);
        [DllImport("gdi32.dll")] static extern int D3DKMTCloseAdapter(ref int adapter);
        [DllImport("gdi32.dll")] static extern int D3DKMTQueryStatistics([In, Out] byte[] query);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "CreateWaitableTimerExW")] static extern IntPtr CreateWaitableTimerEx(IntPtr security, string name, uint flags, uint access);
        [DllImport("kernel32.dll")] static extern bool SetWaitableTimer(IntPtr timer, ref long due, int period, IntPtr done, IntPtr arg, bool resume);
        [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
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
                uint n, most;
                if (nvmlDeviceGetPowerUsage(_gpu, out n) == 0) { s.GpuWatts = n / 1000.0; if (nvmlDeviceGetEnforcedPowerLimit(_gpu, out most) == 0 && most > 0) s.GpuWattsPart = n / (double)most; }
                if (nvmlDeviceGetClockInfo(_gpu, 0, out n) == 0) { s.GpuMhz = n; if (nvmlDeviceGetMaxClockInfo(_gpu, 0, out most) == 0 && most > 0) s.GpuMhzPart = n / (double)most; }
                if (nvmlDeviceGetFanSpeed(_gpu, out n) == 0) s.GpuFan = n;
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
        [DllImport("nvml.dll")] static extern int nvmlDeviceGetPowerUsage(IntPtr device, out uint milliwatts);
        [DllImport("nvml.dll")] static extern int nvmlDeviceGetEnforcedPowerLimit(IntPtr device, out uint milliwatts);
        [DllImport("nvml.dll")] static extern int nvmlDeviceGetClockInfo(IntPtr device, int type, out uint mhz);
        [DllImport("nvml.dll")] static extern int nvmlDeviceGetMaxClockInfo(IntPtr device, int type, out uint mhz);
        [DllImport("nvml.dll")] static extern int nvmlDeviceGetFanSpeed(IntPtr device, out uint percent);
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
        public const uint SWP_NOSIZE = 1, SWP_NOMOVE = 2, SWP_NOZORDER = 4, SWP_NOACTIVATE = 0x10, SWP_FRAMECHANGED = 0x20, SWP_ASYNCWINDOWPOS = 0x4000, GW_OWNER = 4;
        public const int SW_HIDE = 0, SW_SHOWNOACTIVATE = 4, SW_RESTORE = 9;

        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] struct MonitorInfo { public int Size; public RECT Monitor, Work; public uint Flags; }
        /// <summary>How many times a second the main screen is drawn.</summary>
        public static double RefreshRate
        {
            get
            {
                if (_refresh > 0) return _refresh;
                IntPtr dc = GetDC(IntPtr.Zero);
                int rate = GetDeviceCaps(dc, 116);   // VREFRESH
                ReleaseDC(IntPtr.Zero, dc);
                return _refresh = rate > 1 ? rate : 60;
            }
        }
        static double _refresh;

        public static string ClassOf(IntPtr hwnd)
        {
            var sb = new StringBuilder(256);
            GetClassName(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        public struct Running { public uint Pid, Parent; public string Exe; }

        public static List<Running> Processes()
        {
            var list = new List<Running>();
            IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);   // TH32CS_SNAPPROCESS
            if (snapshot == new IntPtr(-1)) return list;
            try
            {
                var e = new PROCESSENTRY32 { Size = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
                for (bool ok = Process32First(snapshot, ref e); ok; ok = Process32Next(snapshot, ref e)) list.Add(new Running { Pid = e.Pid, Parent = e.Parent, Exe = e.Exe });
            }
            finally { CloseHandle(snapshot); }
            return list;
        }

        /// <summary>A process's program (null if Windows won't say) and when it started.</summary>
        public static void About(uint pid, out string path, out long started)
        {
            path = null;
            started = 0;
            IntPtr h = OpenProcess(0x1000, false, pid);   // PROCESS_QUERY_LIMITED_INFORMATION
            if (h == IntPtr.Zero) return;
            try
            {
                var sb = new StringBuilder(1024);
                int size = sb.Capacity;
                if (QueryFullProcessImageName(h, 0, sb, ref size)) path = sb.ToString();
                long a, b, c;
                GetProcessTimes(h, out started, out a, out b, out c);
            }
            finally { CloseHandle(h); }
        }

        public static bool Terminate(uint pid)
        {
            IntPtr h = OpenProcess(1, false, pid);   // PROCESS_TERMINATE
            if (h == IntPtr.Zero) return false;
            bool ok = TerminateProcess(h, 1);
            CloseHandle(h);
            return ok;
        }
        [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);

        /// <summary>Whether a window's program is frozen. Moving or changing such a window would freeze this one with it.</summary>
        [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr hWnd);

        /// <summary>A Store app's id for one of its processes, else null.</summary>
        public static string StoreId(uint pid)
        {
            IntPtr h = OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return null;
            try
            {
                var sb = new StringBuilder(256);
                int size = sb.Capacity;
                return GetApplicationUserModelId(h, ref size, sb) == 0 ? sb.ToString() : null;
            }
            finally { CloseHandle(h); }
        }

        /// <summary>The programs with a window that says it belongs to this app id.</summary>
        public static HashSet<uint> OwnersOf(string id)
        {
            var found = new HashSet<uint>();
            EnumWindows((hwnd, _) =>
            {
                Guid store = typeof(IPropertyStore).GUID;
                IPropertyStore values;
                if (!IsWindowVisible(hwnd) || SHGetPropertyStoreForWindow(hwnd, ref store, out values) != 0) return true;
                var key = new PropertyKey { Set = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Id = 5 };   // System.AppUserModel.ID
                var value = new PropVariant();
                if (values.GetValue(ref key, out value) == 0 && value.Type == 31 && string.Equals(Marshal.PtrToStringUni(value.Text), id, StringComparison.OrdinalIgnoreCase))
                {
                    uint pid;
                    GetWindowThreadProcessId(hwnd, out pid);
                    found.Add(pid);
                }
                PropVariantClear(ref value);
                Marshal.ReleaseComObject(values);
                return true;
            }, IntPtr.Zero);
            return found;
        }
        [StructLayout(LayoutKind.Sequential)] public struct PropertyKey { public Guid Set; public int Id; }
        [StructLayout(LayoutKind.Sequential)] public struct PropVariant { public ushort Type, A, B, C; public IntPtr Text, More; }
        [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        public interface IPropertyStore { [PreserveSig] int GetCount(out uint n); [PreserveSig] int GetAt(uint i, out PropertyKey key); [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value); }
        [DllImport("shell32.dll")] static extern int SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid id, out IPropertyStore store);
        [DllImport("ole32.dll")] static extern int PropVariantClear(ref PropVariant value);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetApplicationUserModelId(IntPtr process, ref int size, StringBuilder id);

        public static bool IsElevated(uint pid)
        {
            IntPtr h = OpenProcess(0x1000, false, pid), token;
            if (h == IntPtr.Zero) return false;
            try
            {
                if (!OpenProcessToken(h, 8, out token)) return false;   // TOKEN_QUERY
                int on, size;
                bool ok = GetTokenInformation(token, 20, out on, 4, out size);   // TokenElevation
                CloseHandle(token);
                return ok && on != 0;
            }
            finally { CloseHandle(h); }
        }
        [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int what, out int value, int size, out int needed);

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
        [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")] static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 e);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")] static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 e);
        [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
        [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hWnd, IntPtr dc);
        [DllImport("gdi32.dll")] static extern int GetDeviceCaps(IntPtr dc, int index);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder name, int max);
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

        /// <summary>What's on the screen there.</summary>
        public static BitmapSource Picture(Int32Rect r)
        {
            IntPtr screen = GetDC(IntPtr.Zero), dc = CreateCompatibleDC(screen), bitmap = CreateCompatibleBitmap(screen, r.Width, r.Height);
            try
            {
                IntPtr before = SelectObject(dc, bitmap);
                bool ok = BitBlt(dc, 0, 0, r.Width, r.Height, screen, r.X, r.Y, 0x00CC0020);   // SRCCOPY
                SelectObject(dc, before);
                if (!ok) throw new InvalidOperationException("Windows didn't give the picture");
                return new FormatConvertedBitmap(Imaging.CreateBitmapSourceFromHBitmap(bitmap, IntPtr.Zero, Int32Rect.Empty, BitmapSizeOptions.FromEmptyOptions()), PixelFormats.Bgr24, null, 0);
            }
            finally { DeleteObject(bitmap); DeleteDC(dc); ReleaseDC(IntPtr.Zero, screen); }
        }
        [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleBitmap(IntPtr dc, int w, int h);
        [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr what);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr what);
        [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr to, int x, int y, int w, int h, IntPtr from, int fx, int fy, uint how);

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
