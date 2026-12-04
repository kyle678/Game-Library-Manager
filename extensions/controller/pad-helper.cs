// Controller -> keyboard/mouse helper for Game Library Manager.
//
// Compiled on first use by extensions/controller/mapper.js (csc.exe ships with
// Windows' .NET Framework) and run as a child process. It reads a PS4
// controller (DualShock 4) straight from its HID reports, USB or Bluetooth,
// and falls back to any XInput controller (Xbox pads, or a DS4 behind
// DS4Windows/Steam). Button presses become key/mouse input sent with
// SendInput, but only while the foreground window belongs to a game whose
// folder the app has given a profile for.
//
// Protocol (one command per line on stdin, fields separated by tabs):
//   reset                          start a new configuration
//   profile <n>                    profile n exists (defaults: nothing bound)
//   set <n> <name> <value>         deadzone 0..0.9 | sens 1..100 | inverty 0/1
//                                  lstick / rstick none|keys|mouse
//   bind <n> <input> <action>      input: cross, l1, up, ls_up, rs_left ...
//                                  action: k<vk> | m<1-5> | w<1 up,2 down>
//   game <n> <folder>              apply profile n while a process from
//                                  this folder is in the foreground
//   commit                         switch to the configuration built since reset
//   monitor 0|1                    report controller state for the editor
// The helper exits when stdin closes, so it never outlives the app.
//
// Output lines: device <none|ds4-usb|ds4-bt|xinput>, active <folder or empty>,
// elevated <0|1>, state <buttons bitmask> <lx> <ly> <rx> <ry>, error <text>.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

struct PadState {
  public int Buttons;               // bit per Inputs.Names index 0..17
  public double LX, LY, RX, RY;     // -1..1, Y positive = up
}

static class Inputs {
  public static readonly string[] Names = {
    "cross", "circle", "square", "triangle", "l1", "r1", "l2", "r2",
    "share", "options", "l3", "r3", "ps", "touchpad", "up", "down", "left", "right",
    "ls_up", "ls_down", "ls_left", "ls_right", "rs_up", "rs_down", "rs_left", "rs_right",
  };
  public const int ButtonCount = 18;
  public const int LS = 18, RS = 22;
  public const int Count = 26;
  public const int UP = 14, DOWN = 15, LEFT = 16, RIGHT = 17;

  public static int Index(string name) {
    for (int i = 0; i < Names.Length; i++) if (Names[i] == name) return i;
    return -1;
  }
}

class Profile {
  public int[] Bind = new int[Inputs.Count]; // 0 = nothing
  public int LStick = 1, RStick = 2;          // 0 none, 1 keys, 2 mouse
  public double Deadzone = 0.15, Sens = 14;
  public bool InvertY;
}

class Config {
  public Dictionary<int, Profile> Profiles = new Dictionary<int, Profile>();
  public List<KeyValuePair<string, int>> Games = new List<KeyValuePair<string, int>>(); // folder (lower, ends with \) -> profile
}

