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
//   g4 <pad 0-3> <buttons> <special> <lt> <rt> <lx> <ly> <rx> <ry>
//                                     a virtual DualShock 4's state (DS4_REPORT values:
//                                     wButtons with the d-pad hat in its low 4 bits, bSpecial,
//                                     everything else 0-255, sticks centred at 128). A pad slot
//                                     is one kind at a time: "g" on a DualShock 4 slot (or "g4"
//                                     on an Xbox one) unplugs it and plugs in the other kind
//   gx <pad 0-3>                      unplug that virtual controller
//   front                             bring the game back to the front if it's behind
//                                     something (as a click does, without clicking)
//   t <x 0-65535> <y 0-65535>         a tap (Phone Streaming): with a game set, a left click
//                                     there, only if that point is on the game's own window in
//                                     front (see Tap)
//   p 0                               before "f": keep every Windows pointer blank for the whole
//                                     stream, so the capture never draws one (Phone Streaming);
//                                     prints "pointer-hidden" once done
//   f <folder>                        the game's folder: from then on, input only while the
//                                     game is in front, never keys that leave it, no absolute
//                                     moves, the pointer kept inside the game's window and
//                                     clicks only on the game's own windows (see WatchGame);
//                                     and the standard arrow blank while it isn't the pointer
//                                     shown, so the capture can't draw it (see StartArrowGuard);
//                                     it reports fg, procs, rects (see GameRegion), away
//                                     (see MoveToDisplay), display-untrusted and uac lines
//   fx <exact exe path>               repeatable, before or after "f": a program outside the
//                                     game's folder that is also the game (a custom launch
//                                     command's program, such as an emulator). Only processes
//                                     whose image is exactly that file count: never its folder,
//                                     and not the processes it starts. Refused (prints
//                                     "fx-refused <path>") for Windows' own programs, shells and
//                                     the like (see AddGameExe). It never turns a desktop
//                                     stream into a game stream: only "f" does that.
//   fill 1 | fill 0                   with "f": make the game's main window in front borderless
//                                     and the size of the streamed monitor, or put it back as it
//                                     was (also done as the helper exits); prints "fill <on | off |
//                                     already | not-front | none | changed | failed>" (see Fill)
//   fskey <scancode> <extended 0|1> ...
//                                     with "f": press the game's full screen shortcut (up to
//                                     three of Ctrl, Alt, Shift and then one key), only while
//                                     the game is in front, with the picture black until its
//                                     window has changed; prints "fill <pressed | not-front |
//                                     refused | failed>" (see FullscreenKey)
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
// audio <folder> [<exact exe path> ...]: the sound of the programs running from
// <folder> or from exactly one of those files only (and of the programs they
// start), as raw 48 kHz 16-bit stereo on stdout, without break; silence when
// they play nothing. Reads "fx <path>" lines on stdin to add a program later.
// Text notes go to stderr (see AudioMode).
//
// close <folder> <grace seconds> [<exact exe path> ...]: asks every process
// running from <folder> or from exactly one of those files to close (like
// clicking its X), waits up to <grace> seconds, then ends the ones still
// running. Prints "closed <asked> <ended> <failed> <found>".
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
  // IOCTL_DS4_SUBMIT_REPORT = BUSENUM_W_IOCTL(IOCTL_VIGEM_BASE + 0x202): 0x801 + 0x202 = 0xA03
  // (ViGEmClient include/ViGEm/km/BusShared.h at cb8c9f4, the sdk submodule of ViGEmBus master d986e1d).
  const uint IOCTL_DS4_SUBMIT_REPORT = 0x2AA80C;
  // VIGEM_TARGET_TYPE (Common.h): Xbox360Wired = 0, DualShock4Wired = 2 (1 skipped on purpose).
  const int TARGET_X360 = 0, TARGET_DS4 = 2;
  static IntPtr bus = IntPtr.Zero;
  static bool busFailed;
  static readonly int[] padSerial = new int[4]; // 0: not plugged in
  static readonly int[] padType = new int[4];   // what's plugged in there: TARGET_X360 or TARGET_DS4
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

  // A pad slot holds one kind of controller: asked for the other kind, the old one is
  // unplugged first and the new one plugged in (games see a controller swapped).
  static bool PlugIn(int pad, int type) {
    if (padSerial[pad] != 0 && padType[pad] == type) return true;
    if (padSerial[pad] != 0) Unplug(pad);
    if (!OpenBus()) return false;
    for (int serial = 1; serial <= 16; serial++) {
      // VIGEM_PLUGIN_TARGET { ULONG Size, ULONG SerialNo, VIGEM_TARGET_TYPE TargetType, USHORT VendorId, USHORT ProductId }
      // Vendor and product as ViGEmClient sets them: 045E:028E (Xbox 360), 054C:05C4 (DualShock 4 v1).
      var plug = new byte[16];
      BitConverter.GetBytes(16).CopyTo(plug, 0);
      BitConverter.GetBytes(serial).CopyTo(plug, 4);
      BitConverter.GetBytes(type).CopyTo(plug, 8);
      BitConverter.GetBytes((ushort)(type == TARGET_DS4 ? 0x054C : 0x045E)).CopyTo(plug, 12);
      BitConverter.GetBytes((ushort)(type == TARGET_DS4 ? 0x05C4 : 0x028E)).CopyTo(plug, 14);
      if (!Ioctl(IOCTL_VIGEM_PLUGIN_TARGET, plug)) continue; // serial in use (maybe by another program)
      if (!Ioctl(IOCTL_VIGEM_WAIT_DEVICE_READY, Pair(8, serial)) && Marshal.GetLastWin32Error() != 87) {
        Ioctl(IOCTL_VIGEM_UNPLUG_TARGET, Pair(8, serial)); // 87: driver older than 1.17, no waiting needed
        PadError("the virtual controller didn't start");
        return false;
      }
      padSerial[pad] = serial;
      padType[pad] = type;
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
    if (!PlugIn(pad, TARGET_X360)) return;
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
    Submit(pad, IOCTL_XUSB_SUBMIT_REPORT, report);
  }

  /**
   * DS4_SUBMIT_REPORT for a DualShock 4 pad. Layout from BusShared.h / Common.h (see
   * IOCTL_DS4_SUBMIT_REPORT): { ULONG Size, ULONG SerialNo, DS4_REPORT Report } where
   * DS4_REPORT (natural packing, not inside the pshpack1 blocks) is
   *   0 bThumbLX  1 bThumbLY  2 bThumbRX  3 bThumbRY   (0-255, 0x80 centred, up/left = 0)
   *   4 USHORT wButtons: d-pad hat in bits 0-3 (0 north, clockwise to 7 north-west, 8 none),
   *     square 1<<4, cross 1<<5, circle 1<<6, triangle 1<<7, L1 1<<8, R1 1<<9, L2 1<<10,
   *     R2 1<<11, share 1<<12, options 1<<13, L3 1<<14, R3 1<<15
   *   6 bSpecial: PS 1<<0, touchpad click 1<<1   7 bTriggerL   8 bTriggerR   (+1 padding)
   * so sizeof(DS4_REPORT) = 10 and sizeof(DS4_SUBMIT_REPORT) = 20, the Size the driver checks.
   */
  static byte[] Ds4Report(int serial, int buttons, int special, int lt, int rt, int lx, int ly, int rx, int ry) {
    if ((buttons & 0xF) > 8) buttons = (buttons & ~0xF) | 8; // not a direction: none
    var report = new byte[20];
    BitConverter.GetBytes(20).CopyTo(report, 0);
    BitConverter.GetBytes(serial).CopyTo(report, 4);
    report[8] = (byte)lx;
    report[9] = (byte)ly;
    report[10] = (byte)rx;
    report[11] = (byte)ry;
    BitConverter.GetBytes((ushort)buttons).CopyTo(report, 12);
    report[14] = (byte)special;
    report[15] = (byte)lt;
    report[16] = (byte)rt;
    return report;
  }

  static void Pad4(int pad, int buttons, int special, int lt, int rt, int lx, int ly, int rx, int ry) {
    if (!PlugIn(pad, TARGET_DS4)) return;
    Submit(pad, IOCTL_DS4_SUBMIT_REPORT, Ds4Report(padSerial[pad], buttons, special, lt, rt, lx, ly, rx, ry));
  }

  static void Submit(int pad, uint code, byte[] report) {
    // Access denied: the pad was unplugged meanwhile, plug it in again next time. Other errors
    // (such as right after plugging in, before Windows has started the pad) are passing.
    bool fresh = padFresh[pad];
    padFresh[pad] = false;
    for (int tries = fresh ? 25 : 1; tries > 0; tries--) {
      if (Ioctl(code, report)) return;
      if (Marshal.GetLastWin32Error() == 5) { padSerial[pad] = 0; return; }
      if (tries > 1) Thread.Sleep(20); // just plugged in: give Windows a moment to start it
    }
  }

  // A pad at rest, as whichever kind it is: no buttons, sticks centred, no d-pad direction.
  static void NeutralPad(int pad) {
    if (padSerial[pad] == 0) return;
    if (padType[pad] == TARGET_DS4) Pad4(pad, 8, 0, 0, 0, 0x80, 0x80, 0x80, 0x80);
    else Pad(pad, 0, 0, 0, 0, 0, 0, 0);
  }

  static void NeutralPads() {
    for (int i = 0; i < 4; i++) NeutralPad(i);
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

  // ---------- which monitor is streamed ----------
  // The display rectangle comes from Electron (DIPs turned into pixels). The
  // game's region is only trusted when that rectangle is really one monitor of
  // this PC, as this helper (per-monitor DPI aware) sees it: then it's snapped
  // to that monitor's exact pixels and dispMonitor is that monitor. Otherwise
  // (mixed DPI rounding gone wrong, a display unplugged) a game stream shows
  // nothing at all.
  [StructLayout(LayoutKind.Sequential)]
  struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [DllImport("user32.dll")] static extern IntPtr MonitorFromRect(ref RECT r, uint flags);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr mon, ref MONITORINFO info);
  const uint MONITOR_DEFAULTTONULL = 0, MONITOR_DEFAULTTONEAREST = 2;
  static volatile bool dispTrusted;
  static IntPtr dispMonitor = IntPtr.Zero;

  static bool MonitorRect(IntPtr mon, out RECT whole, out RECT work) {
    var mi = new MONITORINFO { cbSize = Marshal.SizeOf(typeof(MONITORINFO)) };
    bool ok = mon != IntPtr.Zero && GetMonitorInfo(mon, ref mi);
    whole = mi.rcMonitor;
    work = mi.rcWork;
    return ok;
  }

  /** Match the display rectangle to a monitor (within 2 pixels, for rounding); see above. */
  static void FindDisplayMonitor() {
    RECT d = DisplayRect(), m, work;
    IntPtr mon = MonitorFromRect(ref d, MONITOR_DEFAULTTONULL);
    bool ok = MonitorRect(mon, out m, out work)
      && Math.Abs(m.left - d.left) <= 2 && Math.Abs(m.top - d.top) <= 2
      && Math.Abs(m.right - d.right) <= 2 && Math.Abs(m.bottom - d.bottom) <= 2;
    if (ok) {
      dispLeft = m.left; dispTop = m.top;
      dispWidth = Math.Max(1, m.right - m.left); dispHeight = Math.Max(1, m.bottom - m.top);
      dispMonitor = mon;
    }
    dispTrusted = ok;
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
    return GameWindowAt(p);
  }

  static bool GameWindowAt(POINT p) {
    IntPtr h = WindowFromPoint(p);
    if (h == IntPtr.Zero) return false;
    IntPtr root = GetAncestor(h, 2); // GA_ROOT
    int pid;
    GetWindowThreadProcessId(root != IntPtr.Zero ? root : h, out pid);
    return IsGamePid(pid);
  }

  static RECT clipRect;
  static readonly object clipLock = new object(); // the input thread and WatchGame both clip

  static bool SameRect(RECT a, RECT b) {
    return a.left == b.left && a.top == b.top && a.right == b.right && a.bottom == b.bottom;
  }

  /**
   * Clip the pointer to AllowedRect. Our own clip always follows the game's
   * window as it is now (it may have grown or shrunk since, e.g. the game left
   * or entered full screen): never a stale rectangle. A game's own clip inside
   * the allowed rectangle is left alone.
   */
  static void KeepOnDisplay() {
    if (!haveDisplay) return;
    lock (clipLock) {
      RECT want = AllowedRect(), now;
      if (!GetClipCursor(out now)) return;
      bool ours = clipped && SameRect(now, clipRect);
      if (ours && SameRect(now, want)) return;
      bool inside = now.left >= want.left && now.top >= want.top && now.right <= want.right && now.bottom <= want.bottom;
      if (inside && !ours) return; // the game's own, tighter clip
      ClipCursor(ref want);
      clipRect = want;
      clipped = true;
    }
  }

  /** Let the pointer go again, unless someone else has clipped it since. */
  static void LetGo() {
    lock (clipLock) {
      if (!clipped) return;
      clipped = false;
      RECT want = clipRect, now;
      if (GetClipCursor(out now) && SameRect(now, want)) ClipCursorNone(IntPtr.Zero);
    }
  }

  /**
   * From WatchGame, after each look at the windows: while our clip is on, it
   * follows the game's window at once (not only at the next mouse move), and
   * it's let go as soon as input isn't allowed (the game isn't in front, it's
   * on another monitor, the stream is paused), so this PC's pointer is never
   * kept inside a window that isn't the game's, or inside an old rectangle.
   */
  static void FollowClip() {
    if (!clipped) return;
    if (!InputAllowed()) { LetGo(); return; }
    KeepOnDisplay();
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

  /**
   * A tap on the phone's picture: a left click at that point of the streamed
   * display, only inside the game's window in front and only on one of the
   * game's own windows there. Anything else is ignored.
   */
  static void Tap(int x, int y) {
    if (!haveDisplay || gameDir == null) return;
    var pt = new POINT {
      x = (int)Math.Round(dispLeft + (x / 65535.0) * (dispWidth - 1)),
      y = (int)Math.Round(dispTop + (y / 65535.0) * (dispHeight - 1)),
    };
    RECT r = AllowedRect();
    if (pt.x < r.left || pt.x >= r.right || pt.y < r.top || pt.y >= r.bottom) { TapNote("outside", pt); return; }
    if (!GameWindowAt(pt)) { TapNote("not-game", pt); return; }
    KeepOnDisplay();
    Absolute(x, y);
    Thread.Sleep(30); // let the window see the pointer arrive (hover) before the click
    if (!PointerOnGame()) { POINT at; GetCursorPos(out at); TapNote("moved", at); return; }
    TapNote("click", pt);
    Button(0, true);
    Thread.Sleep(40);
    Button(0, false);
  }

  /** What a tap did ("tap <what> <x> <y>", physical pixels): click, outside (the window in front), not-game (another window there), moved (the pointer didn't stay on the game). */
  static void TapNote(string what, POINT p) {
    Console.WriteLine("tap " + what + " " + p.x + " " + p.y);
    Console.Out.Flush();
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
    return path != null && gameDir != null && IsGamePath(path);
  }

  // ---------- which programs are the game ----------
  // The game's folder (gameDir), and exact program files outside it ("fx"):
  // a custom launch command's program, such as an emulator. Exact files only,
  // never their folder (an emulators folder can hold other tools, and
  // C:\Windows\System32\notepad.exe must not make all of System32 the game).
  // Programs the game starts are followed too (FollowLaunched): a launcher in
  // the game's folder may start the real game from somewhere else.
  static volatile string[] gameExes = new string[0]; // normalized (see NormalizeExe); replaced, never changed in place
  static volatile int gameExesVersion;
  static readonly object gameExesLock = new object();

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern uint GetLongPathName(string shortPath, StringBuilder longPath, uint size);

  /** Full, long (not 8.3), lower-case, without a \\?\ prefix; null when it isn't a plain drive path. */
  static string NormalizeExe(string p) {
    if (p == null) return null;
    p = p.Trim();
    if (p.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) return null;
    if (p.StartsWith(@"\\?\") || p.StartsWith(@"\??\")) p = p.Substring(4);
    if (p.Length < 4 || !char.IsLetter(p[0]) || p[1] != ':' || (p[2] != '\\' && p[2] != '/')) return null; // C:\... only
    try { p = Path.GetFullPath(p); } catch { return null; }
    var full = new StringBuilder(1024);
    uint n = GetLongPathName(p, full, (uint)full.Capacity);
    if (n > 0 && n < full.Capacity) p = full.ToString();
    return p.ToLowerInvariant();
  }

  // Programs that are never the game: they would show the desktop, files, other
  // programs or a command line (Windows' own folder is refused as a whole).
  // Kept in step with UNSAFE_PROGRAMS in input.js, which refuses the stream first.
  static readonly HashSet<string> UNSAFE_NAMES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "explorer.exe", "cmd.exe", "powershell.exe", "pwsh.exe", "powershell_ise.exe", "conhost.exe", "openconsole.exe",
    "windowsterminal.exe", "wt.exe", "bash.exe", "wsl.exe", "wslhost.exe", "mintty.exe", "rundll32.exe", "mshta.exe",
    "wscript.exe", "cscript.exe", "regedit.exe", "mmc.exe", "taskmgr.exe", "msiexec.exe", "dllhost.exe", "svchost.exe",
    "msedge.exe", "chrome.exe", "firefox.exe", "brave.exe", "opera.exe", "iexplore.exe",
    "steam.exe", "steamwebhelper.exe", "glm-stream-input.exe",
  };

  /** Whether an exact program may be the game. */
  static bool SafeGameExe(string norm) {
    if (norm == null || !norm.EndsWith(".exe")) return false;
    string name = Path.GetFileName(norm);
    if (UNSAFE_NAMES.Contains(name) || name.StartsWith("glm-stream-input")) return false;
    string win = Environment.GetEnvironmentVariable("WINDIR");
    if (string.IsNullOrEmpty(win)) win = @"C:\Windows";
    string winDir = NormalizeExe(win);
    if (winDir == null || norm.StartsWith(winDir.TrimEnd('\\') + "\\")) return false;
    string self = NormalizeExe(Process.GetCurrentProcess().MainModule.FileName);
    return norm != self;
  }

  /** "fx": add an exact program; false (and nothing added) when it may not be the game. */
  static bool AddGameExe(string raw) {
    string norm = NormalizeExe(raw);
    if (!SafeGameExe(norm)) return false;
    lock (gameExesLock) {
      foreach (string e in gameExes) if (e == norm) return true;
      if (gameExes.Length >= 16) return false;
      var next = new string[gameExes.Length + 1];
      gameExes.CopyTo(next, 0);
      next[gameExes.Length] = norm;
      gameExes = next;
      gameExesVersion++;
    }
    return true;
  }

  /** Whether a process image path (from QueryFullProcessImageName) is the game's. */
  static bool IsGamePath(string path) {
    if (path == null) return false;
    string lower = path.ToLowerInvariant();
    if (lower.StartsWith(@"\\?\")) lower = lower.Substring(4);
    if (gameDir != null && lower.StartsWith(gameDir)) return true;
    string[] exes = gameExes;
    if (exes.Length == 0) return false;
    foreach (string e in exes) if (lower == e) return true;
    // A process seen under its 8.3 name (rare): compare the long form too.
    if (lower.IndexOf('~') >= 0) {
      string norm = NormalizeExe(lower);
      foreach (string e in exes) if (norm == e) return true;
    }
    return false;
  }

  static int CountGameProcesses() {
    int n = 0, self = Process.GetCurrentProcess().Id;
    foreach (var p in Process.GetProcesses()) {
      if (p.Id != self && IsGamePid(p.Id)) n++;
      p.Dispose();
    }
    return n;
  }

  // ---------- programs the game starts ----------
  // A launcher in the game's folder may start the real game (or a runner that
  // starts it) from another folder. A program started by one of the game's
  // programs becomes the game too, by its exact file ("follow <path>"), and so
  // do the programs that one starts. Only a program started after its parent
  // (Windows reuses process ids), and never one that could show anything but
  // the game: Windows' own programs, shells, browsers and Steam (SafeGameExe),
  // and the store apps, chat, mail and office programs below ("follow-refused
  // <path>", once each). A launcher that has already closed still counts as
  // the parent for a short while (LAUNCHER_GONE_MS), so a hand-off where the
  // launcher quits at once is followed.
  // A command prompt or script host the game starts (a launcher that runs a
  // .cmd or .ps1 to start the real game) is looked through: it is never the
  // game (no picture, input or sound), but the programs it starts are
  // followed as if the game had started them ("follow-through <path>").
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long creation, out long exit, out long kernel, out long user);

  static readonly HashSet<string> NEVER_FOLLOW = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    // browsers and embedded browsers the game list doesn't have
    "vivaldi.exe", "arc.exe", "librewolf.exe", "waterfox.exe", "yandex.exe", "thorium.exe", "chromium.exe",
    "msedgewebview2.exe", "cefsharp.browsersubprocess.exe",
    // store apps: their own library, store and account
    "eadesktop.exe", "eabackgroundservice.exe", "origin.exe", "upc.exe", "ubisoftconnect.exe", "uplaywebcore.exe",
    "battle.net.exe", "epicgameslauncher.exe", "epicwebhelper.exe", "galaxyclient.exe", "itch.exe",
    "playnite.desktopapp.exe", "playnite.fullscreenapp.exe", "xboxpcapp.exe", "gamingservicesui.exe",
    // chat, mail, office and editors
    "discord.exe", "slack.exe", "teams.exe", "ms-teams.exe", "telegram.exe", "whatsapp.exe", "zoom.exe",
    "outlook.exe", "olk.exe", "thunderbird.exe", "winword.exe", "excel.exe", "powerpnt.exe", "onenote.exe",
    "code.exe", "notepad++.exe", "sublime_text.exe", "spotify.exe", "obs64.exe",
  };
  static readonly HashSet<string> PASS_THROUGH = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "cmd.exe", "powershell.exe", "pwsh.exe", "wscript.exe", "cscript.exe",
  };
  const long LAUNCHER_GONE_MS = 15000;
  const int MAX_REMEMBERED_GAME_PIDS = 512;
  const int MAX_PASS_THROUGH = 64;

  /** Shells the game started (see above): their start time, and since when they're gone (0: running). */
  static readonly Dictionary<int, long[]> passThroughPids = new Dictionary<int, long[]>();

  /** Game process ids seen: their start time, and since when they're gone (0: running). */
  static readonly Dictionary<int, long[]> seenGamePids = new Dictionary<int, long[]>();
  static readonly HashSet<string> followRefused = new HashSet<string>();
  static readonly Stopwatch followClock = Stopwatch.StartNew();

  static long StartTime(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (h == IntPtr.Zero) return 0;
    try {
      long creation, exit, kernel, user;
      return GetProcessTimes(h, out creation, out exit, out kernel, out user) ? creation : 0;
    } finally { CloseHandle(h); }
  }

  static bool SafeToFollow(string norm) {
    return SafeGameExe(norm) && !NEVER_FOLLOW.Contains(Path.GetFileName(norm));
  }

  static void FollowNote(string line) {
    Console.WriteLine(line);
    Console.Out.Flush();
  }

  /** Make the programs the game started the game too (see above). */
  static void FollowLaunched() {
    var parent = new Dictionary<int, int>();
    IntPtr snap = CreateToolhelp32Snapshot(0x2, 0); // TH32CS_SNAPPROCESS
    if (snap == new IntPtr(-1)) return;
    try {
      var e = new PROCESSENTRY32 { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
      for (bool ok = Process32First(snap, ref e); ok; ok = Process32Next(snap, ref e)) parent[(int)e.th32ProcessID] = (int)e.th32ParentProcessID;
    } finally { CloseHandle(snap); }
    int self = Process.GetCurrentProcess().Id;
    long now = followClock.ElapsedMilliseconds;
    // Shells the game started that are gone (or whose id is another program's now): forget them later.
    foreach (int pid in new List<int>(passThroughPids.Keys)) {
      long[] v = passThroughPids[pid];
      if (v[1] == 0) { if (!parent.ContainsKey(pid) || StartTime(pid) != v[0]) v[1] = Math.Max(1, now); }
      else if (now - v[1] > LAUNCHER_GONE_MS) passThroughPids.Remove(pid);
    }
    var game = new HashSet<int>();
    for (int pass = 0; pass < 6; pass++) { // a launcher, a .cmd, a .ps1, a runner, the game
      game.Clear();
      foreach (int pid in parent.Keys) {
        if (pid == self || pid == 0 || !IsGamePid(pid)) continue;
        game.Add(pid);
        long[] seen;
        if (!seenGamePids.TryGetValue(pid, out seen) || seen[1] != 0) seenGamePids[pid] = new long[] { StartTime(pid), 0 };
      }
      bool added = false;
      foreach (var kv in parent) {
        int pid = kv.Key, par = kv.Value;
        if (pid == self || pid == 0 || game.Contains(pid) || passThroughPids.ContainsKey(pid)) continue;
        long[] up;
        if (seenGamePids.TryGetValue(par, out up)) {
          if (!game.Contains(par)) {
            if (parent.ContainsKey(par)) continue;                        // that id is another program's now
            if (up[1] != 0 && now - up[1] > LAUNCHER_GONE_MS) continue;   // gone too long ago
          }
        } else if (passThroughPids.TryGetValue(par, out up)) {
          if (up[1] != 0 && (parent.ContainsKey(par) || now - up[1] > LAUNCHER_GONE_MS)) continue; // reused id, or gone too long ago
        } else continue;
        if (up[0] == 0) continue;
        long start = StartTime(pid);
        if (start == 0 || start < up[0]) continue; // started before it: not its child (a reused id)
        string norm = NormalizeExe(ProcessPath(pid));
        if (norm == null) continue;
        if (PASS_THROUGH.Contains(Path.GetFileName(norm))) { // looked through, never the game
          if (passThroughPids.Count < MAX_PASS_THROUGH) {
            passThroughPids[pid] = new long[] { start, 0 };
            FollowNote("follow-through " + norm);
            added = true;
          }
          continue;
        }
        if (!SafeToFollow(norm) || !AddGameExe(norm)) {
          if (followRefused.Count < 256 && followRefused.Add(norm)) FollowNote("follow-refused " + norm);
          continue;
        }
        FollowNote("follow " + norm);
        added = true;
      }
      if (!added) break;
    }
    // Game ids no longer running: remember when they went, forget them later.
    var forget = new List<int>();
    foreach (var kv in seenGamePids) {
      if (game.Contains(kv.Key)) continue;
      if (kv.Value[1] == 0) kv.Value[1] = Math.Max(1, now);
      else if (now - kv.Value[1] > LAUNCHER_GONE_MS) forget.Add(kv.Key);
    }
    foreach (int pid in forget) seenGamePids.Remove(pid);
    if (seenGamePids.Count > MAX_REMEMBERED_GAME_PIDS) seenGamePids.Clear();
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

  /** The game's window in front (its top-level window), or zero when the front window isn't the game's. */
  static IntPtr FrontGameWindow() {
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return IntPtr.Zero;
    IntPtr root = GetAncestor(fg, 2); // GA_ROOT
    if (root == IntPtr.Zero) root = fg;
    int pid;
    GetWindowThreadProcessId(root, out pid);
    return IsGamePid(pid) ? root : IntPtr.Zero;
  }

  /**
   * Bring the game back to the front (at most once a second), on the
   * streamed display: a restored game may come back on another monitor.
   */
  static void FocusGame() {
    lock (focusLock) {
      if ((DateTime.UtcNow - lastFocusTry).TotalMilliseconds < 1000) return;
      lastFocusTry = DateTime.UtcNow;
      IntPtr front = FrontGameWindow();
      if (front != IntPtr.Zero) { // already in front (it may have come forward just now): only where it is
        MoveToDisplay(front);
        return;
      }
      IntPtr h = GameWindow();
      if (h == IntPtr.Zero) return;
      if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
      MoveToDisplay(h);
      // Windows lets a program take the front only right after input; a tap of Alt counts.
      // Never sent to the game itself (a full-screen game may answer Alt by losing focus).
      if (FrontGameWindow() == IntPtr.Zero) {
        Key(0x38, false, true);
        Key(0x38, false, false);
      }
      SetForegroundWindow(h);
      MoveToDisplay(h); // some games move themselves as they come to the front
    }
  }

  // ---------- keeping the game on the streamed display ----------
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hgt, uint flags);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  const uint SWP_NOZORDER = 0x4, SWP_NOACTIVATE = 0x10, SWP_NOOWNERZORDER = 0x200;

  /**
   * Move a game window that's on another monitor onto the streamed one:
   * full screen (it covered its monitor) or maximized, it covers the streamed
   * display (its work area, maximized); otherwise it keeps its size (made to
   * fit) and is centred. True when it's on the streamed monitor afterwards.
   * A game in exclusive full screen may not move: the picture then stays
   * black (see GameRegion), and the person watching is told (away 1).
   */
  /** Where a window at r on the monitor `from` goes on the monitor `to` (see MoveToDisplay). */
  static RECT MoveTarget(RECT r, RECT from, RECT to, RECT toWork, bool zoomed) {
    if (r.left <= from.left && r.top <= from.top && r.right >= from.right && r.bottom >= from.bottom) return to; // full screen
    if (zoomed) return toWork;
    int w = Math.Min(r.right - r.left, toWork.right - toWork.left);
    int hgt = Math.Min(r.bottom - r.top, toWork.bottom - toWork.top);
    int x = toWork.left + (toWork.right - toWork.left - w) / 2;
    int y = toWork.top + (toWork.bottom - toWork.top - hgt) / 2;
    return new RECT { left = x, top = y, right = x + w, bottom = y + hgt };
  }

  static bool MoveToDisplay(IntPtr h) {
    if (h == IntPtr.Zero || !dispTrusted || IsIconic(h)) return false;
    IntPtr mon = MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST);
    if (mon == dispMonitor) return true;
    RECT r, from, fromWork, to, toWork;
    if (!GetWindowRect(h, out r) || !MonitorRect(mon, out from, out fromWork) || !MonitorRect(dispMonitor, out to, out toWork)) return false;
    RECT target = MoveTarget(r, from, to, toWork, IsZoomed(h));
    SetWindowPos(h, IntPtr.Zero, target.left, target.top, target.right - target.left, target.bottom - target.top,
      SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
    return MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST) == dispMonitor;
  }

  // ---------- "Fill the screen" ----------
  // "fill 1": the game's own main window in front on the streamed display
  // (FrontGameWindow, unowned: never a dialog, never another program's
  // window) loses its title bar and borders and is made exactly the size of
  // the streamed monitor. "fill 0", and this helper exiting (the stream
  // ended), put back the style and place it had. One window at a time.
  // The picture is all black from just before the change until the game's
  // window has settled again (regionHold, then SETTLE_MS in WatchGame).
  [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int index, int value);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [StructLayout(LayoutKind.Sequential)]
  struct WINDOWPLACEMENT { public int length; public int flags; public int showCmd; public POINT ptMin; public POINT ptMax; public RECT rcNormal; }
  [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT wp);
  [DllImport("user32.dll")] static extern bool SetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT wp);
  const int GWL_STYLE = -16, GWL_EXSTYLE = -20;
  const int FRAME_STYLES = 0x00C00000 | 0x00040000 | 0x00080000 | 0x00020000 | 0x00010000; // WS_CAPTION (WS_BORDER | WS_DLGFRAME), WS_THICKFRAME, WS_SYSMENU, WS_MINIMIZEBOX, WS_MAXIMIZEBOX
  const int FRAME_EX_STYLES = 0x1 | 0x100 | 0x200 | 0x20000; // WS_EX_DLGMODALFRAME, WINDOWEDGE, CLIENTEDGE, STATICEDGE
  const uint SWP_NOSIZE = 0x1, SWP_NOMOVE = 0x2, SWP_FRAMECHANGED = 0x20;
  const int FILL_MASK_MS = 150; // after "rects 0" is out, for it to reach the capture before the window changes

  static IntPtr filled = IntPtr.Zero;   // the window made to fill the screen, or zero
  static int filledPid, filledStyle, savedStyle, savedExStyle;
  static WINDOWPLACEMENT savedPlacement;
  static volatile bool regionHold;      // WatchGame shows nothing while set
  static readonly ManualResetEvent holdShown = new ManualResetEvent(false);

  /** Black out the whole picture, and wait until WatchGame has said so. False: it didn't (change nothing). */
  static bool HoldPicture() {
    holdShown.Reset();
    regionHold = true;
    regionWake.Set();
    if (!holdShown.WaitOne(1000)) { regionHold = false; return false; }
    Thread.Sleep(FILL_MASK_MS);
    return true;
  }

  /** The picture may come back, once the game's windows have stayed put for SETTLE_MS. */
  static void ReleasePicture() {
    regionHold = false;
    regionWake.Set();
  }

  static bool CoversMonitor(RECT r, RECT mon) {
    return r.left <= mon.left && r.top <= mon.top && r.right >= mon.right && r.bottom >= mon.bottom;
  }

  /**
   * Already full screen: not maximized, no title bar, and as drawn (r:
   * VisibleBounds, without the invisible resize border) it covers the monitor.
   * GetWindowRect isn't enough: a maximized window reaches past each edge of
   * the work area by its resize border, so with the taskbar hidden (auto-hide,
   * or on another monitor) a maximized window with its title bar "covered" it.
   */
  static bool InFullScreen(IntPtr h, int style, RECT r, RECT mon) {
    if (IsZoomed(h)) return false;
    if ((style & 0x00C00000) == 0x00C00000) return false; // WS_CAPTION: a title bar
    return CoversMonitor(r, mon);
  }

  /** Prints "fill on" | "fill off" | "fill already" | "fill not-front" | "fill none" | "fill changed" | "fill failed". */
  static void Fill(bool on) {
    string result;
    lock (focusLock) result = on ? FillScreen() : RestoreWindow(true);
    Console.WriteLine("fill " + result);
    Console.Out.Flush();
  }

  static string FillScreen() {
    if (gameDir == null) return "none";
    if (filled != IntPtr.Zero && IsWindow(filled)) return "on";
    filled = IntPtr.Zero;
    if (!gameFront || gameAway || !dispTrusted) return "not-front";
    IntPtr h = FrontGameWindow();
    if (h == IntPtr.Zero || IsIconic(h)) return "not-front";
    if (GetWindow(h, 4) != IntPtr.Zero) return "none"; // GW_OWNER: a dialog of the game, not its main window
    if (MonitorFromWindow(h, MONITOR_DEFAULTTONULL) != dispMonitor) return "not-front";
    RECT mon, work, r;
    if (!MonitorRect(dispMonitor, out mon, out work) || !VisibleBounds(h, out r)) return "failed";
    int style = GetWindowLong(h, GWL_STYLE), ex = GetWindowLong(h, GWL_EXSTYLE);
    if (InFullScreen(h, style, r, mon)) return "already"; // exclusive or borderless full screen: left alone
    var wp = new WINDOWPLACEMENT { length = Marshal.SizeOf(typeof(WINDOWPLACEMENT)) };
    if (!GetWindowPlacement(h, ref wp)) return "failed";
    int pid;
    GetWindowThreadProcessId(h, out pid);
    if (!HoldPicture()) return "failed";
    try {
      if (IsZoomed(h)) ShowWindow(h, 9); // SW_RESTORE: a maximized window keeps Windows' own idea of its place
      int newStyle = style & ~FRAME_STYLES, newEx = ex & ~FRAME_EX_STYLES;
      SetWindowLong(h, GWL_STYLE, newStyle);
      SetWindowLong(h, GWL_EXSTYLE, newEx);
      bool moved = SetWindowPos(h, IntPtr.Zero, mon.left, mon.top, mon.right - mon.left, mon.bottom - mon.top,
        SWP_FRAMECHANGED | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
      if (!moved || GetWindowLong(h, GWL_STYLE) != newStyle) {
        // Not allowed (the game runs as administrator) or it fought back: put it as it was.
        SetWindowLong(h, GWL_STYLE, style);
        SetWindowLong(h, GWL_EXSTYLE, ex);
        SetWindowPlacement(h, ref wp);
        SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
        return "failed";
      }
      filled = h;
      filledPid = pid;
      filledStyle = newStyle;
      savedStyle = style;
      savedExStyle = ex;
      savedPlacement = wp;
      return "on";
    } finally {
      ReleasePicture();
    }
  }

  /** Put the filled window back as it was (hold: black out the picture meanwhile; not at exit). */
  static string RestoreWindow(bool hold) {
    IntPtr h = filled;
    filled = IntPtr.Zero;
    if (h == IntPtr.Zero || !IsWindow(h)) return "off";
    int pid;
    GetWindowThreadProcessId(h, out pid);
    if (pid != filledPid) return "off"; // closed, and the handle is another window's now
    if (GetWindowLong(h, GWL_STYLE) != filledStyle) return "changed"; // the game changed its window itself: left as it is
    if (hold && !HoldPicture()) { filled = h; return "failed"; }
    try {
      SetWindowLong(h, GWL_STYLE, savedStyle);
      SetWindowLong(h, GWL_EXSTYLE, savedExStyle);
      var wp = savedPlacement;
      if (wp.showCmd != 3) wp.showCmd = 4; // SW_SHOWNOACTIVATE, unless it was maximized (SW_SHOWMAXIMIZED)
      SetWindowPlacement(h, ref wp);
      SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
      return "off";
    } finally {
      if (hold) ReleasePicture();
    }
  }

  // ---------- "Toggle full screen": the game's own shortcut ----------
  // "fskey <scan> <ext> ...": the game's full screen shortcut (the app's
  // per-game setting, which only the host sends), pressed as a real keyboard
  // would, only while the game is in front on the streamed display (as every
  // key here), and never one that leaves or closes the game. The picture is
  // black from just before the key until the game's window has changed and
  // stopped changing (then SETTLE_MS in WatchGame, as for Fill).
  const int FSKEY_HOLD_MS = 60, FSKEY_CHANGE_MS = 1500, FSKEY_QUIET_MS = 250, FSKEY_MAX_MS = 4000;

  /** Prints "fill pressed" | "fill not-front" | "fill refused" | "fill failed". */
  static void FullscreenKey(string[] p) {
    string result;
    lock (focusLock) result = PressFullscreenKey(p);
    Console.WriteLine("fill " + result);
    Console.Out.Flush();
  }

  static string PressFullscreenKey(string[] p) {
    if (gameDir == null) return "not-front";
    int n = (p.Length - 1) / 2;
    if (n < 1 || n > 4 || p.Length != 1 + 2 * n) return "refused";
    var scans = new int[n];
    var exts = new bool[n];
    bool ctrl = false, alt = false;
    for (int i = 0; i < n; i++) {
      scans[i] = Int(p, 1 + 2 * i, 1, 0xFF);
      exts[i] = Int(p, 2 + 2 * i, 0, 1) == 1;
      bool mod = !exts[i] && (scans[i] == 0x1D || scans[i] == 0x38 || scans[i] == 0x2A);
      if (i < n - 1 && !mod) return "refused"; // only Ctrl, Alt, Shift before the key
      if (i == n - 1 && (mod || (exts[i] && (scans[i] == 0x5B || scans[i] == 0x5C || scans[i] == 0x5D)))) return "refused"; // a modifier or a Windows key as the key
      if (mod && scans[i] == 0x1D) ctrl = true;
      if (mod && scans[i] == 0x38) alt = true;
    }
    int key = scans[n - 1];
    bool keyExt = exts[n - 1];
    if (!keyExt && (key == 0x0F || key == 0x01) && (alt || ctrl)) return "refused"; // Alt+Tab, Alt+Esc, Ctrl+Esc
    if (!keyExt && alt && (key == 0x3E || key == 0x39)) return "refused";           // Alt+F4, Alt+Space
    if (keyExt && key == 0x53 && ctrl && alt) return "refused";                      // Ctrl+Alt+Del
    if (!gameFront || gameAway || !dispTrusted) return "not-front";
    IntPtr h = FrontGameWindow();
    if (h == IntPtr.Zero || IsIconic(h)) return "not-front";
    ReleaseAll(); // keys the client still holds would change the shortcut (Shift+F11 ...)
    if (!HoldPicture()) return "failed";
    try {
      if (!InputAllowed() || FrontGameWindow() != h) return "not-front";
      string last = WindowKey(h), first = last; // before the key: the game may answer it at once
      for (int i = 0; i < n; i++) Key(scans[i], exts[i], true);
      Thread.Sleep(FSKEY_HOLD_MS);
      for (int i = n - 1; i >= 0; i--) Key(scans[i], exts[i], false);
      // Wait for the window to change (it may also hide and show again, or be
      // replaced by another of the game's windows), then to stay put.
      var clock = Stopwatch.StartNew();
      long quietSince = -1;
      while (clock.ElapsedMilliseconds < FSKEY_MAX_MS) {
        Thread.Sleep(20);
        string now = WindowKey(FrontGameWindow());
        if (now != last) { last = now; quietSince = clock.ElapsedMilliseconds; continue; }
        if (last == first && clock.ElapsedMilliseconds >= FSKEY_CHANGE_MS) break; // no change (the game ignored it)
        if (quietSince >= 0 && clock.ElapsedMilliseconds - quietSince >= FSKEY_QUIET_MS) break;
      }
      // The game left the front while changing (some hide their window to change it): bring it back.
      if (FrontGameWindow() == IntPtr.Zero) {
        IntPtr g = GameWindow();
        if (g != IntPtr.Zero) {
          lastFocusTry = DateTime.MinValue;
          FocusGame();
        }
      }
      return "pressed";
    } finally {
      ReleasePicture();
      regionWake.Set();
    }
  }

  /** What the front game window looks like now, as text to compare. */
  static string WindowKey(IntPtr h) {
    RECT r;
    if (h == IntPtr.Zero || !VisibleBounds(h, out r)) return "none";
    return h.ToInt64() + ":" + r.left + "," + r.top + "," + r.right + "," + r.bottom + ":" + GetWindowLong(h, GWL_STYLE) + ":" + (IsWindowVisible(h) ? 1 : 0);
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
  static int gamePidCacheVersion;
  static bool IsGamePidCached(int pid) {
    bool game;
    if (gamePidCacheVersion != gameExesVersion) { gamePidCache.Clear(); gamePidCacheVersion = gameExesVersion; } // a program was added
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

  /**
   * The parts of the streamed display that show the game (virtual desktop
   * pixels), failing closed: nothing unless the game's window is in front,
   * not minimized, and on the streamed monitor (away: it's in front, but on
   * another monitor), and only the game's windows that are on that monitor
   * count (a window mostly on another monitor may be moving, or not drawing
   * where its rectangle says).
   */
  static List<RECT> GameRegion(out IntPtr frontGame, out bool away) {
    var none = new List<RECT>();
    frontGame = IntPtr.Zero;
    away = false;
    if (!haveDisplay || !dispTrusted) return none;
    IntPtr front = FrontGameWindow();
    if (front == IntPtr.Zero || IsIconic(front)) return none;
    frontGame = front;
    if (MonitorFromWindow(front, MONITOR_DEFAULTTONULL) != dispMonitor) { away = true; return none; }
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
        if (MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST) == dispMonitor) {
          var pieces = new List<RECT> { r };
          foreach (RECT c in covered) {
            var next = new List<RECT>();
            foreach (RECT piece in pieces) next.AddRange(Minus(piece, c));
            pieces = next;
            if (pieces.Count == 0) break;
          }
          shown.AddRange(pieces);
          if (shown.Count > 64) { tooMany = true; return false; }
        }
        covered.Add(r); // game windows further back are behind this one (and one mostly elsewhere stays black)
      } else if ((GetWindowLong(h, -20) & WS_EX_TRANSPARENT) == 0) {
        covered.Add(r); // click-through overlays (drawn over the game) don't hide it
      }
      return true;
    }, IntPtr.Zero);
    return tooMany ? none : shown; // too many: can't tell what's what, show nothing
  }

  /** The parts in both (both lists are of non-overlapping boxes, so the result is too); more than 64: none. */
  static List<RECT> Common(List<RECT> a, List<RECT> b) {
    var both = new List<RECT>();
    foreach (RECT x in a) {
      foreach (RECT y in b) {
        RECT i = Intersect(x, y);
        if (i.right <= i.left || i.bottom <= i.top) continue;
        both.Add(i);
        if (both.Count > 64) return new List<RECT>();
      }
    }
    return both;
  }

  static string RegionLine(List<RECT> shown) {
    RECT disp = DisplayRect();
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

  static string RegionKey(List<RECT> rects) {
    var sb = new StringBuilder();
    foreach (RECT r in rects) sb.Append(r.left).Append(',').Append(r.top).Append(',').Append(r.right).Append(',').Append(r.bottom).Append(';');
    return sb.ToString();
  }

  // Window changes wake the watch loop at once (instead of up to 100 ms
  // later), so a game that minimizes or moves away is blacked out sooner.
  static readonly AutoResetEvent regionWake = new AutoResetEvent(false);
  static WinEventProc regionHook; // kept here so it isn't collected
  [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hwnd, uint min, uint max);

  static void StartRegionHooks() {
    new Thread(() => {
      regionHook = (hook, ev, hwnd, idObject, idChild, thread, time) => {
        if (ev >= 0x8000 && (idObject != 0 || idChild != 0)) return; // objects: whole windows only (OBJID_WINDOW)
        regionWake.Set();
      };
      SetWinEventHook(0x0003, 0x0003, IntPtr.Zero, regionHook, 0, 0, WINEVENT_OUTOFCONTEXT); // EVENT_SYSTEM_FOREGROUND
      SetWinEventHook(0x0016, 0x0017, IntPtr.Zero, regionHook, 0, 0, WINEVENT_OUTOFCONTEXT); // MINIMIZESTART, MINIMIZEEND
      SetWinEventHook(0x8002, 0x8004, IntPtr.Zero, regionHook, 0, 0, WINEVENT_OUTOFCONTEXT); // SHOW, HIDE, REORDER
      SetWinEventHook(0x800B, 0x800B, IntPtr.Zero, regionHook, 0, 0, WINEVENT_OUTOFCONTEXT); // LOCATIONCHANGE
      SetWinEventHook(0x8017, 0x8018, IntPtr.Zero, regionHook, 0, 0, WINEVENT_OUTOFCONTEXT); // CLOAKED, UNCLOAKED
      MSG msg;
      while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) DispatchMessage(ref msg);
    }) { IsBackground = true }.Start();
  }

  /** Windows' admin prompt is up (consent.exe): it can't be seen or answered from the stream. */
  static bool AdminPromptShown() {
    var found = Process.GetProcessesByName("consent");
    foreach (var p in found) p.Dispose();
    return found.Length > 0;
  }

  static volatile bool gameAway; // in front, but on another monitor: no input, no picture

  // A new piece of the picture is shown only once the game's windows have
  // stayed put this long (a window being restored or moved may not be drawing
  // where its rectangle says yet); a smaller region applies at once.
  const int SETTLE_MS = 300;
  // At the start, a full-screen game that minimizes itself as it loses focus
  // (as Unity games do) is brought back this many times, for this long.
  const int START_RESTORES = 3, START_RESTORE_MS = 30000;
  const int MOVE_TRIES = 5;

  const int FOLLOW_MS = 300; // how often programs the game started are looked for (FollowLaunched)

  static void WatchGame() {
    IntPtr lastWindow = new IntPtr(-1);
    bool lastFront = false, reported = false, focusedOnce = false, lastPrompt = false, lastAway = false;
    int lastCount = -1, startRestores = 0, moveTries = 0;
    string lastRegion = null, candidateKey = null;
    List<RECT> shownRegion = new List<RECT>();
    var clock = Stopwatch.StartNew();
    long candidateSince = 0, firstFrontAt = -1, lastUac = -100000, lastProcs = -100000, lastMoveTry = -100000, lastFollow = -100000;
    bool trustReported = true;
    StartRegionHooks();
    while (true) {
      long now = clock.ElapsedMilliseconds;
      IntPtr h = GetForegroundWindow();
      if (h != lastWindow) {
        lastWindow = h;
        int pid;
        GetWindowThreadProcessId(h, out pid);
        bool front = h != IntPtr.Zero && IsGamePid(pid);
        gameFront = front;
        if (front) {
          focusedOnce = true; // it has been in front: from now on only a click brings it back
          if (firstFrontAt < 0) firstFrontAt = now;
        }
        if (front != lastFront || !reported) {
          lastFront = front;
          reported = true;
          Console.WriteLine(front ? "fg 1" : "fg 0");
          Console.Out.Flush();
        }
      }

      // What of the display to show (see GameRegion, SETTLE_MS).
      IntPtr frontGame;
      bool away;
      bool hold = regionHold; // "Fill the screen" is changing the game's window: nothing of it shows
      List<RECT> candidate = GameRegion(out frontGame, out away);
      if (hold) candidate = new List<RECT>();
      string key = RegionKey(candidate);
      if (key != candidateKey) { candidateKey = key; candidateSince = now; }
      shownRegion = now - candidateSince >= SETTLE_MS ? candidate : Common(shownRegion, candidate);
      string region = RegionLine(shownRegion);
      if (region != lastRegion) {
        lastRegion = region;
        Console.WriteLine(region);
        Console.Out.Flush();
      }
      if (hold) holdShown.Set(); // "rects 0" is out
      FollowClip(); // our pointer clip follows the game's window, or is let go

      // In front on another monitor: no input or picture meanwhile, and move it
      // to the streamed one (a few tries: one in exclusive full screen may not move).
      gameAway = away;
      if (away != lastAway) {
        lastAway = away;
        moveTries = 0;
        Console.WriteLine(away ? "away 1" : "away 0");
        Console.Out.Flush();
      }
      if (away && moveTries < MOVE_TRIES && now - lastMoveTry >= 1000) {
        moveTries++;
        lastMoveTry = now;
        lock (focusLock) MoveToDisplay(frontGame);
        regionWake.Set();
      }

      // Minimized right after it started (a full-screen game that lost focus): bring it back.
      if (focusedOnce && !gameFront && firstFrontAt >= 0 && now - firstFrontAt < START_RESTORE_MS && startRestores < START_RESTORES) {
        IntPtr g = GameWindow();
        if (g != IntPtr.Zero && IsIconic(g)) {
          startRestores++;
          FocusGame();
          lastWindow = new IntPtr(-1);
        }
      }

      if (now - lastUac >= 500) {
        lastUac = now;
        bool prompt = AdminPromptShown();
        if (prompt != lastPrompt) {
          lastPrompt = prompt;
          Console.WriteLine(prompt ? "uac 1" : "uac 0");
          Console.Out.Flush();
        }
      }
      if (now - lastFollow >= FOLLOW_MS) {
        lastFollow = now;
        FollowLaunched();
      }
      if (now - lastProcs >= 2000) {
        lastProcs = now;
        gamePidCache.Clear(); // process ids get reused
        FindDisplayMonitor(); // still the same monitor (one may have been unplugged or rearranged)
        if (dispTrusted != trustReported) {
          trustReported = dispTrusted;
          if (!dispTrusted) {
            Console.WriteLine("display-untrusted");
            Console.Out.Flush();
          }
        }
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
      // Every 100 ms, or at once when a window changes (at most every 15 ms).
      if (regionWake.WaitOne(100)) Thread.Sleep(15);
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

  static bool InputAllowed() { return gameDir == null || (gameFront && !gameAway); }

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
        FindDisplayMonitor();
        break;
      case "f":
        if (gameDir == null && line.Length > 2) {
          gameDir = Path.GetFullPath(line.Substring(2)).TrimEnd('\\', '/').ToLowerInvariant() + "\\";
          new Thread(WatchGame) { IsBackground = true }.Start();
          StartArrowGuard();
        }
        break;
      case "fx":
        if (line.Length > 3 && !AddGameExe(line.Substring(3))) {
          Console.WriteLine("fx-refused " + line.Substring(3));
          Console.Out.Flush();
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
      case "t":
        if (gameDir == null) break;
        if (InputAllowed()) Tap(Int(p, 1, 0, 65535), Int(p, 2, 0, 65535));
        else { Console.WriteLine(gameFront ? "tap away" : "tap not-front"); Console.Out.Flush(); FocusGame(); } // as a click while the game is behind something
        break;
      case "p":
        if (gameDir == null && !pointerHidden) {
          pointerHidden = true;
          BlankCursors();
          Console.WriteLine("pointer-hidden");
          Console.Out.Flush();
        }
        break;
      case "r": ReleaseAll(); NeutralPads(); LetGo(); break;
      case "front": if (gameDir != null && (!gameFront || gameAway)) FocusGame(); break;
      case "fill": Fill(Int(p, 1, 0, 1) == 1); break;
      case "fskey": FullscreenKey(p); break;
      case "g":
        // The Guide button opens the Xbox Game Bar, outside the game: never sent.
        if (InputAllowed()) {
          Pad(Int(p, 1, 0, 3), Int(p, 2, 0, 0xFFFF) & ~0x0400, Int(p, 3, 0, 255), Int(p, 4, 0, 255),
            Int(p, 5, -32768, 32767), Int(p, 6, -32768, 32767), Int(p, 7, -32768, 32767), Int(p, 8, -32768, 32767));
        } else NeutralPad(Int(p, 1, 0, 3));
        break;
      case "g4":
        // The PS button opens Steam's overlay or Game Bar, outside the game: never sent (as
        // Guide). The touchpad click is a game button on a DualShock 4 and goes through.
        if (InputAllowed()) {
          Pad4(Int(p, 1, 0, 3), Int(p, 2, 0, 0xFFFF), Int(p, 3, 0, 255) & ~0x01, Int(p, 4, 0, 255), Int(p, 5, 0, 255),
            Int(p, 6, 0, 255), Int(p, 7, 0, 255), Int(p, 8, 0, 255), Int(p, 9, 0, 255));
        } else NeutralPad(Int(p, 1, 0, 3));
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

  static int Close(string folder, int graceSeconds, IEnumerable<string> exes) {
    gameDir = Path.GetFullPath(folder).TrimEnd('\\', '/').ToLowerInvariant() + "\\";
    foreach (string e in exes) if (!AddGameExe(e)) Console.Error.WriteLine("fx-refused " + e);
    int self = Process.GetCurrentProcess().Id;
    var targets = new List<Process>();
    foreach (var p in Process.GetProcesses()) {
      if (p.Id == self) continue;
      if (IsGamePath(ProcessPath(p.Id))) targets.Add(p);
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

  // Phone Streaming ("p 0"): every pointer stays blank for the whole stream
  // instead, so there's no moment for the capture to picture one.
  static bool pointerHidden;

  static void StartArrowGuard() {
    if (pointerHidden) return;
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

  // ---------- the game's own sound (host) ----------
  // "audio <folder>": Windows' process loopback (Windows 10 2004 and later)
  // records what one program and the programs it started play, and nothing
  // else. Each program running from the game's folder that wasn't started by
  // another of them (a launcher, or the game started by Steam) gets its own
  // recording; they're mixed and written to stdout as 48 kHz 16-bit stereo,
  // 10 ms at a time, with silence while nothing plays. Programs are looked for
  // every second. If Windows can't record a program's sound, it isn't sent:
  // never the whole PC's sound instead.
  [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IActivateAudioInterfaceCompletionHandler { void ActivateCompleted(IActivateAudioInterfaceAsyncOperation op); }
  [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IActivateAudioInterfaceAsyncOperation { void GetActivateResult(out int hr, [MarshalAs(UnmanagedType.IUnknown)] out object iface); }
  [ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAgileObject { }
  [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioClient {
    [PreserveSig] int Initialize(int shareMode, int streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);
    [PreserveSig] int GetBufferSize(out uint frames);
    [PreserveSig] int GetStreamLatency(out long latency);
    [PreserveSig] int GetCurrentPadding(out uint padding);
    [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, IntPtr closest);
    [PreserveSig] int GetMixFormat(out IntPtr format);
    [PreserveSig] int GetDevicePeriod(out long def, out long min);
    [PreserveSig] int Start();
    [PreserveSig] int Stop();
    [PreserveSig] int Reset();
    [PreserveSig] int SetEventHandle(IntPtr handle);
    [PreserveSig] int GetService([MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
  }
  [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioCaptureClient {
    [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
    [PreserveSig] int ReleaseBuffer(uint frames);
    [PreserveSig] int GetNextPacketSize(out uint frames);
  }
  [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
  static extern void ActivateAudioInterfaceAsync([MarshalAs(UnmanagedType.LPWStr)] string path, [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
    IntPtr activationParams, IActivateAudioInterfaceCompletionHandler handler, out IActivateAudioInterfaceAsyncOperation operation);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PROCESSENTRY32 {
    public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID;
    public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase; public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")] static extern bool Process32First(IntPtr snap, ref PROCESSENTRY32 e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")] static extern bool Process32Next(IntPtr snap, ref PROCESSENTRY32 e);

  class ActivationDone : IActivateAudioInterfaceCompletionHandler, IAgileObject {
    public readonly ManualResetEvent done = new ManualResetEvent(false);
    public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation op) { done.Set(); }
  }

  const int AUDIO_RATE = 48000, AUDIO_BLOCK = 480; // 10 ms

  /** One program's recording, waiting to be mixed. */
  class AudioSource {
    public int pid;
    public volatile bool stop, done;
    readonly short[] ring = new short[AUDIO_RATE * 2]; // 1 s of stereo
    int start, count; // in samples (two per frame)
    bool primed;

    public void Write(short[] samples, int n) {
      lock (ring) {
        for (int i = 0; i < n; i++) {
          if (count == ring.Length) { start = (start + 1) % ring.Length; count--; }
          ring[(start + count) % ring.Length] = samples[i];
          count++;
        }
        // Never more than 100 ms behind: drop the oldest (down to 40 ms).
        if (count > AUDIO_RATE / 10 * 2) {
          int drop = count - AUDIO_RATE / 25 * 2;
          start = (start + drop) % ring.Length;
          count -= drop;
        }
      }
    }

    /** Adds the next block to mix, after 20 ms have gathered (again after running dry). */
    public void MixInto(int[] mix) {
      lock (ring) {
        if (!primed) {
          if (count < AUDIO_BLOCK * 2 * 2) return;
          primed = true;
        }
        int n = Math.Min(count, mix.Length);
        for (int i = 0; i < n; i++) mix[i] += ring[(start + i) % ring.Length];
        start = (start + n) % ring.Length;
        count -= n;
        if (n < mix.Length) primed = false;
      }
    }
  }

  static void AudioNote(string text) {
    try { Console.Error.WriteLine(text); Console.Error.Flush(); } catch { }
  }

  static IAudioClient ActivateLoopback(int pid) {
    IntPtr activation = Marshal.AllocHGlobal(12);
    IntPtr variant = Marshal.AllocHGlobal(24);
    try {
      Marshal.WriteInt32(activation, 0, 1);   // AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
      Marshal.WriteInt32(activation, 4, pid); // TargetProcessId
      Marshal.WriteInt32(activation, 8, 0);   // PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
      for (int i = 0; i < 24; i++) Marshal.WriteByte(variant, i, 0);
      Marshal.WriteInt16(variant, 0, 65);     // VT_BLOB
      Marshal.WriteInt32(variant, 8, 12);     // cbSize
      Marshal.WriteIntPtr(variant, IntPtr.Size == 8 ? 16 : 12, activation);
      var handler = new ActivationDone();
      IActivateAudioInterfaceAsyncOperation op;
      ActivateAudioInterfaceAsync("VAD\\Process_Loopback", typeof(IAudioClient).GUID, variant, handler, out op);
      if (!handler.done.WaitOne(5000)) throw new Exception("Windows didn't answer");
      int hr;
      object iface;
      op.GetActivateResult(out hr, out iface);
      if (hr < 0) throw new Exception("activation failed (0x" + hr.ToString("X8") + ")");
      return (IAudioClient)iface;
    } finally {
      Marshal.FreeHGlobal(variant);
      Marshal.FreeHGlobal(activation);
    }
  }

  static void RecordProgram(AudioSource src) {
    IntPtr format = Marshal.AllocHGlobal(18);
    try {
      IAudioClient client = ActivateLoopback(src.pid);
      Marshal.WriteInt16(format, 0, 1);                  // WAVE_FORMAT_PCM
      Marshal.WriteInt16(format, 2, 2);                  // stereo
      Marshal.WriteInt32(format, 4, AUDIO_RATE);
      Marshal.WriteInt32(format, 8, AUDIO_RATE * 4);     // bytes a second
      Marshal.WriteInt16(format, 12, 4);                 // bytes a frame
      Marshal.WriteInt16(format, 14, 16);                // bits a sample
      Marshal.WriteInt16(format, 16, 0);
      // Shared, loopback, event driven, 20 ms buffer.
      int hr = client.Initialize(0, 0x00020000 | 0x00040000, 200000, 0, format, IntPtr.Zero);
      if (hr < 0) throw new Exception("Initialize failed (0x" + hr.ToString("X8") + ")");
      var ready = new AutoResetEvent(false);
      client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle());
      object service;
      hr = client.GetService(typeof(IAudioCaptureClient).GUID, out service);
      if (hr < 0) throw new Exception("GetService failed (0x" + hr.ToString("X8") + ")");
      var capture = (IAudioCaptureClient)service;
      hr = client.Start();
      if (hr < 0) throw new Exception("Start failed (0x" + hr.ToString("X8") + ")");
      AudioNote("audio-on " + src.pid);
      var samples = new short[AUDIO_RATE * 2];
      while (!src.stop) {
        ready.WaitOne(100);
        uint frames;
        while (capture.GetNextPacketSize(out frames) == 0 && frames > 0) {
          IntPtr data;
          uint flags;
          ulong devicePosition, qpcPosition;
          if (capture.GetBuffer(out data, out frames, out flags, out devicePosition, out qpcPosition) < 0) break;
          int n = (int)Math.Min(frames * 2, (uint)samples.Length);
          if ((flags & 2) != 0) Array.Clear(samples, 0, n); // AUDCLNT_BUFFERFLAGS_SILENT
          else Marshal.Copy(data, samples, 0, n);
          capture.ReleaseBuffer(frames);
          src.Write(samples, n);
        }
      }
      client.Stop();
      Marshal.ReleaseComObject(capture);
      Marshal.ReleaseComObject(client);
    } catch (Exception e) {
      AudioNote("audio-error " + src.pid + " " + e.Message);
    } finally {
      Marshal.FreeHGlobal(format);
      src.done = true;
    }
  }

  /** The game's programs not started by another of its programs (whose sound their recording already has). */
  static List<int> GameRoots() {
    var parent = new Dictionary<int, int>();
    IntPtr snap = CreateToolhelp32Snapshot(0x2, 0); // TH32CS_SNAPPROCESS
    if (snap == new IntPtr(-1)) return new List<int>();
    try {
      var e = new PROCESSENTRY32 { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
      for (bool ok = Process32First(snap, ref e); ok; ok = Process32Next(snap, ref e)) parent[(int)e.th32ProcessID] = (int)e.th32ParentProcessID;
    } finally { CloseHandle(snap); }
    int self = Process.GetCurrentProcess().Id;
    var game = new HashSet<int>();
    foreach (int pid in parent.Keys) if (pid != self && pid != 0 && IsGamePid(pid)) game.Add(pid);
    var roots = new List<int>();
    foreach (int pid in game) {
      bool root = true;
      int at = pid;
      for (int depth = 0; depth < 64; depth++) {
        int up;
        if (!parent.TryGetValue(at, out up) || up == 0 || up == at) break;
        if (game.Contains(up)) { root = false; break; }
        at = up;
      }
      if (root) roots.Add(pid);
    }
    return roots;
  }

  static int AudioMode(string folder, IEnumerable<string> exes) {
    gameDir = Path.GetFullPath(folder).TrimEnd('\\', '/').ToLowerInvariant() + "\\";
    foreach (string e in exes) if (!AddGameExe(e)) AudioNote("fx-refused " + e);
    var output = Console.OpenStandardOutput();
    var sources = new Dictionary<int, AudioSource>();
    var mixing = new List<AudioSource>();
    // "fx <path>": another exact program of the game. The stream ended (stdin closed): stop.
    new Thread(() => {
      try {
        string line;
        while ((line = Console.In.ReadLine()) != null) {
          if (line.StartsWith("fx ") && line.Length < 1100 && !AddGameExe(line.Substring(3))) AudioNote("fx-refused " + line.Substring(3));
        }
      } catch { }
      Environment.Exit(0);
    }) { IsBackground = true }.Start();
    // Look for the game's programs every second.
    new Thread(() => {
      while (true) {
        try {
          var roots = GameRoots();
          lock (mixing) {
            foreach (int pid in roots) {
              if (sources.ContainsKey(pid)) continue; // one try per program
              var src = new AudioSource { pid = pid };
              sources[pid] = src;
              mixing.Add(src);
              new Thread(() => RecordProgram(src)) { IsBackground = true }.Start();
            }
            var alive = new HashSet<int>(roots);
            foreach (var src in mixing) if (!alive.Contains(src.pid)) src.stop = true; // closed, or now started by another
            mixing.RemoveAll(src => src.done);
          }
        } catch (Exception e) { AudioNote("audio-error 0 " + e.Message); }
        Thread.Sleep(1000);
      }
    }) { IsBackground = true }.Start();
    // Mix and write 10 ms at a time, on the clock.
    var mix = new int[AUDIO_BLOCK * 2];
    var bytes = new byte[AUDIO_BLOCK * 4];
    var clock = Stopwatch.StartNew();
    long sent = 0;
    try {
      while (true) {
        long due = clock.ElapsedTicks * AUDIO_RATE / Stopwatch.Frequency;
        if (due - sent > AUDIO_RATE / 5) sent = due - AUDIO_BLOCK; // far behind (the PC was busy): skip ahead
        while (sent + AUDIO_BLOCK <= due) {
          Array.Clear(mix, 0, mix.Length);
          lock (mixing) foreach (var src in mixing) src.MixInto(mix);
          for (int i = 0; i < mix.Length; i++) {
            int v = Math.Max(-32768, Math.Min(32767, mix[i]));
            bytes[i * 2] = (byte)v;
            bytes[i * 2 + 1] = (byte)(v >> 8);
          }
          output.Write(bytes, 0, bytes.Length);
          sent += AUDIO_BLOCK;
        }
        output.Flush();
        Thread.Sleep(5);
      }
    } catch (IOException) {
      return 0; // the stream ended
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

  static string[] Rest(string[] args, int from) {
    if (args.Length <= from) return new string[0];
    var rest = new string[args.Length - from];
    Array.Copy(args, from, rest, 0, rest.Length);
    return rest;
  }

  static int Main(string[] args) {
    // Physical pixels, so the display rectangle and the virtual desktop agree.
    try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); } catch { SetProcessDPIAware(); }
    if (args.Length >= 1 && args[0] == "close") {
      int grace;
      if (args.Length < 2 || !int.TryParse(args.Length > 2 ? args[2] : "20", out grace)) grace = 20;
      return Close(args[1], Math.Max(0, Math.Min(120, grace)), Rest(args, 3));
    }
    if (args.Length >= 1 && args[0] == "cursor") return CursorMode();
    if (args.Length >= 2 && args[0] == "audio") return AudioMode(args[1], Rest(args, 2));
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
      try { lock (focusLock) RestoreWindow(false); } catch { } // "Fill the screen" undone
      ReleaseAll(); // the stream ended: never leave a key held down
      LetGo();
      StopArrowGuard(); // the standard arrow back as it was
      if (pointerHidden) RestoreCursors(); // and every pointer, after a phone stream
      for (int i = 0; i < 4; i++) Unplug(i);
      if (bus != IntPtr.Zero) CloseHandle(bus);
    }
    return 0;
  }
}
