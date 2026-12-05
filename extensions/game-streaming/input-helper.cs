// Game Streaming input helper (host). Built by input.js with the C# compiler
// that ships with Windows, and run only while a stream is on.
//
// No arguments: reads commands from stdin, one per line, and sends them to
// Windows with SendInput (to whatever window is in front, as a real keyboard
// and mouse would):
//   d <left> <top> <width> <height>   the streamed display, physical pixels
//   k <scancode> <extended 0|1> <down 1|0>
//   m <dx> <dy>                       relative mouse move
//   a <x 0-65535> <y 0-65535>         absolute position on the streamed display
//   b <button 0-4> <down 1|0>         left, right, middle, back, forward
//   w <vertical> <horizontal>         wheel, in WHEEL_DELTA units (120 = one notch)
//   r                                 release every key and button held
// Writes "ready" once started.
//
// close <folder> <grace seconds>: asks every process running from <folder> to
// close (like clicking its X), waits up to <grace> seconds, then ends the ones
// still running. Prints "closed <asked> <ended> <failed> <found>".
//
// idle: prints how many milliseconds ago this PC last got keyboard or mouse input.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class GlmStreamInput {
  const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
  const uint KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2, KEYEVENTF_SCANCODE = 0x8;
  const uint MOUSEEVENTF_MOVE = 0x1, MOUSEEVENTF_ABSOLUTE = 0x8000, MOUSEEVENTF_VIRTUALDESK = 0x4000;
  const uint MOUSEEVENTF_WHEEL = 0x800, MOUSEEVENTF_HWHEEL = 0x1000;
  static readonly uint[] BUTTON_DOWN = { 0x2, 0x8, 0x20, 0x80, 0x80 };
  static readonly uint[] BUTTON_UP = { 0x4, 0x10, 0x40, 0x100, 0x100 };
  static readonly uint[] BUTTON_DATA = { 0, 0, 0, 1, 2 };

  [StructLayout(LayoutKind.Sequential)]
  struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)]
  struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)]
  struct INPUT { public uint type; public InputUnion u; }

  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref uint size);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [StructLayout(LayoutKind.Sequential)]
  struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);

  static readonly HashSet<int> heldKeys = new HashSet<int>();   // scancode | extended << 8
  static readonly HashSet<int> heldButtons = new HashSet<int>();
  static int dispLeft, dispTop, dispWidth = 1, dispHeight = 1;

  static void Send(INPUT input) {
    SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
  }

  static void Key(int scan, bool extended, bool down) {
    var input = new INPUT { type = INPUT_KEYBOARD };
    input.u.ki.wScan = (ushort)scan;
    input.u.ki.dwFlags = KEYEVENTF_SCANCODE | (extended ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP);
    Send(input);
    int id = scan | (extended ? 0x100 : 0);
    if (down) heldKeys.Add(id); else heldKeys.Remove(id);
  }

  static void Mouse(int dx, int dy, uint data, uint flags) {
    var input = new INPUT { type = INPUT_MOUSE };
    input.u.mi.dx = dx;
    input.u.mi.dy = dy;
    input.u.mi.mouseData = data;
    input.u.mi.dwFlags = flags;
    Send(input);
  }

  static void Button(int b, bool down) {
    if (b < 0 || b > 4) return;
    Mouse(0, 0, BUTTON_DATA[b], down ? BUTTON_DOWN[b] : BUTTON_UP[b]);
    if (down) heldButtons.Add(b); else heldButtons.Remove(b);
  }

  static void Absolute(int x, int y) {
    // A point on the streamed display, mapped onto the whole virtual desktop (0-65535).
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77);
    int vw = Math.Max(2, GetSystemMetrics(78)), vh = Math.Max(2, GetSystemMetrics(79));
    double px = dispLeft + (x / 65535.0) * (dispWidth - 1);
    double py = dispTop + (y / 65535.0) * (dispHeight - 1);
    int ax = (int)Math.Round((px - vx) * 65535.0 / (vw - 1));
    int ay = (int)Math.Round((py - vy) * 65535.0 / (vh - 1));
    Mouse(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
  }

  static void ReleaseAll() {
    foreach (int id in new List<int>(heldKeys)) Key(id & 0xFF, (id & 0x100) != 0, false);
    foreach (int b in new List<int>(heldButtons)) Button(b, false);
  }

  static int Int(string[] parts, int i, int min, int max) {
    int v;
    if (i >= parts.Length || !int.TryParse(parts[i], out v)) return 0;
    return Math.Max(min, Math.Min(max, v));
  }

  static void Handle(string line) {
    var p = line.Split(' ');
    switch (p[0]) {
      case "d":
        dispLeft = Int(p, 1, -100000, 100000); dispTop = Int(p, 2, -100000, 100000);
        dispWidth = Math.Max(1, Int(p, 3, 1, 100000)); dispHeight = Math.Max(1, Int(p, 4, 1, 100000));
        break;
      case "k": Key(Int(p, 1, 1, 0xFF), Int(p, 2, 0, 1) == 1, Int(p, 3, 0, 1) == 1); break;
      case "m": Mouse(Int(p, 1, -10000, 10000), Int(p, 2, -10000, 10000), 0, MOUSEEVENTF_MOVE); break;
      case "a": Absolute(Int(p, 1, 0, 65535), Int(p, 2, 0, 65535)); break;
      case "b": Button(Int(p, 1, 0, 4), Int(p, 2, 0, 1) == 1); break;
      case "w": {
        int v = Int(p, 1, -12000, 12000), h = Int(p, 2, -12000, 12000);
        if (v != 0) Mouse(0, 0, unchecked((uint)v), MOUSEEVENTF_WHEEL);
        if (h != 0) Mouse(0, 0, unchecked((uint)h), MOUSEEVENTF_HWHEEL);
        break;
      }
      case "r": ReleaseAll(); break;
    }
  }

  static string ProcessPath(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (h == IntPtr.Zero) return null;
    try {
      var name = new StringBuilder(1024);
      uint size = (uint)name.Capacity;
      return QueryFullProcessImageName(h, 0, name, ref size) ? name.ToString() : null;
    } finally { CloseHandle(h); }
  }

  static int Close(string folder, int graceSeconds) {
    string dir = Path.GetFullPath(folder).TrimEnd('\\', '/').ToLowerInvariant() + "\\";
    int self = Process.GetCurrentProcess().Id;
    var targets = new List<Process>();
    foreach (var p in Process.GetProcesses()) {
      if (p.Id == self) continue;
      string path = ProcessPath(p.Id);
      if (path != null && path.ToLowerInvariant().StartsWith(dir)) targets.Add(p);
    }
    int asked = 0, ended = 0, failed = 0;
    foreach (var p in targets) {
      try { if (p.CloseMainWindow()) asked++; } catch { }
    }
    var deadline = DateTime.UtcNow.AddSeconds(graceSeconds);
    while (DateTime.UtcNow < deadline && targets.Exists(t => { try { return !t.HasExited; } catch { return false; } })) {
      Thread.Sleep(250);
    }
    foreach (var p in targets) {
      try {
        if (!p.HasExited) { p.Kill(); ended++; }
      } catch { failed++; }
    }
    Console.WriteLine("closed " + asked + " " + ended + " " + failed + " " + targets.Count);
    return 0;
  }

  static int Main(string[] args) {
    // Physical pixels, so the display rectangle and the virtual desktop agree.
    try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); } catch { SetProcessDPIAware(); }
    if (args.Length >= 1 && args[0] == "close") {
      int grace;
      if (args.Length < 2 || !int.TryParse(args.Length > 2 ? args[2] : "20", out grace)) grace = 20;
      return Close(args[1], Math.Max(0, Math.Min(120, grace)));
    }
    if (args.Length >= 1 && args[0] == "idle") {
      var info = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };
      if (!GetLastInputInfo(ref info)) return 1;
      Console.WriteLine(unchecked((uint)Environment.TickCount - info.dwTime));
      return 0;
    }
    Console.WriteLine("ready");
    Console.Out.Flush();
    string line;
    try {
      while ((line = Console.ReadLine()) != null) {
        if (line.Length > 0 && line.Length < 200) Handle(line);
      }
    } finally {
      ReleaseAll(); // the stream ended: never leave a key held down
    }
    return 0;
  }
}