static class Native {
  // ---- HID / SetupAPI
  [StructLayout(LayoutKind.Sequential)]
  public struct SP_DEVICE_INTERFACE_DATA { public int cbSize; public Guid InterfaceClassGuid; public int Flags; public IntPtr Reserved; }
  [StructLayout(LayoutKind.Sequential)]
  public struct HIDD_ATTRIBUTES { public int Size; public ushort VendorID; public ushort ProductID; public ushort VersionNumber; }
  [StructLayout(LayoutKind.Sequential)]
  public struct HIDP_CAPS {
    public ushort Usage, UsagePage, InputReportByteLength, OutputReportByteLength, FeatureReportByteLength;
    [MarshalAs(UnmanagedType.ByValArray, SizeConst = 17)] public ushort[] Reserved;
    public ushort NumberLinkCollectionNodes, NumberInputButtonCaps, NumberInputValueCaps, NumberInputDataIndices,
      NumberOutputButtonCaps, NumberOutputValueCaps, NumberOutputDataIndices,
      NumberFeatureButtonCaps, NumberFeatureValueCaps, NumberFeatureDataIndices;
  }
  [DllImport("hid.dll")] public static extern void HidD_GetHidGuid(out Guid g);
  [DllImport("hid.dll")] public static extern bool HidD_GetAttributes(SafeFileHandle h, ref HIDD_ATTRIBUTES a);
  [DllImport("hid.dll")] public static extern bool HidD_GetPreparsedData(SafeFileHandle h, out IntPtr data);
  [DllImport("hid.dll")] public static extern bool HidD_FreePreparsedData(IntPtr data);
  [DllImport("hid.dll")] public static extern int HidP_GetCaps(IntPtr data, out HIDP_CAPS caps);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr SetupDiGetClassDevs(ref Guid g, IntPtr enumerator, IntPtr hwnd, uint flags);
  [DllImport("setupapi.dll", SetLastError = true)]
  public static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr devInfo, ref Guid g, int index, ref SP_DEVICE_INTERFACE_DATA data);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr set, ref SP_DEVICE_INTERFACE_DATA data, IntPtr detail, int size, out int required, IntPtr devInfo);
  [DllImport("setupapi.dll")] public static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr sec, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool ReadFile(SafeFileHandle h, byte[] buffer, int toRead, out int read, IntPtr overlapped);

  // ---- XInput
  [StructLayout(LayoutKind.Sequential)]
  public struct XINPUT_STATE {
    public uint dwPacketNumber; public ushort wButtons; public byte bLeftTrigger, bRightTrigger;
    public short sThumbLX, sThumbLY, sThumbRX, sThumbRY;
  }
  [DllImport("xinput1_4.dll", EntryPoint = "XInputGetState")] public static extern int XInputGetState14(int index, out XINPUT_STATE state);
  [DllImport("xinput9_1_0.dll", EntryPoint = "XInputGetState")] public static extern int XInputGetState91(int index, out XINPUT_STATE state);

  // ---- SendInput
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT { public uint type; public InputUnion u; }
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);

  // ---- Foreground window
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref uint size);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool GetTokenInformation(IntPtr token, int infoClass, out int info, int length, out int returned);

  [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
}

/// Reads a DualShock 4 on its own thread and keeps the latest state.
class Ds4Reader {
  static readonly ushort[] Pids = { 0x05C4, 0x09CC, 0x0BA0 }; // DS4 v1, DS4 v2, Sony wireless adapter
  readonly object gate = new object();
  PadState latest;
  public volatile string Kind; // null when not connected

  public PadState Get() { lock (gate) return latest; }

  public void Start() {
    var t = new Thread(Run) { IsBackground = true, Name = "ds4" };
    t.Start();
  }

  void Run() {
    while (true) {
      SafeFileHandle h = null;
      try {
        int reportLength;
        h = Open(out reportLength);
        if (h == null) { Thread.Sleep(1500); continue; }
        ReadLoop(h, reportLength);
      } catch (Exception) {
        // device unplugged or turned off: look for it again
      } finally {
        Kind = null;
        lock (gate) latest = new PadState();
        if (h != null) h.Dispose();
      }
      Thread.Sleep(500);
    }
  }

  static SafeFileHandle Open(out int reportLength) {
    reportLength = 0;
    Guid hidGuid;
    Native.HidD_GetHidGuid(out hidGuid);
    IntPtr set = Native.SetupDiGetClassDevs(ref hidGuid, IntPtr.Zero, IntPtr.Zero, 0x12); // PRESENT | DEVICEINTERFACE
    if (set == new IntPtr(-1)) return null;
    try {
      for (int i = 0; ; i++) {
        var data = new Native.SP_DEVICE_INTERFACE_DATA();
        data.cbSize = Marshal.SizeOf(typeof(Native.SP_DEVICE_INTERFACE_DATA));
        if (!Native.SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref hidGuid, i, ref data)) break;
        string path = DevicePath(set, ref data);
        if (path == null) continue;

        // Open without access rights first: works for every HID device and is enough to read the ids.
        using (var probe = Native.CreateFile(path, 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
          if (probe.IsInvalid) continue;
          var attrs = new Native.HIDD_ATTRIBUTES();
          attrs.Size = Marshal.SizeOf(typeof(Native.HIDD_ATTRIBUTES));
          if (!Native.HidD_GetAttributes(probe, ref attrs)) continue;
          if (attrs.VendorID != 0x054C || Array.IndexOf(Pids, attrs.ProductID) < 0) continue;
        }

        var h = Native.CreateFile(path, 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero); // GENERIC_READ|WRITE
        if (h.IsInvalid) {
          h = Native.CreateFile(path, 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);  // GENERIC_READ
          if (h.IsInvalid) { h.Dispose(); continue; }
        }
        IntPtr pre;
        int length = 0;
        if (Native.HidD_GetPreparsedData(h, out pre)) {
          Native.HIDP_CAPS caps;
          Native.HidP_GetCaps(pre, out caps);
          length = caps.InputReportByteLength;
          Native.HidD_FreePreparsedData(pre);
        }
        if (length < 10) { h.Dispose(); continue; }
        reportLength = length;
        return h;
      }
    } finally {
      Native.SetupDiDestroyDeviceInfoList(set);
    }
    return null;
  }

