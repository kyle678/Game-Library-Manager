// NVIDIA driver profile helper for Game Library Manager's "NVIDIA Frame Generation
// & Upscaling" extension. Built at runtime with the .NET Framework's csc.exe
// (C# 5, x64) and run as a child process by drs.js.
//
// It reads and writes NVIDIA driver settings (DRS, "driver profiles") for one
// game's exe at a time, through NVAPI in nvapi64.dll, the same mechanism NVIDIA
// Profile Inspector and the NVIDIA App use. It never changes the global
// (base) profile.
//
// Sources for every ID and struct layout below:
//   - Function IDs for nvapi_QueryInterface: NVIDIA's nvapi_interface.h
//     (https://github.com/NVIDIA/nvapi, main branch).
//   - Struct layouts (NVDRS_SETTING_V1, NVDRS_PROFILE_V1, NVDRS_APPLICATION_V1,
//     NVDRS_SETTING_VALUES), NVAPI_SETTING_MAX_VALUES = 100,
//     NVAPI_UNICODE_STRING_MAX = 2048, NVAPI_BINARY_DATA_MAX = 4096 and
//     MAKE_NVAPI_VERSION: NVIDIA's nvapi.h.
//   - NvAPI_Status values and NvAPI_ShortString (char[64]): nvapi_lite_common.h.
// Setting IDs are chosen by drs.js, which cites their sources.
//
// Protocol: one request per line on stdin, tab-separated:
//   <requestId> \t <command> \t <args...>
// One JSON object per line on stdout: {"id":<requestId>,"ok":true,...} or
// {"id":<requestId>,"ok":false,"error":"...","status":<NvAPI_Status>}.
// The first line written is {"ready":true,...} or {"ready":false,"error":...}.
//
// Commands (setting ids are hex, e.g. 0x10E41E01; values are decimal):
//   status                                  GPU names, driver version and branch
//   read    <exePath> <ids,comma>           the profile that applies to the exe, and each setting
//   write   <exePath> <newProfileName> <id=value;...> <ids to delete,comma>
//                                           sets/deletes user values in the exe's profile,
//                                           creating a profile for it if it has none
//   deleteprofile <profileName>             deletes a user profile this extension created
//   probe   <ids,comma>                     the driver's own name and allowed values for settings
//   search  <text>                          settings the driver knows whose name contains text
//   fgget                                   the foreground window (the game, when the overlay opens),
//                                           with its screen rectangle in physical pixels
//   fgset   <hwnd>                          activate that window again (restored if minimized)
//
// fgset works because this helper is started by Game Library Manager, which is
// the foreground process while its overlay has focus (one of the conditions
// SetForegroundWindow documents). It's sent just before the overlay hides.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static class Nv
{
    // Function IDs from nvapi_interface.h.
    const uint ID_Initialize = 0x0150e828;
    const uint ID_GetErrorMessage = 0x6c2d048c;
    const uint ID_SYS_GetDriverAndBranchVersion = 0x2926aaad;
    const uint ID_EnumPhysicalGPUs = 0xe5ac921f;
    const uint ID_GPU_GetFullName = 0xceee8e9f;
    const uint ID_DRS_CreateSession = 0x0694d52e;
    const uint ID_DRS_DestroySession = 0xdad9cff8;
    const uint ID_DRS_LoadSettings = 0x375dbd6b;
    const uint ID_DRS_SaveSettings = 0xfcbc7e14;
    const uint ID_DRS_CreateProfile = 0xcc176068;
    const uint ID_DRS_DeleteProfile = 0x17093206;
    const uint ID_DRS_GetProfileInfo = 0x61cd6fd6;
    const uint ID_DRS_FindProfileByName = 0x7e4a9a0b;
    const uint ID_DRS_CreateApplication = 0x4347a9de;
    const uint ID_DRS_FindApplicationByName = 0xeee566b2;
    const uint ID_DRS_SetSetting = 0x577dd202;
    const uint ID_DRS_GetSetting = 0x73bf8338;
    const uint ID_DRS_EnumAvailableSettingIds = 0xf020614a;
    const uint ID_DRS_EnumAvailableSettingValues = 0x2ec39f90;
    const uint ID_DRS_GetSettingNameFromId = 0xd61cbe6e;
    const uint ID_DRS_DeleteProfileSetting = 0xe4a26362;

    // NvAPI_Status values from nvapi_lite_common.h.
    public const int OK = 0;
    public const int END_ENUMERATION = -7;
    public const int INVALID_USER_PRIVILEGE = -137;
    public const int SETTING_NOT_FOUND = -160;
    public const int PROFILE_NOT_FOUND = -163;
    public const int PROFILE_NAME_IN_USE = -164;
    public const int EXECUTABLE_NOT_FOUND = -166;
    public const int EXECUTABLE_ALREADY_IN_USE = -167;

    // Struct sizes from nvapi.h. NvAPI_UnicodeString = 2048 UTF-16 units = 4096 bytes;
    // NVDRS_BINARY_SETTING = 4 + 4096 bytes. NVDRS_SETTING_V1 and NVDRS_SETTING_VALUES
    // are declared inside "#pragma pack(push, 4)", so their value unions are
    // max(4100, 4096, 8, 4) = 4100 bytes with 4-byte alignment.
    public const int UNICODE_BYTES = 4096;
    const int UNION_BYTES = 4100;
    public const int SETTING_SIZE = 12320;        // NVDRS_SETTING_V1
    public const int SETTING_OFF_NAME = 4;
    public const int SETTING_OFF_ID = 4100;
    public const int SETTING_OFF_TYPE = 4104;
    public const int SETTING_OFF_LOCATION = 4108;
    public const int SETTING_OFF_IS_CURRENT_PREDEFINED = 4112;
    public const int SETTING_OFF_IS_PREDEFINED_VALID = 4116;
    public const int SETTING_OFF_PREDEFINED = 4120;
    public const int SETTING_OFF_CURRENT = 4120 + UNION_BYTES;
    public const int PROFILE_SIZE = 4116;         // NVDRS_PROFILE_V1
    public const int PROFILE_OFF_NAME = 4;
    public const int PROFILE_OFF_GPU_SUPPORT = 4100;
    public const int PROFILE_OFF_IS_PREDEFINED = 4104;
    public const int PROFILE_OFF_NUM_APPS = 4108;
    public const int PROFILE_OFF_NUM_SETTINGS = 4112;
    public const int APP_SIZE = 12296;            // NVDRS_APPLICATION_V1: version, isPredefined, appName, userFriendlyName, launcher
    public const int APP_OFF_IS_PREDEFINED = 4;
    public const int APP_OFF_NAME = 8;
    public const int APP_OFF_FRIENDLY = 4104;
    public const int APP_OFF_LAUNCHER = 8200;
    public const int MAX_VALUES = 100;            // NVAPI_SETTING_MAX_VALUES
    public const int VALUES_OFF_NUM = 4;
    public const int VALUES_OFF_TYPE = 8;
    public const int VALUES_OFF_DEFAULT = 12;
    public const int VALUES_OFF_VALUES = 12 + UNION_BYTES;
    public const int VALUES_SIZE = VALUES_OFF_VALUES + MAX_VALUES * UNION_BYTES; // NVDRS_SETTING_VALUES
    public const int VALUE_STRIDE = UNION_BYTES;
    public const int DWORD_TYPE = 0;              // NVDRS_DWORD_TYPE
    public const int CURRENT_PROFILE_LOCATION = 0;

    /// <summary>MAKE_NVAPI_VERSION(type, ver) = sizeof(type) | (ver &lt;&lt; 16)</summary>
    public static int Version(int size, int ver) { return size | (ver << 16); }

    [DllImport("nvapi64.dll", EntryPoint = "nvapi_QueryInterface", CallingConvention = CallingConvention.Cdecl)]
    static extern IntPtr QueryInterface(uint id);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_Void();
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_ErrorMessage(int status, [Out] byte[] desc64);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_DriverVersion(out uint version, [Out] byte[] branch64);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_EnumGpus([Out] IntPtr[] handles64, out uint count);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_GpuName(IntPtr gpu, [Out] byte[] name64);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_CreateSession(out IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_Session(IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_CreateProfile(IntPtr session, IntPtr profileInfo, out IntPtr profile);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_SessionProfile(IntPtr session, IntPtr profile);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_SessionProfileBuf(IntPtr session, IntPtr profile, IntPtr buffer);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_FindProfileByName(IntPtr session, IntPtr name, out IntPtr profile);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_FindApplicationByName(IntPtr session, IntPtr appName, out IntPtr profile, IntPtr application);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_GetSetting(IntPtr session, IntPtr profile, uint settingId, IntPtr setting);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_DeleteSetting(IntPtr session, IntPtr profile, uint settingId);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_EnumIds([Out] uint[] ids, ref uint maxCount);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_EnumValues(uint settingId, ref uint maxNumValues, IntPtr values);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int D_NameFromId(uint settingId, IntPtr name);

    public static D_Void Initialize;
    public static D_ErrorMessage GetErrorMessage;
    public static D_DriverVersion GetDriverAndBranchVersion;
    public static D_EnumGpus EnumPhysicalGPUs;
    public static D_GpuName GpuGetFullName;
    public static D_CreateSession CreateSession;
    public static D_Session DestroySession, LoadSettings, SaveSettings;
    public static D_CreateProfile CreateProfile;
    public static D_SessionProfile DeleteProfile;
    public static D_SessionProfileBuf GetProfileInfo, CreateApplication, SetSetting;
    public static D_FindProfileByName FindProfileByName;
    public static D_FindApplicationByName FindApplicationByName;
    public static D_GetSetting GetSetting;
    public static D_DeleteSetting DeleteProfileSetting;
    public static D_EnumIds EnumAvailableSettingIds;
    public static D_EnumValues EnumAvailableSettingValues;
    public static D_NameFromId GetSettingNameFromId;

    static T Fn<T>(uint id) where T : class
    {
        IntPtr p = QueryInterface(id);
        if (p == IntPtr.Zero) throw new Exception("NVAPI function 0x" + id.ToString("x8") + " is not available in this driver");
        return Marshal.GetDelegateForFunctionPointer(p, typeof(T)) as T;
    }

    public static void Load()
    {
        Initialize = Fn<D_Void>(ID_Initialize);
        GetErrorMessage = Fn<D_ErrorMessage>(ID_GetErrorMessage);
        GetDriverAndBranchVersion = Fn<D_DriverVersion>(ID_SYS_GetDriverAndBranchVersion);
        EnumPhysicalGPUs = Fn<D_EnumGpus>(ID_EnumPhysicalGPUs);
        GpuGetFullName = Fn<D_GpuName>(ID_GPU_GetFullName);
        CreateSession = Fn<D_CreateSession>(ID_DRS_CreateSession);
        DestroySession = Fn<D_Session>(ID_DRS_DestroySession);
        LoadSettings = Fn<D_Session>(ID_DRS_LoadSettings);
        SaveSettings = Fn<D_Session>(ID_DRS_SaveSettings);
        CreateProfile = Fn<D_CreateProfile>(ID_DRS_CreateProfile);
        DeleteProfile = Fn<D_SessionProfile>(ID_DRS_DeleteProfile);
        GetProfileInfo = Fn<D_SessionProfileBuf>(ID_DRS_GetProfileInfo);
        FindProfileByName = Fn<D_FindProfileByName>(ID_DRS_FindProfileByName);
        CreateApplication = Fn<D_SessionProfileBuf>(ID_DRS_CreateApplication);
        FindApplicationByName = Fn<D_FindApplicationByName>(ID_DRS_FindApplicationByName);
        SetSetting = Fn<D_SessionProfileBuf>(ID_DRS_SetSetting);
        GetSetting = Fn<D_GetSetting>(ID_DRS_GetSetting);
        DeleteProfileSetting = Fn<D_DeleteSetting>(ID_DRS_DeleteProfileSetting);
        EnumAvailableSettingIds = Fn<D_EnumIds>(ID_DRS_EnumAvailableSettingIds);
        EnumAvailableSettingValues = Fn<D_EnumValues>(ID_DRS_EnumAvailableSettingValues);
        GetSettingNameFromId = Fn<D_NameFromId>(ID_DRS_GetSettingNameFromId);
    }

    public static string Ansi(byte[] buf)
    {
        int n = Array.IndexOf(buf, (byte)0);
        return Encoding.ASCII.GetString(buf, 0, n < 0 ? buf.Length : n);
    }

    public static string ErrorText(int status)
    {
        byte[] buf = new byte[64];
        try { if (GetErrorMessage(status, buf) == OK) return Ansi(buf); } catch { }
        return "NVAPI error " + status;
    }
}

static class Win
{
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hwnd);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    public const int SW_RESTORE = 9;
}

/// <summary>A zeroed unmanaged buffer for one NVAPI struct.</summary>
sealed class Buf : IDisposable
{
    public readonly IntPtr Ptr;
    readonly int size;
    public Buf(int size)
    {
        this.size = size;
        Ptr = Marshal.AllocHGlobal(size);
        Marshal.Copy(new byte[size], 0, Ptr, size);
    }
    public int I32(int off) { return Marshal.ReadInt32(Ptr, off); }
    public uint U32(int off) { return (uint)Marshal.ReadInt32(Ptr, off); }
    public void Set(int off, int value) { Marshal.WriteInt32(Ptr, off, value); }
    public void Set(int off, uint value) { Marshal.WriteInt32(Ptr, off, unchecked((int)value)); }
    public string Str(int off)
    {
        string s = Marshal.PtrToStringUni(Ptr + off, Nv.UNICODE_BYTES / 2);
        int n = s.IndexOf('\0');
        return n < 0 ? s : s.Substring(0, n);
    }
    public void SetStr(int off, string value)
    {
        if (value.Length >= Nv.UNICODE_BYTES / 2) throw new Exception("Name too long");
        byte[] bytes = Encoding.Unicode.GetBytes(value + "\0");
        Marshal.Copy(bytes, 0, Ptr + off, bytes.Length);
    }
    public void Dispose() { Marshal.FreeHGlobal(Ptr); }
}

class NvError : Exception
{
    public readonly int Status;
    public NvError(string what, int status) : base(what + ": " + Nv.ErrorText(status)) { Status = status; }
}

static class Program
{
    static readonly object writeLock = new object();

    static void Check(string what, int status)
    {
        if (status != Nv.OK) throw new NvError(what, status);
    }

    static string Json(string s)
    {
        if (s == null) return "null";
        var sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            if (c == '"') sb.Append("\\\"");
            else if (c == '\\') sb.Append("\\\\");
            else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }

    static string Hex(uint id) { return "0x" + id.ToString("X8"); }

    static uint ParseId(string s)
    {
        s = s.Trim();
        if (s.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) s = s.Substring(2);
        return uint.Parse(s, NumberStyles.HexNumber, CultureInfo.InvariantCulture);
    }

    static List<uint> ParseIds(string s)
    {
        var ids = new List<uint>();
        foreach (string part in s.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries)) ids.Add(ParseId(part));
        return ids;
    }

    static void Write(string line)
    {
        lock (writeLock)
        {
            Console.Out.WriteLine(line);
            Console.Out.Flush();
        }
    }

    // --------------------------------------------------------------------
    // Sessions and profiles
    // --------------------------------------------------------------------

    static IntPtr OpenSession()
    {
        IntPtr session;
        Check("Could not open the driver settings", Nv.CreateSession(out session));
        int st = Nv.LoadSettings(session);
        if (st != Nv.OK)
        {
            Nv.DestroySession(session);
            throw new NvError("Could not load the driver settings", st);
        }
        return session;
    }

    /// <summary>The profile the driver applies to this exe (full path), or IntPtr.Zero.</summary>
    static IntPtr FindProfileForExe(IntPtr session, string exePath)
    {
        using (var name = new Buf(Nv.UNICODE_BYTES))
        using (var app = new Buf(Nv.APP_SIZE))
        {
            name.SetStr(0, exePath);
            app.Set(0, Nv.Version(Nv.APP_SIZE, 1));
            IntPtr profile;
            int st = Nv.FindApplicationByName(session, name.Ptr, out profile, app.Ptr);
            if (st == Nv.OK) return profile;
            // nvapi.h documents "NVAPI_APPLICATION_NOT_FOUND" here, which nvapi_lite_common.h doesn't
            // define; the driver returns NVAPI_EXECUTABLE_NOT_FOUND when no profile lists the exe.
            if (st == Nv.EXECUTABLE_NOT_FOUND || st == Nv.PROFILE_NOT_FOUND) return IntPtr.Zero;
            throw new NvError("Could not look up the game's driver profile", st);
        }
    }

    static string ProfileJson(IntPtr session, IntPtr profile)
    {
        using (var info = new Buf(Nv.PROFILE_SIZE))
        {
            info.Set(0, Nv.Version(Nv.PROFILE_SIZE, 1));
            Check("Could not read the profile", Nv.GetProfileInfo(session, profile, info.Ptr));
            return "{\"name\":" + Json(info.Str(Nv.PROFILE_OFF_NAME)) +
                   ",\"predefined\":" + (info.I32(Nv.PROFILE_OFF_IS_PREDEFINED) != 0 ? "true" : "false") +
                   ",\"apps\":" + info.U32(Nv.PROFILE_OFF_NUM_APPS) +
                   ",\"settings\":" + info.U32(Nv.PROFILE_OFF_NUM_SETTINGS) + "}";
        }
    }

    static string ProfileName(IntPtr session, IntPtr profile)
    {
        using (var info = new Buf(Nv.PROFILE_SIZE))
        {
            info.Set(0, Nv.Version(Nv.PROFILE_SIZE, 1));
            Check("Could not read the profile", Nv.GetProfileInfo(session, profile, info.Ptr));
            return info.Str(Nv.PROFILE_OFF_NAME);
        }
    }

    /// <summary>
    /// One setting as the driver reports it for this profile:
    /// {"present":bool,"value":n,"userSet":bool,"location":n,"predefined":n|null}.
    /// present = the profile itself holds a value (predefined by NVIDIA or set by a user).
    /// </summary>
    static string SettingJson(IntPtr session, IntPtr profile, uint id)
    {
        using (var s = new Buf(Nv.SETTING_SIZE))
        {
            s.Set(0, Nv.Version(Nv.SETTING_SIZE, 1));
            int st = Nv.GetSetting(session, profile, id, s.Ptr);
            if (st == Nv.SETTING_NOT_FOUND) return "{\"present\":false}";
            Check("Could not read setting " + Hex(id), st);
            if (s.I32(Nv.SETTING_OFF_TYPE) != Nv.DWORD_TYPE) return "{\"present\":false,\"error\":\"not a number setting\"}";
            int location = s.I32(Nv.SETTING_OFF_LOCATION);
            bool here = location == Nv.CURRENT_PROFILE_LOCATION;
            bool userSet = here && s.I32(Nv.SETTING_OFF_IS_CURRENT_PREDEFINED) == 0;
            bool hasPredefined = s.I32(Nv.SETTING_OFF_IS_PREDEFINED_VALID) != 0;
            return "{\"present\":" + (here ? "true" : "false") +
                   ",\"value\":" + s.U32(Nv.SETTING_OFF_CURRENT) +
                   ",\"userSet\":" + (userSet ? "true" : "false") +
                   ",\"location\":" + location +
                   ",\"predefined\":" + (hasPredefined ? s.U32(Nv.SETTING_OFF_PREDEFINED).ToString() : "null") + "}";
        }
    }

    // --------------------------------------------------------------------
    // Commands
    // --------------------------------------------------------------------

    static string Status()
    {
        uint version;
        byte[] branch = new byte[64];
        Check("Could not read the driver version", Nv.GetDriverAndBranchVersion(out version, branch));
        IntPtr[] gpus = new IntPtr[64];
        uint count;
        var names = new List<string>();
        if (Nv.EnumPhysicalGPUs(gpus, out count) == Nv.OK)
        {
            for (int i = 0; i < count; i++)
            {
                byte[] name = new byte[64];
                if (Nv.GpuGetFullName(gpus[i], name) == Nv.OK) names.Add(Json(Nv.Ansi(name)));
            }
        }
        // The driver version is reported as e.g. 62140 for 621.40.
        string driver = (version / 100) + "." + (version % 100).ToString("00");
        return "\"driver\":" + Json(driver) + ",\"branch\":" + Json(Nv.Ansi(branch)) + ",\"gpus\":[" + string.Join(",", names) + "]";
    }

    static string Read(string exePath, List<uint> ids)
    {
        IntPtr session = OpenSession();
        try
        {
            IntPtr profile = FindProfileForExe(session, exePath);
            if (profile == IntPtr.Zero) return "\"profile\":null,\"settings\":{}";
            var parts = new List<string>();
            foreach (uint id in ids) parts.Add(Json(Hex(id)) + ":" + SettingJson(session, profile, id));
            return "\"profile\":" + ProfileJson(session, profile) + ",\"settings\":{" + string.Join(",", parts) + "}";
        }
        finally { Nv.DestroySession(session); }
    }

    static IntPtr CreateProfileForExe(IntPtr session, string exePath, string profileName)
    {
        IntPtr profile;
        using (var name = new Buf(Nv.UNICODE_BYTES))
        {
            name.SetStr(0, profileName);
            int st = Nv.FindProfileByName(session, name.Ptr, out profile);
            if (st != Nv.OK)
            {
                if (st != Nv.PROFILE_NOT_FOUND) throw new NvError("Could not look up profile " + profileName, st);
                using (var info = new Buf(Nv.PROFILE_SIZE))
                {
                    info.Set(0, Nv.Version(Nv.PROFILE_SIZE, 1));
                    info.SetStr(Nv.PROFILE_OFF_NAME, profileName);
                    Check("Could not create a driver profile for the game", Nv.CreateProfile(session, info.Ptr, out profile));
                }
            }
        }
        using (var app = new Buf(Nv.APP_SIZE))
        {
            app.Set(0, Nv.Version(Nv.APP_SIZE, 1));
            // Applications are matched by exe file name (lower case, as the NVIDIA tools store them).
            app.SetStr(Nv.APP_OFF_NAME, Path.GetFileName(exePath).ToLowerInvariant());
            app.SetStr(Nv.APP_OFF_FRIENDLY, Path.GetFileNameWithoutExtension(exePath));
            int st = Nv.CreateApplication(session, profile, app.Ptr);
            if (st == Nv.EXECUTABLE_ALREADY_IN_USE)
                throw new NvError("Another driver profile already lists " + Path.GetFileName(exePath) + "; change it with NVIDIA Profile Inspector instead", st);
            Check("Could not add the game to its driver profile", st);
        }
        return profile;
    }

    static string WriteSettings(string exePath, string newProfileName, string assignments, string deletes)
    {
        IntPtr session = OpenSession();
        try
        {
            bool created = false;
            IntPtr profile = FindProfileForExe(session, exePath);
            var sets = new List<KeyValuePair<uint, uint>>();
            foreach (string part in assignments.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string[] kv = part.Split('=');
                if (kv.Length != 2) throw new Exception("Bad assignment: " + part);
                sets.Add(new KeyValuePair<uint, uint>(ParseId(kv[0]), uint.Parse(kv[1], CultureInfo.InvariantCulture)));
            }
            List<uint> dels = ParseIds(deletes);
            if (profile == IntPtr.Zero)
            {
                if (sets.Count == 0) return "\"profile\":null,\"created\":false"; // nothing to undo, nothing to set
                profile = CreateProfileForExe(session, exePath, newProfileName);
                created = true;
            }
            foreach (var kv in sets)
            {
                using (var s = new Buf(Nv.SETTING_SIZE))
                {
                    s.Set(0, Nv.Version(Nv.SETTING_SIZE, 1));
                    s.Set(Nv.SETTING_OFF_ID, kv.Key);
                    s.Set(Nv.SETTING_OFF_TYPE, Nv.DWORD_TYPE);
                    s.Set(Nv.SETTING_OFF_CURRENT, kv.Value);
                    Check("Could not set " + Hex(kv.Key), Nv.SetSetting(session, profile, s.Ptr));
                }
            }
            foreach (uint id in dels)
            {
                int st = Nv.DeleteProfileSetting(session, profile, id);
                // Deleting a value that isn't there (or a predefined value with no user override) is fine.
                if (st != Nv.OK && st != Nv.SETTING_NOT_FOUND) throw new NvError("Could not reset " + Hex(id), st);
            }
            Check("Could not save the driver settings", Nv.SaveSettings(session));
            return "\"profile\":" + ProfileJson(session, profile) + ",\"created\":" + (created ? "true" : "false");
        }
        finally { Nv.DestroySession(session); }
    }

    static string DeleteOwnProfile(string profileName, string requiredPrefix)
    {
        if (!profileName.StartsWith(requiredPrefix, StringComparison.Ordinal)) throw new Exception("Only profiles this extension created can be deleted");
        IntPtr session = OpenSession();
        try
        {
            IntPtr profile;
            using (var name = new Buf(Nv.UNICODE_BYTES))
            {
                name.SetStr(0, profileName);
                int st = Nv.FindProfileByName(session, name.Ptr, out profile);
                if (st == Nv.PROFILE_NOT_FOUND) return "\"deleted\":false";
                Check("Could not look up profile " + profileName, st);
            }
            using (var info = new Buf(Nv.PROFILE_SIZE))
            {
                info.Set(0, Nv.Version(Nv.PROFILE_SIZE, 1));
                Check("Could not read the profile", Nv.GetProfileInfo(session, profile, info.Ptr));
                if (info.I32(Nv.PROFILE_OFF_IS_PREDEFINED) != 0) throw new Exception("Refusing to delete an NVIDIA profile");
            }
            Check("Could not delete the profile", Nv.DeleteProfile(session, profile));
            Check("Could not save the driver settings", Nv.SaveSettings(session));
            return "\"deleted\":true";
        }
        finally { Nv.DestroySession(session); }
    }

    static string SettingName(uint id)
    {
        using (var name = new Buf(Nv.UNICODE_BYTES))
        {
            if (Nv.GetSettingNameFromId(id, name.Ptr) != Nv.OK) return null;
            return name.Str(0);
        }
    }

    static string Probe(List<uint> ids)
    {
        // The driver only reports names and values after a session has loaded the settings.
        IntPtr session = OpenSession();
        try
        {
            var parts = new List<string>();
            foreach (uint id in ids)
            {
                string name = SettingName(id);
                var sb = new StringBuilder();
                sb.Append(Json(Hex(id))).Append(":{\"name\":").Append(Json(name));
                using (var v = new Buf(Nv.VALUES_SIZE))
                {
                    v.Set(0, Nv.Version(Nv.VALUES_SIZE, 1));
                    uint max = Nv.MAX_VALUES;
                    int st = Nv.EnumAvailableSettingValues(id, ref max, v.Ptr);
                    if (st == Nv.OK && v.I32(Nv.VALUES_OFF_TYPE) == Nv.DWORD_TYPE)
                    {
                        sb.Append(",\"default\":").Append(v.U32(Nv.VALUES_OFF_DEFAULT));
                        var values = new List<string>();
                        for (int i = 0; i < max && i < Nv.MAX_VALUES; i++) values.Add(v.U32(Nv.VALUES_OFF_VALUES + i * Nv.VALUE_STRIDE).ToString());
                        sb.Append(",\"values\":[").Append(string.Join(",", values)).Append("]");
                    }
                    else sb.Append(",\"values\":null,\"status\":").Append(st);
                }
                parts.Add(sb.Append("}").ToString());
            }
            return "\"settings\":{" + string.Join(",", parts) + "}";
        }
        finally { Nv.DestroySession(session); }
    }

    static string Search(string text)
    {
        IntPtr session = OpenSession();
        try
        {
            uint count = 0;
            Check("Could not count settings", Nv.EnumAvailableSettingIds(null, ref count));
            uint[] ids = new uint[count];
            Check("Could not list settings", Nv.EnumAvailableSettingIds(ids, ref count));
            var parts = new List<string>();
            for (int i = 0; i < count; i++)
            {
                string name = SettingName(ids[i]);
                if (name != null && name.IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0)
                    parts.Add(Json(Hex(ids[i])) + ":" + Json(name));
            }
            return "\"total\":" + count + ",\"matches\":{" + string.Join(",", parts) + "}";
        }
        finally { Nv.DestroySession(session); }
    }

    static string ForegroundGet()
    {
        IntPtr hwnd = Win.GetForegroundWindow();
        uint pid;
        Win.GetWindowThreadProcessId(hwnd, out pid);
        string rect = "null";
        Win.RECT r;
        if (hwnd != IntPtr.Zero && Win.GetWindowRect(hwnd, out r))
        {
            rect = "{\"x\":" + r.Left + ",\"y\":" + r.Top + ",\"width\":" + (r.Right - r.Left) + ",\"height\":" + (r.Bottom - r.Top) + "}";
        }
        return "\"hwnd\":" + Json(hwnd.ToInt64().ToString(CultureInfo.InvariantCulture)) + ",\"pid\":" + pid + ",\"rect\":" + rect;
    }

    static string ForegroundSet(string value)
    {
        IntPtr hwnd = new IntPtr(long.Parse(value, CultureInfo.InvariantCulture));
        if (hwnd == IntPtr.Zero || !Win.IsWindow(hwnd)) return "\"done\":false";
        if (Win.IsIconic(hwnd)) Win.ShowWindow(hwnd, Win.SW_RESTORE);
        // Share the current foreground window's (the overlay's) input state while
        // activating, so Windows' foreground lock lets this go through.
        uint pid;
        uint fgThread = Win.GetWindowThreadProcessId(Win.GetForegroundWindow(), out pid);
        uint myThread = Win.GetCurrentThreadId();
        bool attached = fgThread != 0 && fgThread != myThread && Win.AttachThreadInput(myThread, fgThread, true);
        bool done;
        try
        {
            Win.BringWindowToTop(hwnd);
            done = Win.SetForegroundWindow(hwnd);
        }
        finally
        {
            if (attached) Win.AttachThreadInput(myThread, fgThread, false);
        }
        return "\"done\":" + (done ? "true" : "false");
    }

    static string Run(string[] f)
    {
        switch (f[1])
        {
            case "fgget": return ForegroundGet();
            case "fgset": return ForegroundSet(f[2]);
            case "status": return Status();
            case "read": return Read(f[2], ParseIds(f[3]));
            case "write": return WriteSettings(f[2], f[3], f[4], f.Length > 5 ? f[5] : "");
            case "deleteprofile": return DeleteOwnProfile(f[2], f[3]);
            case "probe": return Probe(ParseIds(f[2]));
            case "search": return Search(f[2]);
            default: throw new Exception("Unknown command " + f[1]);
        }
    }

    static int Main()
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        Console.InputEncoding = new UTF8Encoding(false);
        try
        {
            Nv.Load();
            int st = Nv.Initialize();
            if (st != Nv.OK) throw new NvError("NVAPI could not start", st);
        }
        catch (DllNotFoundException)
        {
            Write("{\"ready\":false,\"error\":\"No NVIDIA driver found (nvapi64.dll is missing)\"}");
            return 1;
        }
        catch (Exception e)
        {
            Write("{\"ready\":false,\"error\":" + Json(e.Message) + "}");
            return 1;
        }
        Write("{\"ready\":true}");

        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            if (line.Length == 0) continue;
            string[] f = line.Split('\t');
            string id = f[0];
            try
            {
                if (f.Length < 2) throw new Exception("Bad request");
                Write("{\"id\":" + Json(id) + ",\"ok\":true," + Run(f) + "}");
            }
            catch (NvError e)
            {
                Write("{\"id\":" + Json(id) + ",\"ok\":false,\"status\":" + e.Status + ",\"error\":" + Json(e.Message) + "}");
            }
            catch (Exception e)
            {
                Write("{\"id\":" + Json(id) + ",\"ok\":false,\"error\":" + Json(e.Message) + "}");
            }
        }
        return 0;
    }
}
