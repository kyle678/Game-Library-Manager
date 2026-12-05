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
//                                     and let the pointer go (mouse commands keep it on the
//                                     streamed display until the helper exits)
//   g <pad 0-3> <buttons> <lt> <rt> <lx> <ly> <rx> <ry>
//                                     a virtual Xbox 360 controller's state (XUSB_REPORT
//                                     values); the pad is plugged in on first use
//   gx <pad 0-3>                      unplug that virtual controller
//   front                             bring the game back to the front if it's behind
//                                     something (as a click does, without clicking)
//   f <folder>                        the game's folder: from then on, input only while the
//                                     game is in front, never keys that leave it, no absolute
//                                     moves, the pointer kept inside the game's window and
//                                     clicks only on the game's own windows (see WatchGame);
//                                     and the standard arrow blank while it isn't the pointer
//                                     shown, so the capture can't draw it (see StartArrowGuard);
//                                     it reports fg, procs, rects (see GameRegion) and uac lines
// Writes "ready" once started, and "pad-error <text>" if controllers can't be
// made (ViGEmBus missing).
//
// Controllers go through the ViGEmBus driver (github.com/nefarius/ViGEmBus),
// spoken to directly with DeviceIoControl; the layouts follow its BusShared.h
// and Common.h (MIT). Unplugging happens on "gx" and, by the driver, when this
// process exits.
//
// cursor: reads "h 1" / "h 0" and hides or shows this PC's pointer (see CursorMode).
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

  // ---------- ViGEmBus ----------
  [StructLayout(LayoutKind.Sequential)]
  struct SP_DEVICE_INTERFACE_DATA { public int cbSize; public Guid InterfaceClassGuid; public int Flags; public IntPtr Reserved; }
  [DllImport("setupapi.dll", SetLastError = true)]
  static extern IntPtr SetupDiGetClassDevs(ref Guid guid, IntPtr enumerator, IntPtr parent, int flags);
  [DllImport("setupapi.dll", SetLastError = true)]
  static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr info, ref Guid guid, int index, ref SP_DEVICE_INTERFACE_DATA data);
  [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr set, ref SP_DEVICE_INTERFACE_DATA data, IntPtr detail, int size, out int required, IntPtr info);
  [DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(IntPtr h, uint code, byte[] input, int inSize, IntPtr output, int outSize, out int returned, IntPtr overlapped);

  static readonly Guid VIGEM_BUS = new Guid("96E42B22-F5E9-42F8-B043-ED0F932F014F");
  // CTL_CODE(FILE_DEVICE_BUS_EXTENDER 0x2A, 0x801 + n, METHOD_BUFFERED, FILE_WRITE_DATA)
  const uint IOCTL_VIGEM_PLUGIN_TARGET = 0x2AA004, IOCTL_VIGEM_UNPLUG_TARGET = 0x2AA008;
  const uint IOCTL_VIGEM_CHECK_VERSION = 0x2AA00C, IOCTL_VIGEM_WAIT_DEVICE_READY = 0x2AA010;
  const uint IOCTL_XUSB_SUBMIT_REPORT = 0x2AA808;
  static IntPtr bus = IntPtr.Zero;
  static bool busFailed;
  static readonly int[] padSerial = new int[4]; // 0: not plugged in
  static readonly bool[] padFresh = new bool[4]; // plugged in, no report taken yet

  static string BusPath() {
    Guid guid = VIGEM_BUS;
    IntPtr set = SetupDiGetClassDevs(ref guid, IntPtr.Zero, IntPtr.Zero, 0x12); // DIGCF_PRESENT | DIGCF_DEVICEINTERFACE
    if (set == new IntPtr(-1)) return null;
    try {
      var data = new SP_DEVICE_INTERFACE_DATA { cbSize = Marshal.SizeOf(typeof(SP_DEVICE_INTERFACE_DATA)) };
      if (!SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref guid, 0, ref data)) return null;
      int required;
      SetupDiGetDeviceInterfaceDetail(set, ref data, IntPtr.Zero, 0, out required, IntPtr.Zero);
      IntPtr detail = Marshal.AllocHGlobal(required);
      try {
        Marshal.WriteInt32(detail, IntPtr.Size == 8 ? 8 : 6); // cbSize of SP_DEVICE_INTERFACE_DETAIL_DATA_W
        if (!SetupDiGetDeviceInterfaceDetail(set, ref data, detail, required, out required, IntPtr.Zero)) return null;
        return Marshal.PtrToStringUni(detail + 4);
      } finally { Marshal.FreeHGlobal(detail); }
    } finally { SetupDiDestroyDeviceInfoList(set); }
  }

  static bool Ioctl(uint code, byte[] input) {
    int returned;
    return DeviceIoControl(bus, code, input, input.Length, IntPtr.Zero, 0, out returned, IntPtr.Zero);
  }

  static byte[] Pair(int a, int b) {
    var buf = new byte[8];
    BitConverter.GetBytes(a).CopyTo(buf, 0);
    BitConverter.GetBytes(b).CopyTo(buf, 4);
    return buf;
  }

  static bool OpenBus() {
    if (bus != IntPtr.Zero) return true;
    if (busFailed) return false;
    busFailed = true;
    string path = BusPath();
    if (path == null) { PadError("ViGEmBus is not installed"); return false; }
    IntPtr h = CreateFile(path, 0xC0000000, 3, IntPtr.Zero, 3, 0x80, IntPtr.Zero); // read/write, share read/write, OPEN_EXISTING
    if (h == new IntPtr(-1)) { PadError("ViGEmBus could not be opened (error " + Marshal.GetLastWin32Error() + ")"); return false; }
    bus = h;
    if (!Ioctl(IOCTL_VIGEM_CHECK_VERSION, Pair(8, 1))) { // VIGEM_CHECK_VERSION { Size, VIGEM_COMMON_VERSION }
      PadError("this ViGEmBus version isn't supported");
      CloseHandle(bus);
      bus = IntPtr.Zero;
      return false;
    }
    busFailed = false;
    return true;
  }

  static void PadError(string text) {
    Console.WriteLine("pad-error " + text);
    Console.Out.Flush();
  }

  static bool PlugIn(int pad) {
    if (padSerial[pad] != 0) return true;
    if (!OpenBus()) return false;
    for (int serial = 1; serial <= 16; serial++) {
      // VIGEM_PLUGIN_TARGET { ULONG Size, ULONG SerialNo, VIGEM_TARGET_TYPE TargetType (Xbox360Wired = 0), USHORT VendorId, USHORT ProductId }
      var plug = new byte[16];
      BitConverter.GetBytes(16).CopyTo(plug, 0);
      BitConverter.GetBytes(serial).CopyTo(plug, 4);
      BitConverter.GetBytes((ushort)0x045E).CopyTo(plug, 12);
      BitConverter.GetBytes((ushort)0x028E).CopyTo(plug, 14);
      if (!Ioctl(IOCTL_VIGEM_PLUGIN_TARGET, plug)) continue; // serial in use (maybe by another program)
      if (!Ioctl(IOCTL_VIGEM_WAIT_DEVICE_READY, Pair(8, serial)) && Marshal.GetLastWin32Error() != 87) {
        Ioctl(IOCTL_VIGEM_UNPLUG_TARGET, Pair(8, serial)); // 87: driver older than 1.17, no waiting needed
        PadError("the virtual controller didn't start");
        return false;
      }
      padSerial[pad] = serial;
      padFresh[pad] = true;
      return true;
    }
    PadError("no free virtual controller slot");
    return false;
  }

  static void Unplug(int pad) {
    if (padSerial[pad] == 0) return;
    Ioctl(IOCTL_VIGEM_UNPLUG_TARGET, Pair(8, padSerial[pad]));
    padSerial[pad] = 0;
  }

  static void Pad(int pad, int buttons, int lt, int rt, int lx, int ly, int rx, int ry) {
    if (!PlugIn(pad)) return;
    // XUSB_SUBMIT_REPORT { ULONG Size, ULONG SerialNo, XUSB_REPORT { USHORT wButtons, BYTE lt, BYTE rt, SHORT lx, ly, rx, ry } }
    var report = new byte[20];
    BitConverter.GetBytes(20).CopyTo(report, 0);
    BitConverter.GetBytes(padSerial[pad]).CopyTo(report, 4);
    BitConverter.GetBytes((ushort)buttons).CopyTo(report, 8);
    report[10] = (byte)lt;
    report[11] = (byte)rt;
    BitConverter.GetBytes((short)lx).CopyTo(report, 12);
    BitConverter.GetBytes((short)ly).CopyTo(report, 14);
    BitConverter.GetBytes((short)rx).CopyTo(report, 16);
    BitConverter.GetBytes((short)ry).CopyTo(report, 18);
    // Access denied: the pad was unplugged meanwhile, plug it in again next time. Other errors
    // (such as right after plugging in, before Windows has started the pad) are passing.
    bool fresh = padFresh[pad];
    padFresh[pad] = false;
    for (int tries = fresh ? 25 : 1; tries > 0; tries--) {
      if (Ioctl(IOCTL_XUSB_SUBMIT_REPORT, report)) return;
      if (Marshal.GetLastWin32Error() == 5) { padSerial[pad] = 0; return; }
      if (tries > 1) Thread.Sleep(20); // just plugged in: give Windows a moment to start it
    }
  }

  static void NeutralPads() {
    for (int i = 0; i < 4; i++) if (padSerial[i] != 0) Pad(i, 0, 0, 0, 0, 0, 0, 0);
  }

  static readonly HashSet<int> heldKeys = new HashSet<int>();   // scancode | extended << 8
  static readonly HashSet<int> heldButtons = new HashSet<int>();
  static int dispLeft, dispTop, dispWidth = 1, dispHeight = 1;
  static bool haveDisplay;

  // ---------- keeping the pointer on the streamed display ----------
  // The person watching sees only this display, so the pointer mustn't wander
  // onto another one. ClipCursor before each mouse command: Windows drops a
  // clip when the foreground window changes, and a game may set its own. A
  // game's own clip inside the display is left alone.
  [StructLayout(LayoutKind.Sequential)]
  struct RECT { public int left, top, right, bottom; }
  [DllImport("user32.dll")] static extern bool ClipCursor(ref RECT rect);
  [DllImport("user32.dll", EntryPoint = "ClipCursor")] static extern bool ClipCursorNone(IntPtr none);
  [DllImport("user32.dll")] static extern bool GetClipCursor(out RECT rect);
  static bool clipped;

  static RECT DisplayRect() {
    return new RECT { left = dispLeft, top = dispTop, right = dispLeft + dispWidth, bottom = dispTop + dispHeight };
  }

  [StructLayout(LayoutKind.Sequential)]
  struct POINT { public int x, y; }
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT rect);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);

  /**
   * Where the pointer may go: the streamed display, and for a game only the
   * inside of its window in front (so it can't reach the taskbar, the desktop
   * or the title bar's buttons).
   */
  static RECT AllowedRect() {
    RECT want = DisplayRect();
    if (gameDir == null) return want;
    IntPtr h = GetForegroundWindow();
    RECT client;
    if (h == IntPtr.Zero || !GetClientRect(h, out client)) return want;
    var tl = new POINT { x = client.left, y = client.top };
    var br = new POINT { x = client.right, y = client.bottom };
    if (!ClientToScreen(h, ref tl) || !ClientToScreen(h, ref br)) return want;
    var r = new RECT {
      left = Math.Max(want.left, tl.x), top = Math.Max(want.top, tl.y),
      right = Math.Min(want.right, br.x), bottom = Math.Min(want.bottom, br.y),
    };
    return r.right > r.left && r.bottom > r.top ? r : want;
  }

  /** For a game: whether the window under the pointer is one of the game's own. */
  static bool PointerOnGame() {
    if (gameDir == null) return true;
    POINT p;
    if (!GetCursorPos(out p)) return false;
    IntPtr h = WindowFromPoint(p);
    if (h == IntPtr.Zero) return false;
    IntPtr root = GetAncestor(h, 2); // GA_ROOT
    int pid;
    GetWindowThreadProcessId(root != IntPtr.Zero ? root : h, out pid);
    return IsGamePid(pid);
  }

  static RECT clipRect;

  static void KeepOnDisplay() {
    if (!haveDisplay) return;
    RECT want = AllowedRect(), now;
    if (!GetClipCursor(out now)) return;
    bool inside = now.left >= want.left && now.top >= want.top && now.right <= want.right && now.bottom <= want.bottom;
    if (inside) return;
    ClipCursor(ref want);
    clipRect = want;
    clipped = true;
  }

  /** Let the pointer go again, unless someone else has clipped it since. */
  static void LetGo() {
    if (!clipped) return;
    clipped = false;
    RECT want = clipRect, now;
    if (GetClipCursor(out now) && now.left == want.left && now.top == want.top && now.right == want.right && now.bottom == want.bottom) {
      ClipCursorNone(IntPtr.Zero);
    }
  }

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

  // ---------- only the game ----------
  // After "f <game folder>", input reaches the host only while a window of a
  // program from that folder is in front; keys that would switch away from it
  // are never sent. A thread watches the front window and the game's
  // programs and reports "fg 1" / "fg 0" (the game is / isn't in front) and
  // "procs <n>" (how many of its programs run) when they change.
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  delegate bool EnumWindowsProc(IntPtr h, IntPtr param);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc proc, IntPtr param);

  static string gameDir;            // lower case, ends with '\'; null: no game set
  static volatile bool gameFront;
  static DateTime lastFocusTry = DateTime.MinValue;
  static readonly object focusLock = new object();

  static bool IsGamePid(int pid) {
    string path = ProcessPath(pid);
    return path != null && gameDir != null && path.ToLowerInvariant().StartsWith(gameDir);
  }

  static int CountGameProcesses() {
    int n = 0, self = Process.GetCurrentProcess().Id;
    foreach (var p in Process.GetProcesses()) {
      if (p.Id != self && IsGamePid(p.Id)) n++;
      p.Dispose();
    }
    return n;
  }

  /** The game's main window: a visible, unowned top-level window of one of its programs. */
  static IntPtr GameWindow() {
    IntPtr found = IntPtr.Zero;
    var seen = new Dictionary<int, bool>();
    EnumWindows((h, param) => {
      if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true; // GW_OWNER
      int pid;
      GetWindowThreadProcessId(h, out pid);
      bool game;
      if (!seen.TryGetValue(pid, out game)) seen[pid] = game = IsGamePid(pid);
      if (!game) return true;
      found = h;
      return false;
    }, IntPtr.Zero);
    return found;
  }

  /** Bring the game back to the front (at most once a second). */
  static void FocusGame() {
    lock (focusLock) {
      if ((DateTime.UtcNow - lastFocusTry).TotalMilliseconds < 1000) return;
      lastFocusTry = DateTime.UtcNow;
      IntPtr h = GameWindow();
      if (h == IntPtr.Zero) return;
      if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
      // Windows lets a program take the front only right after input; a tap of Alt counts.
      Key(0x38, false, true);
      Key(0x38, false, false);
      SetForegroundWindow(h);
    }
  }

  // ---------- what of the screen is the game ----------
  // Every 100 ms: the parts of the streamed display covered by the game's own
  // windows and by nothing else on top of them, as "rects full" (the game
  // fills the display), "rects 0" (none of it) or "rects <n> x0 y0 x1 y1 ..."
  // (pixels from the display's top left). capture.js blacks out the rest, so
  // a windowed launcher doesn't show the desktop around it.
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT value, int size);
  [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] static extern int DwmGetWindowAttributeInt(IntPtr h, int attr, out int value, int size);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT rect);
  const int WS_EX_TRANSPARENT = 0x20;

  static readonly Dictionary<int, bool> gamePidCache = new Dictionary<int, bool>();
  static bool IsGamePidCached(int pid) {
    bool game;
    if (!gamePidCache.TryGetValue(pid, out game)) gamePidCache[pid] = game = IsGamePid(pid);
    return game;
  }

  /** The window as drawn (without Windows 10/11's invisible resize border). */
  static bool VisibleBounds(IntPtr h, out RECT r) {
    if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) == 0) return true; // DWMWA_EXTENDED_FRAME_BOUNDS
    return GetWindowRect(h, out r);
  }

  static bool Overlaps(RECT a, RECT b) {
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  }

  static RECT Intersect(RECT a, RECT b) {
    return new RECT { left = Math.Max(a.left, b.left), top = Math.Max(a.top, b.top), right = Math.Min(a.right, b.right), bottom = Math.Min(a.bottom, b.bottom) };
  }

  /** a minus b: up to four pieces. */
  static IEnumerable<RECT> Minus(RECT a, RECT b) {
    if (!Overlaps(a, b)) { yield return a; yield break; }
    if (b.top > a.top) yield return new RECT { left = a.left, top = a.top, right = a.right, bottom = b.top };
    if (b.bottom < a.bottom) yield return new RECT { left = a.left, top = b.bottom, right = a.right, bottom = a.bottom };
    int top = Math.Max(a.top, b.top), bottom = Math.Min(a.bottom, b.bottom);
    if (b.left > a.left) yield return new RECT { left = a.left, top = top, right = b.left, bottom = bottom };
    if (b.right < a.right) yield return new RECT { left = b.right, top = top, right = a.right, bottom = bottom };
  }

  static string GameRegion() {
    if (!haveDisplay) return "rects 0";
    RECT disp = DisplayRect();
    var covered = new List<RECT>(); // windows above, in front-to-back order
    var shown = new List<RECT>();
    bool tooMany = false;
    EnumWindows((h, param) => { // top of the Z order first
      if (!IsWindowVisible(h) || IsIconic(h)) return true;
      int cloaked;
      if (DwmGetWindowAttributeInt(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true; // DWMWA_CLOAKED
      RECT r;
      if (!VisibleBounds(h, out r)) return true;
      r = Intersect(r, disp);
      if (r.right <= r.left || r.bottom <= r.top) return true;
      int pid;
      GetWindowThreadProcessId(h, out pid);
      if (IsGamePidCached(pid)) {
        var pieces = new List<RECT> { r };
        foreach (RECT c in covered) {
          var next = new List<RECT>();
          foreach (RECT piece in pieces) next.AddRange(Minus(piece, c));
          pieces = next;
          if (pieces.Count == 0) break;
        }
        shown.AddRange(pieces);
        if (shown.Count > 64) { tooMany = true; return false; }
        covered.Add(r); // game windows further back are behind this one
      } else if ((GetWindowLong(h, -20) & WS_EX_TRANSPARENT) == 0) {
        covered.Add(r); // click-through overlays (drawn over the game) don't hide it
      }
      return true;
    }, IntPtr.Zero);
    if (tooMany) shown = new List<RECT>(); // can't tell what's what: show nothing
    long area = 0;
    foreach (RECT r in shown) area += (long)(r.right - r.left) * (r.bottom - r.top);
    if (area >= (long)dispWidth * dispHeight) return "rects full";
    var sb = new StringBuilder("rects " + shown.Count);
    foreach (RECT r in shown) {
      sb.Append(' ').Append(r.left - disp.left).Append(' ').Append(r.top - disp.top)
        .Append(' ').Append(r.right - disp.left).Append(' ').Append(r.bottom - disp.top);
    }
    return sb.ToString();
  }

  /** Windows' admin prompt is up (consent.exe): it can't be seen or answered from the stream. */
  static bool AdminPromptShown() {
    var found = Process.GetProcessesByName("consent");
    foreach (var p in found) p.Dispose();
    return found.Length > 0;
  }

  static void WatchGame() {
    IntPtr lastWindow = new IntPtr(-1);
    bool lastFront = false, reported = false, focusedOnce = false, lastPrompt = false;
    int lastCount = -1, tick = 0;
    string lastRegion = null;
    while (true) {
      IntPtr h = GetForegroundWindow();
      if (h != lastWindow) {
        lastWindow = h;
        int pid;
        GetWindowThreadProcessId(h, out pid);
        bool front = h != IntPtr.Zero && IsGamePid(pid);
        gameFront = front;
        if (front) focusedOnce = true; // it has been in front: from now on only a click brings it back
        if (front != lastFront || !reported) {
          lastFront = front;
          reported = true;
          Console.WriteLine(front ? "fg 1" : "fg 0");
          Console.Out.Flush();
        }
      }
      string region = GameRegion();
      if (region != lastRegion) {
        lastRegion = region;
        Console.WriteLine(region);
        Console.Out.Flush();
      }
      if (tick % 5 == 0) { // every 0.5 s
        bool prompt = AdminPromptShown();
        if (prompt != lastPrompt) {
          lastPrompt = prompt;
          Console.WriteLine(prompt ? "uac 1" : "uac 0");
          Console.Out.Flush();
        }
      }
      if (tick++ % 20 == 0) { // every 2 s
        gamePidCache.Clear(); // process ids get reused
        int n = CountGameProcesses();
        if (n != lastCount) {
          lastCount = n;
          Console.WriteLine("procs " + n);
          Console.Out.Flush();
        }
        // The game started behind another window: bring it forward, once, at the start.
        if (!focusedOnce && n > 0 && !gameFront && GameWindow() != IntPtr.Zero) {
          focusedOnce = true;
          FocusGame();
          lastWindow = new IntPtr(-1);
        }
      }
      Thread.Sleep(100);
    }
  }

  static bool Held(int scan, bool extended) { return heldKeys.Contains(scan | (extended ? 0x100 : 0)); }
  static bool AltHeld() { return Held(0x38, false) || Held(0x38, true); }
  static bool CtrlHeld() { return Held(0x1D, false) || Held(0x1D, true); }

  /** Keys that would leave the game: the Windows keys, Alt+Tab, Alt+Esc, Ctrl+Esc (and Ctrl+Shift+Esc). */
  static bool LeavesGame(int scan, bool extended) {
    if (extended && (scan == 0x5B || scan == 0x5C)) return true;
    if (scan == 0x0F && !extended && AltHeld()) return true;
    if (scan == 0x01 && !extended && (AltHeld() || CtrlHeld())) return true;
    return false;
  }

  static bool InputAllowed() { return gameDir == null || gameFront; }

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
        haveDisplay = true;
        break;
      case "f":
        if (gameDir == null && line.Length > 2) {
          gameDir = Path.GetFullPath(line.Substring(2)).TrimEnd('\\', '/').ToLowerInvariant() + "\\";
          new Thread(WatchGame) { IsBackground = true }.Start();
          StartArrowGuard();
        }
        break;
      case "k": {
        int scan = Int(p, 1, 1, 0xFF);
        bool ext = Int(p, 2, 0, 1) == 1, down = Int(p, 3, 0, 1) == 1;
        if (!down) { if (Held(scan, ext)) Key(scan, ext, false); break; } // a release always gets through
        if (InputAllowed() && (gameDir == null || !LeavesGame(scan, ext))) Key(scan, ext, true); // no game: a whole desktop, every key
        break;
      }
      case "m": if (InputAllowed()) { KeepOnDisplay(); Mouse(Int(p, 1, -10000, 10000), Int(p, 2, -10000, 10000), 0, MOUSEEVENTF_MOVE); } break;
      // Absolute moves are for a shared desktop only; a game stream never gets them.
      case "a": if (gameDir == null) { KeepOnDisplay(); Absolute(Int(p, 1, 0, 65535), Int(p, 2, 0, 65535)); } break;
      case "b": {
        int b = Int(p, 1, 0, 4);
        bool down = Int(p, 2, 0, 1) == 1;
        if (!down) { if (heldButtons.Contains(b)) Button(b, false); break; }
        if (InputAllowed()) {
          KeepOnDisplay();
          if (PointerOnGame()) Button(b, true); // never a click on something that isn't the game
        }
        else FocusGame(); // a click while the game is behind something: bring it back
        break;
      }
      case "w": {
        if (!InputAllowed()) break;
        int v = Int(p, 1, -12000, 12000), h = Int(p, 2, -12000, 12000);
        if (v != 0) Mouse(0, 0, unchecked((uint)v), MOUSEEVENTF_WHEEL);
        if (h != 0) Mouse(0, 0, unchecked((uint)h), MOUSEEVENTF_HWHEEL);
        break;
      }
      case "r": ReleaseAll(); NeutralPads(); LetGo(); break;
      case "front": if (gameDir != null && !gameFront) FocusGame(); break;
      case "g":
        // The Guide button opens the Xbox Game Bar, outside the game: never sent.
        if (InputAllowed()) {
          Pad(Int(p, 1, 0, 3), Int(p, 2, 0, 0xFFFF) & ~0x0400, Int(p, 3, 0, 255), Int(p, 4, 0, 255),
            Int(p, 5, -32768, 32767), Int(p, 6, -32768, 32767), Int(p, 7, -32768, 32767), Int(p, 8, -32768, 32767));
        } else {
          int pad = Int(p, 1, 0, 3);
          if (padSerial[pad] != 0) Pad(pad, 0, 0, 0, 0, 0, 0, 0);
        }
        break;
      case "gx": Unplug(Int(p, 1, 0, 3)); break;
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

  // ---------- hiding this PC's pointer (client) ----------
  // "cursor" mode, on the PC watching a stream: "h 1" swaps every standard
  // Windows pointer for a blank one, "h 0" puts the user's own pointers back
  // (SPI_SETCURSORS reloads their scheme). They're also put back when stdin
  // closes (the stream window or the app went away) and when this mode
  // starts, in case an earlier run was killed while they were blank.
  static readonly uint[] SYSTEM_CURSORS = {
    32512, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651,
  };
  [DllImport("user32.dll")] static extern IntPtr CreateCursor(IntPtr inst, int x, int y, int w, int h, byte[] and, byte[] xor);
  [DllImport("user32.dll")] static extern IntPtr CopyIcon(IntPtr icon);
  [DllImport("user32.dll")] static extern bool DestroyCursor(IntPtr cursor);
  [DllImport("user32.dll")] static extern bool SetSystemCursor(IntPtr cursor, uint id);
  [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint action, uint param, IntPtr pv, uint winIni);
  static bool cursorsBlank;

  static void BlankCursors() {
    if (cursorsBlank) return;
    var and = new byte[32 * 4];
    for (int i = 0; i < and.Length; i++) and[i] = 0xFF; // keep the screen as it is
    var xor = new byte[32 * 4];                          // and draw nothing
    IntPtr blank = CreateCursor(IntPtr.Zero, 0, 0, 32, 32, and, xor);
    if (blank == IntPtr.Zero) return;
    foreach (uint id in SYSTEM_CURSORS) SetSystemCursor(CopyIcon(blank), id); // takes ownership of the copy
    DestroyCursor(blank);
    cursorsBlank = true;
  }

  static void RestoreCursors() {
    SystemParametersInfo(0x57, 0, IntPtr.Zero, 0); // SPI_SETCURSORS
    cursorsBlank = false;
  }

  // ---------- no stand-in arrow in a game stream (host) ----------
  // When the pointer is hidden (as games do), the screen capture (WebRTC's
  // cursor monitor) draws the standard arrow in its place, taking that arrow's
  // picture at the moment the pointer hides. So the client saw a Windows arrow
  // this PC's screen didn't show, on top of the game's own pointer or none.
  // While a game streams, the standard arrow is kept blank whenever it isn't
  // the pointer actually shown, and put back as soon as something shows it
  // (a WinEvent hook on the pointer, and a check every 50 ms).
  const uint OCR_NORMAL = 32512;
  const uint EVENT_OBJECT_SHOW = 0x8002, EVENT_OBJECT_NAMECHANGE = 0x800C, WINEVENT_OUTOFCONTEXT = 0;
  const int OBJID_CURSOR = -9;
  [StructLayout(LayoutKind.Sequential)]
  struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public POINT pt; }
  [StructLayout(LayoutKind.Sequential)]
  struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }
  delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);
  [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO info);
  [DllImport("user32.dll")] static extern IntPtr LoadCursor(IntPtr inst, IntPtr name);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc proc, uint pid, uint thread, uint flags);
  [DllImport("user32.dll")] static extern bool PeekMessage(out MSG msg, IntPtr hwnd, uint min, uint max, uint remove);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG msg);
  [DllImport("user32.dll")] static extern uint MsgWaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint ms, uint wake);
  static readonly object arrowLock = new object();
  static WinEventProc arrowHook; // kept here so it isn't collected
  static IntPtr standardArrow;
  static bool arrowBlank, arrowGuardStopped;

  static void StartArrowGuard() {
    standardArrow = LoadCursor(IntPtr.Zero, new IntPtr(OCR_NORMAL)); // the same handle whether blank or not
    if (standardArrow == IntPtr.Zero) return;
    RestoreCursors(); // an earlier run may have been killed while the arrow was blank
    new Thread(() => {
      arrowHook = (hook, ev, hwnd, idObject, idChild, thread, time) => { if (idObject == OBJID_CURSOR) CheckArrow(); };
      SetWinEventHook(EVENT_OBJECT_SHOW, EVENT_OBJECT_NAMECHANGE, IntPtr.Zero, arrowHook, 0, 0, WINEVENT_OUTOFCONTEXT);
      MSG msg;
      while (!arrowGuardStopped) {
        CheckArrow();
        MsgWaitForMultipleObjects(0, null, false, 50, 0x04FF); // QS_ALLINPUT: the hook's events come as messages
        while (PeekMessage(out msg, IntPtr.Zero, 0, 0, 1)) DispatchMessage(ref msg); // PM_REMOVE
      }
    }) { IsBackground = true }.Start();
  }

  static void CheckArrow() {
    var info = new CURSORINFO { cbSize = Marshal.SizeOf(typeof(CURSORINFO)) };
    if (!GetCursorInfo(ref info)) return;
    bool arrowShown = (info.flags & 1) != 0 && info.hCursor == standardArrow; // CURSOR_SHOWING
    lock (arrowLock) {
      if (arrowGuardStopped || arrowShown != arrowBlank) return;
      if (arrowShown) RestoreCursors();
      else {
        var and = new byte[32 * 4];
        for (int i = 0; i < and.Length; i++) and[i] = 0xFF;
        IntPtr blank = CreateCursor(IntPtr.Zero, 0, 0, 32, 32, and, new byte[32 * 4]);
        if (blank == IntPtr.Zero) return;
        SetSystemCursor(CopyIcon(blank), OCR_NORMAL); // takes ownership of the copy
        DestroyCursor(blank);
      }
      arrowBlank = !arrowShown;
    }
  }

  static void StopArrowGuard() {
    lock (arrowLock) {
      arrowGuardStopped = true;
      if (arrowBlank) RestoreCursors();
      arrowBlank = false;
    }
  }

  static int CursorMode() {
    RestoreCursors();
    Console.WriteLine("ready");
    Console.Out.Flush();
    try {
      string line;
      while ((line = Console.ReadLine()) != null) {
        if (line == "h 1") BlankCursors();
        else if (line == "h 0") { if (cursorsBlank) RestoreCursors(); }
      }
    } finally {
      RestoreCursors();
    }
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
    if (args.Length >= 1 && args[0] == "cursor") return CursorMode();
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
        if (line.Length > 0 && line.Length < 1100) Handle(line);
      }
    } finally {
      ReleaseAll(); // the stream ended: never leave a key held down
      LetGo();
      StopArrowGuard(); // the standard arrow back as it was
      for (int i = 0; i < 4; i++) Unplug(i);
      if (bus != IntPtr.Zero) CloseHandle(bus);
    }
    return 0;
  }
}