  static string DevicePath(IntPtr set, ref Native.SP_DEVICE_INTERFACE_DATA data) {
    int required;
    Native.SetupDiGetDeviceInterfaceDetail(set, ref data, IntPtr.Zero, 0, out required, IntPtr.Zero);
    if (required <= 0) return null;
    IntPtr buf = Marshal.AllocHGlobal(required);
    try {
      Marshal.WriteInt32(buf, IntPtr.Size == 8 ? 8 : 6); // sizeof(SP_DEVICE_INTERFACE_DETAIL_DATA_W)
      if (!Native.SetupDiGetDeviceInterfaceDetail(set, ref data, buf, required, out required, IntPtr.Zero)) return null;
      return Marshal.PtrToStringUni(new IntPtr(buf.ToInt64() + 4));
    } finally {
      Marshal.FreeHGlobal(buf);
    }
  }

  void ReadLoop(SafeFileHandle h, int reportLength) {
    var buf = new byte[reportLength];
    bool usb = reportLength == 64;
    while (true) {
      int read;
      if (!Native.ReadFile(h, buf, buf.Length, out read, IntPtr.Zero) || read == 0) return;
      // 0x01: USB, or Bluetooth in its basic mode. 0x11: Bluetooth full mode, two extra header bytes.
      int o;
      if (buf[0] == 0x01) o = 0;
      else if (buf[0] == 0x11) o = 2;
      else continue;
      if (read < o + 10) continue;

      var s = new PadState();
      s.LX = Axis(buf[o + 1]);
      s.LY = -Axis(buf[o + 2]);
      s.RX = Axis(buf[o + 3]);
      s.RY = -Axis(buf[o + 4]);
      int b5 = buf[o + 5], b6 = buf[o + 6], b7 = buf[o + 7];
      int b = 0;
      if ((b5 & 0x20) != 0) b |= 1 << 0;  // cross
      if ((b5 & 0x40) != 0) b |= 1 << 1;  // circle
      if ((b5 & 0x10) != 0) b |= 1 << 2;  // square
      if ((b5 & 0x80) != 0) b |= 1 << 3;  // triangle
      if ((b6 & 0x01) != 0) b |= 1 << 4;  // L1
      if ((b6 & 0x02) != 0) b |= 1 << 5;  // R1
      if ((b6 & 0x04) != 0) b |= 1 << 6;  // L2
      if ((b6 & 0x08) != 0) b |= 1 << 7;  // R2
      if ((b6 & 0x10) != 0) b |= 1 << 8;  // share
      if ((b6 & 0x20) != 0) b |= 1 << 9;  // options
      if ((b6 & 0x40) != 0) b |= 1 << 10; // L3
      if ((b6 & 0x80) != 0) b |= 1 << 11; // R3
      if ((b7 & 0x01) != 0) b |= 1 << 12; // PS
      if ((b7 & 0x02) != 0) b |= 1 << 13; // touchpad click
      switch (b5 & 0x0F) {               // d-pad hat: 0 = up, clockwise, 8 = released
        case 0: b |= 1 << Inputs.UP; break;
        case 1: b |= (1 << Inputs.UP) | (1 << Inputs.RIGHT); break;
        case 2: b |= 1 << Inputs.RIGHT; break;
        case 3: b |= (1 << Inputs.DOWN) | (1 << Inputs.RIGHT); break;
        case 4: b |= 1 << Inputs.DOWN; break;
        case 5: b |= (1 << Inputs.DOWN) | (1 << Inputs.LEFT); break;
        case 6: b |= 1 << Inputs.LEFT; break;
        case 7: b |= (1 << Inputs.UP) | (1 << Inputs.LEFT); break;
      }
      s.Buttons = b;
      lock (gate) latest = s;
      Kind = usb ? "ds4-usb" : "ds4-bt";
    }
  }

