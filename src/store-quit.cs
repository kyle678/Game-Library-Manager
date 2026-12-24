// Asks a program to quit, the way Windows does when it needs a program out of the way (its
// Restart Manager: "save and close", as at shutting down). A program that says no, or doesn't
// answer, stays open: nothing is ever ended by force.
//
//   glm-store-quit.exe <process id>
//
// Exit code 0: it has quit. 1: it is still running.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

static class StoreQuit
{
    [StructLayout(LayoutKind.Sequential)] struct UniqueProcess { public int Id; public System.Runtime.InteropServices.ComTypes.FILETIME Started; }
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint session, int flags, StringBuilder key);
    [DllImport("rstrtmgr.dll")] static extern int RmRegisterResources(uint session, uint files, string[] names, uint apps, [In] UniqueProcess[] processes, uint services, string[] serviceNames);
    [DllImport("rstrtmgr.dll")] static extern int RmShutdown(uint session, uint flags, IntPtr progress);
    [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint session);

    static int Main(string[] args)
    {
        int id;
        if (args.Length != 1 || !int.TryParse(args[0], out id)) return 2;
        Process process;
        try { process = Process.GetProcessById(id); } catch (ArgumentException) { return 0; }
        var target = new UniqueProcess { Id = id };
        long started = process.StartTime.ToFileTime();
        target.Started.dwLowDateTime = (int)(started & 0xffffffff);
        target.Started.dwHighDateTime = (int)(started >> 32);
        uint session;
        if (RmStartSession(out session, 0, new StringBuilder(64)) != 0) return 1;
        try
        {
            int error = RmRegisterResources(session, 0, null, 1, new[] { target }, 0, null);
            if (error == 0) error = RmShutdown(session, 0, IntPtr.Zero);
            if (error != 0) Console.Out.WriteLine("Restart Manager error " + error);
        }
        finally { RmEndSession(session); }
        return process.WaitForExit(15000) ? 0 : 1;
    }
}