  static double Axis(byte v) { return Math.Max(-1.0, (v - 128) / 127.0); }
}

static class XPad {
  static bool use14 = true, unavailable;
  static int slot = -1;
  static long nextScan;

  static bool GetState(int i, out Native.XINPUT_STATE st) {
    st = new Native.XINPUT_STATE();
    if (unavailable) return false;
    try {
      return (use14 ? Native.XInputGetState14(i, out st) : Native.XInputGetState91(i, out st)) == 0;
    } catch (DllNotFoundException) {
      if (use14) { use14 = false; return GetState(i, out st); }
      unavailable = true;
      return false;
    }
  }

  /// Polls the first connected XInput pad. Disconnected slots are slow to poll, so they're only scanned every second.
  public static bool Read(long nowMs, out PadState s) {
    s = new PadState();
    Native.XINPUT_STATE st;
    if (slot < 0) {
      if (nowMs < nextScan) return false;
      nextScan = nowMs + 1000;
      for (int i = 0; i < 4; i++) if (GetState(i, out st)) { slot = i; break; }
      if (slot < 0) return false;
    }
    if (!GetState(slot, out st)) { slot = -1; return false; }
    int w = st.wButtons, b = 0;
    if ((w & 0x1000) != 0) b |= 1 << 0;  // A -> cross
    if ((w & 0x2000) != 0) b |= 1 << 1;  // B -> circle
    if ((w & 0x4000) != 0) b |= 1 << 2;  // X -> square
    if ((w & 0x8000) != 0) b |= 1 << 3;  // Y -> triangle
    if ((w & 0x0100) != 0) b |= 1 << 4;  // LB
    if ((w & 0x0200) != 0) b |= 1 << 5;  // RB
    if (st.bLeftTrigger > 60) b |= 1 << 6;
    if (st.bRightTrigger > 60) b |= 1 << 7;
    if ((w & 0x0020) != 0) b |= 1 << 8;  // Back -> share
    if ((w & 0x0010) != 0) b |= 1 << 9;  // Start -> options
    if ((w & 0x0040) != 0) b |= 1 << 10;
    if ((w & 0x0080) != 0) b |= 1 << 11;
    if ((w & 0x0001) != 0) b |= 1 << Inputs.UP;
    if ((w & 0x0002) != 0) b |= 1 << Inputs.DOWN;
    if ((w & 0x0004) != 0) b |= 1 << Inputs.LEFT;
    if ((w & 0x0008) != 0) b |= 1 << Inputs.RIGHT;
    s.Buttons = b;
    s.LX = Math.Max(-1.0, st.sThumbLX / 32767.0);
    s.LY = Math.Max(-1.0, st.sThumbLY / 32767.0);
    s.RX = Math.Max(-1.0, st.sThumbRX / 32767.0);
    s.RY = Math.Max(-1.0, st.sThumbRY / 32767.0);
    return true;
  }
}

static class Output {
  const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
  static readonly int Size = Marshal.SizeOf(typeof(Native.INPUT));

  static bool Extended(int vk) {
    switch (vk) {
      case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: case 0x27: case 0x28: // PgUp..Down arrows
      case 0x2D: case 0x2E: case 0x5B: case 0x5C: case 0x5D: case 0x6F: case 0x90: case 0xA3: case 0xA5:
        return true;
    }
    return false;
  }

  static void Send(Native.INPUT input) {
    Native.SendInput(1, new[] { input }, Size);
  }

  static Native.INPUT Mouse(uint flags, uint data, int dx, int dy) {
    var i = new Native.INPUT { type = INPUT_MOUSE };
    i.u.mi = new Native.MOUSEINPUT { dx = dx, dy = dy, mouseData = data, dwFlags = flags };
    return i;
  }

  /// action: type in the high 16 bits (1 key, 2 mouse button, 3 wheel), value in the low 16.
  public static void Press(int action, bool down) {
    int type = action >> 16, v = action & 0xFFFF;
    if (type == 1) {
      // Scan codes, so games reading raw/DirectInput keyboard input see the key too.
      uint flags = 0x0008 | (Extended(v) ? 0x0001u : 0) | (down ? 0 : 0x0002u);
      var i = new Native.INPUT { type = INPUT_KEYBOARD };
      i.u.ki = new Native.KEYBDINPUT { wVk = (ushort)v, wScan = (ushort)Native.MapVirtualKey((uint)v, 0), dwFlags = flags };
      Send(i);
    } else if (type == 2) {
      switch (v) {
        case 1: Send(Mouse(down ? 0x0002u : 0x0004u, 0, 0, 0)); break;
        case 2: Send(Mouse(down ? 0x0008u : 0x0010u, 0, 0, 0)); break;
        case 3: Send(Mouse(down ? 0x0020u : 0x0040u, 0, 0, 0)); break;
        case 4: Send(Mouse(down ? 0x0080u : 0x0100u, 1, 0, 0)); break;
        case 5: Send(Mouse(down ? 0x0080u : 0x0100u, 2, 0, 0)); break;
      }
    }
  }

  public static void Wheel(bool up) {
    Send(Mouse(0x0800, unchecked((uint)(up ? 120 : -120)), 0, 0));
  }

  public static void Move(int dx, int dy) {
    Send(Mouse(0x0001, 0, dx, dy));
  }
}

static class Program {
  static readonly object outLock = new object();
  static readonly object cfgLock = new object();
  static Config config = new Config();
  static Config building;
  static volatile bool monitor;

  static void Emit(string line) {
    lock (outLock) { Console.Out.WriteLine(line); Console.Out.Flush(); }
  }

  static int Main() {
    Console.InputEncoding = Encoding.UTF8;
    Console.OutputEncoding = new UTF8Encoding(false);
    Native.timeBeginPeriod(1);
    var reader = new Ds4Reader();
    reader.Start();
    var input = new Thread(ReadCommands) { IsBackground = true, Name = "stdin" };
    input.Start();
    try {
      Loop(reader);
    } catch (Exception e) {
      Emit("error\t" + e.Message.Replace('\n', ' '));
      return 1;
    }
    return 0;
  }

  static void ReadCommands() {
    try {
      string line;
      while ((line = Console.In.ReadLine()) != null) {
        try { Command(line.Split('\t')); } catch (Exception e) { Emit("error\t" + e.Message.Replace('\n', ' ')); }
      }
    } catch (Exception) { }
    Environment.Exit(0); // the app closed our stdin: it's gone or wants us gone
  }

  static Profile ProfileFor(string n) {
    int id = int.Parse(n, CultureInfo.InvariantCulture);
    Profile p;
    if (!building.Profiles.TryGetValue(id, out p)) { p = new Profile(); building.Profiles[id] = p; }
    return p;
  }

  static int StickMode(string v) { return v == "mouse" ? 2 : v == "keys" ? 1 : 0; }

  static int ParseAction(string a) {
    if (string.IsNullOrEmpty(a) || a.Length < 2) return 0;
    int v;
    if (!int.TryParse(a.Substring(1), NumberStyles.Integer, CultureInfo.InvariantCulture, out v) || v <= 0 || v > 0xFFFF) return 0;
    switch (a[0]) {
      case 'k': return (1 << 16) | v;
      case 'm': return v <= 5 ? (2 << 16) | v : 0;
      case 'w': return v <= 2 ? (3 << 16) | v : 0;
    }
    return 0;
  }

  static void Command(string[] f) {
    switch (f[0]) {
      case "reset": building = new Config(); break;
      case "profile": if (building != null) ProfileFor(f[1]); break;
      case "set": {
        if (building == null || f.Length < 4) break;
        var p = ProfileFor(f[1]);
        double num;
        double.TryParse(f[3], NumberStyles.Float, CultureInfo.InvariantCulture, out num);
        switch (f[2]) {
          case "deadzone": p.Deadzone = Math.Max(0, Math.Min(0.9, num)); break;
          case "sens": p.Sens = Math.Max(1, Math.Min(100, num)); break;
          case "inverty": p.InvertY = num != 0; break;
          case "lstick": p.LStick = StickMode(f[3]); break;
          case "rstick": p.RStick = StickMode(f[3]); break;
        }
        break;
      }
      case "bind": {
        if (building == null || f.Length < 4) break;
        int idx = Inputs.Index(f[2]);
        if (idx >= 0) ProfileFor(f[1]).Bind[idx] = ParseAction(f[3]);
        break;
      }
      case "game": {
        if (building == null || f.Length < 3 || f[2].Length == 0) break;
        string dir = f[2].ToLowerInvariant().TrimEnd('\\', '/') + "\\";
        building.Games.Add(new KeyValuePair<string, int>(dir, int.Parse(f[1], CultureInfo.InvariantCulture)));
        break;
      }
      case "commit": {
        if (building == null) break;
        // Longest folder first, so a game inside another game's folder gets its own profile.
        building.Games.Sort((a, b) => b.Key.Length.CompareTo(a.Key.Length));
        lock (cfgLock) config = building;
        building = null;
        break;
      }
      case "monitor": monitor = f.Length > 1 && f[1] == "1"; break;
    }
  }

  // ---------------------------------------------------------------- foreground

  static string ForegroundExe(out bool elevated) {
    elevated = false;
    IntPtr hwnd = Native.GetForegroundWindow();
    if (hwnd == IntPtr.Zero) return null;
    uint pid;
    Native.GetWindowThreadProcessId(hwnd, out pid);
    if (pid == 0) return null;
    IntPtr h = Native.OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (h == IntPtr.Zero) return null;
    try {
      var name = new StringBuilder(1024);
      uint size = (uint)name.Capacity;
      if (!Native.QueryFullProcessImageName(h, 0, name, ref size)) return null;
      elevated = IsElevated(h, true);
      return name.ToString().ToLowerInvariant();
    } finally {
      Native.CloseHandle(h);
    }
  }

  /// unreadableMeansElevated: a non-elevated process usually can't open an elevated one's token.
  static bool IsElevated(IntPtr process, bool unreadableMeansElevated) {
    IntPtr token;
    if (!Native.OpenProcessToken(process, 0x0008, out token)) return unreadableMeansElevated; // TOKEN_QUERY
    try {
      int value, returned;
      if (!Native.GetTokenInformation(token, 20, out value, 4, out returned)) return unreadableMeansElevated; // TokenElevation
      return value != 0;
    } finally {
      Native.CloseHandle(token);
    }
  }

  // ---------------------------------------------------------------- main loop

  static double Shape(double v, double dead) {
    double a = Math.Abs(v);
    if (a <= dead) return 0;
    double scaled = Math.Min(1, (a - dead) / (1 - dead));
    return Math.Sign(v) * scaled;
  }

  static void Loop(Ds4Reader reader) {
    var clock = Stopwatch.StartNew();
    bool selfElevated = IsElevated(Native.GetCurrentProcess(), false);
    string lastDevice = "", activeDir = null, lastStateLine = null;
    bool lastElevatedWarn = false;
    Profile active = null;
    long nextFocusCheck = 0, nextStateAt = 0;
    double lastMs = 0, accX = 0, accY = 0;
    var held = new HashSet<int>();
    var desired = new HashSet<int>();
    var wheelNext = new long[Inputs.Count];
    var wheelWasDown = new bool[Inputs.Count];
    Emit("device\tnone");
    Emit("active\t");

    while (true) {
      Thread.Sleep(4);
      long now = clock.ElapsedMilliseconds;
      double frame = Math.Min(50, now - lastMs) / 8.0; // movement is tuned per 8 ms
      lastMs = now;

      // ---- read the controller
      PadState s;
      string device;
      if (reader.Kind != null) { s = reader.Get(); device = reader.Kind; }
      else if (XPad.Read(now, out s)) device = "xinput";
      else { s = new PadState(); device = "none"; }
      if (device != lastDevice) { Emit("device\t" + device); lastDevice = device; }

      if (monitor && now >= nextStateAt) {
        string line = string.Format(CultureInfo.InvariantCulture, "state\t{0}\t{1:0.00}\t{2:0.00}\t{3:0.00}\t{4:0.00}", s.Buttons, s.LX, s.LY, s.RX, s.RY);
        if (line != lastStateLine) { Emit(line); lastStateLine = line; }
        nextStateAt = now + 33;
      }

      // ---- which game (if any) is in front
      if (now >= nextFocusCheck) {
        nextFocusCheck = now + 200;
        Config cfg;
        lock (cfgLock) cfg = config;
        bool elevated = false;
        string exe = cfg.Games.Count > 0 ? ForegroundExe(out elevated) : null;
        string dir = null;
        Profile profile = null;
        if (exe != null) {
          foreach (var g in cfg.Games) {
            if (exe.StartsWith(g.Key, StringComparison.Ordinal)) {
              dir = g.Key;
              cfg.Profiles.TryGetValue(g.Value, out profile);
              break;
            }
          }
        }
        active = profile;
        if (dir != activeDir) { activeDir = dir; Emit("active\t" + (dir ?? "")); }
        // Windows drops input sent to an elevated window from a non-elevated process.
        bool warn = dir != null && elevated && !selfElevated;
        if (warn != lastElevatedWarn) { lastElevatedWarn = warn; Emit("elevated\t" + (warn ? "1" : "0")); }
      }

      // ---- work out what should be held down
      desired.Clear();
      int dx = 0, dy = 0;
      if (active != null && device != "none") {
        var p = active;
        int pressed = s.Buttons;
        double lx = Shape(s.LX, p.Deadzone), ly = Shape(s.LY, p.Deadzone);
        double rx = Shape(s.RX, p.Deadzone), ry = Shape(s.RY, p.Deadzone);
        if (p.LStick == 1) pressed |= StickBits(lx, ly, Inputs.LS);
        if (p.RStick == 1) pressed |= StickBits(rx, ry, Inputs.RS);

        double mx = 0, my = 0;
        if (p.LStick == 2) { mx += lx; my += ly; }
        if (p.RStick == 2) { mx += rx; my += ry; }
        if (mx != 0 || my != 0) {
          double mag = Math.Min(1, Math.Sqrt(mx * mx + my * my));
          double speed = p.Sens * mag * frame; // squared response: fine aim near the centre, fast at the edge
          accX += mx * speed;
          accY += (p.InvertY ? my : -my) * speed;
          dx = (int)accX; dy = (int)accY;
          accX -= dx; accY -= dy;
        } else {
          accX = accY = 0;
        }

        for (int i = 0; i < Inputs.Count; i++) {
          int action = p.Bind[i];
          bool down = (pressed & (1 << i)) != 0;
          if (action == 0) continue;
          if ((action >> 16) == 3) {
            // Wheel: one notch on press, then repeat while held.
            if (down && (!wheelWasDown[i] || now >= wheelNext[i])) {
              Output.Wheel((action & 0xFFFF) == 1);
              wheelNext[i] = now + (wheelWasDown[i] ? 110 : 350);
            }
            wheelWasDown[i] = down;
          } else if (down) {
            desired.Add(action);
          }
        }
      } else {
        accX = accY = 0;
        Array.Clear(wheelWasDown, 0, wheelWasDown.Length);
      }

      // ---- send the differences
      foreach (int a in new List<int>(held)) if (!desired.Contains(a)) { Output.Press(a, false); held.Remove(a); }
      foreach (int a in desired) if (!held.Contains(a)) { Output.Press(a, true); held.Add(a); }
      if (dx != 0 || dy != 0) Output.Move(dx, dy);
    }
  }

  static int StickBits(double x, double y, int first) {
    const double t = 0.35; // a direction is "pressed" past this point (after the deadzone)
    int b = 0;
    if (y > t) b |= 1 << first;            // up
    if (y < -t) b |= 1 << (first + 1);     // down
    if (x < -t) b |= 1 << (first + 2);     // left
    if (x > t) b |= 1 << (first + 3);      // right
    return b;
  }
}
